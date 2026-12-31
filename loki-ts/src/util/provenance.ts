// Who made what a run keeps (13.3.0 trust): an append-only ledger under outsideRoot, where no session can reach it. A fact, lesson or note made by a run that
// read text from outside the team starts unproven and is not given to a later run until a check that ran or a person confirms it. Marking a run not trusted
// withdraws everything it made and names the runs that used any of it. Plain data: nothing here changes a verdict, label or test selection.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentSeated } from "./agent_identity.ts";
import { outsideRoot } from "./safe_types.ts";

export type ProvLine =
  | { k: "made"; ts: string; item: string /* "fact:<id>" (a checked fact), "lesson:<id>" (a note a person agreed to) or "note:<path>" (a session's note) */; run: string; agent: string | null; outside: string[] /* links of the outside texts the run had read, never the text */; state: "ok" | "unproven" }
  | { k: "confirmed"; ts: string; item: string; by: string /* "check:<name>" | "person:<label>" */ }
  | { k: "used"; ts: string; run: string; items: string[] }
  | { k: "distrust"; ts: string; run: string; by: string; why: string };

const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const ledgerPath = (repoDir: string, env: NodeJS.ProcessEnv): string => join(outsideRoot(repoDir, env), "provenance.jsonl");
const clip = (s: string, n: number): string => s.replace(/[\r\n]+/g, " ").slice(0, n);

function append(repoDir: string, line: ProvLine, env: NodeJS.ProcessEnv): void {
  try {
    const p = ledgerPath(repoDir, env);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const fresh = !existsSync(p);
    appendFileSync(p, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    if (fresh) chmodSync(p, 0o600);
  } catch { /* a record never fails a run */ }
}
function readLedger(repoDir: string, env: NodeJS.ProcessEnv): ProvLine[] {
  let text = "";
  try { text = readFileSync(ledgerPath(repoDir, env), "utf8"); } catch { return []; }
  const out: ProvLine[] = [];
  for (const l of text.split("\n")) {
    if (!l) continue;
    try {
      const o = JSON.parse(l) as ProvLine;
      if (o && typeof o === "object" && (o.k === "made" || o.k === "confirmed" || o.k === "used" || o.k === "distrust")) out.push(o);
    } catch { /* a torn line is skipped */ }
  }
  return out;
}

/** Links of the issue or pull request the run read, unless its author is OWNER, MEMBER or COLLABORATOR. A missing or unknown association counts as outside.
 *  A run with no issue record read no outside text. */
export function outsideTextsOf(runDir: string): string[] {
  try {
    const i = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as Record<string, unknown>;
    if (!i || typeof i !== "object") return [];
    const assoc = String(i["author_association"] ?? i["authorAssociation"] ?? "").toUpperCase();
    if (TRUSTED_ASSOCIATIONS.has(assoc)) return [];
    const url = typeof i["url"] === "string" && i["url"] ? i["url"] : typeof i["repo"] === "string" && Number.isInteger(i["number"]) ? `${i["repo"]}#${i["number"]}` : "issue";
    return [clip(url, 300)];
  } catch { return []; }
}

export function recordMade(repoDir: string, m: { item: string; run: string; agent: string | null; outside: string[]; confirmedBy?: string }, env: NodeJS.ProcessEnv = process.env): void {
  const ts = new Date().toISOString();
  const outside = m.outside.slice(0, 20).map((o) => clip(o, 300));
  append(repoDir, { k: "made", ts, item: m.item, run: m.run, agent: m.agent, outside, state: outside.length > 0 && !m.confirmedBy ? "unproven" : "ok" }, env);
  if (outside.length > 0 && m.confirmedBy) append(repoDir, { k: "confirmed", ts, item: m.item, by: clip(m.confirmedBy, 200) }, env);
}
export function recordUsed(repoDir: string, run: string, items: string[], env: NodeJS.ProcessEnv = process.env): void {
  if (items.length === 0) return;
  append(repoDir, { k: "used", ts: new Date().toISOString(), run, items: items.slice(0, 500) }, env);
}
export function confirmItem(repoDir: string, item: string, by: string, env: NodeJS.ProcessEnv = process.env): void {
  append(repoDir, { k: "confirmed", ts: new Date().toISOString(), item, by: clip(by, 200) }, env);
}

const makersOf = (lines: readonly ProvLine[], run: string): string[] => [...new Set(lines.flatMap((l) => (l.k === "made" && l.run === run ? [l.item] : [])))];

/** Marks a run not trusted (one line) and says what that withdraws and which other runs were given any of it. */
export function distrustRun(repoDir: string, run: string, by: string, why: string, env: NodeJS.ProcessEnv = process.env): { withdrawn: string[]; used_by: string[] } {
  const before = readLedger(repoDir, env);
  const withdrawn = makersOf(before, run);
  const gone = new Set(withdrawn);
  const used_by = [...new Set(before.flatMap((l) => (l.k === "used" && l.run !== run && l.items.some((x) => gone.has(x)) ? [l.run] : [])))];
  append(repoDir, { k: "distrust", ts: new Date().toISOString(), run, by: clip(by, 200), why: clip(why, 500) }, env);
  return { withdrawn, used_by };
}

/** The ledger folded. An item nothing recorded is "ok" (made before the ledger, or by a team the run trusts). An item is withdrawn when any run that made it is
 *  not trusted; unproven when every line that made it says so and no check or person has confirmed it since. */
export function standingOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): { item(id: string): "ok" | "unproven" | "withdrawn"; run(id: string): "trusted" | "not_trusted" } {
  const lines = readLedger(repoDir, env);
  const bad = new Set(lines.flatMap((l) => (l.k === "distrust" ? [l.run] : [])));
  const confirmed = new Set(lines.flatMap((l) => (l.k === "confirmed" ? [l.item] : [])));
  const made = new Map<string, { ok: boolean; withdrawn: boolean }>();
  for (const l of lines) {
    if (l.k !== "made") continue;
    const e = made.get(l.item) ?? { ok: false, withdrawn: false };
    if (l.state === "ok") e.ok = true;
    if (bad.has(l.run)) e.withdrawn = true;
    made.set(l.item, e);
  }
  return {
    item(id) {
      const e = made.get(id);
      if (!e) return "ok";
      if (e.withdrawn) return "withdrawn";
      return e.ok || confirmed.has(id) ? "ok" : "unproven";
    },
    run: (id) => (bad.has(id) ? "not_trusted" : "trusted"),
  };
}

/** The items this run was given that have been withdrawn since. A note for a person: nothing that sets a label reads it. */
export function usedWithdrawn(repoDir: string, run: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const used = new Set(readLedger(repoDir, env).flatMap((l) => (l.k === "used" && l.run === run ? l.items : [])));
  if (used.size === 0) return [];
  const standing = standingOf(repoDir, env);
  return [...used].filter((x) => standing.item(x) === "withdrawn");
}
export const withdrawnNote = (n: number): string | null => (n > 0 ? `Note: this run used ${n === 1 ? "1 item that was" : `${n} items that were`} later withdrawn.` : null);

/** `loki undo --distrust <run> [--why "<text>"] [--json]`, or `loki undo --distrust --check <text> [--json]`, which only reads. */
export async function runDistrust(args: string[]): Promise<number> {
  if (agentSeated(process.env)) { process.stderr.write("only a person can mark a run as not trusted; an agent's session cannot\n"); return 1; }
  let run = "", why = "", json = false, check: string | null = null;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--distrust") { if (!/^--check(=|$)/.test(args[k + 1] ?? "")) run = args[++k] ?? ""; }
    else if (a === "--check") check = (args[k + 1] ?? "").startsWith("--") ? "" : args[++k] ?? "";
    else if (a.startsWith("--check=")) check = a.slice(8);
    else if (a.startsWith("--distrust=")) run = a.slice(11);
    else if (a === "--why") why = args[++k] ?? "";
    else if (a.startsWith("--why=")) why = a.slice(6);
    else if (a === "--json") json = true;
  }
  const usage = 'loki undo --distrust <run> [--why "<text>"] [--json] | loki undo --distrust --check <text> [--json]';
  if (check !== null) {
    if (!check.trim() || run) { process.stderr.write(`${usage}: ${run ? "name a run or a check, not both" : "name the check"}\n`); return 2; }
    return sayRecall(check, json);
  }
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(run)) { process.stderr.write(`${usage}: name the run to mark as not trusted\n`); return 2; }
  const by = `person:${process.env["USER"] || process.env["LOGNAME"] || "local"}`;
  const r = distrustRun(process.cwd(), run, by, why || "marked not trusted from the command line");
  if (json) { process.stdout.write(`${JSON.stringify({ run, ...r })}\n`); return 0; }
  const say = (xs: string[]): string => xs.map((x) => `  ${x}`).join("\n");
  const out = [`Run ${run} is now marked not trusted.`];
  out.push(r.withdrawn.length ? `What it made is withdrawn and will not be given to a run again (${r.withdrawn.length}):\n${say(r.withdrawn)}` : "It made nothing that Loki had recorded, so nothing was withdrawn.");
  out.push(r.used_by.length ? `These runs were given some of it, so look at their work again (${r.used_by.length}):\n${say(r.used_by)}` : "No other run was given any of it.");
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

/** Which changes had a label resting on a check found wrong. The unknown rows are not all merged changes. */
async function sayRecall(check: string, json: boolean): Promise<number> {
  const r = await (await import("./recall.ts")).recallCheck(process.cwd(), check);
  if ("error" in r) { process.stderr.write(`${r.error}\n`); return 1; }
  if (json) { process.stdout.write(`${JSON.stringify({ check, ...r })}\n`); return 0; }
  const list = (title: string, rows: typeof r.held): string => [`${title} (${rows.length})${rows.length ? ":" : ""}`, ...rows.map((x) => `  ${x.pr_url ?? "no pull request link"}  ${x.run_id}: ${x.held_by !== undefined ? `held by ${x.held_by}` : x.why}${x.signature === "checked" ? "" : ` (signature: ${x.signature})`}`)].join("\n");
  const out = [`Labels resting on ${clip(check, 200)}:`, list("Merged, and another check still holds", r.held), list("Merged, and nothing holds the label now", r.nothing), list("Unknown (not all merged, and not all known to have rested on this check)", r.unknown)];
  if (!r.complete) out.push("The run record is not complete, so changes may be missing from these lists.");
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}
