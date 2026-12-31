// A3e (L6): a local run with no live worker PID, no terminal event and no new event for a grace period is shown as stopped, not "Running" forever.
// The worker PID is the one the supervisor recorded in <run dir>/run.pid (verified by start time, never matched by name). A run with no folder row (one in
// a worktree of Loki's own) is looked up in the record index; a run whose folder this machine does not have either way cannot be checked and is left alone. The runs row is a projection: a later event for the run rebuilds it, so a revived run recovers.
// A run that a restart of the computer cut off may go on by itself, behind the organisation switch after_restart (off until a person turns it on).
// One that was last alive while this Hub was off is not called cut: the Hub cannot tell whether the restart cut it, so a person decides.
import { realpathSync } from "node:fs";
import { uptime } from "node:os";
import { join, resolve, sep } from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import { findRun } from "../../../../loki-ts/src/util/repo_record.ts";
import { readRunControl } from "../../../../loki-ts/src/util/run_control.ts";
import { ALIVE_BEAT_MS, readAliveBeat, verifyRunPid } from "../../../../loki-ts/src/util/run_pid.ts";
import type { Db } from "../db/migrate.ts";
import { events, localRepos, runs } from "../db/schema.ts";
import { startRight } from "../db/tenancy.ts";
import { currentLabel } from "../../../../loki-ts/src/engine10/types.ts";
import { audit } from "./audit.ts";
import { refoldSafely } from "./changes.ts";
import { runFolderOf } from "./repos.ts";
import { actHere } from "./routes/control.ts";
import { itemOfRun, queueSettings } from "./routes/queue.ts";
import { switchOn } from "./routes/switches.ts";
import { stoppedFor } from "./stopper.ts";
import { syncWork } from "./work_index.ts";

export const STOPPED_VERDICT = "STOPPED";
export const STOPPED_REASON = "stopped (no longer running)";
export const STALE_GRACE_MS = 120_000;
export const CUT_REASON = "cut off when this computer restarted";
export const CUT_GOES_ON = "Cut off when this computer restarted. Loki goes on with it by itself.";
export const CUT_AGAIN = "Loki went on with it after a restart and it stopped again before it finished a step. It waits for you.";
export const cutFailed = (why: string): string => `Loki could not go on with it after the restart: ${why.replace(/[.\s]+$/, "")}.`;
export const OFF_REASON = "stopped while the Hub was off";
export const OFF_WHY = "the Hub was off when it stopped, so Loki cannot tell whether the restart cut it";

/** What is said of a run this Hub ended because its process was gone before it wrote an end, by what the audit list recorded. Why is said only where it is known. */
export function diedSay(detail: string | null): string {
  const what = detail === CUT_REASON ? "This computer restarted while Loki worked on it." : detail === OFF_REASON ? "Loki's process ended while this Hub was off, and the Hub cannot tell why."
    : "Loki's process ended before the run did, and nothing says why.";
  return `${what} Start it again: Loki goes on from the steps it finished where it can, and otherwise starts over.`;
}

export interface CutRun { sourceId: string; runId: string; orgId: string | null; changeId: string | null; lastEventAt: string; settled: number; /** the Hub was off when the run was last alive */ unsure?: boolean }

export function reconcileDeadRuns(db: Db, o: { now?: number; graceMs?: number; verify?: typeof verifyRunPid; /** when this computer started */ bootAt?: number; /** told of each run this call ended because a restart cut it off, or may have */ cut?: (r: CutRun) => void } = {}): number {
  const now = o.now ?? Date.now(), grace = o.graceMs ?? STALE_GRACE_MS, verify = o.verify ?? verifyRunPid, bootAt = o.bootAt ?? Date.now() - uptime() * 1000;
  let n = 0;
  for (const r of db.select().from(runs).where(isNull(runs.endedAt)).all()) {
    const last = Date.parse(r.lastEventAt ?? r.startedAt ?? "");
    if (Number.isNaN(last) || now - last < grace) continue;
    const repoRow = db.select().from(localRepos).where(eq(localRepos.sourceId, r.sourceId)).get();
    // no row: the record's start line, under its folder checks. A worktree of the record's own that is gone holds no live process, so it is checked too
    const found = repoRow ? null : findRun(r.sourceId, r.runId);
    if (!repoRow && !found) continue;
    let repo: string;
    try { repo = realpathSync(repoRow?.realpath ?? found!.start.path); } catch {
      if (found?.start.kind !== "managed") continue;
      repo = found.start.path;
    }
    const root = join(repo, ".loki", "runs"), dir = resolve(root, r.runId);
    if (!dir.startsWith(root + sep)) continue;
    if (verify(dir, r.runId).ok || (found && now - (readAliveBeat(dir) ?? 0) < Math.max(grace, 2 * ALIVE_BEAT_MS))) continue; // a run in a container: its process number means nothing here, its beat does
    // one that was continued and died before it ended again stands where its last ending left it: a question is asked again, a stop stays a stop
    const ending = db.select({ d: events.data }).from(events).where(and(eq(events.sourceId, r.sourceId), eq(events.runId, r.runId), eq(events.type, "run.completed"))).orderBy(desc(events.seq)).limit(1).get()?.d as { verdict?: unknown } | undefined;
    // a run with an ending of its own (a question, a stop a person made) is left as that ending says: a restart did not cut it
    // a run found only now, that was quiet while this Hub went on writing before the restart, was dead before it
    const cut = !r.verdict && !ending && bootAt > last && cutNow(db, r.sourceId, r.runId, last, bootAt) && !(found && diedBefore(db, dir, last, bootAt, grace));
    const unsure = cut && hubWasOff(db, dir, last, bootAt, grace);
    // of two Hubs on one store, only the one whose update ended the row goes on with it
    const ended = db.update(runs).set({ endedAt: r.lastEventAt ?? new Date(last).toISOString(), verdict: r.verdict ?? (typeof ending?.verdict === "string" ? currentLabel(ending.verdict) : STOPPED_VERDICT) })
      .where(and(eq(runs.sourceId, r.sourceId), eq(runs.runId, r.runId), isNull(runs.endedAt))).returning({ id: runs.runId }).all().length > 0;
    audit(db, { kind: "run.stopped", target: `${r.sourceId}/${r.runId}`, result: "ok", detail: unsure ? OFF_REASON : cut ? CUT_REASON : STOPPED_REASON, org: r.orgId }); // no event says so, so the audit list does
    refoldSafely(db, r.changeId ?? r.runId); // A1: the Change of a stopped run stops showing as running
    n++;
    if (cut && ended) o.cut?.({ sourceId: r.sourceId, runId: r.runId, orgId: r.orgId, changeId: r.changeId, lastEventAt: new Date(last).toISOString(), settled: settledOf(db, r.sourceId, r.runId), ...(unsure ? { unsure } : {}) });
  }
  return n;
}

/** Whether this restart is what cut the run. A Hub that first heard of a run after the restart cannot tell when it died (a folder added later brings its old runs), and a run that was
 *  ended here after its last event died before: its row was only made again from its events. */
function cutNow(db: Db, source: string, run: string, last: number, bootAt: number): boolean {
  const heard = (db.$client.query("select min(received_at) t from events where source_id = ? and run_id = ?").get(source, run) as { t: string | null } | null)?.t;
  if (!heard || !(Date.parse(heard) < bootAt)) return false;
  const before = db.$client.query("select ts from actions where kind = 'run.stopped' and target = ? order by id desc limit 1").get(`${source}/${run}`) as { ts: string } | null;
  return !before || Date.parse(before.ts) <= last;
}

/** Whether this Hub had gone quiet before the run did: the newest thing it wrote before the computer started is older, by more than the grace, than the run's last sign of life
 *  (its last event, or the sign its own process kept writing). Then the run may have ended at any time while the Hub was off. A silent run writes an event every two
 *  minutes, found at its next beat, so two beats are allowed on top of the grace: a long quiet step beside a Hub that runs is not a Hub that was off. */
function hubWasOff(db: Db, dir: string, last: number, bootAt: number, grace: number): boolean {
  const gap = quietFor(db, dir, last, bootAt);
  return gap === null || -gap > grace + 2 * ALIVE_BEAT_MS;
}
/** The other way round: the Hub was still writing well after the run's last sign of life, so the restart is not what ended it. */
function diedBefore(db: Db, dir: string, last: number, bootAt: number, grace: number): boolean {
  const gap = quietFor(db, dir, last, bootAt);
  return gap !== null && gap > grace + 2 * ALIVE_BEAT_MS;
}
/** The newest thing this Hub wrote before the computer started, less the run's last sign of life; null when it wrote nothing before. */
function quietFor(db: Db, dir: string, last: number, bootAt: number): number | null {
  const boot = new Date(bootAt).toISOString();
  const wrote = db.$client.query("select max(t) t from (select max(received_at) t from events where received_at < ? union all select max(ts) t from actions where ts < ?)")
    .get(boot, boot) as { t: string | null } | null;
  return wrote?.t ? Date.parse(wrote.t) - Math.max(last, readAliveBeat(dir) ?? 0) : null;
}

const settledOf = (db: Db, source: string, run: string): number =>
  (db.$client.query("select count(*) n from events where source_id = ? and run_id = ? and type = 'stage.completed'").get(source, run) as { n: number }).n;

/** The newest row of the audit list about going on with this run after a restart. */
export const wentOn = (db: Db, source: string, run: string): { ts: string; result: string; detail: string | null } | null =>
  db.$client.query("select ts, result, detail from actions where kind = 'run.went_on' and target = ? order by id desc limit 1").get(`${source}/${run}`) as { ts: string; result: string; detail: string | null } | null;
/** wentOn for every run at once, by `source/run`, read in one query: what a page over the whole queue asks. */
export const wentOnAll = (db: Db): Map<string, { ts: string; result: string; detail: string | null }> =>
  new Map((db.$client.query("select target, ts, result, detail from actions where kind = 'run.went_on' order by id").all() as { target: string; ts: string; result: string; detail: string | null }[]).map((a) => [a.target, a]));

const orgOfCut = (db: Db, r: CutRun): string => r.orgId || (db.$client.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id || "";

/** Whose start it is and in which repository, or null when that cannot be read: the person who asked for the work, and where nobody is on its row the person who turned the switch on.
 *  In an organisation with no members every start is the owner's own. */
function starterOf(db: Db, r: CutRun): { person: string; repo: string } | null {
  const sqlite = db.$client, org = orgOfCut(db, r);
  const work = sqlite.query("select asked_by person, origin_repo repo from work_index where latest_source = ? and latest_run = ?").get(r.sourceId, r.runId) as { person: string | null; repo: string | null } | null;
  const repo = work?.repo?.toLowerCase().replace(/^github\.com\//, "");
  if (!work || !repo) return null;
  if (!sqlite.query("select 1 from memberships where org_id = ? limit 1").get(org)) return { person: "owner", repo };
  const person = work.person ?? (sqlite.query("select detail from actions where kind = 'switch.after_restart_by' and org_id = ? order by id desc limit 1").get(org) as { detail: string | null } | null)?.detail?.replace(/, away$/, "");
  return person ? { person, repo } : null;
}

/** Whether Loki went on after a restart and nothing was settled since. A start that could not go on in the same run made a new one of the same change, so a cut run of that change counts too. */
function wentInCircle(db: Db, r: CutRun): boolean {
  const last = db.$client.query(`select a.result result, a.detail detail from actions a join runs x on a.target = x.source_id || '/' || x.run_id where a.kind = 'run.went_on'
    and ((x.source_id = ? and x.run_id = ?) or (x.change_id = ? and coalesce(x.org_id, '') = ? and x.verdict = ?)) order by a.id desc limit 1`)
    .get(r.sourceId, r.runId, r.changeId ?? "", r.orgId ?? "", STOPPED_VERDICT) as { result: string; detail: string | null } | null;
  return !!last && last.result !== "failed" && !(r.settled > Number(/^settled (\d+)/.exec(last.detail ?? "")?.[1] ?? "NaN"));
}

/** Why nothing starts for a cut run, or null. Every fact is read now, and a fact that cannot be read starts nothing. */
export function mayGoOnCut(db: Db, r: CutRun): string | null {
  const sqlite = db.$client, org = orgOfCut(db, r);
  if (!switchOn(sqlite, org, "after_restart")) return "going on after a restart is switched off";
  if (r.unsure) return OFF_WHY;
  if (stoppedFor(sqlite, { org, run: r.runId }) || queueSettings(sqlite).halted) return "a stop covers it";
  const folder = runFolderOf(db, r.sourceId, r.runId);
  if (!folder) return "its folder is not on this computer";
  // a pause or a stop asked for before the restart stands until a person lifts it: a new start would clear it
  const asked = readRunControl(join(folder, ".loki", "runs", r.runId), {});
  if (asked === "pause" || asked === "cancel") return "it was paused or told to stop before the restart";
  if (sqlite.query("select 1 x from run_trust where source_id = ? and run_id = ? and state = 'not_trusted'").get(r.sourceId, r.runId)) return "a person marked it as not trusted";
  if (sqlite.query("select 1 x from runs where source_id = ? and run_id = ? and tampered <> 0").get(r.sourceId, r.runId)) return "its record was changed after it was written";
  const start = starterOf(db, r);
  if (!start) return "who asked for it, or in which repository, cannot be read";
  if (startRight(db, org, start.person, [start.repo]) !== "ok") return "the person whose start it is may no longer start work in this repository";
  if (r.changeId?.startsWith("program-")) return "it is a part of a long goal, which starts its own parts";
  if (itemOfRun(sqlite, r.sourceId, r.runId, null, true)) return "a runner holds it";
  return wentInCircle(db, r) ? CUT_AGAIN : null;
}

/** Goes on with a cut run through the one road of "Start it again", claimed in the audit list before the start. */
export async function goOnCut(db: Db, r: CutRun): Promise<void> {
  // the Hub reconciles while it is still being put together: the road to a start is there one turn later
  await new Promise<void>((done) => setImmediate(done));
  syncWork(db); // who asked for it and where stand in the work list, which holds a run only once somebody read a page since the run began
  const why = mayGoOnCut(db, r), at = `settled ${r.settled}`;
  const row = (result: string, detail: string): boolean => audit(db, { kind: "run.went_on", target: `${r.sourceId}/${r.runId}`, result, detail, org: r.orgId });
  if (why === CUT_AGAIN && wentOn(db, r.sourceId, r.runId)?.result !== "waiting") row("waiting", `${at}: ${CUT_AGAIN}`);
  if (why === OFF_WHY && wentOn(db, r.sourceId, r.runId)?.detail !== `${at}: ${OFF_WHY}`) row("failed", `${at}: ${OFF_WHY}`);
  if (why) return;
  if (!row("intent", at)) return;
  let refused: string | null;
  try {
    // the new start names the same person, so the next restart asks for that person's right again
    const by = starterOf(db, r)?.person ?? "owner";
    const res = await actHere(db.$client, "retry", r.sourceId, r.runId, by === "owner" ? "" : JSON.stringify({ by }), null);
    const body = res ? (await res.json()) as { ok?: unknown; error?: unknown } : null;
    refused = !res ? "this Hub cannot start it here" : res.ok && body?.ok !== false ? null : String(body?.error ?? "the start was refused");
  } catch (err) { refused = err instanceof Error ? err.message : String(err); }
  row(refused === null ? "ok" : "failed", refused === null ? at : `${at}: ${refused}`);
}
