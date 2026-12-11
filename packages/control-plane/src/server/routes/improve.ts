// GET /v1/improve/causes?repo=&since=: the "Why runs fail" view of the dashboard (loki improve). New file: no route owns cross-run failure causes.
// Read only, no new table: the records are computed from the events this server already stores, with the same functions `loki improve --json` uses
// (loki-ts metrics/improve.ts recordOf, metrics/improve_causes.ts causesOf). A receipt is added only for a repository in local_repos, at a path this
// route builds itself from that row's realpath and a run id that matches the run-id pattern. The `path` an event names is never opened: events can
// come from another machine.
import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/migrate.ts";
import { events, localRepos, runs } from "../../db/schema.ts";
import { runFilterQuery, runKeysMatching } from "../runs.ts";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import { recordOf, runLessonIdsOf, type ImproveRecord } from "../../../../../loki-ts/src/metrics/improve.ts";
import { causesOf, escalationTopRank, sinceOf, type CausesReport } from "../../../../../loki-ts/src/metrics/improve_causes.ts";
import { runOwnerAlive } from "../../../../../loki-ts/src/util/run_pid.ts";
import { isDiscarded } from "../../../../../loki-ts/src/util/run_outputs.ts";
import type { RouteCtx } from "./index.ts";

/** The newest runs one answer reads. */
export const CAUSES_MAX_RUNS = 200;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every file this route touches, so a test can see what it opened. */
export interface CausesIo {
  readFile: (path: string) => string;
  realpath: (path: string) => string;
  alive: (runDir: string) => boolean;
  discarded: (runsDir: string, runId: string) => boolean;
}
export const defaultCausesIo: CausesIo = {
  readFile: (p) => readFileSync(p, "utf8"),
  realpath: (p) => realpathSync(p),
  alive: (d) => runOwnerAlive(d),
  discarded: (root, id) => isDiscarded(root, id),
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** The repository part of an issue ref (owner/name#N), as the dashboard's sidebar names it. */
const issueRepo = (ref: string | null): string | null => (ref && /^[^/\s]+\/[^#\s]+#\d+$/.test(ref) ? ref.split("#")[0]! : null);

/** The receipt of one run of a local repository, or null. The path is built here (realpath + run id), contained in the run folder, and parsed as an object. */
function localReceipt(io: CausesIo, repoReal: string, runId: string): { receipt: Obj | null; runDir: string | null; root: string | null } {
  if (!RUN_ID.test(runId) || runId.includes("..")) return { receipt: null, runDir: null, root: null };
  let root: string, runDir: string;
  try {
    root = io.realpath(join(repoReal, ".loki", "runs"));
    runDir = io.realpath(join(root, runId));
    if (runDir !== join(root, runId)) return { receipt: null, runDir: null, root: null };
  } catch { return { receipt: null, runDir: null, root: null }; }
  try {
    const file = io.realpath(join(runDir, "receipt.json"));
    if (!file.startsWith(runDir + sep)) return { receipt: null, runDir, root };
    const j = JSON.parse(io.readFile(file)) as unknown;
    return { receipt: isObj(j) ? j : null, runDir, root };
  } catch { return { receipt: null, runDir, root }; }
}

/** The causes report for the stored runs (at most the newest CAUSES_MAX_RUNS), narrowed by repo and since. Never throws on a bad record: a run that
 *  cannot be read is skipped as unreadable. `repo` matches a run's origin repository (owner/name, or its name), the repository of its issue ref, the
 *  name of its local checkout, or its source id. */
export function causesFromDb(db: Db, q: { repo: string | null; since: string | null; keys?: ReadonlySet<string> }, io: CausesIo = defaultCausesIo, topRank: number = escalationTopRank()): CausesReport {
  const locals = new Map(db.select().from(localRepos).all().map((r) => [r.sourceId, r] as const));
  const want = q.repo;
  const rows = db.select({ sourceId: runs.sourceId, runId: runs.runId, originRepo: runs.originRepo, issueRef: runs.issueRef, startedAt: runs.startedAt, endedAt: runs.endedAt }).from(runs).all()
    .filter((r) => !q.keys || q.keys.has(`${r.sourceId}\0${r.runId}`)).filter((r) => want === null || r.originRepo === want || (r.originRepo ?? "").endsWith(`/${want}`) || issueRepo(r.issueRef) === want || locals.get(r.sourceId)?.name === want || r.sourceId === want)
    .sort((a, b) => ((b.startedAt ?? "") < (a.startedAt ?? "") ? -1 : (b.startedAt ?? "") > (a.startedAt ?? "") ? 1 : b.runId < a.runId ? -1 : b.runId > a.runId ? 1 : 0))
    .slice(0, CAUSES_MAX_RUNS);
  const records: ImproveRecord[] = [], eventsOf = new Map<string, { events: EventEnvelope[]; repo: string }>();
  for (const r of rows) {
    let rec: ImproveRecord;
    try {
      const evs: EventEnvelope[] = db.select().from(events).where(and(eq(events.sourceId, r.sourceId), eq(events.runId, r.runId))).orderBy(asc(events.seq)).all()
        .map((e) => ({ v: 1, seq: e.seq, ts: e.ts, run: e.runId, type: e.type, stage: e.stage, data: isObj(e.data) ? e.data : {} }));
      const local = locals.get(r.sourceId);
      let repoReal: string | null = null;
      if (local) { try { repoReal = io.realpath(local.realpath); } catch { repoReal = null; } }
      const lr = repoReal ? localReceipt(io, repoReal, r.runId) : { receipt: null, runDir: null, root: null };
      const alive = lr.runDir ? (() => { try { return io.alive(lr.runDir!); } catch { return false; } })() : r.endedAt === null;
      const discarded = lr.root ? (() => { try { return io.discarded(lr.root!, r.runId); } catch { return false; } })() : false;
      rec = recordOf({ run_id: r.runId, events: evs, receipt: lr.receipt, applied: [], alive, discarded, unreadable: evs.length === 0 });
      eventsOf.set(r.runId, { events: evs, repo: repoReal ?? "" });
    } catch {
      rec = recordOf({ run_id: r.runId, events: [], receipt: null, applied: [], alive: false, discarded: false, unreadable: true });
    }
    if (q.since && rec.at !== null && rec.at < q.since) continue;
    records.push(rec);
  }
  return causesOf(records, { topRank, hasRunLesson: (id) => { const x = eventsOf.get(id); return !!x && runLessonIdsOf(x.repo, x.events).length > 0; } });
}

export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/improve/causes", (c) => {
    const rawSince = c.req.query("since") ?? null, repo = c.req.query("repo") || null;
    const since = rawSince === null || rawSince === "" ? null : sinceOf(rawSince, Date.now());
    if (rawSince && since === null) return c.json({ error: "since must be a count of days or hours (30d, 12h) or a date (YYYY-MM-DD)" }, 400);
    const keys = runKeysMatching(ctx.db, runFilterQuery({ runner: c.req.query("runner"), actor: c.req.query("actor"), model: c.req.query("model") })); // HUB FILTERS R2
    return c.json({ ...causesFromDb(ctx.db, { repo, since, ...(keys ? { keys } : {}) }), repo, since });
  });
}
