// The audit records a security team takes out of the Hub (#850): runs, with who or what started each and how it was signed in; what people and services did
// through the Hub; and policy decisions. New file: audit.ts writes the rows and routes/audit.ts pages them; the export route, `loki audit export` and the
// stream to a sink (audit_stream.ts) all send these same records.
import { createHash } from "node:crypto";
import { getRetention } from "../db/prune.ts";
import { readCell } from "../db/unreadable.ts";
import { currentLabel } from "../../../../loki-ts/src/engine10/types.ts";
import type { Database } from "bun:sqlite";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";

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
const RUN = "source_id || '/' || run_id id, org_id org, origin_repo repo, issue_ref issue, actor, started_by, session, \"trigger\", login_kind, runner_id runner, provider, model, loki_version, started_at, ended_at, verdict, tampered, pr_url, cost_usd";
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
const runEnd = (r: Raw): Partial<AuditRecord> => ({ ...runFacts(r), type: "run", action: "run.end", ts: r.ended_at, target: r.id, result: r.tampered ? "TAMPERED" : (r.verdict === null ? null : currentLabel(String(r.verdict))), ended_at: r.ended_at, pr_url: r.pr_url, cost_usd: r.cost_usd });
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

const network = (at: string): Reader => reader(`${RUN_ID} || '/' || seq id, ts, org_id org, data`,
  "(select e.source_id, e.run_id, e.seq, e.ts, e.received_at, e.data, r.org_id from events e join runs r on r.source_id = e.source_id and r.run_id = e.run_id where e.type = 'network.decided') observed where 1 = 1",
  at, `${RUN_ID} || '/' || ${numbered("seq")}`, (r) => {
    let data: Record<string, unknown> | null = null;
    try { data = readCell(r.data, true) as Record<string, unknown> | null; } catch { /* no raw fields */ }
    const result = data?.decision === "allow" ? "allowed" : data?.decision === "deny" ? "blocked" : "unknown";
    return { type: "network", action: "network.decided", id: r.id, ts: r.ts, org: r.org,
      target: destination(data?.destination), result };
  });

export function* outboundLines(sqlite: Database, org: string, since?: string): Generator<string> {
  if (!sqlite.query("select 1 from orgs where id = ?").get(org)) throw new Error("Unknown organisation.");
  const retention = getRetention(sqlite, org);
  yield JSON.stringify({ type: "coverage", org, since: since ?? null, retention_days: { runs: retention.runs, events: retention.events },
    scope: "Recorded network.decided events joined to retained runs only.",
    blind_spots: ["Unreported requests, missing runs and expired logs are invisible.", "A decision does not prove a connection or enforcement.",
      "Only HTTP and HTTPS origins are shown. Unknown or unsupported destinations have a null target.",
      "External sink retention and cluster network enforcement are unknown."] }) + "\n";
  const read = network("ts");
  let after: Mark = [since ?? "", ""];
  for (;;) {
    const page = read(sqlite, { org, after, limit: PAGE });
    for (const item of page) yield JSON.stringify(item.record) + "\n";
    if (page.length < PAGE) break;
    after = page.at(-1)!.mark;
  }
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
