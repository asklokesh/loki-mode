// A recurring job is one file, loki/jobs/<name>.json, tracked in the repository. This reads, checks, writes and moves them. People read "job"; the code calls
// it a line.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteText } from "../util/atomic.ts";
import { createExclusive, repoId } from "../util/repo_record.ts";
import { cronProblem } from "./schedule.ts";

export const LINES_DIR = "loki/jobs";

export interface LineSpec {
  version: 1;
  name: string;
  when: { kind: "schedule"; cron: string; zone?: "local" | "utc" } | { kind: "webhook"; senders: string[] } | { kind: "alertmanager"; senders: string[] };
  what: string;
  where: string;
  leave: { actions: string[]; until?: string; limit?: number; limit_usd?: number };
  owner: string;
  stand_in: string;
  tell?: string[];
  moved_from?: string;
  /** why a person keeps this job on although nothing from it has been accepted; while it is written, turning it off is not proposed */
  keep?: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === "string");
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export function parseLine(text: string, fileName: string): { ok: true; line: LineSpec } | { ok: false; why: string } {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why });
  let j: unknown;
  try { j = JSON.parse(text); } catch { return no("the file is not JSON"); } // the parser's own words repeat what is in the file
  if (!isObj(j)) return no("the file is not an object");
  if (j["version"] !== 1) return no("version must be 1");
  const name = j["name"];
  if (typeof name !== "string" || !NAME.test(name)) return no("name must be lower case letters, digits and dashes, starting with a letter or digit, up to 64 characters");
  if (`${name}.json` !== fileName.split("/").pop()) return no(`name "${name}" must equal the file name`);
  const w = j["when"];
  if (!isObj(w)) return no('when is missing; write { "kind": "schedule", "cron": "0 2 * * *" } for every day at 02:00');
  let when: LineSpec["when"];
  if (w["kind"] === "schedule") {
    if (typeof w["cron"] !== "string") return no('when.cron must be text with five fields, such as "0 2 * * *" for every day at 02:00');
    const p = cronProblem(w["cron"]);
    if (p) return no(`when.cron cannot be read: ${p}. An example is "0 2 * * *", every day at 02:00`);
    const z = w["zone"];
    if (z !== undefined && z !== "local" && z !== "utc") return no('when.zone must be "local" or "utc"');
    when = z === undefined ? { kind: "schedule", cron: w["cron"] } : { kind: "schedule", cron: w["cron"], zone: z };
  } else if (w["kind"] === "webhook" || w["kind"] === "alertmanager") {
    const s = w["senders"];
    if (!isStrings(s) || s.length === 0 || s.some((x) => !x.trim())) return no(w["kind"] === "alertmanager" ? 'This job waits for an alert but names no sender. Write when.senders with the name of the secret the alert sender presents, such as ["jobs/alerts.key"]' : 'when.senders must name at least one secret, such as ["jobs/build.key"]');
    when = { kind: w["kind"], senders: s };
  } else return no('when.kind must be "schedule", "webhook" or "alertmanager"');
  const what = j["what"];
  if (typeof what !== "string" || what.length < 1 || what.length > 8000) return no('what must be 1 to 8000 characters: an issue such as "owner/repo#12", or the task in words');
  if (what.trimStart().startsWith("-")) return no("what must not start with a dash");
  const where = j["where"];
  if (typeof where !== "string" || !where.trim()) return no('where must be "." or owner/name');
  const lv = j["leave"];
  if (!isObj(lv) || !isStrings(lv["actions"])) return no('leave.actions must be a list of text, such as { "actions": ["pr.open"] }');
  const leave: LineSpec["leave"] = { actions: lv["actions"] };
  if (lv["until"] !== undefined) { if (typeof lv["until"] !== "string" || untilMs(lv["until"]) === null) return no("leave.until must be a date such as 2027-01-31"); leave.until = lv["until"]; }
  for (const k of ["limit", "limit_usd"] as const) {
    const v = lv[k];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return no(`leave.${k} must be a number`);
    leave[k] = v;
  }
  const moved = j["moved_from"];
  if (moved !== undefined && typeof moved !== "string") return no("moved_from must be text");
  const owner = j["owner"], stand = j["stand_in"];
  if (typeof owner !== "string" || typeof stand !== "string") return no("owner and stand_in must be text");
  if (!moved && (!owner.trim() || !stand.trim())) return no("owner and stand_in must be named (they may be empty only on a job moved from the old schedules)");
  const line: LineSpec = { version: 1, name, when, what, where, leave, owner, stand_in: stand };
  if (j["tell"] !== undefined) { if (!isStrings(j["tell"])) return no("tell must be a list of text"); line.tell = j["tell"]; }
  if (moved) line.moved_from = moved;
  if (j["keep"] !== undefined) { if (typeof j["keep"] !== "string") return no("keep must be text"); line.keep = j["keep"]; }
  return { ok: true, line };
}

/** The moment an "until" ends: a plain date holds through that day (UTC). Null when it is not a date. */
function untilMs(until: string): number | null {
  const t = Date.parse(until);
  return Number.isNaN(t) ? null : /^\d{4}-\d{2}-\d{2}$/.test(until) ? t + 86_400_000 : t;
}
/** Why the leave the team wrote is used up (its date has passed, or its number of starts is reached), in one sentence; null while it holds. Only what the file wrote counts. */
export function leaveEnded(leave: LineSpec["leave"], starts: number, now: Date): string | null {
  const end = leave.until === undefined ? null : untilMs(leave.until);
  if (end !== null && now.getTime() >= end) return `Its leave ended on ${leave.until}, so it starts nothing. Change the date in its file to go on.`;
  if (leave.limit !== undefined && starts >= leave.limit) return `It has used the ${leave.limit} start${leave.limit === 1 ? "" : "s"} its file allows, so it starts nothing. Change the limit in its file to go on.`;
  return null;
}
/** What one start of a job is known to have cost and given. null: not known, which is never read as zero or as no result. */
export interface StartValue { usd: number | null; result: "accepted" | "none" | null }
/** Accepted: a person merged its pull request. None: a person closed it unmerged, or the run ended, failed and opened none. Everything else is not known yet. */
export function startResult(r: { ended: boolean; failed: boolean; pr_url: string | null; pr_state: string | null }): StartValue["result"] {
  if (r.pr_state === "merged") return "accepted";
  if (!r.ended) return null;
  if (r.pr_url !== null) return r.pr_state === "closed" ? "none" : null;
  return r.failed ? "none" : null;
}
/** A job to propose turning off: it has a known cost, and every start is known to have given no accepted result. One accepted or unknown result, or no
 *  measured cost at all, and nothing is proposed. Only a proposal: a person turns a job off. starts holds every start, not the newest few. */
export function proposeOff(line: Pick<LineSpec, "keep">, starts: readonly StartValue[]): { say: string } | null {
  if (line.keep?.trim() || starts.length === 0 || starts.some((s) => s.result !== "none")) return null;
  const priced = starts.flatMap((s) => (s.usd === null ? [] : [s.usd]));
  const usd = priced.reduce((a, b) => a + b, 0), unpriced = starts.length - priced.length;
  if (!(usd > 0)) return null;
  return { say: `${starts.length} start${starts.length === 1 ? "" : "s"}, $${usd.toFixed(2)} measured${unpriced ? ` (${unpriced} more with no measured cost)` : ""}, and nothing from ${starts.length === 1 ? "it" : "them"} was accepted. Turn it off, or write why it stays in "keep" in its file.` };
}
/** True when the file lets the line's work open a pull request that is ready to merge. Without it every pull request it opens is a draft. */
export const mayOpenReady = (leave: LineSpec["leave"]): boolean => leave.actions.includes("pr.open");

const shaOf = (text: string): string => createHash("sha256").update(text).digest("hex");
/** One job file as it is on disk now, or null when it is not there or cannot be read. */
export function readLine(repoDir: string, name: string): { file: string; sha256: string; line: LineSpec } | null {
  if (!NAME.test(name)) return null;
  let text: string;
  try { text = readFileSync(join(repoDir, LINES_DIR, `${name}.json`), "utf8"); } catch { return null; }
  const r = parseLine(text, `${name}.json`);
  return r.ok ? { file: `${LINES_DIR}/${name}.json`, sha256: shaOf(text), line: r.line } : null;
}

export function readLines(repoDir: string): { lines: { file: string; sha256: string; line: LineSpec }[]; bad: { file: string; why: string }[] } {
  const dir = join(repoDir, LINES_DIR);
  const out = { lines: [] as { file: string; sha256: string; line: LineSpec }[], bad: [] as { file: string; why: string }[] };
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort(); } catch { return out; }
  for (const n of names) {
    const file = `${LINES_DIR}/${n}`;
    let text: string;
    try { text = readFileSync(join(dir, n), "utf8"); } catch (e) { out.bad.push({ file, why: `the file could not be read: ${(e as Error).message.slice(0, 120)}` }); continue; }
    const r = parseLine(text, n);
    if (r.ok) out.lines.push({ file, sha256: shaOf(text), line: r.line });
    else out.bad.push({ file, why: r.why });
  }
  return out;
}

export function writeLine(repoDir: string, line: LineSpec): string {
  const dir = join(repoDir, LINES_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${line.name}.json`);
  atomicWriteText(path, `${JSON.stringify(line, null, 2)}\n`);
  return path;
}

/** Makes the job file only when no file has its name: the whole text appears at once or not at all. Null when the name is taken. */
export function writeLineNew(repoDir: string, line: LineSpec): string | null {
  const dir = join(repoDir, LINES_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${line.name}.json`);
  if (!createExclusive(path, `${JSON.stringify(line, null, 2)}\n`)) return null;
  chmodSync(path, 0o666 & ~process.umask()); // a file of the repository, read by whoever reads the others; createExclusive makes private ones
  return path;
}

/** A name as a file name of a job: lower case letters, digits and dashes. */
export const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "job";

const OLD = "schedules.json";
const oldDir = (repoDir: string): string => join(repoDir, ".loki", "triggers");
/** One old schedule: the job it becomes, or why it becomes none. off: the old file had it disabled. */
export interface OldSchedule { name: string; off: boolean; why: string | null; line: LineSpec | null }

/** What an old "run" named, as a job names it. A bare number meant an issue of this repository, so it is written with the repository's name. */
function whatOf(repoDir: string, action: string, args: string[]): { what: string; usd?: number } | { why: string } {
  const words = args.length ? args : [action.slice(4).trim()], what = (words[0] ?? "").trim(); // the old command read the action's own words only when there were no arguments
  let usd: number | undefined;
  if (!what) return { why: "it named nothing to run" };
  for (let i = 1; i < words.length; i++) {
    const m = /^--budget(?:=(.*))?$/.exec(words[i]!), v = m ? Number(m[1] ?? words[++i]) : NaN;
    if (!m || !Number.isFinite(v) || v < 0) return { why: `it was started with ${words.slice(1).join(" ").slice(0, 60)}, which a job file has no place for` };
    usd = v;
  }
  const n = /^#?([1-9][0-9]*)$/.exec(what)?.[1];
  if (!n) return { what, ...(usd === undefined ? {} : { usd }) };
  let key = "";
  try { key = repoId(repoDir).key; } catch { /* said below */ }
  const own = /^github\.com\/([^/]+\/[^/]+)$/.exec(key)?.[1];
  return own ? { what: `${own}#${n}`, ...(usd === undefined ? {} : { usd }) } : { why: `it named issue ${n} by its number only, and this repository has no GitHub address to look it up in` };
}

/** What a person typed as the work of a new job, a bare issue number written with this repository's name. */
export function whatHere(repoDir: string, typed: string): { what: string } | { why: string } { return whatOf(repoDir, "run", [typed]); }
/** Every entry of an old schedules file, read as the job it becomes. Throws when the file holds no list. */
function oldSchedules(repoDir: string, path: string): OldSchedule[] {
  const d = JSON.parse(readFileSync(path, "utf8")) as unknown;
  const entries = Array.isArray(d) ? d : isObj(d) ? d["schedules"] : null;
  if (!Array.isArray(entries)) throw new Error("it holds no list of schedules");
  return (entries as unknown[]).map((e): OldSchedule => {
    const o = isObj(e) ? e : {};
    const name = typeof o["name"] === "string" && o["name"] ? o["name"] : "unnamed", off = o["enabled"] === false;
    const no = (why: string): OldSchedule => ({ name, off, why, line: null });
    const action = typeof o["action"] === "string" ? o["action"] : "";
    if (action === "status" || action === "quality-review") return no("it printed a report and started no work");
    if (!(action === "run" || action.startsWith("run "))) return no(`it ran "${action.slice(0, 40)}", and a recurring job only starts work`);
    const w = whatOf(repoDir, action, isStrings(o["args"]) ? o["args"] : []);
    if ("why" in w) return no(w.why);
    const cron = typeof o["cron_expr"] === "string" ? o["cron_expr"] : "";
    const line: LineSpec = { version: 1, name: slug(name), when: { kind: "schedule", cron, zone: "local" }, what: w.what, where: ".", leave: { actions: [], ...(w.usd === undefined ? {} : { limit_usd: w.usd }) }, owner: "", stand_in: "", moved_from: `${OLD}:${name}` };
    const parsed = parseLine(JSON.stringify(line), `${line.name}.json`);
    return parsed.ok ? { name, off, why: null, line } : no(parsed.why);
  });
}

/** Moves .loki/triggers/schedules.json into job files. Two old names that make the same file name get a number, and no file that is there is overwritten. */
export function moveSchedules(repoDir: string): { moved: string[]; skipped: { name: string; why: string }[] } {
  const res = { moved: [] as string[], skipped: [] as { name: string; why: string }[] };
  const old = join(oldDir(repoDir), OLD);
  if (!existsSync(old)) return res;
  let entries: OldSchedule[];
  try { entries = oldSchedules(repoDir, old); } catch (e) {
    res.skipped.push({ name: OLD, why: e instanceof SyntaxError ? "the old file could not be read: it is not JSON" : `the old file could not be read: ${(e as Error).message.slice(0, 120)}` });
    return res;
  }
  const written = new Set<string>();
  for (const e of entries) {
    if (!e.line) { res.skipped.push({ name: e.name, why: e.why! }); continue; }
    let line = e.line, n = 1;
    // a move that was cut off is taken up again: the file it wrote already is its own
    const taken = (): boolean => existsSync(join(repoDir, LINES_DIR, `${line.name}.json`)) && (written.has(line.name) || readLine(repoDir, line.name)?.line.moved_from !== line.moved_from);
    while (taken()) line = { ...e.line, name: `${e.line.name}-${++n}` };
    if (!existsSync(join(repoDir, LINES_DIR, `${line.name}.json`))) writeLine(repoDir, line);
    written.add(line.name);
    res.moved.push(line.name);
  }
  let target = `${old}.moved`;
  if (existsSync(target)) target = `${old}.moved.${Date.now()}`;
  renameSync(old, target);
  return res;
}

const keptOld = (repoDir: string, is: RegExp): string[] => {
  try { return readdirSync(oldDir(repoDir)).filter((n) => is.test(n)).sort().map((n) => join(oldDir(repoDir), n)); } catch { return []; }
};
const MOVED = /^schedules\.json\.moved(\.\d+)?$/, KEPT = /^schedules\.json\.(moved|read)(\.\d+)*$/;
/** What the move left behind, read from the old file it kept: the schedules that became no job, said until a person has read it, and the names that were disabled. */
export function oldFacts(repoDir: string): { left: { name: string; why: string }[]; disabled: string[] } {
  const all = (is: RegExp): OldSchedule[] => keptOld(repoDir, is).flatMap((p) => { try { return oldSchedules(repoDir, p); } catch { return []; } });
  return { left: all(MOVED).filter((e) => e.why !== null).map((e) => ({ name: e.name, why: e.why! })), disabled: all(KEPT).filter((e) => e.off).map((e) => `${OLD}:${e.name}`) };
}
/** True when old schedules wait here for a Hub to read them. */
export const oldWaits = (repoDir: string): boolean => existsSync(join(oldDir(repoDir), OLD));
/** A person has read what was left out: the kept old files get another name, so nothing is said about them again. */
export function oldRead(repoDir: string): void {
  for (const p of keptOld(repoDir, MOVED)) renameSync(p, `${p.replace(".json.moved", ".json.read")}${existsSync(p.replace(".json.moved", ".json.read")) ? `.${Date.now()}` : ""}`);
}
