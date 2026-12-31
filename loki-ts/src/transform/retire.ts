// transform/retire.ts: `loki modernize retire`: the record of retiring a system. A plan of the users to move and of the data kept and removed,
// a counted read-back of those users, and the cost read before and after. It only reads the files it is given and writes its own record:
// it tears down nothing, deletes nothing and calls nothing. New file: no module holds the retirement of a system; the others here build its replacement.
// Under <repo>/.loki/transform/retire/<id>/: plan.json (written once, read only) and readings.jsonl (appended only). Both stay on this machine.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readLines } from "../util/atomic.ts";
import { createExclusive } from "../util/repo_record.ts";
import { isTransformId, makeTransformId, sha256, transformsDir } from "./record.ts";

export interface RetirePlan {
  version: 1;
  goal: "retirement";
  /** the system that is retired */
  system: string;
  /** what its users move to */
  to: string;
  /** who decides each step; this command decides none */
  owner: string;
  users: string[];
  data: { what: string; fate: "kept" | "removed"; where: string }[];
}

export type Reading =
  | { kind: "users"; at: string; new_file: string; new_sha256: string; old_file: string | null; old_sha256: string | null; on_new: string[]; on_old: string[] | null }
  | { kind: "cost"; at: string; stage: "before" | "after"; file: string; sha256: string; source: string; from: string; to: string; usd: number | null };

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const text = (x: unknown): string | null => (typeof x === "string" && x.trim() ? x.trim() : null);

export function parsePlan(source: string): RetirePlan | string {
  let j: unknown;
  try { j = JSON.parse(source); } catch { return "the plan is not JSON"; }
  if (!isObj(j) || j["version"] !== 1) return "the plan must be an object with version 1";
  const system = text(j["system"]), to = text(j["to"]), owner = text(j["owner"]);
  if (!system || !to || !owner) return 'the plan needs "system", "to" and "owner"';
  const users = j["users"];
  if (!Array.isArray(users) || users.length === 0 || !users.every((u) => text(u) !== null)) return '"users" must list at least one user id';
  const data = j["data"];
  if (!Array.isArray(data) || data.length === 0) return '"data" must list what is kept and what is removed';
  const rows: RetirePlan["data"] = [];
  for (const d of data) {
    const what = isObj(d) ? text(d["what"]) : null, where = isObj(d) ? text(d["where"]) : null, fate = isObj(d) ? d["fate"] : null;
    if (!what || !where || (fate !== "kept" && fate !== "removed")) return 'each entry of "data" needs "what", "where" and "fate": "kept" or "removed"';
    rows.push({ what, fate, where });
  }
  return { version: 1, goal: "retirement", system, to, owner, users: [...new Set(users.map((u) => (u as string).trim()))], data: rows };
}

/** A user list: a JSON list of ids, or one id on each line. */
export function userList(source: string): string[] | string {
  let ids: unknown;
  if (source.trimStart().startsWith("[")) {
    try { ids = JSON.parse(source); } catch { return "the list is not JSON"; }
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) return "the list must hold text ids only";
  } else ids = source.split("\n");
  return [...new Set((ids as string[]).map((x) => x.trim()).filter(Boolean))];
}

/** A cost reading file: {"source": "...", "from": "2027-01-01", "to": "2027-02-01", "usd": 12.5}. "usd": null says it is not known. */
export function parseCost(source: string): { source: string; from: string; to: string; usd: number | null } | string {
  let j: unknown;
  try { j = JSON.parse(source); } catch { return "the cost file is not JSON"; }
  if (!isObj(j)) return "the cost file must be an object";
  const name = text(j["source"]), from = text(j["from"]), to = text(j["to"]), usd = j["usd"];
  if (!name || !from || !to || !(Date.parse(from) < Date.parse(to))) return 'the cost file needs "source", and "from" and "to" dates in that order';
  if (usd !== null && !(typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) return '"usd" must be a number of dollars, or null when it is not known';
  return { source: name, from, to, usd };
}

export interface RetireState {
  plan: RetirePlan;
  /** null: no read-back yet. not_moved: planned users not on the new system. still_old: null when no list of the old system was given */
  users: { at: string; planned: number; moved: number; not_moved: string[]; not_planned: number; still_old: string[] | null } | null;
  before: Extract<Reading, { kind: "cost" }> | null;
  after: Extract<Reading, { kind: "cost" }> | null;
  /** dollars a day, before less after; null unless both amounts are known and come from the same source */
  saved_usd_day: number | null;
}

export function stateOf(plan: RetirePlan, readings: readonly Reading[]): RetireState {
  let users: RetireState["users"] = null;
  const last: { before: RetireState["before"]; after: RetireState["after"] } = { before: null, after: null };
  for (const r of readings) {
    if (r.kind === "cost") { last[r.stage] = r; continue; }
    const on = new Set(r.on_new), old = r.on_old === null ? null : new Set(r.on_old), planned = new Set(plan.users);
    const not_moved = plan.users.filter((u) => !on.has(u));
    users = { at: r.at, planned: plan.users.length, moved: plan.users.length - not_moved.length, not_moved, not_planned: r.on_new.filter((u) => !planned.has(u)).length, still_old: old === null ? null : plan.users.filter((u) => old.has(u)) };
  }
  const perDay = (c: NonNullable<RetireState["before"]>): number | null => (c.usd === null ? null : c.usd / ((Date.parse(c.to) - Date.parse(c.from)) / 86_400_000));
  const { before, after } = last;
  const b = before && perDay(before), a = after && perDay(after);
  return { plan, users, before, after, saved_usd_day: before && after && before.source === after.source && typeof b === "number" && typeof a === "number" ? b - a : null };
}

export function stateText(id: string, s: RetireState): string {
  const L = [`Retirement ${id}: ${s.plan.system}, its users move to ${s.plan.to}. ${s.plan.owner} decides. Loki tears down and deletes nothing.`];
  const u = s.users;
  if (!u) L.push(`Users: ${s.plan.users.length} planned, not read back yet.`);
  else {
    L.push(`Users: ${u.moved} of ${u.planned} planned are on the new system (read ${u.at}).`);
    for (const x of u.not_moved) L.push(`  not there: ${x}`);
    L.push(u.still_old === null ? "  Who still uses the old system: not known, no list of it was given." : `  ${u.still_old.length} planned user(s) are still on the old system.`);
    for (const x of u.still_old ?? []) L.push(`  still on the old: ${x}`);
    if (u.not_planned) L.push(`  ${u.not_planned} id(s) on the new system are not in the plan.`);
  }
  L.push("Data, as the plan states it (Loki has not looked at it):");
  for (const d of s.plan.data) L.push(`  ${d.fate === "kept" ? "kept" : "to be removed"}: ${d.what} (${d.where})`);
  for (const [name, c] of [["before", s.before], ["after", s.after]] as const) {
    L.push(c ? `Cost ${name}: ${c.usd === null ? "not known" : `$${c.usd.toFixed(2)}`} from ${c.from} to ${c.to}, ${c.source}` : `Cost ${name}: not read yet`);
  }
  L.push(s.saved_usd_day === null ? "Change in cost: not known" : s.saved_usd_day >= 0 ? `Change in cost: $${s.saved_usd_day.toFixed(2)} a day less` : `Change in cost: $${(-s.saved_usd_day).toFixed(2)} a day more`);
  return L.join("\n");
}

const retireDir = (repoDir: string): string => join(transformsDir(repoDir), "retire");

export function retireCommand(repoDir: string, words: readonly string[], values: Record<string, string>, on: ReadonlySet<string>): number {
  const fail = (why: string, code = 2): number => {
    process.stderr.write(`loki modernize: retire: ${why}\n`);
    return code;
  };
  const [word, arg, extra] = words;
  if (extra !== undefined) return fail(`unexpected: ${extra}`);
  const file = (path: string | undefined): string | null => (path !== undefined && existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : null);
  if (word === "plan") {
    const source = file(arg);
    if (source === null) return fail("plan: name the plan file");
    const plan = parsePlan(source);
    if (typeof plan === "string") return fail(`plan: ${plan}`);
    const id = makeTransformId();
    const dir = join(retireDir(repoDir), id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!createExclusive(join(dir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`)) return fail(`plan: ${id} is taken; run it again`, 1);
    chmodSync(join(dir, "plan.json"), 0o400); // the record of what was to be kept and removed is not rewritten: a changed plan is a new record
    process.stdout.write(`${stateText(id, stateOf(plan, []))}\n`);
    return 0;
  }
  if (word !== "users" && word !== "cost" && word !== "status") return fail("plan, users, cost or status");
  let ids: string[] = [];
  try { ids = readdirSync(retireDir(repoDir)).filter(isTransformId).sort(); } catch { /* none yet */ }
  const id = values["--id"] ?? ids.at(-1);
  if (id === undefined) return fail("there is no retirement plan in this folder; start with: loki modernize retire plan <plan.json>", 1);
  if (!isTransformId(id) || !ids.includes(id)) return fail(`there is no retirement ${id} here`);
  const dir = join(retireDir(repoDir), id);
  const plan = parsePlan(file(join(dir, "plan.json")) ?? "");
  if (typeof plan === "string") return fail(`the plan of ${id} cannot be read: ${plan}`, 1);
  const log = join(dir, "readings.jsonl");
  const kept = readLines(log);
  if (kept.why === "unreadable" || kept.dropped > 0) return fail(`the readings of ${id} cannot all be read, so nothing is counted from them`, 1);
  const readings = kept.rows as Reading[];
  const at = new Date().toISOString();
  let next: Reading | null = null;
  if (word === "users") {
    const now = file(values["--new"]), was = file(values["--old"]);
    if (now === null) return fail("users: --new must be a file listing the users on the new system");
    if (values["--old"] !== undefined && was === null) return fail(`users: no such file: ${values["--old"]}`);
    const onNew = userList(now), onOld = was === null ? null : userList(was);
    if (typeof onNew === "string") return fail(`users: --new: ${onNew}`);
    if (typeof onOld === "string") return fail(`users: --old: ${onOld}`);
    next = { kind: "users", at, new_file: values["--new"]!, new_sha256: sha256(now), old_file: values["--old"] ?? null, old_sha256: was === null ? null : sha256(was), on_new: onNew, on_old: onOld };
  } else if (word === "cost") {
    if (arg !== "before" && arg !== "after") return fail("cost: say before or after");
    const source = file(values["--source"]);
    if (source === null) return fail("cost: --source must be a file with one cost reading");
    const cost = parseCost(source);
    if (typeof cost === "string") return fail(`cost: ${cost}`);
    next = { kind: "cost", at, stage: arg, file: values["--source"]!, sha256: sha256(source), ...cost };
  } else if (arg !== undefined) return fail(`unexpected: ${arg}`);
  if (next) {
    appendFileSync(log, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    readings.push(next);
  }
  const state = stateOf(plan, readings);
  process.stdout.write(on.has("--json") ? `${JSON.stringify({ id, ...state }, null, 2)}\n` : `${stateText(id, state)}\n`);
  return 0;
}
