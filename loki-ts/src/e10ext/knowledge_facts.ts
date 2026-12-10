// L1 committed repository knowledge (architecture plan section 6 with lead amendments A1 to A4). New file: no module owns committed line facts;
// repomemory.ts keeps the machine-local card. Layout (A1): one new file per run that learned something, .github/loki/facts/<YYYYMMDD>-<run id>.facts,
// added once and never edited by a later run, plus an optional compacted .github/loki/repo.facts and interfaces.facts written only by
// `loki knowledge resolve`. Two pull requests therefore never touch the same knowledge file (GitHub's server-side merge ignores merge=union).
// Adoption (A2): the base ref holds .github/loki/README.md, or loki.yaml there says knowledge: {commit: true}. Knowledge is read from the base ref
// only, never from the working tree. Not adopted (A3): facts go to <record>/pending.facts. Secrets (A4): a fact the redactor would change is dropped.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";
import { yamlKey } from "../util/yaml_key.ts";
import { repoRecord } from "../util/repo_record.ts";
import { mergedCard } from "./repomemory.ts";

export const L1_DIR = ".github/loki", FACTS_DIR = ".github/loki/facts", L1_README = ".github/loki/README.md", REPO_FACTS = ".github/loki/repo.facts", IFACE_FACTS = ".github/loki/interfaces.facts";
export const MAX_FACTS_BYTES = 65536, MAX_TEXT = 300, MAX_FACT_FILES = 500, MAX_PENDING_BYTES = 4 * 65536;
export const PENDING_FILE = "pending.facts", RUN_RESULT_FILE = "knowledge-facts.json";
export type FactKind = "setup" | "test" | "run" | "convention" | "map" | "provides" | "consumes" | "quirk" | "retract" | "member" | "owns" | "contract" | "vocab" | "rule";
const L1_KINDS: readonly FactKind[] = ["setup", "test", "run", "convention", "map", "provides", "consumes", "quirk", "retract"];
const L3_KINDS: readonly FactKind[] = ["member", "owns", "contract", "vocab", "rule"];
const IFACE_KINDS: readonly FactKind[] = ["provides", "consumes"];
export interface Fact { id: string; kind: FactKind; scope: string; text: string; sha: string; run: string; seen: string }
export type NewFact = Omit<Fact, "id">;

const squash = (t: string): string => t.replace(/\s+/g, " ").trim();
/** First 12 hex of sha256(kind NUL scope NUL text with whitespace runs collapsed and trimmed). */
export function factId(kind: FactKind, scope: string, text: string): string {
  return createHash("sha256").update(`${kind}\0${scope}\0${squash(text)}`).digest("hex").slice(0, 12);
}
const HEX12 = /^[0-9a-f]{12}$/, RUN_RE = /^[A-Za-z0-9_.:-]{1,80}$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
const scopeOk = (s: string): boolean => s === "." || (/^[A-Za-z0-9_.@+-]+(\/[A-Za-z0-9_.@+-]+)*$/.test(s) && !s.split("/").some((p) => p === "." || p === ".."));

/** Why a fact must not be stored, or null. A secret is refused, never stored redacted (A4): any change the redactor would make, or a redaction marker. */
export function refuseFact(f: NewFact, l3 = false): string | null {
  if (!(l3 ? [...L1_KINDS, ...L3_KINDS] : L1_KINDS).includes(f.kind)) return `unknown kind ${JSON.stringify(f.kind)}`;
  if (!scopeOk(f.scope)) return "bad scope (\".\" or a repository-relative directory with no \"..\")";
  if (/[\t\r\n]/.test(f.text)) return "the text has a tab or a line break";
  if (squash(f.text).length < 1) return "empty text";
  if (f.text.length > MAX_TEXT) return `more than ${MAX_TEXT} characters`;
  if (f.kind === "retract" && !HEX12.test(f.text)) return "a retract names a 12 hex fact id";
  if (redactSecrets(f.text) !== f.text || /\[REDACTED/i.test(f.text)) return "it looks like a secret";
  const home = homedir();
  if ((home.length > 5 && f.text.includes(home)) || /(^|[\s"'=:])\/(Users|home|private\/var|var\/folders)\//.test(f.text)) return "it names a path of this machine";
  if (!HEX12.test(f.sha) || !RUN_RE.test(f.run) || !DAY.test(f.seen)) return "bad provenance (sha12,run_id,YYYY-MM-DD)";
  return null;
}

/** Every well-formed line of one file, retract lines included, in file order (no dedupe). Malformed lines are skipped and reported, never fatal. */
export function parseFactLines(text: string, l3 = false): { facts: Fact[]; bad: { line: number; reason: string }[] } {
  const facts: Fact[] = [], bad: { line: number; reason: string }[] = [];
  text.split("\n").forEach((raw, i) => {
    const l = raw.replace(/\r$/, "");
    if (l.trim() === "" || l.startsWith("#")) return;
    const p = l.split("\t");
    if (p.length !== 5) { bad.push({ line: i + 1, reason: `${p.length} fields, want 5` }); return; }
    const [id, kind, scope, t, prov] = p as [string, FactKind, string, string, string], [sha = "", run = "", seen = ""] = prov.split(",");
    const f: NewFact = { kind, scope, text: t, sha, run, seen }, why = refuseFact(f, l3);
    if (why) { bad.push({ line: i + 1, reason: why }); return; }
    if (id !== factId(kind, scope, t)) { bad.push({ line: i + 1, reason: "the id does not match kind, scope and text" }); return; }
    facts.push({ id, ...f });
  });
  return { facts, bad };
}
/** Union by id (the newest seen date wins; a retract line is kept once per id it retracts). keepRetracts: keep the retract lines and the ids they
 *  name are still removed (the compacted form); otherwise only live facts come back. A retract in any input wins over the fact with that id. */
export function combineFacts(all: Fact[], keepRetracts = false): Fact[] {
  const by = new Map<string, Fact>();
  for (const f of all) { const o = by.get(f.id); if (!o || f.seen > o.seen) by.set(f.id, f); }
  const gone = new Set([...by.values()].filter((f) => f.kind === "retract").map((f) => f.text));
  return [...by.values()].filter((f) => !gone.has(f.id) && (keepRetracts || f.kind !== "retract")).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
/** Section 14 contract: one file's live facts, deduped by id, retracted ids dropped. */
export function parseFacts(text: string): { facts: Fact[]; bad: { line: number; reason: string }[] } { const r = parseFactLines(text); return { facts: combineFacts(r.facts), bad: r.bad }; }
export const mergeFacts = (a: Fact[], b: Fact[]): Fact[] => combineFacts([...a, ...b], true);
/** One line per fact, sorted by id, trailing newline ("" for none). */
export function renderFacts(facts: Fact[]): string {
  const s = [...facts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return s.map((f) => `${f.id}\t${f.kind}\t${f.scope}\t${f.text}\t${f.sha},${f.run},${f.seen}`).join("\n") + (s.length ? "\n" : "");
}
export const withId = (f: NewFact): Fact => ({ id: factId(f.kind, f.scope, f.text), ...f });

// ---------- base-ref reads (A2: never the working tree) ----------

const SHA_OK = /^[0-9a-f]{7,64}$/i;
const gitOut = (repoDir: string, args: string[]): string | null => { try { return safeGit(repoDir, args, { maxBuffer: 16 * 1024 * 1024 }); } catch { return null; } };
/** Regular files (mode 100644 or 100755, never a symlink) under .github/loki at the base commit. */
function l1Entries(repoDir: string, baseSha: string): { path: string; blob: string; size: number }[] {
  if (!SHA_OK.test(baseSha)) return [];
  const out = gitOut(repoDir, ["ls-tree", "-r", "-l", "-z", "--full-tree", baseSha, "--", L1_DIR]);
  if (!out) return [];
  return out.split("\0").flatMap((e) => { const m = /^(100644|100755) blob ([0-9a-f]+)\s+(\d+|-)\t(.+)$/.exec(e); return m ? [{ path: m[4]!, blob: m[2]!, size: Number(m[3]) || 0 }] : []; });
}
const isFactFile = (p: string): boolean => p === REPO_FACTS || p === IFACE_FACTS || (p.startsWith(`${FACTS_DIR}/`) && /^[A-Za-z0-9_.:-]+\.facts$/.test(p.slice(FACTS_DIR.length + 1)));
/** Adopted (A2): the base commit holds .github/loki/README.md as a regular file, or its loki.yaml (loki.yml) says knowledge: {commit: true}. */
export function adopted(repoDir: string, baseSha: string): boolean {
  if (!SHA_OK.test(baseSha)) return false;
  if (l1Entries(repoDir, baseSha).some((e) => e.path === L1_README)) return true;
  for (const f of ["loki.yaml", "loki.yml"]) { const t = gitOut(repoDir, ["show", `${baseSha}:${f}`]); if (t !== null && /^true$/i.test(yamlKey(t, "knowledge", "commit") ?? "")) return true; }
  return false;
}
export interface BaseFacts { facts: Fact[]; all: Fact[]; files: string[]; bad: { path: string; line: number; reason: string }[] }
/** Every fact file at the base commit (facts/*.facts, repo.facts, interfaces.facts): `facts` are the live facts after dedupe and retracts, `all` every
 *  parsed line (retracts included) for "already known" tests. A file over MAX_FACTS_BYTES or past MAX_FACT_FILES is skipped and reported. */
export function readFactsAtBase(repoDir: string, baseSha: string): BaseFacts {
  const all: Fact[] = [], files: string[] = [], bad: BaseFacts["bad"] = [];
  const ents = l1Entries(repoDir, baseSha).filter((e) => isFactFile(e.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
  ents.forEach((e, i) => {
    if (i >= MAX_FACT_FILES) { bad.push({ path: e.path, line: 0, reason: `more than ${MAX_FACT_FILES} fact files; run loki knowledge resolve` }); return; }
    if (e.size > MAX_FACTS_BYTES) { bad.push({ path: e.path, line: 0, reason: `larger than ${MAX_FACTS_BYTES} bytes` }); return; }
    const t = gitOut(repoDir, ["cat-file", "blob", e.blob]); if (t === null) { bad.push({ path: e.path, line: 0, reason: "unreadable" }); return; }
    const r = parseFactLines(t); files.push(e.path); all.push(...r.facts); bad.push(...r.bad.map((b) => ({ path: e.path, ...b })));
  });
  return { facts: combineFacts(all), all, files, bad };
}
/** "yes" when the commit the fact was learned on is an ancestor of head, else "check" (check before trusting). */
export function applies(repoDir: string, f: Fact, head = "HEAD"): "yes" | "check" {
  if (!HEX12.test(f.sha)) return "check";
  const full = gitOut(repoDir, ["rev-parse", "--verify", "-q", `${f.sha}^{commit}`]);
  return full && gitOut(repoDir, ["merge-base", "--is-ancestor", full.trim(), head]) !== null ? "yes" : "check";
}

// ---------- pending (A3) ----------

const pendingPath = (repoDir: string, env: NodeJS.ProcessEnv): string => join(repoRecord(repoDir, { env }).dir, PENDING_FILE);
export function readPending(repoDir: string, env: NodeJS.ProcessEnv = process.env): Fact[] {
  try { return parseFactLines(readFileSync(pendingPath(repoDir, env), "utf8")).facts; } catch { return []; }
}

// ---------- the run-end write ----------

export interface WriteResult { target: "repo" | "pending" | "none"; written: number; file: string | null; known: number; refused: { text: string; reason: string }[] }
const day = (d: Date): string => d.toISOString().slice(0, 10);
/** The per-run file name: <YYYYMMDD>-<run id>.facts (a run id that is not a safe file name is hashed). */
export const runFactsFile = (runId: string, now: Date): string => `${FACTS_DIR}/${day(now).replace(/-/g, "")}-${/^[A-Za-z0-9_.-]{1,80}$/.test(runId) ? runId : createHash("sha256").update(runId).digest("hex").slice(0, 16)}.facts`;
/** Writes what a run learned. Adopted: a new .github/loki/facts/<date>-<run>.facts in the working tree (the commit stage takes it), holding only ids the
 *  base does not already carry (a retracted id counts as carried, so a retracted fact is never re-added), plus pending facts not yet at base. Not
 *  adopted: appended to <record>/pending.facts. Refused facts (secret, size, shape) are dropped and counted. Never throws. */
export function writeRunFacts(repoDir: string, baseSha: string, runId: string, add: NewFact[], retract: string[] = [], o: { env?: NodeJS.ProcessEnv; now?: Date } = {}): WriteResult {
  const env = o.env ?? process.env, now = o.now ?? new Date(), refused: WriteResult["refused"] = [];
  const stamp = { sha: baseSha.slice(0, 12), run: RUN_RE.test(runId) ? runId : "run", seen: day(now) };
  const cand = [...add, ...retract.map((id): NewFact => ({ kind: "retract", scope: ".", text: id, ...stamp }))].flatMap((f) => { const why = refuseFact(f); if (why) { refused.push({ text: f.text.slice(0, 80), reason: why }); return []; } return [withId(f)]; });
  try {
    if (adopted(repoDir, baseSha)) {
      const base = readFactsAtBase(repoDir, baseSha), known = new Set(base.all.flatMap((f) => (f.kind === "retract" ? [f.id, f.text] : [f.id])));
      const fresh = combineFacts([...cand, ...readPending(repoDir, env)], true).filter((f) => !known.has(f.id));
      if (!fresh.length) return { target: "none", written: 0, file: null, known: known.size, refused };
      const rel = runFactsFile(runId, now), abs = join(repoDir, rel);
      let prev: Fact[] = []; try { if (!lstatSync(abs).isFile()) return { target: "none", written: 0, file: null, known: known.size, refused: [...refused, { text: rel, reason: "not a regular file" }] }; prev = parseFactLines(readFileSync(abs, "utf8")).facts; } catch { /* first write of this run */ }
      let keep = combineFacts([...prev, ...fresh], true);
      while (keep.length && Buffer.byteLength(renderFacts(keep)) > MAX_FACTS_BYTES) { const x = keep.pop()!; refused.push({ text: x.text.slice(0, 80), reason: `the run's fact file would pass ${MAX_FACTS_BYTES} bytes` }); }
      if (!keep.length) return { target: "none", written: 0, file: null, known: known.size, refused };
      mkdirSync(join(repoDir, FACTS_DIR), { recursive: true });
      writeFileSync(abs, renderFacts(keep));
      return { target: "repo", written: keep.length - prev.length, file: rel, known: known.size, refused };
    }
    const p = pendingPath(repoDir, env), have = readPending(repoDir, env), ids = new Set(have.map((f) => f.id)), fresh = cand.filter((f) => !ids.has(f.id));
    if (!fresh.length) return { target: "none", written: 0, file: null, known: have.length, refused };
    const text = renderFacts(fresh), size = existsSync(p) ? lstatSync(p).size : 0;
    if (size + Buffer.byteLength(text) > MAX_PENDING_BYTES) return { target: "none", written: 0, file: null, known: have.length, refused: [...refused, ...fresh.map((f) => ({ text: f.text.slice(0, 80), reason: `pending.facts is full (${MAX_PENDING_BYTES} bytes); run loki knowledge init` }))] };
    writeFileSync(p, text, { flag: "a", mode: 0o600 }); chmodSync(p, 0o600);
    return { target: "pending", written: fresh.length, file: p, known: have.length, refused };
  } catch (e) { return { target: "none", written: 0, file: null, known: 0, refused: [...refused, { text: "", reason: `write failed: ${String((e as Error)?.message ?? e).slice(0, 120)}` }] }; }
}

/** What a run learned, at the commit stage: each full-suite command its final verify ran and passed (kind test), and the quirk and full-suite command
 *  facts of the machine card from earlier runs (repomemory.ts mergedCard). This run's own card facts are written at seal, so they arrive one run late. */
export function learnedFacts(repoDir: string, baseSha: string, runId: string, checks: { name?: unknown; cmd?: unknown; result?: unknown }[], now: Date = new Date()): NewFact[] {
  const stamp = { sha: baseSha.slice(0, 12), run: RUN_RE.test(runId) ? runId : "run", seen: day(now) }, out: NewFact[] = [];
  for (const c of checks) if (c.result === "pass" && /^full suite/.test(String(c.name ?? "")) && typeof c.cmd === "string" && squash(c.cmd)) out.push({ kind: "test", scope: ".", text: squash(c.cmd), ...stamp });
  try {
    for (const f of mergedCard(repoDir).card.facts) {
      const sha = HEX12.test(f.sha.slice(0, 12)) ? f.sha.slice(0, 12) : stamp.sha, prov = { sha, run: RUN_RE.test(f.run) ? f.run : stamp.run, seen: stamp.seen };
      if (f.kind === "quirk") out.push({ kind: "quirk", scope: ".", text: squash(f.text), ...prov });
      else if (f.kind === "command" && /^full suite/.test(f.key)) out.push({ kind: "test", scope: ".", text: squash(f.text), ...prov });
    }
  } catch { /* no card */ }
  return out;
}

/** The machine hook before the commit stage (plan section 9 step 1): runs once, only after a finished implement that kept a non-knowledge change.
 *  Records the result in <runDir>/knowledge-facts.json for the pr stage. Never throws, never prints, never touches a verdict. */
export function knowledgeBeforeCommit(a: { repoDir: string; runDir: string; baseSha: string; runId: string; checks: unknown; changed: string[] }, env: NodeJS.ProcessEnv = process.env): WriteResult | null {
  try {
    if (/^(0|off|false|no)$/i.test((env["LOKI_KNOWLEDGE_FACTS"] ?? "").trim())) return null;
    if (!a.changed.some((f) => !f.startsWith(`${L1_DIR}/`) && !f.startsWith(".loki/"))) return null;
    const learned = learnedFacts(a.repoDir, a.baseSha, a.runId, Array.isArray(a.checks) ? (a.checks as { name?: unknown }[]) : []);
    const r = writeRunFacts(a.repoDir, a.baseSha, a.runId, learned, [], { env });
    try { writeFileSync(join(a.runDir, RUN_RESULT_FILE), JSON.stringify({ ...r, learned: learned.length, pending: r.target === "pending" ? readPending(a.repoDir, env).length : 0 }) + "\n", { mode: 0o600 }); } catch { /* the pr line is optional */ }
    return r;
  } catch { return null; }
}
/** The one pull request body line for a repository that has not adopted committed knowledge (empty otherwise). */
export function knowledgePrLine(runDir: string): string {
  try {
    const r = JSON.parse(readFileSync(join(runDir, RUN_RESULT_FILE), "utf8")) as { pending?: unknown };
    const n = Number(r.pending);
    return Number.isInteger(n) && n > 0 ? `\nLoki learned ${n} fact${n === 1 ? "" : "s"} about this repository; run loki knowledge init (or use Keep this knowledge in the repository in the Hub) to keep them in the repository.\n` : "";
  } catch { return ""; }
}

// ---------- loki knowledge init | resolve ----------

export const L1_README_TEXT = `# Loki repository knowledge

Facts Loki verified about this repository while working on it: how to run the tests, quirks of the setup, what the code provides.
The next run starts from them instead of finding them out again. Anyone can read and edit these files in a pull request.

- facts/<date>-<run id>.facts: one file per Loki run that learned something. A run adds its own new file and never edits another one,
  so two pull requests never touch the same file.
- repo.facts and interfaces.facts: the compacted form, written by \`loki knowledge resolve\`, which folds facts/ into them in one pull request.

Each line is one fact: five fields separated by one TAB: id, kind, scope, text, and where it came from (commit, run id, date).
Lines starting with # are comments. To remove a fact, add a line whose kind is retract and whose text is the id of the fact; Loki
then ignores that fact in every file. Loki reads these files only from the commit a run starts from, never from a pull request's changes.
Loki never writes a secret here: a fact that looks like one is dropped.
`;
/** The files `loki knowledge init` writes in the working tree (relative paths). Never overwrites an existing README. */
export function initFiles(repoDir: string): string[] {
  const p = join(repoDir, L1_README);
  if (existsSync(p)) return [];
  mkdirSync(join(repoDir, L1_DIR), { recursive: true });
  writeFileSync(p, L1_README_TEXT);
  return [L1_README];
}
/** `loki knowledge resolve`: folds every fact file at the base into repo.facts and interfaces.facts (retract lines kept) and deletes the per-run files
 *  it folded, in the working tree. Lossless: the live facts read back from the result equal those read before. */
export function resolveFacts(repoDir: string, baseSha: string): { repo: number; iface: number; removed: string[]; bad: BaseFacts["bad"] } {
  const b = readFactsAtBase(repoDir, baseSha), all = combineFacts(b.all, true);
  const ifaceIds = new Set(all.filter((f) => IFACE_KINDS.includes(f.kind)).map((f) => f.id));
  const iface = all.filter((f) => IFACE_KINDS.includes(f.kind) || (f.kind === "retract" && ifaceIds.has(f.text))), repo = all.filter((f) => !iface.includes(f));
  mkdirSync(join(repoDir, L1_DIR), { recursive: true });
  const put = (rel: string, fs: Fact[]): void => { const abs = join(repoDir, rel); if (fs.length) writeFileSync(abs, renderFacts(fs)); else rmSync(abs, { force: true }); };
  put(REPO_FACTS, repo); put(IFACE_FACTS, iface);
  const removed = b.files.filter((f) => f.startsWith(`${FACTS_DIR}/`));
  for (const f of removed) rmSync(join(repoDir, f), { force: true });
  try { if (existsSync(join(repoDir, FACTS_DIR)) && readdirSync(join(repoDir, FACTS_DIR)).length === 0) rmSync(join(repoDir, FACTS_DIR), { recursive: true, force: true }); } catch { /* left */ }
  return { repo: repo.length, iface: iface.length, removed, bad: b.bad };
}
