// The replaceable parts: one result file per adapter under providers/conformance/<contract>/.
// A file that cannot be read becomes a part marked "not run" with the reason in failed.
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { atomicWriteText } from "./atomic.ts";
import { offSentence, partsOff, partsOffFile } from "./parts_off.ts";
import { codeHostTest } from "../integrations/code_hosts.ts";
import { testNotice } from "./notify.ts";
import { sessionProblem } from "../ship/ledger.ts";
import { FACT_KEYS, FACT_TITLES, factLines, factsOf, NOT_STATED, unstated, type PartFacts } from "./part_words.ts";

export type PartKind = "code-host" | "deploy" | "database" | "secrets" | "notices" | "model" | "trigger";
export type PartMark = "real" | "stand-in" | "not run";
export const MARK_WORDS: Record<PartMark, string> = { real: "passed on the real system", "stand-in": "passed on a stand-in", "not run": "not run" };
export const PART_KINDS: readonly PartKind[] = ["code-host", "deploy", "database", "secrets", "notices", "model", "trigger"];
export const KIND_TITLES: Record<PartKind, string> = {
  "code-host": "Where the code lives",
  deploy: "Where apps go",
  database: "Databases",
  secrets: "Where keys are kept",
  notices: "Where you are told",
  model: "Model endpoints",
  trigger: "When work starts by itself",
};

export interface Part extends PartFacts {
  id: string; contract: PartKind; adapter: string; title: string; default: boolean; stand_in: boolean;
  can: string[]; cannot: { call: string; why: string }[]; key_where: string | null; secret_names: string[];
  mark: PartMark; against: string | null; checked_at: string | null; loki_version: string | null;
  failed: string[]; removable: boolean; remove_instead: string | null; off: boolean;
}

const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);

const rootOf = (env: NodeJS.ProcessEnv): string => env["LOKI_PARTS_ROOT"] || REPO_ROOT;

function fromFile(root: string, kind: PartKind, file: string, off: string[]): Part {
  const adapter = file.replace(/\.json$/, "");
  const id = `${kind}/${adapter}`;
  const base: Part = { id, contract: kind, adapter, title: adapter, default: false, stand_in: false, can: [], cannot: [], key_where: null, secret_names: [], mark: "not run", against: null, checked_at: null, loki_version: null, permissions: [], on_failure: [], resumes: [], stops: [], failed: [], removable: false, remove_instead: null, off: off.includes(id) };
  let j: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(join(root, "providers", "conformance", kind, file), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the file is not an object");
    j = raw as Record<string, unknown>;
  } catch (e) {
    return { ...base, failed: [`the result file could not be read: ${(e as Error).message.slice(0, 160)}`] };
  }
  const problems: string[] = [];
  if (j["contract"] !== kind) problems.push(`contract says ${String(j["contract"])}, the folder says ${kind}`);
  if (j["adapter"] !== adapter) problems.push(`adapter says ${String(j["adapter"])}, the file name says ${adapter}`);
  const markIn = j["mark"];
  const markOk = markIn === "real" || markIn === "stand-in" || markIn === "not run";
  if (!markOk) problems.push("the mark is not one of real, stand-in, not run");
  const cannot = Array.isArray(j["cannot"]) ? (j["cannot"] as unknown[]).flatMap((c) => { const o = c as { call?: unknown; why?: unknown } | null; return o && typeof o.call === "string" && typeof o.why === "string" ? [{ call: o.call, why: o.why }] : []; }) : [];
  const isDefault = j["default"] === true, removable = j["removable"] === true && !isDefault;
  const mark: PartMark = problems.length === 0 && markOk ? (markIn as PartMark) : "not run";
  const checked = typeof j["checked_at"] === "string" ? j["checked_at"] : null;
  return {
    ...base,
    ...factsOf(j),
    title: typeof j["title"] === "string" && j["title"] ? j["title"] : adapter,
    default: isDefault,
    stand_in: j["stand_in"] === true,
    can: strs(j["can"]),
    cannot,
    key_where: typeof j["key_where"] === "string" ? j["key_where"] : null,
    secret_names: strs(j["secret_names"]),
    mark,
    against: mark === "not run" ? null : typeof j["against"] === "string" ? j["against"] : null,
    checked_at: mark === "not run" ? null : checked,
    loki_version: typeof j["loki_version"] === "string" ? j["loki_version"] : null,
    failed: [...strs(j["failed"]), ...problems],
    removable,
    off: base.off && removable, // a name typed into parts-off.json by hand turns nothing off that no switch is read for
    remove_instead: typeof j["remove_instead"] === "string" ? j["remove_instead"] : null,
  };
}

/** Every part found under providers/conformance/<contract>/*.json; the older files directly in providers/conformance are skipped. */
export function listParts(env: NodeJS.ProcessEnv = process.env): Part[] {
  const off = partsOff(env);
  const base = rootOf(env);
  const root = join(base, "providers", "conformance");
  const out: Part[] = [];
  for (const kind of PART_KINDS) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { files = []; }
    for (const f of files) out.push(fromFile(base, kind, f, off));
  }
  return out;
}

/** called: false when the part itself was not called, so the answer says only what is missing on this machine and in the settings, never that the part works. */
export interface PartTest { id: string; ok: boolean; called?: false; note: string; at: string }
export async function testPart(id: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<PartTest> {
  const at = new Date().toISOString();
  const [kind, ...rest] = id.split("/");
  const name = rest.join("/");
  if (!PART_KINDS.includes(kind as PartKind) || !name) return { id, ok: false, note: `no part is called ${id}; run: loki doctor --parts`, at };
  const part = listParts(env).find((p) => p.id === id);
  if (!part) return { id, ok: false, note: `no part is called ${id}; run: loki doctor --parts`, at };
  const tried = await testOf(id, kind as PartKind, name, cwd, env, at);
  const missing = unstated(part); // said beside the answer; it does not change whether the check passed
  const got = missing.length ? { ...tried, note: `${tried.note.replace(/[.]$/, "")}. ${NOT_STATED[0]!.toUpperCase()}${NOT_STATED.slice(1)}: ${missing.map((k) => FACT_TITLES[k].toLowerCase()).join(", ")}.` } : tried;
  return part.off && kind !== "notices" ? { ...got, note: `${got.note.replace(/[.]$/, "")}. ${offSentence(id)}` } : got; // a notice test says it itself
}
async function testOf(id: string, kind: PartKind, name: string, cwd: string, env: NodeJS.ProcessEnv, at: string): Promise<PartTest> {
  try {
    if (kind === "code-host") return { id, ...(await codeHostTest(name, cwd, env)), at };
    if (kind === "deploy" || kind === "database" || kind === "secrets") {
      const m = (await import("../ship/adapters/index.ts")) as unknown as { shipPartTest?: (id: string, cwd: string, env?: NodeJS.ProcessEnv) => Promise<Pick<PartTest, "ok" | "called" | "note">> };
      if (!m.shipPartTest) return { id, ok: false, note: "this build has no check for deploy, database or secrets parts", at };
      return { id, ...(await m.shipPartTest(id, cwd, env)), at };
    }
    if (kind === "notices") {
      const rs = await testNotice(env, name);
      if (rs.length === 0) return { id, ok: false, note: "this channel is not set, so nothing was sent", at };
      const bad = rs.filter((r) => r.outcome !== "delivered");
      return { id, ok: bad.length === 0, note: rs.map((r) => `${r.channel}: ${r.outcome}${r.note ? `, ${r.note}` : ""}`).join("; "), at };
    }
    if (name === "endpoint") return { id, ok: false, note: "Give an address or a route to check: loki doctor --model <name or address>", at };
    const { probeModel } = await import("../providers/model_probe.ts");
    const p = await probeModel(name, env);
    return { id, ok: p.verdict === "can build" || p.verdict === "tests and small edits only", note: `${p.verdict}. ${p.note}`, at };
  } catch (e) {
    return { id, ok: false, note: `the check could not run: ${(e as Error).message.slice(0, 200)}`, at };
  }
}

export function setPartOff(id: string, off: boolean, env: NodeJS.ProcessEnv = process.env): { ok: boolean; note: string } {
  const session = sessionProblem(env);
  if (session) return { ok: false, note: `${id} was left as it is: ${session}` };
  const part = listParts(env).find((p) => p.id === id);
  if (!part) return { ok: false, note: `no part is called ${id}; run: loki doctor --parts` };
  if (off && (part.default || !part.removable)) return { ok: false, note: part.remove_instead ? `${id} cannot be removed. ${part.remove_instead}` : part.default ? `${id} cannot be removed because Loki uses it when nothing else is chosen.` : `${id} cannot be removed: Loki has no switch for it. To stop using it, take it out of the settings that name it.` };
  const now = partsOff(env);
  const next = off ? [...new Set([...now, id])] : now.filter((x) => x !== id);
  const file = partsOffFile(env);
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteText(file, JSON.stringify({ off: next }, null, 2) + "\n");
  } catch (e) {
    return { ok: false, note: `could not write ${file}: ${(e as Error).message.slice(0, 160)}` };
  }
  return { ok: true, note: off ? `${id} is off` : `${id} is back on` };
}

const wrap = (xs: string[], pad: string): string => xs.map((x) => `${pad}${x}`).join("\n");

/** The list in plain words: one block per kind, one row per part. */
export function renderParts(parts: Part[]): string {
  const lines: string[] = [];
  for (const kind of PART_KINDS) {
    const ps = parts.filter((p) => p.contract === kind);
    if (ps.length === 0) continue;
    lines.push(KIND_TITLES[kind], "");
    for (const p of ps) {
      lines.push(`  ${p.id}  ${p.title}${p.default ? " (the default)" : ""}${p.off ? " (turned off)" : ""}`);
      lines.push(`    Mark: ${MARK_WORDS[p.mark]}${p.against ? `, against ${p.against}` : ""}${p.checked_at ? `, ${p.checked_at}` : ""}`);
      lines.push(`    Key: ${p.key_where ?? "none needed"}`);
      lines.push(p.can.length ? "    It may:" : "    It may: nothing listed");
      if (p.can.length) lines.push(wrap(p.can, "      "));
      lines.push(p.cannot.length ? "    It cannot:" : "    It cannot: nothing listed");
      if (p.cannot.length) lines.push(wrap(p.cannot.map((c) => `${c.call}: ${c.why}`), "      "));
      for (const key of FACT_KEYS) lines.push(`    ${FACT_TITLES[key]}:`, wrap(factLines(p, key), "      "));
      if (p.failed.length) lines.push("    Did not pass:", wrap(p.failed, "      "));
      lines.push("");
    }
  }
  if (lines.length === 0) return "No parts are listed in this install.\n";
  return lines.join("\n");
}
