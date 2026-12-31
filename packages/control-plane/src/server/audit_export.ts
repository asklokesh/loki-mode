// The audit records a security team takes out of the Hub (#850): runs, with who or what started each and how it was signed in; what people and services did
// through the Hub; and policy decisions. New file: audit.ts writes the rows and routes/audit.ts pages them; the export route, `loki audit export` and the
// stream to a sink (audit_stream.ts) all send these same records.
import { usdText } from "../../../../loki-ts/src/measures/compute.ts";
import { createHash } from "node:crypto";
import { proxyAuthority } from "../../../../loki-ts/src/util/safe_types.ts";
import { getRetention } from "../db/prune.ts";
import { readCell } from "../db/unreadable.ts";
import { readResult, type RowWords } from "./integrity.ts";
import type { Database } from "bun:sqlite";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { programKey } from "../../../../loki-ts/src/plan/record.ts";

/** One record. Every field is there for every type, null where it does not apply, so a table has one header. */
export const FIELDS = ["type", "ts", "org", "id", "actor", "action", "target", "result", "detail", "repo", "issue", "started_by", "session", "trigger", "login_kind", "runner", "provider", "model", "loki_version", "ended_at", "pr_url", "cost_usd"] as const;
export type AuditRecord = Record<(typeof FIELDS)[number], string | number | null>;
const FORMATS = ["jsonl", "csv"] as const;
export type Format = (typeof FORMATS)[number];
export const isFormat = (v: string): v is Format => (FORMATS as readonly string[]).includes(v);

type Raw = Record<string, string | number | null>;
const clean = (v: string | number | null | undefined): string | number | null => (typeof v === "string" ? redactSecrets(v) : v ?? null);
const record = (r: Partial<AuditRecord>): AuditRecord => Object.fromEntries(FIELDS.map((f) => [f, clean(r[f])])) as AuditRecord;

// A run is one record when it starts and one when it ends, so a stream never has to send a record twice to say how a run went.
const RUN = "source_id || '/' || run_id id, org_id org, origin_repo repo, issue_ref issue, actor, started_by, session, \"trigger\", login_kind, runner_id runner, provider, model, loki_version, started_at, ended_at, verdict, tampered, attested, sig_checked, reread, pr_url, cost_usd";
const runFacts = (r: Raw): Partial<AuditRecord> => ({ org: r.org, id: r.id, actor: r.actor, repo: r.repo, issue: r.issue, started_by: r.started_by, session: r.session, trigger: r.trigger, login_kind: r.login_kind, runner: r.runner, provider: r.provider, model: r.model, loki_version: r.loki_version });

/** The place in a source: the time of a row and its own id, so two rows of one moment are both sent, once. */
export type Mark = [at: string, id: string];
type Page = { mark: Mark; record: AuditRecord }[];
/** One kind of record. `happened` reads its rows in the order things happened, for an export; `arrived` in the order this Hub took them, for a stream: a
 *  runner that was offline ships late, and a stream that followed the runs' own clocks would pass its records by. */
export interface Source { name: string; happened: Reader; arrived: Reader }
type Reader = (sqlite: Database, o: { org?: string; after: Mark; until?: string; limit: number; /** the newest first, and `after` is then what they are older than */ newest?: boolean }) => Page;

const reader = (columns: string, from: string, at: string, id: string, make: (r: Raw) => Partial<AuditRecord>): Reader => (sqlite, o) => {
  const [past, dir] = o.newest ? ["<", " desc"] : [">", ""];
  const q = `select ${columns}, ${at} mark_at, ${id} mark_id from ${from} and ${at} is not null and (${at} ${past} ? or (${at} = ? and ${id} ${past} ?))${o.until === undefined ? "" : ` and ${at} <= ?`}${o.org === undefined ? "" : " and org_id = ?"} order by ${at}${dir}, ${id}${dir} limit ?`;
  const rows = sqlite.query(q).all(o.after[0], o.after[0], o.after[1], ...(o.until === undefined ? [] : [o.until]), ...(o.org === undefined ? [] : [o.org]), o.limit) as Raw[];
  return rows.map((r) => ({ mark: [String(r.mark_at), String(r.mark_id)], record: record(make(r)) }));
};
const RUN_ID = "source_id || '/' || run_id";
/** A number as text that sorts as the number does, on both stores. */
const numbered = (column: string): string => `('' || (1000000000000000 + ${column}))`;
/** The runs with the time this Hub took one of their events. */
const runsWith = (type: string): string => `(select r.*, e.received_at from runs r join events e on e.source_id = r.source_id and e.run_id = r.run_id and e.type = '${type}') taken where 1 = 1`;
const runStart = (r: Raw): Partial<AuditRecord> => ({ ...runFacts(r), type: "run", action: "run.start", ts: r.started_at, target: r.id });
const runEnd = (r: Raw): Partial<AuditRecord> => ({ ...runFacts(r), type: "run", action: "run.end", ts: r.ended_at, target: r.id, result: readResult(r as unknown as RowWords).word, ended_at: r.ended_at, pr_url: r.pr_url, cost_usd: r.cost_usd });
const same = (r: Reader): Pick<Source, "happened" | "arrived"> => ({ happened: r, arrived: r }); // rows this Hub writes itself carry the time it wrote them
const decided = (at: string): Reader => reader(`${RUN_ID} || '/' || seq id, ts, org_id org, actor, origin_repo repo, data`,
  "(select e.source_id, e.run_id, e.seq, e.ts, e.received_at, e.data, r.org_id, r.actor, r.origin_repo from events e join runs r on r.source_id = e.source_id and r.run_id = e.run_id where e.type = 'policy.decided') decided where 1 = 1",
  at, `${RUN_ID} || '/' || ${numbered("seq")}`, (r) => {
    const d = readCell(r.data, true) as Record<string, unknown>, said = (v: unknown): string | null => (typeof v === "string" ? v : null);
    return { type: "policy", ts: r.ts, org: r.org, id: r.id, actor: r.actor, action: said(d.action) ?? "policy.decided", target: said(d.subject) ?? said(d.change_id), result: said(d.decision), detail: said(d.reason), repo: r.repo };
  });
/** Worker observations, not an inventory of all traffic. Never export the
 * original URL, headers, request body, actor claims or decision explanation. */
function destination(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096 || /[\s\x00-\x1f\x7f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.hostname.length > 253 ||
        !/^[a-z0-9.\-]+$/.test(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}

// The proxy observes a socket authority, not necessarily an HTTP origin. Revalidate
// the stored observation even when the run came from another worker.
function networkTarget(data: Record<string, unknown> | null): string | null {
  if (!data || !Object.hasOwn(data, "authority")) return destination(data?.destination);
  const pair = typeof data.authority === "string" && /^([a-zA-Z0-9.-]{1,253}):([0-9]{1,5})$/.exec(data.authority);
  return pair ? proxyAuthority(pair[1], Number(pair[2])) : null;
}

const network = (at: string): Reader => reader(`${RUN_ID} || '/' || seq id, ts, org_id org, data`,
  "(select e.source_id, e.run_id, e.seq, e.ts, e.received_at, e.data, r.org_id from events e join runs r on r.source_id = e.source_id and r.run_id = e.run_id where e.type = 'network.decided') observed where 1 = 1",
  at, `${RUN_ID} || '/' || ${numbered("seq")}`, (r) => {
    let data: Record<string, unknown> | null = null;
    try { data = readCell(r.data, true) as Record<string, unknown> | null; } catch { /* no raw fields */ }
    const result = data?.decision === "allow" ? "allowed" : data?.decision === "deny" ? "blocked" : "unknown";
    return { type: "network", action: "network.decided", id: r.id, ts: r.ts, org: r.org,
      target: networkTarget(data), result };
  });

export function* outboundLines(sqlite: Database, org: string, since?: string): Generator<string> {
  if (!sqlite.query("select 1 from orgs where id = ?").get(org)) throw new Error("Unknown organisation.");
  const retention = getRetention(sqlite, org);
  yield JSON.stringify({ type: "coverage", org, since: since ?? null, retention_days: { runs: retention.runs, events: retention.events },
    scope: "Recorded network.decided events joined to retained runs only. Container workers can opt in with LOKI_AUDIT_OUTBOUND=1.",
    blind_spots: ["Unreported requests, missing runs and expired logs are invisible.", "Proxy outcomes include connection failures. A decision does not prove a connection or enforcement.",
      "Targets are HTTP or HTTPS origins or proxy host:port pairs. Unknown or unsupported destinations have a null target.",
      "The proxy reports when sessions finish. Interrupted sessions and traffic outside that proxy can be missing.",
      "External sink retention and cluster network enforcement are unknown."] }) + "\n";
  for (const row of networkRows(sqlite, org, since)) yield JSON.stringify(row) + "\n";
}

function* networkRows(sqlite: Database, org: string, since?: string, until?: string): Generator<AuditRecord> {
  const read = network("ts");
  let after: Mark = [since ?? "", ""];
  for (;;) {
    const page = read(sqlite, { org, after, until, limit: PAGE });
    for (const item of page) yield item.record;
    if (page.length < PAGE) break;
    after = page.at(-1)!.mark;
  }
}

// Local comparison only. Worker timestamps can be session-end times, so compare
// multiplicities within the same window rather than guessing request identities.
type ComparisonRow = { run: string; authority: string; listed: boolean; worker: Counts; operator: Counts };
type Counts = { allowed: number; blocked: number };
const networkLimit = 50_000;
const plainId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s) && redactSecrets(s) === s;
function socketTarget(target: unknown): string | null {
  if (typeof target !== "string" || redactSecrets(target) !== target) return null;
  if (!target.startsWith("https://") && !target.startsWith("http://")) return networkTarget({ authority: target });
  try {
    const url = new URL(target);
    return url.origin === target ? proxyAuthority(url.hostname, Number(url.port || (url.protocol === "https:" ? 443 : 80))) : null;
  } catch { return null; }
}

export function compareOutbound(sqlite: Database, org: string, since: string, until: string,
    log: Record<string, unknown>, policy: Record<string, unknown>, out: (line: string) => void): number {
  if (!plainId(org) || !sqlite.query("select 1 from orgs where id = ?").get(org)) throw new Error("Unknown organisation.");
  const scoped = (doc: Record<string, unknown>) => doc.org === org && doc.since === since && doc.until === until && Object.keys(doc).length === 4;
  if (since >= until || !scoped(log) || !scoped(policy) || !Array.isArray(log.records) || !Array.isArray(policy.authorities) ||
      log.records.length > networkLimit || policy.authorities.length > networkLimit) throw new Error("Check the evidence scope and size.");
  const allowed = new Set<string>();
  for (const value of policy.authorities) {
    const authority = networkTarget({ authority: value });
    if (!authority || authority !== value || redactSecrets(authority) !== authority || allowed.has(authority))
      throw new Error("Expected unique canonical host:port entries.");
    allowed.add(authority);
  }
  const records: unknown[] = log.records;
  const rows = new Map<string, ComparisonRow>(), seen = new Set<string>();
  const runs = new Map<string, { start: number; end: number }>();
  const during = (run: string, ts: number) => {
    const bounds = runs.get(run);
    return !!bounds && bounds.start <= ts && ts <= bounds.end;
  };
  const gaps = { unknown_worker: 0, unknown_operator: 0, unscoped_operator: 0, runs_without_evidence: 0, tampered_runs: 0 };
  let worker = 0;
  const add = (side: "operator" | "worker", run: string, authority: string, result: keyof Counts) => {
    const key = run + "/" + authority;
    const row = rows.get(key) ?? { run, authority, listed: allowed.has(authority),
      worker: { allowed: 0, blocked: 0 }, operator: { allowed: 0, blocked: 0 } };
    row[side][result]++;
    rows.set(key, row);
    seen.add(run);
  };
  const retention = sqlite.transaction(() => {
    const active = sqlite.query(`select source_id, run_id, started_at, ended_at, (case when tampered <> 0 or conflict <> 0 then 1 else 0 end) tampered from runs where org_id = ?
      and julianday(started_at) < julianday(?) and (ended_at is null or julianday(ended_at) >= julianday(?)) limit ?`).all(org, until, since, networkLimit + 1) as
      { source_id: string; run_id: string; started_at: string; ended_at: string | null; tampered: number }[];
    if (active.length > networkLimit) throw new Error("Use a smaller comparison window.");
    for (const r of active) {
      if (r.tampered) { gaps.tampered_runs++; continue; }
      if (!plainId(r.source_id) || !plainId(r.run_id)) { gaps.runs_without_evidence++; continue; }
      runs.set(r.source_id + "/" + r.run_id, { start: Date.parse(r.started_at), end: r.ended_at ? Date.parse(r.ended_at) : Infinity });
    }
    // Worker timestamps may omit fractional seconds. Include both boundary
    // seconds in the indexed read and apply the exact half-open interval here.
    const start = Date.parse(since), end = Date.parse(until);
    let inspected = 0;
    for (const row of networkRows(sqlite, org, since.slice(0, 19), until.slice(0, 19) + "Z")) {
      if (++inspected > networkLimit) throw new Error("Use a smaller comparison window.");
      const ts = Date.parse(String(row.ts));
      if (ts < start || ts >= end) continue;
      worker++;
      if (!Number.isFinite(ts)) { gaps.unknown_worker++; continue; }
      const run = typeof row.id === "string" ? row.id.replace(/\/[0-9]+$/, "") : "";
      const target = socketTarget(row.target);
      if (!during(run, ts) || !target || (row.result !== "allowed" && row.result !== "blocked")) { gaps.unknown_worker++; continue; }
      add("worker", run, target, row.result);
    }
    return getRetention(sqlite, org);
  })();
  for (const value of records) {
    const r = value as Record<string, unknown> | null;
    if (!r || !plainId(r.source) || !plainId(r.run) || !runs.get(r.source + "/" + r.run)) { gaps.unscoped_operator++; continue; }
    const authority = networkTarget(r);
    if (Object.keys(r).length !== 5 || !authority || authority !== r.authority || redactSecrets(authority) !== authority ||
        typeof r.ts !== "string" || !Number.isFinite(Date.parse(r.ts)) || new Date(r.ts).toISOString() !== r.ts ||
        r.ts < since || r.ts >= until || !during(r.source + "/" + r.run, Date.parse(r.ts)) || (r.decision !== "allow" && r.decision !== "deny")) { gaps.unknown_operator++; continue; }
    add("operator", r.source + "/" + r.run, authority, r.decision === "allow" ? "allowed" : "blocked");
  }
  gaps.runs_without_evidence += runs.size - seen.size;
  let mismatched = 0, allowed_outside_list = 0, worker_only = 0, operator_only = 0;
  const details = [...rows.values()].map(row => {
    const same_counts = row.worker.allowed === row.operator.allowed && row.worker.blocked === row.operator.blocked;
    const outside = !row.listed && (row.worker.allowed > 0 || row.operator.allowed > 0);
    if (!row.operator.allowed && !row.operator.blocked) worker_only++;
    if (!row.worker.allowed && !row.worker.blocked) operator_only++;
    if (!same_counts) mismatched++;
    if (outside) allowed_outside_list++;
    return { type: "network_comparison", org, ...row, same_counts, allowed_outside_list: outside };
  });
  const now = Date.now(), window_open = Date.parse(until) > now;
  const retention_risk = [retention.runs, retention.events].some(days => days !== null && Date.parse(since) < now - days * 86_400_000);
  const incomplete = window_open || retention_risk || !worker || !records.length || worker_only > 0 || operator_only > 0 || Object.values(gaps).some(n => n > 0);
  const outcome = mismatched || allowed_outside_list ? "discrepancy" : incomplete ? "incomplete" : "counts_match";
  out(JSON.stringify({ type: "network_summary", org, since, until, outcome, incomplete, window_open, retention_risk, worker, operator: records.length,
    mismatched, worker_only, operator_only, allowed_outside_list, ...gaps, retention_days: { runs: retention.runs, events: retention.events },
    scope: "Counts per retained source/run and exact host:port, from since inclusive to until exclusive.",
    blind_spots: ["Session-end events may cross the window. A denial may be a connection failure.",
      "Missing traffic in both logs, expired runs and incomplete external capture cannot be ruled out. Counts do not prove enforcement."] }) + "\n");
  for (const row of details) out(JSON.stringify(row) + "\n");
  return outcome === "counts_match" ? 0 : 1;
}

export const SOURCES: readonly Source[] = [
  { name: "run.start", happened: reader(RUN, "runs where 1 = 1", "started_at", RUN_ID, runStart), arrived: reader(RUN, runsWith("run.started"), "received_at", RUN_ID, runStart) },
  { name: "run.end", happened: reader(RUN, "runs where 1 = 1", "ended_at", RUN_ID, runEnd), arrived: reader(RUN, runsWith("run.completed"), "received_at", RUN_ID, runEnd) },
  { name: "action", ...same(reader("id, ts, org_id org, actor, kind, target, result, detail", "actions where 1 = 1", "ts", numbered("id"), (r) => ({ type: "action", ts: r.ts, org: r.org, id: r.id, actor: r.actor, action: r.kind, target: r.target, result: r.result, detail: r.detail }))) },
  // what the command line removed; a run removed through the Hub is an action already
  { name: "removal", ...same(reader("id, ts, org_id org, actor, action, detail", "audit where action not like 'fixture.cleanup%' and action != 'run.remove'", "ts", numbered("id"), (r) => ({ type: "action", ts: r.ts, org: r.org, id: `removal/${r.id}`, actor: r.actor, action: r.action, result: "ok", detail: r.detail }))) },
  { name: "policy", happened: decided("ts"), arrived: decided("received_at") },
  { name: "network", happened: network("ts"), arrived: network("received_at") },
];

const csvCell = (v: string | number | null): string => {
  let t = v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t) && typeof v === "string") t = `'${t}`; // a spreadsheet must not run a cell somebody else wrote
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const PAGE = 500;
/** Which records a person asked for (#1003): who did it, the run it is about, and the action, whole or by its group ("run."); several with commas between. */
export interface RecordFilter { person?: string; run?: string; action?: string }
/** "mia" is also "user:mia@acme", the way a signed-in person's action is written, and "cli:mia". */
const byPerson = (actor: string, person: string): boolean => {
  const a = actor.toLowerCase();
  const p = person.toLowerCase();
  return a === p || a.endsWith(`:${p}`) || a.startsWith(`user:${p}@`);
};
export function matches(r: AuditRecord, f: RecordFilter): boolean {
  if (f.person && !byPerson(String(r.actor ?? ""), f.person)) return false;
  if (f.action && !f.action.split(",").some((a) => a !== "" && (a.endsWith(".") ? String(r.action ?? "").startsWith(a) : r.action === a))) return false;
  return !f.run || [r.id, r.target].some((x) => x !== null && (x === f.run || String(x).split("/").includes(f.run!)));
}

type Next = { source: Source; mark: Mark; record: AuditRecord };
/** Every kind of record merged by time, from where each kind stands in `marks`. */
function* merged(sqlite: Database, o: { org?: string; marks: Readonly<Record<string, Mark>>; newest: boolean }): Generator<Next> {
  const readers = SOURCES.map((source) => {
    let after = o.marks[source.name] ?? (o.newest ? LAST : FIRST);
    let held: Page = [];
    let done = false;
    const peek = () => {
      if (held.length === 0 && !done) {
        held = source.happened(sqlite, { org: o.org, after, limit: PAGE, newest: o.newest });
        done = held.length < PAGE;
        after = held.at(-1)?.mark ?? after;
      }
      return held[0];
    };
    return { source, peek, take: () => held.shift()! };
  });
  const sooner = (a: string, b: string): number => (a === b ? 0 : (a < b) === !o.newest ? -1 : 1);
  for (;;) {
    const next = readers.filter((r) => r.peek()).sort((a, b) => sooner(a.peek()!.mark[0], b.peek()!.mark[0]))[0];
    if (!next) return;
    yield { source: next.source, ...next.take() };
  }
}
const FIRST: Mark = ["", ""];
/** After every time there is. */
const LAST: Mark = ["9999", ""];

/** The records since a time, oldest first in each kind's own order merged by time, as text ready to write; with a filter, only those that match. */
export function* exportLines(sqlite: Database, o: { org?: string; since?: string } & RecordFilter, format: Format): Generator<string> {
  if (format === "csv") yield `${FIELDS.join(",")}\n`;
  // just before `since`, so a record of that very moment is in
  const from: Mark = o.since ? [new Date(Date.parse(o.since)).toISOString(), ""] : FIRST;
  for (const { record } of merged(sqlite, { org: o.org, marks: Object.fromEntries(SOURCES.map((s) => [s.name, from])), newest: false })) {
    if (!matches(record, o)) continue;
    yield format === "csv" ? `${FIELDS.map((f) => csvCell(record[f])).join(",")}\n` : `${JSON.stringify(record)}\n`;
  }
}

/** Link the same ordered records an auditor receives, including their original ids.
 * Global action numbers can have gaps occupied by another organisation. */
export function auditContinuity(sqlite: Database, org: string) {
  let count = 0, head = "";
  for (const line of exportLines(sqlite, { org }, "jsonl")) {
    head = createHash("sha256").update(head).update(line).digest("hex");
    count++;
  }
  return { count, head };
}

/** How many records one page looks through before it stops and says so, so a rare filter never holds the Hub up. */
const LOOKED_AT = 20_000;
/** One page of the same records, the newest first. next: where the following page starts, null at the end. A page can be short of `limit`, or empty, and
 *  still have a next one: that many records were looked through and the rest is left for the next. */
export function recordPage(sqlite: Database, o: { org?: string; since?: string; limit: number; cursor?: string } & RecordFilter): { records: AuditRecord[]; next: string | null } {
  const marks = readCursor(o.cursor);
  const since = o.since ? new Date(Date.parse(o.since)).toISOString() : "";
  const records: AuditRecord[] = [];
  let looked = 0;
  for (const { source, mark, record } of merged(sqlite, { org: o.org, marks, newest: true })) {
    if (mark[0] < since) return { records, next: null };
    if (records.length >= o.limit || looked >= LOOKED_AT) return { records, next: Buffer.from(JSON.stringify(marks)).toString("base64url") };
    marks[source.name] = mark;
    looked++;
    if (matches(record, o)) records.push(record);
  }
  return { records, next: null };
}
/** Where each kind of record stands, from the page before; the start for a cursor nobody gave out. */
function readCursor(cursor: string | undefined): Record<string, Mark> {
  try {
    const v = JSON.parse(Buffer.from(cursor ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    return Object.fromEntries(SOURCES.flatMap((s) => { const m = v[s.name]; return Array.isArray(m) && m.length === 2 && m.every((x) => typeof x === "string") ? [[s.name, m as Mark]] : []; }));
  } catch {
    return {};
  }
}
/** The people and actions the records hold, for a filter to offer. At most 200 of each; what policy decided and the command line removed, from the newest page of each. */
export function recordFacets(sqlite: Database, org: string | undefined): { people: string[]; actions: string[] } {
  const where = org === undefined ? "" : " and org_id = ?";
  const names = (column: string, table: string): string[] => (sqlite.query(`select distinct ${column} v from ${table} where ${column} is not null${where} order by ${column} limit 200`).all(...(org === undefined ? [] : [org])) as { v: string }[]).map((r) => r.v);
  const sorted = (xs: string[]): string[] => [...new Set(xs)].sort().slice(0, 200);
  const newest = SOURCES.filter((s) => s.name === "removal" || s.name === "policy").flatMap((s) => s.happened(sqlite, { org, after: LAST, limit: PAGE, newest: true }).map((x) => x.record));
  const said = (k: "actor" | "action"): string[] => newest.map((r) => r[k]).filter((v): v is string => typeof v === "string" && v !== "");
  return { people: sorted([...names("actor", "actions"), ...names("actor", "runs"), ...said("actor")]), actions: sorted(["run.start", "run.end", ...names("kind", "actions"), ...said("action")]) };
}

// The trail of one goal: what this Hub holds about one long goal, grouped by what it is. Every record names the table it was read from, and a part with
// nothing to show is named as a gap. It reads the Hub's own tables only, so what a goal keeps in files on the machine that drives it is a gap too.
const TRAIL_FIELDS = ["section", "ts", "org", "id", "actor", "action", "target", "result", "detail", "repo", "cost_usd", "source"] as const;
type TrailRecord = Record<(typeof TRAIL_FIELDS)[number], string | number | null>;
/** The sections of a trail, in the order they are written; each one with no record is named as a gap. */
const SECTIONS = ["request", "approval", "run", "pull_request", "deploy", "window", "repair", "lesson", "time", "cost"] as const;
type Section = (typeof SECTIONS)[number];
export const isGoalId = (v: string): boolean => /^[0-9a-f]{16}$/.test(v);

const actionSection = (kind: string): Section => {
  if (kind === "goal.observation_repair" || kind === "goal.correction_reserved" || kind === "goal.correction_armed" || kind === "goal.correction_observed" || kind === "learning.production_repair_authorized") return "repair";
  if (kind.startsWith("learning.")) return "lesson";
  if (kind.startsWith("goal.observation")) return "window";
  if (kind.startsWith("goal.rehearsal")) return "deploy";
  return kind === "goal.start" || kind === "goal.resume" ? "approval" : "request";
};
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const chunks = <T>(xs: readonly T[]): T[][] => Array.from({ length: Math.ceil(xs.length / PAGE) }, (_, i) => xs.slice(i * PAGE, (i + 1) * PAGE));
const marks = (xs: readonly unknown[]): string => xs.map(() => "?").join(",");

/** `org` undefined is the owner reading every organisation. Every query below is held to it, directly or through a run or a queue item already held to it. */
function goalRecords(sqlite: Database, org: string | undefined, goal: string): TrailRecord[] {
  const and = org === undefined ? "" : " and org_id = ?";
  const own = org === undefined ? [] : [org];
  const all = (sql: string, ...args: (string | number)[]): Raw[] => sqlite.query(sql).all(...args) as Raw[];
  const out: TrailRecord[] = [];
  const gaps: [Section, string][] = [];
  const add = (section: Section | "goal" | "gap", r: Partial<TrailRecord>): void => {
    out.push(Object.fromEntries(TRAIL_FIELDS.map((f) => [f, clean(f === "section" ? section : r[f])])) as TrailRecord);
  };

  // The requests: parts and changes named for the goal, and goal or start items whose words hash to it.
  const COLUMNS = "id, org_id org, kind, repo, ref, request, change_id, state, result, last_error, held_reason, created_at, finished_at";
  const items = new Map<string, Raw>();
  for (const r of all(`select ${COLUMNS} from queue_items where (change_id = ? or ref like ?)${and}`, `program-${goal}`, `part:${goal}:%`, ...own)) items.set(String(r.id), r);
  const words = (r: Raw): string | null => {
    const q = readCell(r.request, true) as { brief?: unknown };
    return str(q.brief);
  };
  for (const r of all(`select ${COLUMNS} from queue_items where kind in ('goal', 'start')${and}`, ...own)) {
    const q = readCell(r.request, true) as { local_goal?: { agreement?: { goal_sha256?: unknown } } };
    const brief = words(r), pinned = str(q.local_goal?.agreement?.goal_sha256);
    if (pinned?.slice(0, 16) === goal || (brief !== null && programKey(brief).slice(0, 16) === goal)) items.set(String(r.id), r);
  }

  const RUNS = `select source_id, run_id, org_id org, origin_repo repo, issue_ref, actor, started_by, started_at, ended_at, wall_s, verdict, tampered, conflict, attested, sig_checked, reread,
    pr_url, cost_usd, partial_usd, provider, model from runs where`;
  const runs = new Map<string, Raw>();
  const keep = (rows: Raw[]): void => { for (const r of rows) runs.set(`${r.source_id}/${r.run_id}`, r); };
  keep(all(`${RUNS} (goal_id = ? or change_id = ?)${and}`, goal, `program-${goal}`, ...own));
  for (const ids of chunks([...items.keys()])) keep(all(`${RUNS} started_by in (${marks(ids)})${and}`, ...ids.map((i) => `queue:${i}`), ...own));
  // a run of the goal can name a queue item nothing above matched: the request it was started by
  const named = [...new Set([...runs.values()].map((r) => /^queue:(.+)$/.exec(String(r.started_by ?? ""))?.[1]).filter((i): i is string => !!i && !items.has(i)))];
  for (const ids of chunks(named)) for (const r of all(`select ${COLUMNS} from queue_items where id in (${marks(ids)})${and}`, ...ids, ...own)) items.set(String(r.id), r);

  for (const i of [...items.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
    const brief = words(i);
    add("request", { ts: i.created_at, org: i.org, id: i.id, action: `queue.${i.kind}`, target: i.ref, result: i.state, repo: i.repo, source: "queue_items",
      detail: [brief ?? "The words of the request are not stored on this row.", i.held_reason && `held: ${i.held_reason}`, i.result && `result: ${i.result}`, i.last_error && `last error: ${i.last_error}`].filter(Boolean).join("; ") });
  }

  // What people and the Hub recorded against those requests and against the goal itself.
  for (const ids of chunks([`program-${goal}`, ...items.keys()])) {
    for (const a of all(`select id, ts, org_id org, actor, kind, target, result, detail from actions where target in (${marks(ids)})${and} order by id`, ...ids, ...own)) {
      add(actionSection(String(a.kind)), { ts: a.ts, org: a.org, id: a.id, actor: a.actor, action: a.kind, target: a.target, result: a.result, detail: a.detail, source: "actions" });
    }
  }

  // A saved lesson can propose a regression check; the proposal's id is made from the lesson's.
  for (const lesson of out.filter((r) => r.action === "learning.production_example")) {
    const id = `p-${String(lesson.result).slice(0, 16)}`;
    for (const p of all("select id, org_id org, repo, title, state, decided_by, at from proposals where id = ? and org_id = ?", id, String(lesson.org))) {
      add("lesson", { ts: p.at, org: p.org, id: p.id, actor: p.decided_by, action: "proposal", target: p.title, result: p.state, repo: p.repo, source: "proposals" });
    }
  }

  const unproven = (r: Raw): boolean => !!r.tampered || !!r.conflict;
  const seen = (r: Raw, table: string): string => (unproven(r) ? `${table} (the run is marked ${r.tampered ? "TAMPERED" : "in conflict"}; its claims are not trusted)` : table);
  const ordered = [...runs.entries()].sort(([, a], [, b]) => String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")));
  let unreadable = 0, seconds = 0, timed = 0, usd = 0, priced = 0, partial = 0;
  const pulls = new Map<string, Raw>();
  for (const [id, r] of ordered) {
    const took = typeof r.wall_s === "number" ? r.wall_s : (Date.parse(String(r.ended_at)) - Date.parse(String(r.started_at))) / 1000;
    const known = !unproven(r) && typeof r.cost_usd === "number";
    if (Number.isFinite(took)) { seconds += took; timed++; }
    if (known) { usd += Number(r.cost_usd); priced++; } else if (!unproven(r) && typeof r.partial_usd === "number") partial += r.partial_usd;
    add("run", { ts: r.started_at, org: r.org, id, actor: r.actor, action: "run", target: r.issue_ref, repo: r.repo, source: seen(r, "runs"),
      result: readResult(r as unknown as RowWords).word ?? "unknown", cost_usd: known ? r.cost_usd : null,
      detail: `provider ${r.provider ?? "unknown"}, model ${r.model ?? "unknown"}, ended ${r.ended_at ?? "unknown"}, cost ${known ? "recorded" : "unknown"}` });
    if (str(r.pr_url)) pulls.set(String(r.pr_url), r);
    const key = [String(r.source_id), String(r.run_id)] as const;
    for (const e of all("select seq, ts, type, data from events where source_id = ? and run_id = ? and type in ('policy.decided', 'approval.recorded', 'deploy.recorded') order by seq", ...key)) {
      const d = readCell(e.data, true) as Record<string, unknown>;
      if (!str(d.action) && !str(d.environment)) unreadable++;
      const base = { ts: e.ts, org: r.org, id: `${id}/${e.seq}`, action: String(e.type), repo: r.repo, source: seen(r, "events") };
      if (e.type === "deploy.recorded") add("deploy", { ...base, target: str(d.environment) ?? "unknown", result: str(d.status) ?? "unknown", detail: [str(d.commit) && `commit ${d.commit}`, str(d.url), str(d.health) && `health ${d.health}`].filter(Boolean).join("; ") || null });
      else add("approval", { ...base, actor: str(d.approver), target: str(d.action) ?? "unknown", result: str(d.decision) ?? "unknown", detail: str(d.reason) });
    }
    for (const a of all("select id, question_sha256, answer, decide, actor, created_at, state, decided_by, decided_at from run_answers where source_id = ? and run_id = ? order by id", ...key)) {
      add("approval", { ts: a.created_at, org: r.org, id: `answer/${a.id}`, actor: a.actor, action: "run.answer", target: id, result: a.state, repo: r.repo, source: "run_answers",
        detail: [a.decide ? "left to Loki to decide" : a.answer, a.decided_by && `decided by ${a.decided_by} at ${a.decided_at}`].filter(Boolean).join("; ") });
    }
    for (const d of all("select id, item_id, decision, note, actor, created_at from run_decisions where source_id = ? and run_id = ? order by id", ...key)) {
      add("approval", { ts: d.created_at, org: r.org, id: `decision/${d.id}`, actor: d.actor, action: "run.decision", target: d.item_id, result: d.decision, detail: d.note, repo: r.repo, source: "run_decisions" });
    }
    for (const y of all("select receipt_sha256, pr_url, head_sha, actor, created_at from run_ready where source_id = ? and run_id = ?", ...key)) {
      add("approval", { ts: y.created_at, org: r.org, id: `ready/${id}/${y.receipt_sha256}`, actor: y.actor, action: "run.ready", target: y.pr_url, result: "marked ready", detail: `head ${y.head_sha}`, repo: r.repo, source: "run_ready" });
    }
  }

  for (const [url, r] of pulls) {
    // the state of a pull request is read only when its address is in the run's own repository, so a run cannot name another's and learn about it
    const repo = String(r.repo ?? "").toLowerCase();
    const mine = repo !== "" && url.toLowerCase().includes(`/${repo}/`);
    const cached = mine ? all("select state, merged_at, merge_sha, revert, override, checked_at from pr_outcomes where pr_url = ?", url)[0] : undefined;
    const was = cached?.state ? cached : mine ? all("select state, merged_at, checked_at from pr_state where pr_url = ?", url)[0] : undefined;
    add("pull_request", { ts: was?.merged_at ?? null, org: r.org, id: url, action: "pull_request", target: url, result: was?.state ?? "unknown", repo: r.repo,
      source: seen(r, was ? (was === cached ? "pr_outcomes" : "pr_state") : "runs"),
      detail: !mine ? "The address is not in the run's repository, so its state is not read." : !was ? "The state was never read from the code host."
        : [`read ${was.checked_at}`, was.merge_sha && `merge ${was.merge_sha}`, (was.override ?? was.revert) && `revert: ${was.override ?? was.revert}`].filter(Boolean).join("; ") });
  }

  if (runs.size > 0) {
    const times = [...runs.values()];
    const first = (xs: unknown[]): string | null => xs.filter((x): x is string => typeof x === "string").sort()[0] ?? null;
    const last = (xs: unknown[]): string | null => xs.filter((x): x is string => typeof x === "string").sort().at(-1) ?? null;
    add("time", { ts: first(times.map((r) => r.started_at)), org, action: "time.runs", target: goal, result: timed === runs.size ? "complete" : "partial", source: "runs, queue_items",
      detail: `asked ${first([...items.values()].map((i) => i.created_at)) ?? "unknown"}; first run started ${first(times.map((r) => r.started_at)) ?? "unknown"}; last run ended ${last(times.map((r) => r.ended_at)) ?? "unknown"}; `
        + `run time ${timed > 0 ? `${Math.round(seconds)} s over ${timed} of ${runs.size} runs` : "unknown"}; ${runs.size - timed} runs with no known time` });
    add("cost", { org, action: "cost.runs", target: goal, result: priced === runs.size ? "complete" : "unknown", cost_usd: priced === runs.size ? usd : null, source: "runs",
      detail: priced === runs.size ? `${priced} runs, each with a recorded cost` : `${runs.size - priced} of ${runs.size} runs have no known cost, so the total is unknown; `
        + (priced > 0 || partial > 0 ? `the known part is at least ${usdText(usd + partial)}` : "no part of it is known") });
  }

  for (const s of SECTIONS) if (!out.some((r) => r.section === s)) gaps.push([s, "No record of this is held on this Hub for the goal. That does not show that none happened."]);
  gaps.push(["request", "The goal's own record (plan, acceptance lines, questions) is a file on the machine that drives it and is not in this export."]);
  gaps.push(["window", "The start, end and readings of an observation window are not in this export; only the entry that records it is."]);
  gaps.push(["lesson", "The text of a saved lesson is not in this export; only the entries that record it are."]);
  gaps.push(["cost", "Spend outside the listed runs, such as planning on the driving machine, is not in this total."]);
  if (unreadable > 0) gaps.push(["approval", `${unreadable} stored policy, approval or deploy events could not be read in full.`]);
  for (const o of org === undefined ? [...new Set(out.map((r) => r.org).filter((o): o is string => typeof o === "string"))] : [org]) {
    const kept = getRetention(sqlite, o);
    if (kept.runs !== null || kept.events !== null) gaps.push(["run", `Organisation ${o} removes runs after ${kept.runs ?? "no set number of"} days and events after ${kept.events ?? "no set number of"} days; removed records are not here.`]);
  }

  const order = (r: TrailRecord): number => SECTIONS.indexOf(r.section as Section);
  out.sort((a, b) => order(a) - order(b) || String(a.ts ?? "").localeCompare(String(b.ts ?? "")));
  const body = out.splice(0);
  add("goal", { org, id: goal, action: "trail", target: goal, source: "request", detail: `${items.size} requests, ${runs.size} runs` });
  out.push(...body);
  for (const [section, why] of gaps) add("gap", { org, action: "gap", target: section, result: "not shown", detail: why, source: "export" });
  return out;
}

/** One goal's trail as text ready to write. A goal this organisation holds nothing about reads the same as one that never was: every part a gap. */
export function* goalTrailLines(sqlite: Database, o: { org?: string; goal: string }, format: Format): Generator<string> {
  const records = goalRecords(sqlite, o.org, o.goal);
  if (format === "csv") yield `${TRAIL_FIELDS.join(",")}\n`;
  for (const r of records) yield format === "csv" ? `${TRAIL_FIELDS.map((f) => csvCell(r[f])).join(",")}\n` : `${JSON.stringify(r)}\n`;
}
