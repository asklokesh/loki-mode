// loki improve mark, agreement and export: a person marks a blame or a reviewer finding right or wrong, Loki reports how often it was right,
// and an explicit, redacted, deduplicated training file. New file: no module owns marks or a training export. The Mark line shape is in CORE's
// improve.ts. Local only: no network call, no session or provider import. A mark never changes a label, a blame or a rule: its one effect is that
// a blame marked wrong leaves that run out of the loop's counts (improve.ts wrongBlameRuns).
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { latestRunId, listRunIds, runsRoot } from "../commands/run_status.ts";
import { plainLine } from "../engine10/output.ts";
import { resolveModelAlias } from "../engine10/sizing.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { maskOutbound, redactDeep, UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { BLAME_RULES_V, blameKey, LAYER_PLAIN, type BlameLayer, type Confidence } from "./blame.ts";
import { improveDir, improveMinLabels, improveWindow, marksPath, readRunDir, recordOf, type ImproveRecord, type LaneMain, type Mark, type RunInput } from "./improve.ts";

export interface Agreement { n: number; right: number; wrong: number; out_of_date: number; rate: number | null; enough: boolean }
export interface AgreementReport { schema: "loki.improve.agreement/1"; min: number; blame: { all: Agreement; by_layer: Partial<Record<BlameLayer, Agreement>>; by_confidence: Partial<Record<Confidence, Agreement>>; most_wrong: { cause: string; wrong: number; n: number }[] }; findings: Agreement }   // most_wrong: at most 5 causes, by wrong marks

/** What one lane call printed and returned. The `run*` wrappers write it; tests read it. */
export interface LaneOut { code: number; stdout: string; stderr: string }
const done = (code: number, stdout = "", stderr = ""): LaneOut => ({ code, stdout, stderr });
const emit = (o: LaneOut): number => { if (o.stdout) process.stdout.write(o.stdout); if (o.stderr) process.stderr.write(o.stderr); return o.code; };

type Data = Record<string, unknown>;
const isObj = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
/** One printable line with no braces, secrets redacted (the same shape commands/improve.ts prints). */
const say = (v: unknown, max = 200): string => plainLine(v, max).replace(/[{}]/g, (c) => (c === "{" ? "(" : ")"));
/** A run id that names one folder under the runs folder and nothing else (the same pattern commands/improve.ts accepts). */
const RUN_ARG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Redaction of anything that leaves this module in a file: the existing redactor (util/redact.ts redactDeep and maskOutbound), plus the user home
// path. util/redact.ts has no home-path rule; the two patterns are the ones autonomy/lib/proof_redact.py (_UNIX_HOME, _WIN_HOME) applies, anywhere
// in a string (a flag such as -I/Users/name/include is collapsed too: for an export file, collapsing too much is the safe error).
const UNIX_HOME = /\/(?:Users|home)\/[^/\s"']+/g, WIN_HOME = /[Cc]:\\Users\\[^\\\s"']+/g;
const collapseHome = (s: string): string => {
  const h = homedir();
  const own = h && h !== "/" && h.length > 1 ? s.split(h).join("~") : s;
  return own.replace(UNIX_HOME, "~").replace(WIN_HOME, "~");
};
/** One string as it may be written to a file: secrets and cut tokens masked, home paths collapsed, to a fixpoint (maskOutbound(x) === x after). */
export const cleanText = (s: string): string => {
  let cur = s;
  for (let i = 0; i < 8; i++) { const next = maskOutbound(collapseHome(cur)); if (next === cur) return cur; cur = next; }
  return cur;
};
/** Every string and key of a value, through redactDeep, then cleanText. */
export const cleanDeep = (x: unknown): unknown => {
  const walk = (v: unknown): unknown => typeof v === "string" ? cleanText(v)
    : Array.isArray(v) ? v.map(walk)
    : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, w]) => [cleanText(k), walk(w)]))
    : v;
  return walk(redactDeep(x));
};

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Marks

/** The run folder of a run id, or null when the id is not a plain folder name or the folder is missing. */
function runDirOf(root: string, id: string): string | null {
  if (!RUN_ARG.test(id)) return null;
  try { return statSync(join(root, id)).isDirectory() ? join(root, id) : null; } catch { return null; }
}
/** Every well-formed line of labels.jsonl, oldest first. A torn or malformed line is skipped; a missing file is []. Never throws. */
export function readMarks(repoDir: string): Mark[] {
  let raw = "";
  try { raw = readFileSync(marksPath(repoDir), "utf8"); } catch { return []; }
  const out: Mark[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as unknown;
      if (!isObj(m) || typeof m["run_id"] !== "string" || typeof m["key"] !== "string" || (m["target"] !== "blame" && m["target"] !== "finding") || (m["mark"] !== "right" && m["mark"] !== "wrong") || typeof m["rules_v"] !== "number") continue;
      out.push(m as unknown as Mark);
    } catch { /* a torn line */ }
  }
  return out;
}
/** The newest mark per run (blame) and per run and key (finding): the file is append only, so a later line is newer. */
function newestMarks(marks: readonly Mark[]): { blame: Map<string, Mark>; finding: Map<string, Mark> } {
  const blame = new Map<string, Mark>(), finding = new Map<string, Mark>();
  for (const m of marks) (m.target === "blame" ? blame.set(m.run_id, m) : finding.set(`${m.run_id}\0${m.key}`, m));
  return { blame, finding };
}

export interface MarkDeps { now?: () => string; env?: NodeJS.ProcessEnv }
/** `loki improve mark <run|latest> <blame|N> right|wrong [--note <text>]` in `repoDir`. Appends one line to labels.jsonl; writes nothing on any error. */
export function markIn(repoDir: string, argv: readonly string[], deps: MarkDeps = {}): LaneOut {
  const env = deps.env ?? process.env, usage = "Usage: loki improve mark <run|latest> <blame|finding number> right|wrong [--note <text>]\n";
  const pos: string[] = [];
  let note: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--note") { const v = argv[i + 1]; if (v === undefined) return done(2, "", `loki improve mark: --note needs a text.\n${usage}`); note = v; i++; }
    else if (a.startsWith("-")) return done(2, "", `loki improve mark: unknown flag ${say(a, 40)}.\n${usage}`);
    else pos.push(a);
  }
  if (pos.length !== 3) return done(2, "", `loki improve mark: name a run, what to mark and right or wrong.\n${usage}`);
  let [run, item, verdict] = pos as [string, string, string];
  if (verdict !== "right" && verdict !== "wrong") return done(2, "", `loki improve mark: the last word must be right or wrong, not ${say(verdict, 40)}.\n${usage}`);
  const root = runsRoot(env, repoDir);
  if (run === "latest" || run === "last") { const id = latestRunId(root); if (!id) return done(2, "", "loki improve mark: there are no runs in this repository yet.\n"); run = id; }
  const dir = runDirOf(root, run);
  if (!dir) return done(2, "", `loki improve mark: no run named ${say(run, 80)} in this repository.\n`);
  let rec: ImproveRecord;
  try { rec = recordOf(readRunDir(root, run)); } catch { return done(2, "", `loki improve mark: the records of run ${say(run, 80)} could not be read, so there is nothing to mark.\n`); }
  let target: Mark["target"], key: string, layer: BlameLayer | null, what: string;
  if (item === "blame") {
    if (!rec.blame) return done(2, "", `loki improve mark: run ${say(run, 80)} has no blame to mark (${rec.status === "ok" ? "nothing held it below VERIFIED" : "it is not blamed: it was skipped"}).\n`);
    target = "blame"; key = blameKey(rec.blame); layer = rec.blame.primary.layer; what = "the blame";
  } else if (/^[1-9][0-9]{0,3}$/.test(item)) {
    const f = rec.findings[Number(item) - 1];
    if (!f) return done(2, "", `loki improve mark: run ${say(run, 80)} has ${rec.findings.length === 0 ? "no reviewer findings" : `only ${rec.findings.length} reviewer finding${rec.findings.length === 1 ? "" : "s"}`}; see loki improve why ${say(run, 80)}.\n`);
    target = "finding"; key = f.key; layer = null; what = `reviewer finding ${item}`;
  } else return done(2, "", `loki improve mark: mark the blame or a reviewer finding by its number, not ${say(item, 40)}.\n${usage}`);
  const cleanNote = note === null ? null : cleanText(note.replace(UNSAFE_TERMINAL_CHARS_RE, " ").trim()).slice(0, 500) || null;
  const m: Mark = { v: 1, at: (deps.now ?? (() => new Date().toISOString()))(), run_id: run, target, key, mark: verdict, rules_v: BLAME_RULES_V, layer, note: cleanNote };
  try {
    mkdirSync(improveDir(repoDir), { recursive: true, mode: 0o700 });
    appendFileSync(marksPath(repoDir), JSON.stringify(m) + "\n", { mode: 0o600 });
  } catch (e) { return done(2, "", `loki improve mark: could not save the mark (${say((e as NodeJS.ErrnoException).code ?? "error", 40)}).\n`); }
  const effect = target === "blame" && verdict === "wrong" ? " This run is now left out of the loop's counts." : "";
  return done(0, `Marked ${what} of run ${say(run, 80)} as ${verdict}.${effect} Marks only feed loki improve agreement; they never change a label or a check.\n`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Agreement

const emptyTally = () => ({ right: 0, wrong: 0, out_of_date: 0 });
const finish = (t: { right: number; wrong: number; out_of_date: number }, min: number): Agreement => {
  const n = t.right + t.wrong, enough = n >= min;
  return { n, right: t.right, wrong: t.wrong, out_of_date: t.out_of_date, rate: enough && n > 0 ? t.right / n : null, enough };
};
export interface AgreementDeps { env?: NodeJS.ProcessEnv; min?: number }
/** How often the blame and the reviewer findings were marked right. A mark counts only while it is about what the run reads as now: the newest
 *  blame mark of a run with the same rules version and key, the newest finding mark whose finding the run still has. Anything else is out of date
 *  and left out of every rate. Each marked run is read from its own folder, so a mark older than the read window still counts. Never throws. */
export function agreementOf(repoDir: string, deps: AgreementDeps = {}): AgreementReport {
  const env = deps.env ?? process.env, min = deps.min ?? improveMinLabels(env), root = runsRoot(env, repoDir);
  const { blame, finding } = newestMarks(readMarks(repoDir));
  const recs = new Map<string, ImproveRecord | null>();
  const recOf = (id: string): ImproveRecord | null => {
    if (!recs.has(id)) { let r: ImproveRecord | null = null; try { r = runDirOf(root, id) ? recordOf(readRunDir(root, id)) : null; } catch { r = null; } recs.set(id, r); }
    return recs.get(id)!;
  };
  const all = emptyTally(), byLayer = new Map<BlameLayer, ReturnType<typeof emptyTally>>(), byConf = new Map<Confidence, ReturnType<typeof emptyTally>>(), byCause = new Map<string, { wrong: number; n: number }>();
  const bump = <K>(m: Map<K, ReturnType<typeof emptyTally>>, k: K, mark: Mark["mark"]) => { const t = m.get(k) ?? emptyTally(); t[mark] += 1; m.set(k, t); };
  for (const m of blame.values()) {
    const b = recOf(m.run_id)?.blame ?? null;
    if (!b || m.rules_v !== BLAME_RULES_V || m.key !== blameKey(b)) { all.out_of_date += 1; continue; }
    all[m.mark] += 1;
    bump(byLayer, b.primary.layer, m.mark);
    if (b.primary.confidence) bump(byConf, b.primary.confidence, m.mark);
    const c = byCause.get(b.primary.cause) ?? { wrong: 0, n: 0 }; c.n += 1; if (m.mark === "wrong") c.wrong += 1; byCause.set(b.primary.cause, c);
  }
  const fin = emptyTally();
  for (const m of finding.values()) {
    const r = recOf(m.run_id);
    if (!r || !r.findings.some((f) => f.key === m.key)) { fin.out_of_date += 1; continue; }
    fin[m.mark] += 1;
  }
  const most_wrong = [...byCause].filter(([, c]) => c.wrong > 0).sort((a, b) => b[1].wrong - a[1].wrong || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 5).map(([cause, c]) => ({ cause, wrong: c.wrong, n: c.n }));
  return {
    schema: "loki.improve.agreement/1", min,
    blame: { all: finish(all, min), by_layer: Object.fromEntries([...byLayer].map(([k, t]) => [k, finish(t, min)])), by_confidence: Object.fromEntries([...byConf].map(([k, t]) => [k, finish(t, min)])), most_wrong },
    findings: finish(fin, min),
  };
}
const CONF_PLAIN: Readonly<Record<Confidence, string>> = { recorded: "read from a record that names the owner", mapped: "from Loki's fixed table of hold kinds", wording: "matched on wording" };
/** One agreement in words: a percentage only at or above the minimum. */
export const agreementPhrase = (a: Agreement, min: number): string =>
  a.n === 0 ? "no marks yet" : !a.enough || a.rate === null ? `not enough labels (${a.n} of ${min})` : `right ${a.right} of ${a.n} (${Math.round(a.rate * 100)}%)`;
export function renderAgreement(r: AgreementReport): string {
  const L: string[] = [], min = r.min, b = r.blame;
  L.push("How often Loki was marked right in this repository.", "");
  L.push(`Who was responsible (the blame): ${agreementPhrase(b.all, min)}.`);
  for (const [layer, a] of Object.entries(b.by_layer) as [BlameLayer, Agreement][]) L.push(`  when Loki named ${LAYER_PLAIN[layer]}: ${agreementPhrase(a, min)}`);
  for (const [conf, a] of Object.entries(b.by_confidence) as [Confidence, Agreement][]) L.push(`  when the blame was ${CONF_PLAIN[conf]}: ${agreementPhrase(a, min)}`);
  if (b.most_wrong.length) { L.push("", "Marked wrong most often:"); for (const w of b.most_wrong) L.push(`  ${say(w.cause.replace(/_/g, " "), 120)}: wrong ${w.wrong} of ${w.n}`); }   // a stop code (dirty_tracked_tree) reads as words; --json keeps the key
  L.push("", `Reviewer findings: ${agreementPhrase(r.findings, min)}.`);
  const old = b.all.out_of_date + r.findings.out_of_date;
  if (old) L.push("", `${old} mark${old === 1 ? " is" : "s are"} about a blame or finding that has changed since, or a run that is gone, and ${old === 1 ? "is" : "are"} left out.`);
  if (b.all.n + r.findings.n + old === 0) L.push("", "Mark a run with: loki improve mark <run> blame right|wrong");
  else if (!b.all.enough || !r.findings.enough) L.push("", `A percentage is shown once there are ${min} marks (LOKI_IMPROVE_MIN_LABELS).`);
  return L.join("\n") + "\n";
}
export function agreementIn(repoDir: string, argv: readonly string[], deps: AgreementDeps = {}): LaneOut {
  let json = false;
  for (const a of argv) { if (a === "--json") json = true; else return done(2, "", `loki improve agreement: unknown argument ${say(a, 40)}. Usage: loki improve agreement [--json]\n`); }
  const r = agreementOf(repoDir, deps);
  return done(0, json ? JSON.stringify(r, null, 2) + "\n" : renderAgreement(r));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Export allow file: ~/.loki/improve/<repo key>/export-allow.json. The repo key is shared by every checkout of one origin, so the file names each
// allowed checkout by its real path: an allow in one checkout never allows another copy of the same repository (an evaluation copy, for one).

export const exportAllowPath = (repoDir: string): string => join(improveDir(repoDir), "export-allow.json");
const realOf = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
/** The time export was allowed for this checkout, or null. A missing, corrupt or foreign file is null (fail closed). */
export function allowedSince(repoDir: string): string | null {
  try {
    const j = JSON.parse(readFileSync(exportAllowPath(repoDir), "utf8")) as unknown, c = isObj(j) && isObj(j["checkouts"]) ? (j["checkouts"] as Data) : null;
    const since = c ? str(c[realOf(repoDir)]) : null;
    return since && Number.isFinite(Date.parse(since)) ? since : null;
  } catch { return null; }
}
function readAllow(repoDir: string): Data {
  try { const j = JSON.parse(readFileSync(exportAllowPath(repoDir), "utf8")) as unknown; return isObj(j) && isObj(j["checkouts"]) ? (j["checkouts"] as Data) : {}; } catch { return {}; }
}
const KNOWN_LIMIT = "Runs made in this checkout from now on can be exported. If you run evaluations or benchmarks here, start them with LOKI_RUN_KIND=bench, or their runs can be exported too.";

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Training export

export type ExcludeReason = "temporary_directory" | "no_event_log" | "running" | "cancelled" | "refused" | "discarded" | "unreadable"
  | "no_allow" | "before_allow" | "no_stamp" | "eval_or_test" | "no_receipt" | "unsigned" | "not_verified"
  | "no_loki_version" | "no_base_commit" | "no_model" | "model_label" | "model_alias" | "unmetered";
export const EXCLUDE_PLAIN: Readonly<Record<ExcludeReason, string>> = {
  temporary_directory: "the repository is in a temporary directory",
  no_event_log: "the run has no event log", running: "the run is still running", cancelled: "the run was cancelled", refused: "Loki refused to start the run",
  discarded: "the run was discarded", unreadable: "the run's records could not be read",
  no_allow: "export is not allowed for this checkout (loki improve export allow)", before_allow: "the run started before export was allowed, or its start time is not recorded",
  no_stamp: "the run was made before Loki marked user runs", eval_or_test: "the run was marked as an evaluation, benchmark or test run",
  no_receipt: "the run has no receipt", unsigned: "the receipt is not signed", not_verified: "the receipt does not verify with a key on this machine (changed, or signed elsewhere)",
  no_loki_version: "the receipt does not say which Loki version ran", no_base_commit: "the receipt has no base commit", no_model: "the receipt does not say which model ran",
  model_label: "the receipt names the model with a label, not a model id", model_alias: "the receipt names the model with a short alias, not the model id that ran",
  unmetered: "no cost was metered (a stub or test provider)",
};
/** The directories a run in which is never exported: the temp roots, resolved. */
export function isTempPath(p: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const roots = new Set<string>();
  for (const r of [tmpdir(), env["TMPDIR"] ?? "", "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]) if (r) { roots.add(resolve(r)); roots.add(realOf(r)); }
  const real = realOf(p), abs = resolve(p);
  return [...roots].some((r) => r !== "/" && [real, abs].some((x) => x === r || x.startsWith(r.endsWith(sep) ? r : r + sep)));
}
type VerifyFn = (receiptPath: string) => Promise<{ verdict: string }>;
export interface ExportDeps { env?: NodeJS.ProcessEnv; isTemp?: (p: string) => boolean; verify?: VerifyFn; window?: number }
export interface TrainingRow {
  schema: "loki.improve.training/1"; loki_version: string; model: string; provider: string | null; base_commit: string; run_id: string; receipt_sha256: string | null;
  task_source: string | null; task_sha256: string | null; task: string | null; verdict: string | null;
  blame: { layer: BlameLayer; cause: string; rule: string; confidence: Confidence | null; step: string; plain: string }[] | null;
  hold_kinds: string[]; checks: { pass: number; fail: number; not_run: number }; fix_rounds: number; sessions: number; cost_usd: number | null; wall_s: number | null;
  marks: { blame: "right" | "wrong" | null; findings: { right: number; wrong: number } };
}
export interface ExportPlan { read: number; rows: TrainingRow[]; duplicates: number; excluded: Partial<Record<ExcludeReason, number>>; why: { run_id: string; reason: ExcludeReason }[] }   // why: each excluded run and its reason, newest first

/** A model value that says which model ran: no label (a space or a parenthesis) and not an alias resolveModelAlias rewrites. */
function modelProblem(m: string | null): ExcludeReason | null {
  if (!m) return "no_model";
  if (/[\s()]/.test(m)) return "model_label";
  try { if (resolveModelAlias(m) !== m) return "model_alias"; } catch { return "model_alias"; }
  return null;
}
/** Why one run may not be exported, or null when every rule of the plan (2.7) holds. Rules 2 to 8; rule 1 (the flags) is the caller's. */
async function excludeReason(input: RunInput, rec: ImproveRecord, runDir: string, since: string | null, verify: VerifyFn): Promise<ExcludeReason | null> {
  if (rec.status === "skipped") return rec.skip ?? "unreadable";
  if (since === null) return "no_allow";
  const started = input.events.find((e) => e.type === "run.started"), t = started ? Date.parse(started.ts) : NaN;
  if (!Number.isFinite(t) || !(t > Date.parse(since))) return "before_allow";
  const kind = started!.data["run_kind"];
  if (kind === undefined || kind === null || kind === "") return "no_stamp";
  if (kind !== "user") return "eval_or_test";
  const rp = join(runDir, "receipt.json");
  if (!existsSync(rp)) return "no_receipt";
  if (input.receipt === null) return "unreadable";
  let v: string;
  try { v = (await verify(rp)).verdict; } catch { return "not_verified"; }
  if (v === "UNSIGNED") return "unsigned";
  if (v !== "VERIFIED") return "not_verified";
  const rc = input.receipt;
  if (!str(rc["loki_version"])) return "no_loki_version";
  if (!str(rc["base_sha"])) return "no_base_commit";
  const mp = modelProblem(str(rc["model"]));
  if (mp) return mp;
  const costs = input.events.filter((e) => e.type === "cost");
  if (!costs.some((e) => e.data["source"] !== "cli-invoker-unmetered")) return "unmetered";
  return null;
}
const checkCounts = (rc: Data): TrainingRow["checks"] => {
  const out = { pass: 0, fail: 0, not_run: 0 };
  for (const c of Array.isArray(rc["checks"]) ? (rc["checks"] as unknown[]) : []) { const r = isObj(c) ? c["result"] : null; if (r === "pass" || r === "fail" || r === "not_run") out[r] += 1; }
  return out;
};
const taskText = (events: readonly EventEnvelope[]): string | null => str(events.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data["task"]);

/** The rows `loki improve export --training` would write, before redaction, and the count of each exclusion. Reads the newest runs of the window. */
export async function planExport(repoDir: string, deps: ExportDeps = {}): Promise<ExportPlan> {
  const env = deps.env ?? process.env, root = runsRoot(env, repoDir), window = deps.window ?? improveWindow(env);
  const verify: VerifyFn = deps.verify ?? (async (p) => (await import("../engine10/verify_cmd.ts")).verifyReceipt(p));
  const temp = (deps.isTemp ?? ((p: string) => isTempPath(p, env)))(repoDir);
  const since = allowedSince(repoDir);
  const { blame: blameMarks, finding: findingMarks } = newestMarks(readMarks(repoDir));
  const excluded: Partial<Record<ExcludeReason, number>> = {}, why: ExportPlan["why"] = [], rows: TrainingRow[] = [], seen = new Set<string>();
  let ids: string[] = [], duplicates = 0;
  try { ids = listRunIds(root).slice(-window).reverse(); } catch { ids = []; }
  let current = "";
  const exclude = (r: ExcludeReason) => { excluded[r] = (excluded[r] ?? 0) + 1; why.push({ run_id: current, reason: r }); };
  for (const id of ids) {
    current = id;
    if (temp) { exclude("temporary_directory"); continue; }
    let input: RunInput, rec: ImproveRecord;
    try { input = readRunDir(root, id); rec = recordOf(input); } catch { exclude("unreadable"); continue; }
    let reason: ExcludeReason | null;
    try { reason = await excludeReason(input, rec, join(root, id), since, verify); } catch { reason = "unreadable"; }
    if (reason) { exclude(reason); continue; }
    const rc = input.receipt!, b = rec.blame, bm = blameMarks.get(id);
    const curBlame = bm && b && bm.rules_v === BLAME_RULES_V && bm.key === blameKey(b) ? bm.mark : null;
    const fm = { right: 0, wrong: 0 };
    for (const f of rec.findings) { const m = findingMarks.get(`${id}\0${f.key}`); if (m) fm[m.mark] += 1; }
    const row: TrainingRow = {
      schema: "loki.improve.training/1", loki_version: str(rc["loki_version"])!, model: str(rc["model"])!, provider: str(rc["provider"]) ?? rec.provider, base_commit: str(rc["base_sha"])!,
      run_id: id, receipt_sha256: rec.receipt_sha256, task_source: rec.task_source, task_sha256: rec.task_sha256, task: taskText(input.events), verdict: rec.verdict,
      blame: b ? b.steps.map((s) => ({ layer: s.layer, cause: s.cause, rule: s.rule, confidence: s.confidence, step: s.step, plain: s.plain })) : null,
      hold_kinds: rec.hold_kinds, checks: checkCounts(rc), fix_rounds: rec.fix_rounds, sessions: rec.sessions, cost_usd: rec.cost_usd, wall_s: rec.wall_s,
      marks: { blame: curBlame, findings: fm },
    };
    // Dedupe on what the row teaches: the same task, base, model, Loki version, verdict and primary cause is one row (the newest; runs are read newest first).
    // A run with no task hash never merges with another.
    if (row.task_sha256) {
      const key = JSON.stringify([row.task_sha256, row.base_commit, row.model, row.loki_version, row.verdict, b?.primary.cause ?? null]);
      if (seen.has(key)) { duplicates += 1; continue; }
      seen.add(key);
    }
    rows.push(row);
  }
  return { read: ids.length, rows, duplicates, excluded, why };
}

/** `loki improve export allow|deny` and `loki improve export --training --out <file> [--json]` in `repoDir`. */
export async function exportIn(repoDir: string, argv: readonly string[], deps: ExportDeps & { now?: () => string; cwd?: string } = {}): Promise<LaneOut> {
  const usage = "Usage: loki improve export allow|deny, or: loki improve export --training --out <file> [--json]\n";
  if (argv[0] === "allow" || argv[0] === "deny") {
    if (argv.length > 1) return done(2, "", `loki improve export ${argv[0]}: takes no other argument.\n${usage}`);
    const checkouts = readAllow(repoDir), me = realOf(repoDir), path = exportAllowPath(repoDir);
    if (argv[0] === "allow") {
      const had = str(checkouts[me]);
      if (had) return done(0, `Export is already allowed for this checkout, for runs started after ${say(had, 40)}.\n${KNOWN_LIMIT}\n`);
      const since = (deps.now ?? (() => new Date().toISOString()))();
      try { mkdirSync(improveDir(repoDir), { recursive: true, mode: 0o700 }); atomicWriteJson(path, { v: 1, checkouts: { ...checkouts, [me]: since } }); chmodSync(path, 0o600); }
      catch (e) { return done(2, "", `loki improve export allow: could not save the setting (${say((e as NodeJS.ErrnoException).code ?? "error", 40)}).\n`); }
      return done(0, `Export allowed for this checkout, for runs started after ${say(since, 40)}. Nothing is written until you run loki improve export --training --out <file>.\n${KNOWN_LIMIT}\n`);
    }
    if (!(me in checkouts)) return done(0, "Export was not allowed for this checkout. Nothing changed.\n");
    const { [me]: _gone, ...rest } = checkouts;
    try { if (Object.keys(rest).length === 0) rmSync(path, { force: true }); else { atomicWriteJson(path, { v: 1, checkouts: rest }); chmodSync(path, 0o600); } }
    catch (e) { return done(2, "", `loki improve export deny: could not save the setting (${say((e as NodeJS.ErrnoException).code ?? "error", 40)}).\n`); }
    return done(0, "Export stopped for this checkout. No run of it is exported until you allow it again.\n");
  }
  let training = false, json = false, out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--training") training = true;
    else if (a === "--json") json = true;
    else if (a === "--out") { const v = argv[i + 1]; if (v === undefined || v.startsWith("-")) return done(2, "", `loki improve export: --out needs a file name.\n${usage}`); out = v; i++; }
    else return done(2, "", `loki improve export: unknown argument ${say(a, 40)}.\n${usage}`);
  }
  // Rule 1: only the flags start an export. No environment variable or setting stands in for them.
  if (!training) return done(2, "", `loki improve export: nothing is exported without --training.\n${usage}`);
  if (out === null) return done(2, "", `loki improve export: name the file to write with --out <file>.\n${usage}`);
  const outPath = resolve(deps.cwd ?? repoDir, out);
  if (existsSync(outPath)) return done(2, "", `loki improve export: ${say(out, 120)} already exists. Loki never overwrites a file; name a new one.\n`);
  const plan = await planExport(repoDir, deps);
  const rows = plan.rows.map((r) => cleanDeep(r) as TrainingRow);
  let written = false;
  if (rows.length) {
    let fd: number;
    try { fd = openSync(outPath, "wx", 0o600); } catch (e) { return done(2, "", `loki improve export: could not create ${say(out, 120)} (${say((e as NodeJS.ErrnoException).code ?? "error", 40)}).\n`); }
    try { writeSync(fd, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); } finally { closeSync(fd); }
    try { chmodSync(outPath, 0o600); } catch { /* created 0600 already; umask only removes bits */ }
    written = true;
  }
  const excludedTotal = Object.values(plan.excluded).reduce((a, n) => a + (n ?? 0), 0);
  if (json) return done(0, JSON.stringify({ schema: "loki.improve.export/1", out: outPath, written, rows: rows.length, read: plan.read, duplicates: plan.duplicates, excluded: plan.excluded }, null, 2) + "\n");
  const L: string[] = [];
  L.push(written ? `Wrote ${rows.length} training row${rows.length === 1 ? "" : "s"} to ${say(out, 160)} (read the ${plan.read} newest run${plan.read === 1 ? "" : "s"}).` : `No run could be exported, so no file was written (read the ${plan.read} newest run${plan.read === 1 ? "" : "s"}).`);
  if (excludedTotal) {
    L.push(`Left out ${excludedTotal} run${excludedTotal === 1 ? "" : "s"}:`);
    for (const [r, n] of Object.entries(plan.excluded).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0) || (a[0] < b[0] ? -1 : 1))) L.push(`  ${n}: ${EXCLUDE_PLAIN[r as ExcludeReason]}`);
  }
  if (plan.duplicates) L.push(`${plan.duplicates} duplicate${plan.duplicates === 1 ? "" : "s"} dropped (the same task, base, model, Loki version, verdict and cause).`);
  L.push("Only runs started after an allow, marked as user runs, with a receipt this machine verifies, are exported. Set LOKI_RUN_KIND=bench for evaluation runs.");
  L.push(written ? "The file holds task text. Do not commit it." : "Nothing was written.");
  return done(0, L.join("\n") + "\n");
}

/** `loki improve mark <run> <item> right|wrong [--note <text>]`. */
export const runMark: LaneMain = async (argv) => emit(markIn(process.cwd(), argv));
/** `loki improve agreement [--json]`. */
export const runAgreement: LaneMain = async (argv) => emit(agreementIn(process.cwd(), argv));
/** `loki improve export allow|deny` and `loki improve export --training --out <file>`. */
export const runExport: LaneMain = async (argv) => emit(await exportIn(process.cwd(), argv));
