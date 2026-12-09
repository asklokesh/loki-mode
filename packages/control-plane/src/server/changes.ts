// A1 CHANGE GRAPH: the `changes` projection. One Change folds the runs rows that carry its change_id and the change events (policy.decided,
// approval.recorded, deploy.recorded, change.linked) that belong to it. New file: no existing module owns the change projection, and runs.ts,
// reconcile.ts and db/prune.ts each re-fold a Change after they write runs (prune must not import the whole run read path of runs.ts).
// The fold reads runs rows, not raw run events, so a run whose events are gone still counts. Change events count only when they are inside the
// authenticated prefix of a run that is not tampered (the rule projectRun applies to the verdict) or come from a change stream (types.ts).
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { CHANGE_EVENT_REQUIRED, CHANGE_STREAM_PREFIX, type Obj } from "../../../../loki-ts/src/engine10/types.ts";
import type { Db } from "../db/migrate.ts";
import { changes, events, runs } from "../db/schema.ts";

export const CHANGE_TYPES: readonly string[] = Object.keys(CHANGE_EVENT_REQUIRED);
const SEAL_TYPES = ["log.sealed", "receipt.sealed"];
type RunRow = typeof runs.$inferSelect;
type EvRow = { sourceId: string; runId: string; seq: number; ts: string; type: string; data: unknown };
export interface ChangeFact { source_id: string; run_id: string; seq: number; ts: string; type: string; data: Obj; change_id: string; from_stream: boolean; counted: boolean; in_signed_log: boolean }

const str = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
const key = (s: string, r: string): string => `${s}\u0000${r}`;
const objOf = (x: unknown): Obj => (typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Obj) : {});

/** The seq of each run's end seal (a log.sealed whose previous line is not receipt.sealed, integrity.ts isCheckpoint); a run without one is absent. */
function endSeals(seals: EvRow[]): Map<string, number> {
  const receiptAt = new Set(seals.filter((e) => e.type === "receipt.sealed").map((e) => `${key(e.sourceId, e.runId)}\u0000${e.seq}`));
  const out = new Map<string, number>();
  for (const e of seals) {
    if (e.type !== "log.sealed" || receiptAt.has(`${key(e.sourceId, e.runId)}\u0000${e.seq - 1}`)) continue;
    const k = key(e.sourceId, e.runId), prev = out.get(k);
    if (prev === undefined || e.seq < prev) out.set(k, e.seq);
  }
  return out;
}

/** Each change event with the Change it belongs to and whether it counts. An event in a change stream must name its change; one in a run's log
 *  defaults to the run's change. */
function factsOf(evs: EvRow[], runOf: (s: string, r: string) => RunRow | undefined, seals: Map<string, number>): ChangeFact[] {
  const out: ChangeFact[] = [];
  for (const e of evs) {
    const data = objOf(e.data), stream = e.runId.startsWith(CHANGE_STREAM_PREFIX), run = stream ? undefined : runOf(e.sourceId, e.runId);
    const changeId = str(data.change_id) ?? (stream ? null : (run?.changeId ?? e.runId));
    if (!changeId) continue;
    const cut = seals.get(key(e.sourceId, e.runId)), after = cut !== undefined && e.seq > cut, tampered = run?.tampered === 1;
    out.push({ source_id: e.sourceId, run_id: e.runId, seq: e.seq, ts: e.ts, type: e.type, data, change_id: changeId, from_stream: stream, counted: !tampered && !after, in_signed_log: !stream && cut !== undefined && !after && !tampered });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts) || a.run_id.localeCompare(b.run_id) || a.seq - b.seq);
}

const DEPLOY_STATUS = (s: string): string => (s === "succeeded" ? "deployed" : `deploy_${s.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`);

/** The changes row for one Change, or null when nothing belongs to it any more. */
export function foldChange(changeId: string, members: RunRow[], facts: ChangeFact[]): typeof changes.$inferInsert | null {
  if (members.length === 0 && facts.length === 0) return null;
  const byStart = [...members].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.runId.localeCompare(b.runId));
  const done = byStart.filter((r) => r.endedAt).sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? "") || a.runId.localeCompare(b.runId));
  const latest = byStart[byStart.length - 1], lastDone = done[done.length - 1];
  const counted = facts.filter((f) => f.counted), link = (rel: string) => counted.findLast((f) => f.type === "change.linked" && f.data.rel === rel);
  const pr = link("pr"), deploy = counted.findLast((f) => f.type === "deploy.recorded");
  const prUrl = byStart.findLast((r) => r.prUrl)?.prUrl ?? (pr ? (str(pr.data.url) ?? str(pr.data.ref)) : null);
  const status = members.some((r) => !r.endedAt) ? "running" : deploy ? DEPLOY_STATUS(String(deploy.data.status)) : prUrl ? "pr_opened" : members.length ? "completed" : "recorded";
  const sum = (f: (r: RunRow) => number) => members.reduce((n, r) => n + f(r), 0);
  const times = (xs: (string | null | undefined)[]) => xs.filter((t): t is string => !!t).sort();
  const seen = times([...members.flatMap((r) => [r.startedAt, r.lastEventAt]), ...facts.map((f) => f.ts)]);
  return {
    changeId,
    requestRef: byStart.find((r) => r.issueRef)?.issueRef ?? str(link("request")?.data.ref),
    repo: latest?.originRepo ?? null, status, prUrl,
    verdict: lastDone?.verdict ?? null, lastRunId: latest?.runId ?? null, lastSourceId: latest?.sourceId ?? null,
    runCount: members.length, tampered: Number(members.some((r) => r.tampered === 1)),
    costUsd: members.length > 0 && members.every((r) => r.costUsd !== null) ? sum((r) => r.costUsd ?? 0) : null, // never a fake sum: one unpriced run makes it unknown
    partialUsd: sum((r) => r.partialUsd), measuredSessions: sum((r) => r.measuredSessions), totalSessions: sum((r) => r.totalSessions),
    inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens), cacheReadTokens: sum((r) => r.cacheReadTokens), cacheCreationTokens: sum((r) => r.cacheCreationTokens),
    decisionCount: counted.filter((f) => f.type === "policy.decided").length, approvalCount: counted.filter((f) => f.type === "approval.recorded").length,
    deployStatus: deploy ? String(deploy.data.status) : null, deployEnv: deploy ? String(deploy.data.environment) : null, deployAt: deploy?.ts ?? null,
    firstSeen: seen[0] ?? null, lastSeen: seen[seen.length - 1] ?? null,
  };
}

const pairsWhere = (pairs: { sourceId: string; runId: string }[]): SQL | undefined =>
  pairs.length ? or(...pairs.map((p) => and(eq(events.sourceId, p.sourceId), eq(events.runId, p.runId)))) : undefined;

/** The runs rows and change facts of one Change, read from the store. */
export function changeParts(db: Db, changeId: string): { members: RunRow[]; facts: ChangeFact[] } {
  const members = db.select().from(runs).where(eq(runs.changeId, changeId)).all();
  const named = sql`json_extract(${events.data}, '$.change_id') = ${changeId}`;
  const evs = db.select({ sourceId: events.sourceId, runId: events.runId, seq: events.seq, ts: events.ts, type: events.type, data: events.data }).from(events)
    .where(and(inArray(events.type, [...CHANGE_TYPES]), or(named, pairsWhere(members)))).orderBy(asc(events.seq)).all();
  const runMap = new Map(members.map((r) => [key(r.sourceId, r.runId), r]));
  const holders = [...new Map(evs.filter((e) => !e.runId.startsWith(CHANGE_STREAM_PREFIX)).map((e) => [key(e.sourceId, e.runId), { sourceId: e.sourceId, runId: e.runId }])).values()];
  for (const h of holders.filter((h) => !runMap.has(key(h.sourceId, h.runId)))) {
    const r = db.select().from(runs).where(and(eq(runs.sourceId, h.sourceId), eq(runs.runId, h.runId))).get();
    if (r) runMap.set(key(r.sourceId, r.runId), r);
  }
  const seals = holders.length ? db.select({ sourceId: events.sourceId, runId: events.runId, seq: events.seq, ts: events.ts, type: events.type, data: events.data }).from(events)
    .where(and(inArray(events.type, SEAL_TYPES), pairsWhere(holders))).all() : [];
  const facts = factsOf(evs, (s, r) => runMap.get(key(s, r)), endSeals(seals)).filter((f) => f.change_id === changeId);
  return { members, facts };
}

/** Re-folds one Change (deletes its row when nothing belongs to it). Callers run it inside the transaction that wrote the runs rows. */
export function rebuildChange(db: Db, changeId: string): void {
  const p = changeParts(db, changeId), row = foldChange(changeId, p.members, p.facts);
  if (!row) { db.delete(changes).where(eq(changes.changeId, changeId)).run(); return; }
  db.insert(changes).values(row).onConflictDoUpdate({ target: changes.changeId, set: row }).run();
}

/** The change ids the change events of one event list name (data.change_id). */
export const namedChangeIds = (evs: readonly { type: string; data: Obj }[]): string[] =>
  [...new Set(evs.filter((e) => CHANGE_TYPES.includes(e.type)).map((e) => str(e.data.change_id)).filter((x): x is string => x !== null))];

/** Boot sync, after recomputeLegacy. (1) A runs row with no change_id (written by an older Loki, which knows no change_id) gets one from fillRun,
 *  the run projection, or its run id when its events are gone. (2) Every Change is folded again from the store in one transaction, so rows an older
 *  Loki or a direct prune changed are never left stale. Returns the number of Changes. */
export function syncChanges(db: Db, fillRun: (db: Db, sourceId: string, runId: string) => boolean): number {
  for (;;) {
    const rows = db.select({ s: runs.sourceId, r: runs.runId }).from(runs).where(sql`${runs.changeId} is null`).limit(200).all();
    if (rows.length === 0) break;
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      for (const x of rows) if (!fillRun(t, x.s, x.r)) t.update(runs).set({ changeId: x.r }).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).run();
    });
  }
  const all = db.select().from(runs).all();
  const runMap = new Map(all.map((r) => [key(r.sourceId, r.runId), r]));
  const evs = db.select({ sourceId: events.sourceId, runId: events.runId, seq: events.seq, ts: events.ts, type: events.type, data: events.data }).from(events).where(inArray(events.type, [...CHANGE_TYPES])).all();
  const seals = evs.length ? db.select({ sourceId: events.sourceId, runId: events.runId, seq: events.seq, ts: events.ts, type: events.type, data: events.data }).from(events).where(inArray(events.type, SEAL_TYPES)).all() : [];
  const facts = factsOf(evs, (s, r) => runMap.get(key(s, r)), endSeals(seals));
  const members = new Map<string, RunRow[]>(), factsBy = new Map<string, ChangeFact[]>();
  for (const r of all) { const id = r.changeId ?? r.runId; members.set(id, [...(members.get(id) ?? []), r]); }
  for (const f of facts) factsBy.set(f.change_id, [...(factsBy.get(f.change_id) ?? []), f]);
  const ids = new Set([...members.keys(), ...factsBy.keys()]);
  db.transaction((tx) => {
    tx.delete(changes).run();
    for (const id of ids) { const row = foldChange(id, members.get(id) ?? [], factsBy.get(id) ?? []); if (row) tx.insert(changes).values(row).run(); }
  });
  return ids.size;
}
