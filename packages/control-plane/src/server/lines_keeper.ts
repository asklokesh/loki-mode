// The keeper of Lines: the one clock in the Hub. New file: nothing in the Hub fired work on a clock. One tick at start, then every LOKI_LINES_TICK_MS
// (20000): read the line files of every repository folder on this machine, move old schedules over once, and fire each due time once. The only
// once-rule is the unique row of line and due time (db/lines.ts insertFiring): the process whose insert changed a row starts the work, so a due
// time fires once across a restart and across two Hubs on one store. A span the Hub missed is one late firing that says how many were missed.
// No cap, timeout or count of its own: only what the line's own file wrote (leave.limit_usd as the start's budget) is passed on.
import type { Database } from "bun:sqlite";
import { audit } from "./audit.ts";
import { enqueue, briefRef, briefTextOk, normRepo } from "./routes/queue.ts";
import { repositories } from "./routes/ship.ts";
import type { RouteCtx } from "./routes/index.ts";
import { ISSUE_OF, planStart, registryRepos, runFlags, spawnStart, spawnWatched, StartRequests } from "./spawn.ts";
import { tenantOf } from "../db/tenancy.ts";
import { firingId, insertFiring, lineId, newestDue, runOfFiring, setOff, startsOf, traceOfFiring, updateFiring, upsertLine, type LineRow } from "../db/lines.ts";
import { leaveEnded, mayOpenReady, moveSchedules, readLines, type LineSpec } from "../../../../loki-ts/src/lines/line_file.ts";
import { trigger } from "../../../../loki-ts/src/lines/trigger.ts";
import { lastDue } from "../../../../loki-ts/src/lines/schedule.ts";

export interface Keeper { stop(): void; tick(): Promise<void>; lastTickAt(): string | null; tickMs: number; bad(): { repo: string; file: string; why: string; org: string | null }[]; moves(): { moved: { name: string; org: string | null }[]; skipped: { name: string; why: string; org: string | null }[] }; /** stored lines whose file is not there any more, or cannot be read now: they start nothing */ gone(): ReadonlySet<string> }
export type FireCause = "schedule" | "webhook" | "once";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST_KEY = /^github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/;

export const tickMsOf = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.LOKI_LINES_TICK_MS); return Number.isFinite(n) && n > 0 ? n : 20000; };
/** A person who runs the line now, or the schedule itself, in the audit row: never the owner's name for a start no person made. */
const actorOf = (line: LineRow, by: string | null): string => by ?? `line:${line.name}`;
export const specOf = (l: LineRow): LineSpec | null => { try { return JSON.parse(l.spec) as LineSpec; } catch { return null; } };
/** The tenant of a repository key such as github.com/owner/name: the organisation holding owner/name, else the owner's; a local repository is the owner's. */
const orgOfKey = (ctx: RouteCtx, key: string): string | null => tenantOf(ctx.db, key.startsWith("local/") ? null : key.slice(key.indexOf("/") + 1));
export const folderOf = (ctx: RouteCtx, line: Pick<LineRow, "repo">): string | null => repositories(ctx.repoDir, null).find((r) => r.key === line.repo)?.dir ?? null;

/** Starts the work one firing stands for. With the queue on the work becomes a queue item; otherwise this Hub spawns the start itself. */
async function startWork(ctx: RouteCtx, line: LineRow, spec: LineSpec, fid: string, trace: string, watchMs: number): Promise<{ state: "fired" | "refused"; note: string | null; item_id: string | null; trace?: string }> {
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const what = spec.what.trim(), via = `line:${line.id}`;
  const budget = spec.leave?.limit_usd;
  const fl = runFlags({ budget });
  if (!fl.ok) return { state: "refused", note: fl.error, item_id: null };
  const issue = ISSUE_OF.exec(what), ready = mayOpenReady(spec.leave);
  // a line starts work only for repositories of its own organisation, whatever its file names
  const other = issue ? issue[1]! : spec.where !== "." ? spec.where : null;
  if (other !== null && tenantOf(ctx.db, normRepo(other)) !== line.org_id) return { state: "refused", note: `${other} is not a repository of this line's organisation.`, item_id: null };
  if (ctx.queue && ctx.sqlite) {
    const own = HOST_KEY.exec(line.repo)?.[1];
    const repo = issue ? issue[1]! : spec.where !== "." ? spec.where : own ?? null;
    if (repo && REPO_RE.test(repo) && (issue || briefTextOk(what))) {
      const request: Record<string, unknown> = { via, ...(ready ? {} : { draft: true }) };
      if (fl.budget) request.budget = fl.budget;
      const r = issue
        ? enqueue(sqlite, { kind: "start", ref: `${normRepo(repo)}#${issue[2]}`, repo: normRepo(repo), request, dedupe_key: `line:${fid}` }, { org: line.org_id })
        : enqueue(sqlite, { kind: "start", ref: briefRef(normRepo(repo), what), repo: normRepo(repo), request: { ...request, brief: what }, dedupe_key: `line:${fid}` }, { org: line.org_id });
      if (r.status === 200 || r.status === 201) {
        const it = r.body.item as { id: string; trace_id: string | null };
        // the same work is in the queue already: it keeps its own trace, and this firing points at it
        if (r.status === 200) return { state: "fired", note: "The same work was already in the queue, so this start joined it.", item_id: it.id, ...(it.trace_id ? { trace: it.trace_id } : {}) };
        sqlite.query("update queue_items set trace_id = ? where id = ?").run(trace, it.id);
        return { state: "fired", note: null, item_id: it.id };
      }
      return { state: "refused", note: typeof r.body.error === "string" ? r.body.error : "The queue did not take the work.", item_id: null };
    }
  }
  const dir = spec.where === "." ? folderOf(ctx, line) : repositories(ctx.repoDir, spec.where)[0]?.dir ?? null;
  if (!dir) return { state: "refused", note: spec.where === "." ? "The folder of this repository is not on this machine." : `The repository ${spec.where} is not on this machine.`, item_id: null };
  const bin = ctx.startBin ?? "loki";
  const plan = planStart({ target: what, repo: dir, ...(fl.budget ? { budget: fl.budget } : {}) }, [ctx.repoDir, dir, ...registryRepos()], bin);
  if (!plan.ok) return { state: "refused", note: plan.error, item_id: null };
  const env = { ...plan.env, LOKI_TRACE_ID: trace, LOKI_LINE: line.id, LOKI_LINE_FIRING: fid, LOKI_STARTED_BY: `line:${line.name}`, ...(ready ? {} : { LOKI_PR_DRAFT: "1" }) };
  const requests = ctx.requests ?? new StartRequests(null), req = requests.open({ kind: "run.start", target: what.slice(0, 300), cwd: plan.cwd, issues: issue ? [Number(issue[2])] : [], opts: fl.budget ? { budget: fl.budget } : null });
  const onExit = (code?: number | null): void => {
    if (typeof code !== "number" || code === 0) return;
    const f = sqlite.query("select trace_id, item_id, source_id, run_id from line_firings where id = ?").get(fid) as { trace_id: string | null; item_id: string | null; source_id: string | null; run_id: string | null } | null;
    if (f && req.runs.length === 0 && !runOfFiring(sqlite, f, null)) updateFiring(sqlite, fid, { state: "refused", note: requests.view(req).reason ?? `The start ended with exit code ${code} before a run began.` });
  };
  const started = await spawnWatched({ requests, spawnImpl: ctx.spawnImpl ?? spawnStart, watchMs }, req, plan.argv, plan.cwd, env, onExit);
  if ("error" in started) return { state: "refused", note: started.error, item_id: null };
  return started.view.state === "refused" ? { state: "refused", note: started.view.reason, item_id: null } : { state: "fired", note: null, item_id: null };
}

/** One firing: the unique row first, then the work, only by the process whose insert changed a row. */
export async function fireNow(ctx: RouteCtx, line: LineRow, o: { due_at: string; cause: FireCause; by: string | null; late?: boolean; note?: string | null; now?: Date }): Promise<{ inserted: boolean; firing: string; state: "fired" | "refused" | null; note: string | null; trace_id: string }> {
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const fid = firingId(line.id, o.due_at), trace = traceOfFiring(line.id, o.due_at);
  const spec = specOf(line);
  const at = (o.now ?? new Date()).toISOString();
  if (!insertFiring(sqlite, { line_id: line.id, org: line.org_id, due_at: o.due_at, fired_at: at, cause: o.cause, by: o.by, late: o.late === true, state: "fired", note: o.note ?? null, trace_id: trace })) return { inserted: false, firing: fid, state: null, note: null, trace_id: trace };
  const r = spec ? await startWork(ctx, line, spec, fid, trace, o.cause === "once" ? ctx.startWatchMs ?? 0 : 0 /* a person who pressed the button gets the first answer */) : { state: "refused" as const, note: "The line's file could not be read.", item_id: null, trace: undefined };
  updateFiring(sqlite, fid, { state: r.state, ...(r.note ? { note: r.note } : {}), item_id: r.item_id, ...(r.trace ? { trace_id: r.trace } : {}) });
  const say = r.state === "fired" ? `Line ${line.name} started work (${o.cause}).${o.note ? ` ${o.note}` : ""}` : `Line ${line.name} could not start work: ${r.note}`;
  audit(ctx.db, { actor: actorOf(line, o.cause === "webhook" ? null : o.by), kind: "line.fired", target: line.id, result: r.state === "fired" ? "ok" : "refused", org: line.org_id, detail: JSON.stringify({ trace_id: r.trace ?? trace, source: null, run: null, goal: null, work: null, session: null, say }) });
  return { inserted: true, firing: fid, state: r.state, note: r.note, trace_id: r.trace ?? trace };
}

export function startKeeper(ctx: RouteCtx, o: { tickMs?: number; now?: () => Date } = {}): Keeper {
  const sqlite: Database = ctx.sqlite ?? ctx.db.$client;
  const tickMs = o.tickMs ?? tickMsOf(), clock = o.now ?? (() => new Date());
  let last: string | null = null, running: Promise<void> | null = null, bad: ReturnType<Keeper["bad"]> = [];
  const moved: { name: string; org: string | null }[] = [], skipped: { name: string; why: string; org: string | null }[] = [];
  let gone: ReadonlySet<string> = new Set();

  const once = async (): Promise<void> => {
    const now = clock(), nowIso = now.toISOString(), next: ReturnType<Keeper["bad"]> = [], here = new Set<string>(), looked = new Set<string>();
    for (const repo of repositories(ctx.repoDir, null)) {
      const org = orgOfKey(ctx, repo.key);
      let off: string[] = [];
      try {
        const m = moveSchedules(repo.dir);
        // a file that cannot be read stays where it is and is met again on every look: it is said once
        moved.push(...m.moved.map((name) => ({ name, org }))); skipped.push(...m.skipped.filter((s) => !skipped.some((x) => x.name === s.name && x.why === s.why && x.org === org)).map((s) => ({ ...s, org }))); off = m.off;
      } catch (e) { next.push({ repo: repo.key, file: ".loki/triggers/schedules.json", why: (e as Error).message, org }); }
      let read: ReturnType<typeof readLines>;
      try { read = readLines(repo.dir); } catch (e) { next.push({ repo: repo.key, file: "loki/lines", why: (e as Error).message, org }); continue; }
      looked.add(repo.key);
      for (const b of read.bad) next.push({ repo: repo.key, file: b.file, why: b.why, org });
      for (const f of read.lines) {
        const created = upsertLine(sqlite, { repo: repo.key, name: f.line.name, org, file: f.file, spec: JSON.stringify(f.line), sha256: f.sha256, moved_from: f.line.moved_from ?? null, at: nowIso });
        const id = lineId(repo.key, f.line.name);
        here.add(id);
        if (created && off.includes(f.line.name)) setOff(sqlite, id, true, "schedules.json", nowIso, null);
      }
    }
    bad = next;
    const stored = sqliteLines(sqlite);
    gone = new Set(stored.filter((l) => looked.has(l.repo) && !here.has(l.id)).map((l) => l.id));
    // only a line whose file this Hub read just now: one that was deleted, or that another Hub on this store keeps, starts nothing here
    for (const line of stored) {
      if (line.off === 1 || !here.has(line.id)) continue;
      const spec = specOf(line);
      if (!spec || spec.when.kind !== "schedule" || leaveEnded(spec.leave, startsOf(sqlite, line.id), now)) continue;
      const t = trigger(spec.when);
      if (!t) continue;
      const base = [newestDue(sqlite, line.id, null), line.off_at, line.first_read_at].filter((x): x is string => !!x).sort().pop()!;
      const d = lastDue(t, base, nowIso);
      if (!d) continue;
      const late = now.getTime() - Date.parse(d.due) > 2 * tickMs;
      const note = d.missed > 0 ? `${d.missed} earlier ${d.missed === 1 ? "time was" : "times were"} missed while the Hub was down` : null;
      await fireNow(ctx, line, { due_at: d.due, cause: "schedule", by: null, late, note, now });
    }
    last = nowIso;
  };
  const tick = (): Promise<void> => {
    if (!running) running = once().catch(() => {}).finally(() => { running = null; });
    return running;
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, tickMs);
  timer.unref();
  return { stop: () => clearInterval(timer), tick, lastTickAt: () => last, tickMs, bad: () => bad, moves: () => ({ moved: [...moved], skipped: [...skipped] }), gone: () => gone };
}

const sqliteLines = (sqlite: Database): LineRow[] => sqlite.query("select * from lines order by repo, name").all() as LineRow[];
