import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { validateEnvelope } from "../../../../loki-ts/src/engine10/events.ts";
import { CHANGE_STREAM_PREFIX, type EventEnvelope } from "../../../../loki-ts/src/engine10/types.ts";
import { redactEnvelope } from "../../../../loki-ts/src/util/redact.ts";
import type { Db } from "../db/migrate.ts";
import { changes, events, localRepos, runs, sources } from "../db/schema.ts";
import { pastRetention, retiredStream } from "../db/prune.ts";
import { assignedTenant, ingestTenancy, outsideItem, pinnedElsewhere } from "../db/tenancy.ts";
import { currentActor } from "./actor.ts";
import { TEST_RUN_ID, tempRoots, underTemp } from "../db/fixture-cleanup.ts";
import { rebuildRun } from "./runs.ts";

export const MAX_EVENTS = 500;

export type IngestResult =
  | { status: 200; body: { accepted: number; duplicate: number; conflict: number; last_seq: number; /** events of a run the organisation keeps no longer: taken and dropped */ expired?: number } }
  | { status: 400 | 403; body: { error: string } }
  | { status: 409; body: { accepted: number; duplicate: number; conflict: number; last_seq: number; error: string } };

/** True when a run token sends events of a run that is another organisation's than its item: one this Hub already holds there, or a new one whose start names
 *  a repository held there. A run that recorded no repository is in the owner's organisation whoever ran it, so it is not told apart here. */
export function strayRun(db: Db, item: string, body: unknown): boolean {
  const b = body as { source?: unknown; source_id?: unknown; run_id?: unknown; events?: unknown } | null, source = b?.source ?? b?.source_id;
  if (typeof source !== "string" || typeof b?.run_id !== "string") return false;
  const known = db.select({ org: runs.orgId, repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, b.run_id))).get();
  if (known?.repo) return outsideItem(db, item, known.org);
  return (Array.isArray(b.events) ? b.events : []).some((e: { type?: unknown; data?: { origin_repo?: unknown } } | null) => e?.type === "run.started" && typeof e.data?.origin_repo === "string" && outsideItem(db, item, assignedTenant(db, e.data.origin_repo)));
}

/** Body: {source, run_id, events: EventEnvelope[]}. Event id = source:run:seq; same id and same hash is a no-op, a different hash is a 409 that flags the run and never overwrites. */
export function ingest(db: Db, body: unknown, localOwnerStart = false): IngestResult {
  const b = body as { source?: unknown; source_id?: unknown; run_id?: unknown; events?: unknown } | null;
  const sourceId = b?.source ?? b?.source_id;
  if (typeof sourceId !== "string" || !sourceId || typeof b?.run_id !== "string" || !b.run_id) return { status: 400, body: { error: "source and run_id required" } };
  const runId = b.run_id;
  // A3b: test suites once leaked fixture runs into a real control.db. A source rooted under a temp dir, or a test run-id prefix, is never real history.
  if (TEST_RUN_ID.test(runId)) return { status: 400, body: { error: `run_id ${runId} looks like a test fixture (e37-, e10-sig, e10-sg); refusing to ingest it` } };
  const repoPath = db.select({ p: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, sourceId)).get()?.p;
  if (repoPath && process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES !== "1" && underTemp(repoPath, tempRoots())) return { status: 400, body: { error: "source is a repo under a temp directory (a test fixture); refusing to ingest it" } };
  if (!Array.isArray(b.events) || b.events.length > MAX_EVENTS) return { status: 400, body: { error: `events must be an array of at most ${MAX_EVENTS}` } };

  const rows: { e: EventEnvelope; json: string; sha: string }[] = [];
  for (const [i, raw] of b.events.entries()) {
    const bad = validateEnvelope(raw);
    if (bad) return { status: 400, body: { error: `events[${i}]: ${bad}` } };
    const e = redactEnvelope(raw as EventEnvelope); // redacted again server-side with the engine writer's rule (Q17-05b: seal crypto fields keep their bytes)
    if (e.run !== runId) return { status: 400, body: { error: `events[${i}]: run does not match run_id` } };
    const json = JSON.stringify(e);
    rows.push({ e, json, sha: createHash("sha256").update(json).digest("hex") });
  }

  // Refuse before the ordinary organisation-wide expiry shortcut as well.
  if (retiredStream(db.$client, sourceId, runId)) return { status: 400, body: { error: "The run, parent or log is no longer retained." } };

  // A separate advisory stream preserves the parent run's signed log and never creates a run.
  const queue = runId.startsWith("merge-queue-");
  if (queue) {
    const parent = runId.slice("merge-queue-".length);
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(parent) || rows.some(r => r.e.type !== "merge_queue.observed") ||
        !db.select({ id: runs.runId }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, parent))).get() ||
        db.select({ id: runs.runId }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).get())
      return { status: 400, body: { error: "Queue observations require an existing parent run and a dedicated stream." } };
  } else if (rows.some(r => r.e.type === "merge_queue.observed")) {
    return { status: 400, body: { error: "Send queue observations on their own stream." } };
  }
  // #992: a runner that still holds an old log must not bring back what retention removed; the run's own end says how old it is
  const known = db.select({ org: runs.orgId, ended: runs.endedAt }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).get();
  const repo = rows.find((r) => r.e.type === "run.started")?.e.data.origin_repo, over = known ? known.ended !== null : rows.some((r) => r.e.type === "run.completed");
  // Region pin (db/tenancy.ts): records of an organisation pinned elsewhere are not stored here. The sender keeps them and sends them again.
  const pinned = pinnedElsewhere(db.$client);
  if (pinned.size > 0) {
    const parent = queue ? db.select({ org: runs.orgId }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId.slice("merge-queue-".length)))).get()?.org : null;
    const named = rows.map((r) => r.e.data.change_id).filter((x): x is string => typeof x === "string"); // a change stream names no repository
    const held = named.length ? db.select({ org: changes.orgId }).from(changes).where(and(inArray(changes.changeId, named), inArray(changes.orgId, [...pinned.keys()]))).limit(1).get()?.org : null;
    const no = pinned.get(held ?? known?.org ?? parent ?? assignedTenant(db, typeof repo === "string" ? repo : null) ?? "");
    if (no) return { status: 403, body: { error: `${no}.` } };
  }
  if (over && rows.length > 0 && pastRetention(db.$client, known ? known.org : assignedTenant(db, typeof repo === "string" ? repo : null), rows.map((r) => r.e.ts).reduce((a, b) => (a > b ? a : b)))) return { status: 200, body: { accepted: 0, duplicate: 0, conflict: 0, last_seq: Math.max(...rows.map((r) => r.e.seq)), expired: rows.length } };

  const now = new Date().toISOString();
  let accepted = 0, duplicate = 0, conflict = 0, removed = false, ownerOnlyRefused = false;
  db.transaction((tx) => {
    // Check inside the same writer transaction as insertion. The marker is
    // independent of the batch contents, including a partial run or an advisory.
    if (retiredStream(db.$client, sourceId, runId)) {
      removed = true;
      return;
    }
    const tenancy = ingestTenancy(db.$client);
    if (tenancy === "absent") {
      // Compatibility for the machine owner's fresh standalone start only.
      // Never append to an existing stream or adopt another run's Change.
      const actor = currentActor(), first = rows[0]?.e;
      if (!localOwnerStart || actor?.kind !== "owner" || actor.browser !== undefined || queue || runId.startsWith(CHANGE_STREAM_PREFIX) ||
          rows.length !== 1 || first?.type !== "run.started" || first.seq !== 0 || first.data.issue_ref ||
          (first.data.change_id != null && first.data.change_id !== runId) ||
          tx.select({ id: events.runId }).from(events).where(eq(events.runId, runId)).limit(1).get() ||
          tx.select({ id: runs.runId }).from(runs).where(sql`${runs.runId} = ${runId} or ${runs.changeId} = ${runId}`).limit(1).get() ||
          tx.select({ id: changes.changeId }).from(changes).where(eq(changes.changeId, runId)).get()) {
        ownerOnlyRefused = true;
        return;
      }
    }
    if (queue) {
      const parent = runId.slice("merge-queue-".length);
      const held = tx.select({ org: runs.orgId, ended: runs.endedAt, last: runs.lastEventAt }).from(runs)
        .where(and(eq(runs.sourceId, sourceId), eq(runs.runId, parent))).get();
      if (!held || (held.ended && held.last && pastRetention(db.$client, held.org, held.last))) {
        removed = true;
        return;
      }
    }
    const source = tx.insert(sources).values({ id: sourceId, firstSeen: now, lastSeen: now });
    if (tenancy === "absent") source.onConflictDoNothing({ target: sources.id }).run();
    else source.onConflictDoUpdate({ target: sources.id, set: { lastSeen: now } }).run();
    // one look-up and one insert for the whole body (at most MAX_EVENTS), not two round trips for each event
    const held = new Map(rows.length === 0 ? [] : tx.select({ seq: events.seq, sha: events.lineSha256 }).from(events)
      .where(and(eq(events.sourceId, sourceId), eq(events.runId, runId), inArray(events.seq, rows.map((x) => x.e.seq)))).all().map((r) => [r.seq, r.sha] as const));
    const fresh: (typeof events.$inferInsert)[] = [];
    for (const { e, sha } of rows) {
      // a number the same body named already counts as stored: the first one is kept
      const prior = held.get(e.seq);
      if (prior !== undefined) { if (prior === sha) duplicate++; else conflict++; continue; }
      held.set(e.seq, sha);
      fresh.push({ sourceId, runId, seq: e.seq, ts: e.ts, type: e.type, stage: e.stage, data: e.data, lineSha256: sha, receivedAt: now });
    }
    if (fresh.length > 0) tx.insert(events).values(fresh).run();
    accepted = fresh.length;
    if (accepted > 0 && !queue) rebuildRun(tx as unknown as Db, sourceId, runId, tenancy);
    if (conflict > 0) tx.update(runs).set({ conflict: 1 }).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).run();
  });
  if (ownerOnlyRefused) return { status: 403, body: { error: "Restore the Hub tenancy schema before ingesting this stream." } };
  if (removed) return { status: 400, body: { error: "The run, parent or log is no longer retained." } };
  const last = db.select({ m: sql<number | null>`max(${events.seq})` }).from(events).where(and(eq(events.sourceId, sourceId), eq(events.runId, runId))).get()?.m ?? -1;
  const out = { accepted, duplicate, conflict, last_seq: last };
  return conflict > 0 ? { status: 409, body: { ...out, error: "conflicting content for an existing event id" } } : { status: 200, body: out };
}
