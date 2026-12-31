// A1 CHANGE GRAPH: the `changes` projection. One Change folds the runs rows that carry its change_id and the change events (policy.decided,
// approval.recorded, deploy.recorded, change.linked) that belong to it. New file: no existing module owns the change projection, and runs.ts,
// reconcile.ts and db/prune.ts each re-fold a Change after they write runs (prune must not import the whole run read path of runs.ts).
// The fold reads runs rows, not raw run events, so a run whose events are gone still counts. Change events count only when they are inside the
// end-sealed prefix of a run that is attested and not tampered (review S3: a signed log). Any other change event (a running or unsigned run, a
// line after the seal, a change stream, which carries no signature) is listed with counted false and only ever reported as unsigned.
// C2 DELIVERY: one exception, a deploy.recorded in a change stream whose data is signed (source performed:loki, written by `loki deploy
// --execute` through loki-ts integrations/delivery.ts) counts when that signature verifies against the receipt key set the integrity check uses
// (integrity.ts pubkeysFromEnv). It stays in_signed_log false (it is not in a run log) and carries signed true. An observed pipeline deploy
// (source observed:*) has no signature and never counts.
// Cost (review M1): the runs of a Change are summed by SQL aggregates on the runs_change index and the few rows the fold names are read by
// ordered LIMIT 1 queries, so a fold never loads its member rows; its change events are found through the events_type_ts index. No query
// grows with the number of runs in its expression tree.
import { and, asc, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { canonicalIssueRef } from "../../../../loki-ts/src/engine10/events.ts";
import { CHANGE_EVENT_REQUIRED, CHANGE_STREAM_PREFIX, type EventEnvelope, type Obj } from "../../../../loki-ts/src/engine10/types.ts";
import type { Db } from "../db/migrate.ts";
import { changes, events, runners, runs } from "../db/schema.ts";
import type { RunnerKey } from "./routes/runners.ts";
import { endSealSeq, pubkeysFromEnv, readResult, SEAL_TYPES, type KeyResolver, type Lowered } from "./integrity.ts";
import { ownerOrg, tenantOf } from "../db/tenancy.ts";
import { PERFORMED_SOURCE, signatureHolds, signedBodyHash } from "../../../../loki-ts/src/integrations/delivery.ts";

export const CHANGE_TYPES: readonly string[] = Object.keys(CHANGE_EVENT_REQUIRED);
type RunRow = typeof runs.$inferSelect;
type EvRow = { sourceId: string; runId: string; seq: number; ts: string; type: string; data: unknown; receivedAt?: string };
export interface ChangeFact { source_id: string; run_id: string; seq: number; ts: string; type: string; data: Obj; change_id: string; from_stream: boolean; counted: boolean; in_signed_log: boolean; source: string; signed: boolean; not_counted_reason: string | null }

const str = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
const key = (s: string, r: string): string => `${s}\u0000${r}`;
const objOf = (x: unknown): Obj => (typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Obj) : {});
const evCols = { sourceId: events.sourceId, runId: events.runId, seq: events.seq, ts: events.ts, type: events.type, data: events.data, receivedAt: events.receivedAt };
const typesIn = (ts: readonly string[]): SQL => sql.join(ts.map((t) => sql`${t}`), sql`, `);

/** The seq of each run's end seal (integrity.ts endSealSeq); a run without one is absent. */
function endSeals(seals: EvRow[]): Map<string, number> {
  const by = new Map<string, EvRow[]>(), out = new Map<string, number>();
  for (const e of seals) { const k = key(e.sourceId, e.runId), l = by.get(k) ?? []; l.push(e); by.set(k, l); }
  for (const [k, l] of by) { const at = endSealSeq(l.sort((a, b) => a.seq - b.seq) as unknown as EventEnvelope[]); if (at !== null) out.set(k, at); }
  return out;
}

/** Each change event with the Change it belongs to and whether it counts. An event in a change stream must name its change; one in a run's log
 *  defaults to the run's change. */
function factsOf(evs: EvRow[], runOf: (s: string, r: string) => RunRow | undefined, seals: Map<string, number>, bound: (e: EvRow, d: Obj, changeId: string) => boolean = () => false, keys: KeyResolver, rekeyed: (id: string) => string = (id) => id): ChangeFact[] {
  const out: ChangeFact[] = [];
  for (const e of evs) {
    const data = objOf(e.data), stream = e.runId.startsWith(CHANGE_STREAM_PREFIX), run = stream ? undefined : runOf(e.sourceId, e.runId);
    const named = str(data.change_id), changeId = named ? (stream ? rekeyed(named) : named) : (stream ? null : (run?.changeId ?? e.runId));
    if (!changeId) continue;
    const cut = seals.get(key(e.sourceId, e.runId)), after = cut !== undefined && e.seq > cut;
    const signed = !stream && run !== undefined && run.tampered !== 1 && run.attested === 1 && cut !== undefined && !after; // review S3
    // C2: a performed deploy in a change stream counts when its signature holds, it carries a signed finished_at no later than its arrival plus
    // FUTURE_SKEW_MS (M2: an unsigned time never orders it) and it is bound to its sealing run (M3). signed says only that the signature holds.
    const performed = stream && e.type === "deploy.recorded" && data.source === PERFORMED_SOURCE;
    const sigOk = performed && signatureHolds(data, keys);
    const why = !performed ? null : !sigOk ? "the signature does not verify with a key this server holds" : !signedTimeOk(data, e.receivedAt) ? "no signed finished_at, or one later than its arrival plus 5 min"
      : !bound(e, data, changeId) ? "not bound to a sealing run of this Change (run_id and receipt_sha256)" : null;
    const delivered = performed && why === null;
    const source = str(data.source) ?? (stream ? "change_stream" : "run_log");
    const reason = signed || delivered ? null : performed ? why : stream && e.type === "deploy.recorded" && String(data.source ?? "").startsWith("observed:") ? "observed, never counted" : null;
    out.push({ source_id: e.sourceId, run_id: e.runId, seq: e.seq, ts: e.ts, type: e.type, data, change_id: changeId, from_stream: stream, counted: signed || delivered, in_signed_log: signed, source, signed: signed || sigOk, not_counted_reason: reason });
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts) || a.run_id.localeCompare(b.run_id) || a.seq - b.seq);
  // C2: a signed deploy copied into another event (another source, a later ts) is listed but counts once
  const sigs = new Map<string, string>();
  for (const f of out) {
    if (!f.from_stream || !f.counted) continue;
    // M1: the signed bytes, never the signature string (it has more than one spelling)
    const sig = signedBodyHash(f.data);
    // N2: a replay keeps signed (its signature does verify) and says what it repeats
    const first = sigs.get(sig);
    if (first) { f.counted = false; f.not_counted_reason = `replay of ${first}`; } else sigs.set(sig, `${f.source_id}/${f.run_id}/${f.seq}`);
  }
  return out;
}
/** C2: when a counted deploy happened. A run log line by its ts (inside the signed log); a stream deploy by its signed finished_at, which it must
 *  carry to count (signedTimeOk). Never an envelope ts, which is not signed. */
const deployAt = (f: ChangeFact): string => (f.from_stream ? String(f.data.finished_at) : f.ts);
/** A signed finished_at may be at most this far past the time the server received the event (clock skew between the deploying machine and the server). */
export const FUTURE_SKEW_MS = 5 * 60_000;
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
function signedTimeOk(d: Obj, receivedAt: string | undefined): boolean {
  const f = str(d.finished_at);
  if (!f || !ISO_Z.test(f) || !Number.isFinite(Date.parse(f))) return false;
  const got = receivedAt ? Date.parse(receivedAt) : Date.now();
  return Date.parse(f) <= (Number.isFinite(got) ? got : Date.now()) + FUTURE_SKEW_MS;
}
/** M2: at one finish time a failure outranks a rollback, and a rollback a success, so a failure is never hidden behind a success that ends at the same
 *  second; the same status at the same time is ordered by the signed body's hash, never by arrival order. */
const STATUS_RANK: Record<string, number> = { succeeded: 0, rolled_back: 1, failed: 2 };
const laterDeploy = (a: ChangeFact, b: ChangeFact): boolean => {
  const ta = Date.parse(deployAt(a)), tb = Date.parse(deployAt(b));
  if (ta !== tb) return ta > tb;
  const ra = STATUS_RANK[String(a.data.status)] ?? 3, rb = STATUS_RANK[String(b.data.status)] ?? 3;
  if (ra !== rb) return ra > rb;
  return signedBodyHash(a.data) > signedBodyHash(b.data);
};
/** The runner keys the store holds, the rows routes/runners.ts runnerKeys reads, through a Db handle. [] on a store without the columns. */
export function runnerKeyRows(db: Db): RunnerKey[] {
  try {
    const rows = db.select({ id: runners.id, name: runners.name, kid: runners.keyKid, jwk: runners.keyJwk, state: runners.keyState, stateAt: runners.keyStateAt })
      .from(runners).where(and(eq(runners.orgId, ""), isNotNull(runners.keyKid))).orderBy(asc(runners.id)).all();
    return rows.flatMap((r) => {
      try {
        const state: RunnerKey["state"] = r.state === "trusted" || r.state === "revoked" ? r.state : "claimed";
        return [{ id: r.id, name: r.name, kid: r.kid!, jwk: JSON.parse(r.jwk!), state, state_at: r.stateAt }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
/** The receipt key set of this Hub: the environment's keys and the runner keys the owner trusted. A kid revoked on any runner is left out. Read each time, so a revoke counts at once. */
export function hubKeys(db: Db): KeyResolver {
  const rows = runnerKeyRows(db);
  const revoked = new Set(rows.filter((k) => k.state === "revoked").map((k) => k.kid));
  return pubkeysFromEnv(rows.filter((k) => k.state === "trusted" && !revoked.has(k.kid)));
}

/** What a fold needs from the runs of one Change: sums and the few rows it names, never the member list. */
export interface MemberAgg {
  n: number; running: number; tampered: number; nullCost: number; cost: number; partialUsd: number; measured: number; total: number;
  input: number; output: number; cacheRead: number; cacheCreation: number; firstSeen: string | null; lastSeen: string | null;
  latest: RunRow | undefined; lastDone: RunRow | undefined; requestRef: string | null; prUrl: string | null;
}
/** The organisation a Change stays with: the one it has, else its first run's. Its row adds up that organisation's runs and events only, so a repository's
 *  later holder never appears in an earlier one's figures. No organisation and the owner's tenant count as one. */
function changeOrg(db: Db, changeId: string): { id: string | null; holds: (org: string | null) => boolean; runs: ReturnType<typeof and> } {
  const row = db.select({ o: changes.orgId }).from(changes).where(eq(changes.changeId, changeId)).get();
  const first = () => db.select({ o: runs.orgId }).from(runs).where(eq(runs.changeId, changeId)).orderBy(asc(sql`coalesce(${runs.startedAt}, '')`), asc(runs.runId)).limit(1).get();
  // a store whose tenancy tables are missing has no owner to tell apart; the fold must still be written
  let owner: string | null = null;
  // asked only when something here is stamped: on PostgreSQL a query on a missing table aborts the ingest transaction, caught or not
  const stamped = !!row?.o || !!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.changeId, changeId), isNotNull(runs.orgId))).limit(1).get();
  try { owner = stamped ? ownerOrg(db) : null; } catch { /* as tenantOf */ }
  const other = (org: string | null | undefined): string | null => (org && org !== owner ? org : null);
  // an owner's row stays the owner's while it has a run there, however early another holder's run started
  const ownRun = (): boolean => !!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.changeId, changeId), sql`coalesce(${runs.orgId}, '') in ('', ${owner ?? ""})`)).limit(1).get();
  const id = other(row?.o) ?? (row && ownRun() ? row.o : (first() ?? row)?.o ?? null), mine = other(id);
  const holds = (org: string | null): boolean => (mine ? org === mine : !org || org === owner);
  return { id, holds, runs: and(eq(runs.changeId, changeId), mine ? eq(runs.orgId, mine) : sql`coalesce(${runs.orgId}, '') in ('', ${owner ?? ""})`) };
}
/** The run a Change takes its word from: the last one that finished. */
function lastDoneOf(db: Db, changeId: string): RunRow | undefined {
  return db.select().from(runs).where(and(changeOrg(db, changeId).runs, isNotNull(runs.endedAt))).orderBy(desc(runs.endedAt), desc(runs.runId)).limit(1).get();
}
const readRow = (r: RunRow) => readResult({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1, reread: r.reread });
/** Why a Change reads lower than it was sealed: the last finished run's own. The changes table holds no column for it. */
export function changeLowered(db: Db, changeId: string): Lowered | null {
  const r = lastDoneOf(db, changeId);
  return r ? readRow(r).lowered : null;
}

function memberAgg(db: Db, changeId: string): MemberAgg {
  const m = changeOrg(db, changeId).runs;
  const a = db.select({
    n: sql<number>`count(*)`, running: sql<number>`coalesce(sum(case when ${runs.endedAt} is null then 1 else 0 end), 0)`, tampered: sql<number>`coalesce(max(${runs.tampered}), 0)`,
    nullCost: sql<number>`coalesce(sum(case when ${runs.costUsd} is null then 1 else 0 end), 0)`, cost: sql<number>`coalesce(sum(${runs.costUsd}), 0)`,
    partialUsd: sql<number>`coalesce(sum(${runs.partialUsd}), 0)`, measured: sql<number>`coalesce(sum(${runs.measuredSessions}), 0)`, total: sql<number>`coalesce(sum(${runs.totalSessions}), 0)`,
    input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)`, output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)`,
    cacheRead: sql<number>`coalesce(sum(${runs.cacheReadTokens}), 0)`, cacheCreation: sql<number>`coalesce(sum(${runs.cacheCreationTokens}), 0)`,
    firstSeen: sql<string | null>`min(${runs.startedAt})`, lastSeen: sql<string | null>`max(coalesce(${runs.lastEventAt}, ${runs.startedAt}))`,
  }).from(runs).where(m).get()!;
  const byStart = [desc(sql`coalesce(${runs.startedAt}, '')`), desc(runs.runId)];
  const latest = db.select().from(runs).where(m).orderBy(...byStart).limit(1).get();
  const lastDone = lastDoneOf(db, changeId);
  const requestRef = db.select({ r: runs.issueRef }).from(runs).where(and(m, isNotNull(runs.issueRef))).orderBy(asc(sql`coalesce(${runs.startedAt}, '')`), asc(runs.runId)).limit(1).get()?.r ?? null;
  const prUrl = db.select({ p: runs.prUrl }).from(runs).where(and(m, isNotNull(runs.prUrl))).orderBy(...byStart).limit(1).get()?.p ?? null;
  return { ...a, latest, lastDone, requestRef, prUrl };
}

const DEPLOY_STATUS = (s: string): string => (s === "succeeded" ? "deployed" : `deploy_${s.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`);

/** The changes row for one Change, or null when nothing belongs to it any more. */
export function foldChange(changeId: string, m: MemberAgg, facts: ChangeFact[]): typeof changes.$inferInsert | null {
  if (m.n === 0 && facts.length === 0) return null;
  const counted = facts.filter((f) => f.counted), link = (rel: string) => counted.findLast((f) => f.type === "change.linked" && f.data.rel === rel);
  const pr = link("pr"), deploy = counted.filter((f) => f.type === "deploy.recorded").reduce<ChangeFact | undefined>((a, f) => (a === undefined || laterDeploy(f, a) ? f : a), undefined);
  const prUrl = m.prUrl ?? (pr ? (str(pr.data.url) ?? str(pr.data.ref)) : null);
  const status = m.running > 0 ? "running" : deploy ? DEPLOY_STATUS(String(deploy.data.status)) : prUrl ? "pr_opened" : m.n ? "completed" : "recorded";
  const seen = [m.firstSeen, m.lastSeen, ...facts.map((f) => f.ts)].filter((t): t is string => !!t).sort();
  return {
    changeId,
    requestRef: m.requestRef ?? str(link("request")?.data.ref),
    repo: m.latest?.originRepo ?? null, status, prUrl,
    verdict: m.lastDone ? readRow(m.lastDone).word : null,
    lastRunId: m.latest?.runId ?? null, lastSourceId: m.latest?.sourceId ?? null,
    runCount: m.n, tampered: Number(m.tampered > 0),
    costUsd: m.n > 0 && m.nullCost === 0 ? m.cost : null, // never a fake sum: one unpriced run makes it unknown
    partialUsd: m.partialUsd, measuredSessions: m.measured, totalSessions: m.total,
    inputTokens: m.input, outputTokens: m.output, cacheReadTokens: m.cacheRead, cacheCreationTokens: m.cacheCreation,
    decisionCount: counted.filter((f) => f.type === "policy.decided").length, approvalCount: counted.filter((f) => f.type === "approval.recorded").length,
    deployStatus: deploy ? String(deploy.data.status) : null, deployEnv: deploy ? String(deploy.data.environment) : null, deployAt: deploy ? deployAt(deploy) : null,
    firstSeen: seen[0] ?? null, lastSeen: seen[seen.length - 1] ?? null,
  };
}

/** The change events of one Change: those in its runs' logs (a row-value subquery on runs_change, never an OR per run) and those naming it. */
export function changeFacts(db: Db, changeId: string): ChangeFact[] {
  const members = sql`(${events.sourceId}, ${events.runId}) in (select source_id, run_id from runs where change_id = ${changeId})`;
  // A stream event written before a run was joined to its issue's Change names that run's old id; it belongs to the Change the run is in now.
  const named = sql`(json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id') = ${changeId} or json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id') in (select run_id from runs where change_id = ${changeId} and run_id != ${changeId}))`;
  const evs = db.select(evCols).from(events).where(and(inArray(events.type, [...CHANGE_TYPES]), sql`(${members} or ${named})`)).orderBy(asc(events.seq)).all();
  if (evs.length === 0) return [];
  // the runs that hold these events, and their seal lines: bounded by the number of change events, not by the number of runs in the Change
  const holders = sql`(select distinct source_id, run_id from events where type in (${typesIn(CHANGE_TYPES)}) and ((source_id, run_id) in (select source_id, run_id from runs where change_id = ${changeId}) or json_extract(case when json_valid(data) then data end, '$.change_id') = ${changeId} or json_extract(case when json_valid(data) then data end, '$.change_id') in (select run_id from runs where change_id = ${changeId} and run_id != ${changeId})))`;
  const runMap = new Map(db.select().from(runs).where(sql`(${runs.sourceId}, ${runs.runId}) in ${holders}`).all().map((r) => [key(r.sourceId, r.runId), r]));
  const seals = db.select(evCols).from(events).where(and(inArray(events.type, SEAL_TYPES), sql`(${events.sourceId}, ${events.runId}) in ${holders}`)).all();
  const rekeyed = (id: string): string => db.select({ c: runs.changeId }).from(runs).where(and(eq(runs.runId, id), sql`${runs.changeId} != ${runs.runId}`)).limit(1).get()?.c ?? id;
  // Another organisation's events are not this Change's: by the run that holds one, and for a change stream by the run it names.
  const org = changeOrg(db, changeId);
  const foreign = (source: string, run: unknown): boolean => typeof run === "string" && db.select({ o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).all().some((r) => !org.holds(r.o));
  return factsOf(evs, (s, r) => runMap.get(key(s, r)), endSeals(seals), sealingRunBinds(db, evs), hubKeys(db), rekeyed).filter((f) => f.change_id === changeId && !foreign(f.source_id, f.run_id) && !foreign(f.source_id, (f.data as Obj).run_id));
}

/** M3: a stream deploy counts on a Change only through the run that sealed its commit. The runs projection holds no head sha, so the server cannot
 *  compare the commit itself; the signed event names the sealing run (run_id) and that run's receipt digest (receipt_sha256), and it binds when the
 *  run is in the same source, belongs to the Change the event names, is attested and untampered, and its receipt.sealed inside the end-sealed
 *  prefix carries that digest. The commit is bound to that receipt by the writer, which checked receipt.head_sha against it (and the receipt
 *  signature, delivery.ts). Cost: one lookup of the named runs and their seal lines, bounded by the number of stream deploy events. */
function sealingRunBinds(db: Db, evs: EvRow[]): (e: EvRow, d: Obj, changeId: string) => boolean {
  const named = evs.filter((e) => e.type === "deploy.recorded" && e.runId.startsWith(CHANGE_STREAM_PREFIX)).map((e) => ({ s: e.sourceId, r: str(objOf(e.data).run_id) }))
    .filter((x): x is { s: string; r: string } => x.r !== null);
  if (named.length === 0) return () => false;
  const pairs = sql.join([...new Map(named.map((x) => [key(x.s, x.r), x])).values()].map((x) => sql`(${x.s}, ${x.r})`), sql`, `);
  const rows = new Map(db.select().from(runs).where(sql`(${runs.sourceId}, ${runs.runId}) in (values ${pairs})`).all().map((r) => [key(r.sourceId, r.runId), r]));
  const sealEvs = db.select(evCols).from(events).where(and(inArray(events.type, SEAL_TYPES), sql`(${events.sourceId}, ${events.runId}) in (values ${pairs})`)).all();
  const cuts = endSeals(sealEvs);
  return (e, d, changeId) => {
    const rid = str(d.run_id), digest = str(d.receipt_sha256);
    if (!rid || !digest) return false;
    const k = key(e.sourceId, rid), run = rows.get(k), cut = cuts.get(k);
    if (!run || run.changeId !== changeId || run.attested !== 1 || run.tampered === 1 || cut === undefined) return false;
    return sealEvs.some((x) => x.type === "receipt.sealed" && x.sourceId === e.sourceId && x.runId === rid && x.seq <= cut && objOf(x.data).receipt_sha256 === digest);
  };
}

/** Re-folds one Change (deletes its row when nothing belongs to it). Callers run it inside the transaction that wrote the runs rows. */
export function rebuildChange(db: Db, changeId: string, mode?: "new-owner"): void {
  const members = memberAgg(db, changeId), facts = changeFacts(db, changeId);
  const folded = foldChange(changeId, members, facts);
  if (mode === "new-owner") {
    if (!folded || members.n !== 1 || members.latest?.runId !== changeId || members.latest.orgId !== null || facts.length)
      throw new Error("Owner-only ingest cannot join an existing Change.");
    db.insert(changes).values({ ...folded, orgId: null }).run();
    return;
  }
  if (!folded) { db.delete(changes).where(eq(changes.changeId, changeId)).run(); return; }
  const org = changeOrg(db, changeId);
  const row = { ...folded, orgId: (members.n ? org.id : null) ?? tenantOf(db, folded.repo) };
  db.insert(changes).values(row).onConflictDoUpdate({ target: changes.changeId, set: row }).run();
}

/** rebuildChange for a caller that must not fail because of it (ingest, prune, reconcile): a failure is one stderr line and the Change waits for the
 *  next boot sync; the runs and events the caller wrote stay written (the fold is a savepoint of its own inside the caller's transaction). */
export function refoldSafely(db: Db, changeId: string): void {
  try { db.transaction((tx) => rebuildChange(tx as unknown as Db, changeId)); } catch (err) {
    try { process.stderr.write(`loki-control: change ${changeId} not re-folded (the next start re-folds it): ${err instanceof Error ? err.message : String(err)}\n`); } catch { /* nothing more */ }
  }
}

/** The change ids the change events of one event list name (data.change_id). */
export const namedChangeIds = (evs: readonly { type: string; data: Obj }[]): string[] =>
  [...new Set(evs.filter((e) => CHANGE_TYPES.includes(e.type)).map((e) => str(e.data.change_id)).filter((x): x is string => x !== null))];

/** Boot sync, after recomputeLegacy. (1) A runs row with no change_id (written by an older Loki, which knows no change_id) gets one from fillRun,
 *  the run projection, or its run id when its events are gone. (2) Every Change is folded again from the store with the same rebuildChange the
 *  ingest path uses, in chunked transactions, and rows of Changes nothing names any more are removed. Returns the number of Changes. */
export function syncChanges(db: Db, fillRun: (db: Db, sourceId: string, runId: string) => boolean, full: boolean = process.env.LOKI_CP_REFOLD === "1"): number {
  // Boot cost must not grow with the store (review: re-folding every Change on every start took 2.4 s at 4000 runs and minutes with many
  // change events, past the 5 s the dashboard waits). A start folds only what is new to this code: the Changes of runs it had to fill, and
  // Changes whose runs exist with no projected row. Ingest, prune and reconcile keep every other Change current. LOKI_CP_REFOLD=1 re-folds all.
  const touched = new Set<string>();
  for (;;) {
    const rows = db.select({ s: runs.sourceId, r: runs.runId }).from(runs).where(sql`${runs.changeId} is null`).limit(200).all();
    if (rows.length === 0) break;
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      for (const x of rows) {
        if (!fillRun(t, x.s, x.r)) t.update(runs).set({ changeId: x.r }).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).run();
        const c = t.select({ c: runs.changeId }).from(runs).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).get()?.c;
        if (c) touched.add(c);
      }
    });
  }
  // (1b) A row an older Hub wrote for an issue run keyed it by its own run id, so one issue was several Changes with several totals. Each such row is projected
  // again once (runs.ts projectRun now keys it by its issue); both the old and the new Change are folded below, which removes the old one when it is empty.
  const own = db.select({ s: runs.sourceId, r: runs.runId, i: runs.issueRef, o: runs.originRepo }).from(runs).where(sql`${runs.issueRef} is not null and ${runs.changeId} = ${runs.runId}`).all()
    .filter((x) => x.i !== null && canonicalIssueRef(x.i, x.o) !== null);
  for (let i = 0; i < own.length; i += 200) db.transaction((tx) => {
    const t = tx as unknown as Db;
    for (const x of own.slice(i, i + 200)) { fillRun(t, x.s, x.r); touched.add(x.r); const c = t.select({ c: runs.changeId }).from(runs).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).get()?.c; if (c) touched.add(c); }
  });
  if (full) {
    for (const c of db.selectDistinct({ c: runs.changeId }).from(runs).all()) if (c.c) touched.add(c.c);
    for (const c of db.select({ c: sql<string | null>`json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id')` }).from(events).where(inArray(events.type, [...CHANGE_TYPES])).all()) if (typeof c.c === "string" && c.c !== "") touched.add(c.c);
    for (const c of db.select({ c: changes.changeId }).from(changes).all()) touched.add(c.c);
  } else {
    for (const c of db.selectDistinct({ c: runs.changeId }).from(runs).where(sql`${runs.changeId} is not null and ${runs.changeId} not in (select change_id from changes)`).all()) if (c.c) touched.add(c.c);
  }
  const list = [...touched];
  for (let i = 0; i < list.length; i += 200) db.transaction((tx) => {
    for (const id of list.slice(i, i + 200)) { try { rebuildChange(tx as unknown as Db, id); } catch (err) { process.stderr.write(`loki-control: change ${id} not folded at start: ${err instanceof Error ? err.message : String(err)}\n`); } }
  });
  return list.length;
}
