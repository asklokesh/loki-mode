// A3e (L6): a local run with no live worker PID, no terminal event and no new event for a grace period is shown as stopped, not "Running" forever.
// The worker PID is the one the supervisor recorded in <run dir>/run.pid (verified by start time, never matched by name). A run whose repo is not on
// this machine cannot be checked and is left alone. The runs row is a projection: a later event for the run rebuilds it, so a revived run recovers.
// A run that a restart of the computer cut off may go on by itself, behind the organisation switch after_restart (off until a person turns it on).
import { realpathSync } from "node:fs";
import { uptime } from "node:os";
import { join, resolve, sep } from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import { verifyRunPid } from "../../../../loki-ts/src/util/run_pid.ts";
import type { Db } from "../db/migrate.ts";
import { events, localRepos, runs } from "../db/schema.ts";
import { startRight } from "../db/tenancy.ts";
import { currentLabel } from "../../../../loki-ts/src/engine10/types.ts";
import { audit } from "./audit.ts";
import { refoldSafely } from "./changes.ts";
import { actHere } from "./routes/control.ts";
import { itemOfRun, queueSettings } from "./routes/queue.ts";
import { switchOn } from "./routes/switches.ts";
import { stoppedFor } from "./stopper.ts";

export const STOPPED_VERDICT = "STOPPED";
export const STOPPED_REASON = "stopped (no longer running)";
export const STALE_GRACE_MS = 120_000;
export const CUT_REASON = "cut off when this computer restarted";
export const CUT_GOES_ON = "Cut off when this computer restarted. Loki goes on with it by itself.";
export const CUT_AGAIN = "Loki went on with it after a restart and it stopped again before it finished a step. It waits for you.";
export const cutFailed = (why: string): string => `Loki could not go on with it after the restart: ${why.replace(/[.\s]+$/, "")}.`;

export interface CutRun { sourceId: string; runId: string; orgId: string | null; changeId: string | null; lastEventAt: string; settled: number }

export function reconcileDeadRuns(db: Db, o: { now?: number; graceMs?: number; verify?: typeof verifyRunPid; /** when this computer started */ bootAt?: number; /** told of each run this call ended because a restart cut it off */ cut?: (r: CutRun) => void } = {}): number {
  const now = o.now ?? Date.now(), grace = o.graceMs ?? STALE_GRACE_MS, verify = o.verify ?? verifyRunPid, bootAt = o.bootAt ?? Date.now() - uptime() * 1000;
  let n = 0;
  for (const r of db.select().from(runs).where(isNull(runs.endedAt)).all()) {
    const last = Date.parse(r.lastEventAt ?? r.startedAt ?? "");
    if (Number.isNaN(last) || now - last < grace) continue;
    const repoRow = db.select().from(localRepos).where(eq(localRepos.sourceId, r.sourceId)).get();
    if (!repoRow) continue;
    let repo: string;
    try { repo = realpathSync(repoRow.realpath); } catch { continue; }
    const root = join(repo, ".loki", "runs"), dir = resolve(root, r.runId);
    if (!dir.startsWith(root + sep)) continue;
    if (verify(dir, r.runId).ok) continue;
    // one that was continued and died before it ended again stands where its last ending left it: a question is asked again, a stop stays a stop
    const ending = db.select({ d: events.data }).from(events).where(and(eq(events.sourceId, r.sourceId), eq(events.runId, r.runId), eq(events.type, "run.completed"))).orderBy(desc(events.seq)).limit(1).get()?.d as { verdict?: unknown } | undefined;
    // a run with an ending of its own (a question, a stop a person made) is left as that ending says: a restart did not cut it
    const cut = !r.verdict && !ending && bootAt > last;
    db.update(runs).set({ endedAt: r.lastEventAt ?? new Date(last).toISOString(), verdict: r.verdict ?? (typeof ending?.verdict === "string" ? currentLabel(ending.verdict) : STOPPED_VERDICT) })
      .where(and(eq(runs.sourceId, r.sourceId), eq(runs.runId, r.runId), isNull(runs.endedAt))).run();
    // of two Hubs on one store, only the one whose update ended the row goes on with it
    const ended = (db.$client.query("select changes() n").get() as { n: number }).n > 0;
    audit(db, { kind: "run.stopped", target: `${r.sourceId}/${r.runId}`, result: "ok", detail: cut ? CUT_REASON : STOPPED_REASON, org: r.orgId }); // no event says so, so the audit list does
    refoldSafely(db, r.changeId ?? r.runId); // A1: the Change of a stopped run stops showing as running
    n++;
    if (cut && ended) o.cut?.({ sourceId: r.sourceId, runId: r.runId, orgId: r.orgId, changeId: r.changeId, lastEventAt: new Date(last).toISOString(), settled: settledOf(db, r.sourceId, r.runId) });
  }
  return n;
}

const settledOf = (db: Db, source: string, run: string): number =>
  (db.$client.query("select count(*) n from events where source_id = ? and run_id = ? and type = 'stage.completed'").get(source, run) as { n: number }).n;

/** The newest row of the audit list about going on with this run after a restart. */
export const wentOn = (db: Db, source: string, run: string): { ts: string; result: string; detail: string | null } | null =>
  db.$client.query("select ts, result, detail from actions where kind = 'run.went_on' and target = ? order by rowid desc limit 1").get(`${source}/${run}`) as { ts: string; result: string; detail: string | null } | null;

/** Why nothing starts for a cut run, or null. Every fact is read now, and a fact that cannot be read starts nothing. */
export function mayGoOnCut(db: Db, r: CutRun): string | null {
  const sqlite = db.$client;
  const org = r.orgId || (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id || "";
  if (!switchOn(sqlite, org, "after_restart")) return "going on after a restart is switched off";
  if (stoppedFor(sqlite, { org, run: r.runId }) || queueSettings(sqlite).halted) return "a stop covers it";
  const work = sqlite.query("select asked_by person, origin_repo repo from work_index where latest_source = ? and latest_run = ?").get(r.sourceId, r.runId) as { person: string | null; repo: string | null } | null;
  const repo = work?.repo?.toLowerCase().replace(/^github\.com\//, "");
  if (!work || !repo) return "who asked for it, or in which repository, cannot be read";
  // no person on the row, or an organisation with no members: the owner's own start
  const person = !work.person || !sqlite.query("select 1 from memberships where org_id = ? limit 1").get(org) ? "owner" : work.person;
  if (startRight(db, org, person, [repo]) !== "ok") return "the person who asked for it may no longer start work in this repository";
  if (r.changeId?.startsWith("program-")) return "it is a part of a long goal, which starts its own parts";
  if (itemOfRun(sqlite, r.sourceId, r.runId, null, true)) return "a runner holds it";
  const last = wentOn(db, r.sourceId, r.runId);
  if (last && last.result !== "failed" && (last.detail === `settled ${r.settled}` || last.detail?.startsWith(`settled ${r.settled}:`))) return CUT_AGAIN;
  return null;
}

/** Goes on with a cut run through the one road of "Start it again", claimed in the audit list before the start. */
export async function goOnCut(db: Db, r: CutRun): Promise<void> {
  // the Hub reconciles while it is still being put together: the road to a start is there one turn later
  await new Promise<void>((done) => setImmediate(done));
  const why = mayGoOnCut(db, r), at = `settled ${r.settled}`;
  const row = (result: string, detail: string): boolean => audit(db, { kind: "run.went_on", target: `${r.sourceId}/${r.runId}`, result, detail, org: r.orgId });
  if (why === CUT_AGAIN && wentOn(db, r.sourceId, r.runId)?.result !== "waiting") row("waiting", `${at}: ${CUT_AGAIN}`);
  if (why) return;
  if (!row("intent", at)) return;
  let refused: string | null;
  try {
    const res = await actHere(db.$client, "retry", r.sourceId, r.runId, "", null);
    const body = res ? (await res.json()) as { ok?: unknown; error?: unknown } : null;
    refused = !res ? "this Hub cannot start it here" : res.ok && body?.ok !== false ? null : String(body?.error ?? "the start was refused");
  } catch (err) { refused = err instanceof Error ? err.message : String(err); }
  row(refused === null ? "ok" : "failed", refused === null ? at : `${at}: ${refused}`);
}
