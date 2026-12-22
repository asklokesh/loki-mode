// A line is one file, loki/lines/<name>.json, tracked in the repository. This reads, checks, writes and moves them.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteText } from "../util/atomic.ts";
import { cronProblem } from "./schedule.ts";

export const LINES_DIR = "loki/lines";

export interface LineSpec {
  version: 1;
  name: string;
  when: { kind: "schedule"; cron: string; zone?: "local" | "utc" } | { kind: "webhook"; senders: string[] };
  what: string;
  where: string;
  leave: { actions: string[]; until?: string; limit?: number; limit_usd?: number };
  owner: string;
  stand_in: string;
  tell?: string[];
  moved_from?: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === "string");
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export function parseLine(text: string, fileName: string): { ok: true; line: LineSpec } | { ok: false; why: string } {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why });
  let j: unknown;
  try { j = JSON.parse(text); } catch (e) { return no(`the file is not JSON: ${(e as Error).message.slice(0, 120)}`); }
  if (!isObj(j)) return no("the file is not an object");
  if (j["version"] !== 1) return no("version must be 1");
  const name = j["name"];
  if (typeof name !== "string" || !NAME.test(name)) return no("name must be lower case letters, digits and dashes, starting with a letter or digit, up to 64 characters");
  if (`${name}.json` !== fileName.split("/").pop()) return no(`name "${name}" must equal the file name`);
  const w = j["when"];
  if (!isObj(w)) return no("when is missing");
  let when: LineSpec["when"];
  if (w["kind"] === "schedule") {
    if (typeof w["cron"] !== "string") return no("when.cron must be text with five fields");
    const p = cronProblem(w["cron"]);
    if (p) return no(`when.cron cannot be read: ${p}`);
    const z = w["zone"];
    if (z !== undefined && z !== "local" && z !== "utc") return no('when.zone must be "local" or "utc"');
    when = z === undefined ? { kind: "schedule", cron: w["cron"] } : { kind: "schedule", cron: w["cron"], zone: z };
  } else if (w["kind"] === "webhook") {
    const s = w["senders"];
    if (!isStrings(s) || s.length === 0 || s.some((x) => !x.trim())) return no("when.senders must name at least one secret");
    when = { kind: "webhook", senders: s };
  } else return no('when.kind must be "schedule" or "webhook"');
  const what = j["what"];
  if (typeof what !== "string" || what.length < 1 || what.length > 8000) return no("what must be 1 to 8000 characters");
  if (what.trimStart().startsWith("-")) return no("what must not start with a dash");
  const where = j["where"];
  if (typeof where !== "string" || !where.trim()) return no('where must be "." or owner/name');
  const lv = j["leave"];
  if (!isObj(lv) || !isStrings(lv["actions"])) return no("leave.actions must be a list of text");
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
  if (!moved && (!owner.trim() || !stand.trim())) return no("owner and stand_in must be named (they may be empty only on a line moved from the old schedules)");
  const line: LineSpec = { version: 1, name, when, what, where, leave, owner, stand_in: stand };
  if (j["tell"] !== undefined) { if (!isStrings(j["tell"])) return no("tell must be a list of text"); line.tell = j["tell"]; }
  if (moved) line.moved_from = moved;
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
/** True when the file lets the line's work open a pull request that is ready to merge. Without it every pull request it opens is a draft. */
export const mayOpenReady = (leave: LineSpec["leave"]): boolean => leave.actions.includes("pr.open");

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
    if (r.ok) out.lines.push({ file, sha256: createHash("sha256").update(text).digest("hex"), line: r.line });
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

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "") || "line";

/** Moves .loki/triggers/schedules.json into line files. `off` names the moved lines whose old entry was disabled. */
export function moveSchedules(repoDir: string): { moved: string[]; skipped: { name: string; why: string }[]; off: string[] } {
  const res = { moved: [] as string[], skipped: [] as { name: string; why: string }[], off: [] as string[] };
  const old = join(repoDir, ".loki", "triggers", "schedules.json");
  if (!existsSync(old)) return res;
  let entries: unknown;
  try {
    const d = JSON.parse(readFileSync(old, "utf8")) as unknown;
    entries = Array.isArray(d) ? d : isObj(d) ? d["schedules"] : null;
    if (!Array.isArray(entries)) throw new Error("it holds no list of schedules");
  } catch (e) {
    res.skipped.push({ name: "schedules.json", why: `the old file could not be read: ${(e as Error).message.slice(0, 120)}` });
    return res;
  }
  for (const e of entries as unknown[]) {
    const o = isObj(e) ? e : {};
    const name = typeof o["name"] === "string" && o["name"] ? o["name"] : "unnamed";
    const action = typeof o["action"] === "string" ? o["action"] : "";
    const args = isStrings(o["args"]) ? o["args"] : [];
    if (action === "status" || action === "quality-review") { res.skipped.push({ name, why: "it printed a report and started no work" }); continue; }
    if (!(action === "run" || action.startsWith("run "))) { res.skipped.push({ name, why: `its action "${action.slice(0, 40)}" is not a run, and a line only starts work` }); continue; }
    const what = args[0] ?? action.slice(4).trim();
    if (!what) { res.skipped.push({ name, why: "it named nothing to run" }); continue; }
    const cron = typeof o["cron_expr"] === "string" ? o["cron_expr"] : "";
    const line: LineSpec = { version: 1, name: slug(name), when: { kind: "schedule", cron, zone: "local" }, what, where: ".", leave: { actions: [] }, owner: "", stand_in: "", moved_from: `schedules.json:${name}` };
    const parsed = parseLine(JSON.stringify(line), `${line.name}.json`);
    if (!parsed.ok) { res.skipped.push({ name, why: parsed.why }); continue; }
    if (existsSync(join(repoDir, LINES_DIR, `${line.name}.json`))) { res.skipped.push({ name, why: `a line file named ${line.name} already exists and is not overwritten` }); continue; }
    writeLine(repoDir, line);
    res.moved.push(line.name);
    if (o["enabled"] === false) res.off.push(line.name);
  }
  let target = `${old}.moved`;
  if (existsSync(target)) target = `${old}.moved.${Date.now()}`;
  renameSync(old, target);
  return res;
}
