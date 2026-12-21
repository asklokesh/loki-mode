// The audit records a security team takes out of the Hub (#850): runs, with who or what started each and how it was signed in; what people and services did
// through the Hub; and policy decisions. New file: audit.ts writes the rows and routes/audit.ts pages them; the export route, `loki audit export` and the
// stream to a sink (audit_stream.ts) all send these same records.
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
type Reader = (sqlite: Database, o: { org?: string; after: Mark; until?: string; limit: number }) => Page;

const reader = (columns: string, from: string, at: string, id: string, make: (r: Raw) => Partial<AuditRecord>): Reader => (sqlite, o) => {
  const q = `select ${columns}, ${at} mark_at, ${id} mark_id from ${from} and ${at} is not null and (${at} > ? or (${at} = ? and ${id} > ?))${o.until === undefined ? "" : ` and ${at} <= ?`}${o.org === undefined ? "" : " and org_id = ?"} order by ${at}, ${id} limit ?`;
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
    const d = JSON.parse(String(r.data)) as Record<string, unknown>, said = (v: unknown): string | null => (typeof v === "string" ? v : null);
    return { type: "policy", ts: r.ts, org: r.org, id: r.id, actor: r.actor, action: said(d.action) ?? "policy.decided", target: said(d.subject) ?? said(d.change_id), result: said(d.decision), detail: said(d.reason), repo: r.repo };
  });
export const SOURCES: readonly Source[] = [
  { name: "run.start", happened: reader(RUN, "runs where 1 = 1", "started_at", RUN_ID, runStart), arrived: reader(RUN, runsWith("run.started"), "received_at", RUN_ID, runStart) },
  { name: "run.end", happened: reader(RUN, "runs where 1 = 1", "ended_at", RUN_ID, runEnd), arrived: reader(RUN, runsWith("run.completed"), "received_at", RUN_ID, runEnd) },
  { name: "action", ...same(reader("id, ts, org_id org, actor, kind, target, result, detail", "actions where 1 = 1", "ts", numbered("id"), (r) => ({ type: "action", ts: r.ts, org: r.org, id: r.id, actor: r.actor, action: r.kind, target: r.target, result: r.result, detail: r.detail }))) },
  // what the command line removed; a run removed through the Hub is an action already
  { name: "removal", ...same(reader("id, ts, org_id org, actor, action, detail", "audit where action not like 'fixture.cleanup%' and action != 'run.remove'", "ts", numbered("id"), (r) => ({ type: "action", ts: r.ts, org: r.org, id: `removal/${r.id}`, actor: r.actor, action: r.action, result: "ok", detail: r.detail }))) },
  { name: "policy", happened: decided("ts"), arrived: decided("received_at") },
];

const csvCell = (v: string | number | null): string => {
  let t = v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t) && typeof v === "string") t = `'${t}`; // a spreadsheet must not run a cell somebody else wrote
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const PAGE = 500;
/** The records since a time, oldest first in each kind's own order merged by time, as text ready to write. */
export function* exportLines(sqlite: Database, o: { org?: string; since?: string }, format: Format): Generator<string> {
  if (format === "csv") yield `${FIELDS.join(",")}\n`;
  // just before `since`, so a record of that very moment is in
  const from: Mark = o.since ? [new Date(Date.parse(o.since)).toISOString(), ""] : ["", ""];
  const readers = SOURCES.map((s) => {
    let after = from, held: Page = [], done = false;
    const peek = () => {
      if (held.length === 0 && !done) {
        held = s.happened(sqlite, { org: o.org, after, limit: PAGE });
        done = held.length < PAGE;
        after = held.at(-1)?.mark ?? after;
      }
      return held[0];
    };
    return { peek, take: () => held.shift()! };
  });
  for (;;) {
    const next = readers.filter((r) => r.peek()).sort((a, b) => (a.peek()!.mark[0] < b.peek()!.mark[0] ? -1 : a.peek()!.mark[0] > b.peek()!.mark[0] ? 1 : 0))[0];
    if (!next) return;
    const { record } = next.take();
    yield format === "csv" ? `${FIELDS.map((f) => csvCell(record[f])).join(",")}\n` : `${JSON.stringify(record)}\n`;
  }
}
