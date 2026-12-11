// Loki Hub read routes: GET /v1/work (runs grouped into pieces of work), GET /v1/work/:id (one piece of work with its attempts), GET /v1/runners (one runner per reporting source) and
// GET /v1/runs/:source/:run/checks (what holds a run's label, with the named file's diff).
// New file: no existing route module owns work grouping, runners or the checks view; runs.ts and diffstat.ts keep the per-run reads they share.
// Every route is read-only. A scoped token sees only its organisation's repositories (the same repos list /v1/runs uses; the checks route is
// checked by tenancyGuard through runInOrg). /v1/work reads at most WORK_MAX_RUNS newest runs with a fixed number of queries, never one per run.
import { and, asc, desc, eq, inArray, like, sql } from "drizzle-orm";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import { orgRepos } from "../../db/tenancy.ts";
import { events, localRepos, prState, runs } from "../../db/schema.ts";
import type { Db } from "../../db/migrate.ts";
import { currentActor } from "../auth.ts";
import { fileDiffFor, readRunJson, runDirFor, type FileDiff } from "../diffstat.ts";
import { displayFactsOf, displayLabel, holdClassOf } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import { runFolderOf } from "../repos.ts";
import { DISPLAY_TYPES, displayFor, holdingItems, liveInfo, loadEvents, parseRun, runDetail, runFilterQuery, runFilterSql, titleOf, type HoldingItem, type RunFilter } from "../runs.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";

export const WORK_MAX_RUNS = 500, WORK_MAX_ATTEMPTS = 50, RUNNERS_MAX = 200, HIDDEN_EXAMPLES = 5;
/** The checks route lists at most CHECKS_MAX_ITEMS items and reads a diff (one git spawn, at most 20 kB) for the first CHECKS_MAX_DIFFS named files only. */
export const CHECKS_MAX_ITEMS = 200, CHECKS_MAX_DIFFS = 20;
const BUCKETS = new Set(["needs", "running", "delivered", "all"]);
const NEEDS_VERDICT = /^(PARTIAL|FAILED|SPEC_CONFLICT|UNVERIFIED|TAMPERED)/;
type Row = typeof runs.$inferSelect;
const keyOf = (r: { sourceId: string; runId: string }): string => `${r.sourceId}/${r.runId}`;

// ---- The hidden rule: a run that is a Loki command line recorded as a task, not work ----
/** Top-level `loki` commands (autonomy/loki main dispatcher). A task whose first word is not one of these is never hidden. */
const COMMANDS = new Set(("start run quick chat edit diff monitor demo wow factory tour quickstart welcome setup init stop cleanup pause steer cancel resume status why next " +
  "stats dashboard web docker preview deploy ship open logs serve api sandbox notify import github issue watch cockpit export assets backlog workspace config provider " +
  "reset memory compound checkpoint cp rollback backup restore merge policy council dogfood projects enterprise voice secrets doctor models sentrux setup-skill watchdog " +
  "audit compliance review ultracode optimize modernize heal verify keys spec intent grill mcp runs undo acp migrate cluster worktree wt agent agents template state " +
  "metrics cost estimate trust trust-metrics syslog telemetry otel remote rc trigger plan try failover analyze onboard explain docs wiki control magic ci test report crash " +
  "share proof receipt outcomes secure own handoff bench context ctx code version kpis help route").split(" "));
/** Commands that, typed alone, can only be a command (they read or report; none of them is a task in one word). */
const SOLO = new Set(["doctor", "status", "version", "help", "stats", "logs", "kpis", "metrics", "outcomes", "runs", "telemetry", "otel", "syslog", "dashboard"]);
/** Second words that name a subcommand. */
const SUBWORDS = new Set(["start", "stop", "status", "path", "get", "set", "show", "list", "ls", "help", "serve", "explain", "init", "check", "verify", "add", "remove", "rm", "open", "tail", "clear", "reset", "export", "import", "doctor"]);
const FLAG = /^--?[A-Za-z0-9][A-Za-z0-9_-]*(=\S*)?$/;
const SLUG = /^[a-z0-9]+(?:[-_./:#=][a-z0-9]+)+$/;
/** True when the whole task reads as a Loki command line: an optional "loki", a known command, then flags or a known subcommand, then only flags,
 *  numbers or slugs with separators ("route start fix-the-login-bug", "doctor --json", "config path", "status --help"). Conservative: an
 *  uppercase letter, a plain word after the subcommand, more than six words or more than 100 characters is a task, never hidden. */
export function commandShaped(title: string | null): boolean {
  const t = (title ?? "").trim().replace(/^loki\s+/, "");
  if (!t || t.length > 100 || /[A-Z]/.test(t)) return false;
  const w = t.split(/\s+/);
  if (w.length > 6 || !COMMANDS.has(w[0]!)) return false;
  if (w.length === 1) return SOLO.has(w[0]!);
  if (!FLAG.test(w[1]!) && !SUBWORDS.has(w[1]!)) return false;
  return w.slice(2).every((x) => FLAG.test(x) || SLUG.test(x) || /^\d+$/.test(x));
}
/** A run is hidden only when it has no issue ref, no pull request and no sealed receipt, its task came from text (or is unknown), and its task is command-shaped. */
export function hiddenRun(r: { issueRef: string | null; prUrl: string | null; taskSource: string | null }, title: string | null, hasReceipt: boolean): boolean {
  return !r.issueRef && !r.prUrl && !hasReceipt && (r.taskSource === null || r.taskSource === "text") && commandShaped(title);
}

// ---- GET /v1/work ----
/** change: only the piece of work one of whose attempts carries this change id (or whose item id is this), for GET /v1/work/:id. */
export interface WorkQuery extends RunFilter { bucket?: string; repo?: string; q?: string; include_hidden?: boolean; repos?: string[]; change?: string }
const changeOf = (r: Row): string => r.changeId ?? r.runId;
const chunk = <T,>(xs: T[], n = 400): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const asEnv = (r: typeof events.$inferSelect): EventEnvelope => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }) as EventEnvelope;

/** Events of the given runs, by run key, in seq order: one query per 400 run ids, never one per run. */
function eventsOf(db: Db, rows: Row[], where: ReturnType<typeof and>): Map<string, EventEnvelope[]> {
  const want = new Set(rows.map(keyOf)), out = new Map<string, EventEnvelope[]>();
  for (const ids of chunk([...new Set(rows.map((r) => r.runId))])) {
    for (const e of db.select().from(events).where(and(inArray(events.runId, ids), where)).orderBy(asc(events.runId), asc(events.seq)).all()) {
      const k = keyOf(e);
      if (!want.has(k)) continue;
      const list = out.get(k) ?? [];
      list.push(asEnv(e)); out.set(k, list);
    }
  }
  return out;
}

export function listWork(db: Db, q: WorkQuery) {
  const where = and(
    q.repo ? sql`lower(${runs.originRepo}) = ${q.repo.toLowerCase()}` : undefined, // Owner/Name and owner/name are one repository (GitHub ignores case)
    q.repos ? (q.repos.length ? inArray(sql`lower(${runs.originRepo})`, q.repos) : sql`0`) : undefined,
    runFilterSql(q), // RELEASE C: runner, actor, model, since (applied before the WORK_MAX_RUNS cap)
  );
  const fetched = db.select().from(runs).where(where).orderBy(desc(runs.startedAt), asc(runs.runId)).limit(WORK_MAX_RUNS + 1).all();
  const rows = fetched.slice(0, WORK_MAX_RUNS), truncated = fetched.length > WORK_MAX_RUNS;
  const p = new Map(rows.map((r) => [keyOf(r), parseRun(r)] as const));

  // Four bounded reads for every run considered: the intake title, whether a receipt was sealed, the display events of PARTIAL runs, the stage
  // events of running runs. Then the cached pull request states.
  const titles = new Map<string, string | null>();
  for (const [k, evs] of eventsOf(db, rows, and(eq(events.type, "stage.completed"), eq(events.stage, "intake")))) titles.set(k, titleOf(evs[0]?.data as Record<string, unknown> | undefined));
  const sealed = new Set(eventsOf(db, rows, eq(events.type, "receipt.sealed")).keys());
  const partial = rows.filter((r) => r.endedAt && p.get(keyOf(r))!.effective_verdict === "PARTIAL");
  const displayEvs = partial.length ? eventsOf(db, partial, inArray(events.type, DISPLAY_TYPES)) : new Map<string, EventEnvelope[]>();
  const running = rows.filter((r) => !r.endedAt);
  const stageEvs = running.length ? eventsOf(db, running, like(events.type, "stage.%")) : new Map<string, EventEnvelope[]>();
  const prUrls = [...new Set(rows.map((r) => r.prUrl).filter((u): u is string => !!u))];
  const prs = new Map<string, string>();
  for (const urls of chunk(prUrls)) for (const x of db.select().from(prState).where(inArray(prState.prUrl, urls)).all()) prs.set(x.prUrl, x.state);

  const label = (r: Row): { label: string; reason: string | null; holds: { kind: string; raw: string }[] | null } => {
    const x = p.get(keyOf(r))!;
    if (!r.endedAt) return { label: "RUNNING", reason: null, holds: null };
    const d = displayFor(db, r.sourceId, r.runId, x.effective_verdict ?? null, displayEvs.get(keyOf(r)) ?? []);
    return { label: d.display_label ?? x.effective_verdict ?? "UNKNOWN", reason: d.display_reason, holds: d.holds };
  };
  const bucketOf = (r: Row): "needs" | "running" | "delivered" => {
    if (!r.endedAt) return "running";
    const v = String(p.get(keyOf(r))!.effective_verdict ?? "").toUpperCase();
    if (NEEDS_VERDICT.test(v)) return "needs";
    // a VERIFIED run waits on its pull request until the cached state says merged or closed (the dashboard's own rule)
    if (v.startsWith("VERIFIED") && r.prUrl) { const s = prs.get(r.prUrl); return s === "merged" || s === "closed" ? "delivered" : "needs"; }
    return "delivered";
  };

  // Group, newest first: one item per issue ref (compared lower case: Owner/Name#1 and owner/name#1 are one issue). A run with none is its own item,
  // unless it carries a change id of its own (a brief's retry joins the change of the run it retries): then every run of that change is one item.
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const g = r.issueRef ? `issue:${r.issueRef.toLowerCase()}` : r.changeId && r.changeId !== r.runId ? `change:${r.changeId}` : `run:${keyOf(r)}`; const list = groups.get(g) ?? []; list.push(r); groups.set(g, list); }
  if (q.change !== undefined) for (const [g, list] of groups) if (g !== q.change && !list.some((r) => changeOf(r) === q.change)) groups.delete(g);
  const all: (ReturnType<typeof item> & { hidden: boolean })[] = [];
  function item(id: string, list: Row[]) {
    const latest = list[0]!, lp = p.get(keyOf(latest))!, l = label(latest);
    const title = list.map((r) => titles.get(keyOf(r)) ?? null).find((t) => !!t) ?? latest.issueRef ?? latest.runId;
    const costs = list.map((r) => p.get(keyOf(r))!.cost_usd);
    return {
      id, change_id: changeOf(latest), issue_ref: latest.issueRef, title, origin_repo: list.map((r) => r.originRepo).find((o) => !!o) ?? null,
      label: l.label, reason: l.reason, holds: l.holds, bucket: bucketOf(latest), attempts: list.length,
      cost_usd_total: costs.every((c) => typeof c === "number") ? Math.round((costs as number[]).reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null,
      latest: {
        source_id: latest.sourceId, run_id: latest.runId, status: lp.status, current_stage: latest.endedAt ? null : liveInfo(stageEvs.get(keyOf(latest)) ?? []).current_stage,
        started_at: latest.startedAt, ended_at: latest.endedAt, cost_usd: lp.cost_usd, elapsed_s: lp.elapsed_s, pr_url: latest.prUrl, pr_draft: lp.pr_draft,
      },
      runs: list.slice(0, WORK_MAX_ATTEMPTS).map((r) => { const x = p.get(keyOf(r))!; return { source_id: r.sourceId, run_id: r.runId, change_id: changeOf(r), started_at: r.startedAt, label: label(r).label, cost_usd: x.cost_usd, elapsed_s: x.elapsed_s }; }),
    };
  }
  for (const [id, list] of groups) {
    const one = list.length === 1 ? list[0]! : null;
    all.push({ ...item(id, list), hidden: !!one && hiddenRun(one, titles.get(keyOf(one)) ?? null, sealed.has(keyOf(one))) });
  }
  const hiddenItems = all.filter((w) => w.hidden), shown = q.include_hidden ? all : all.filter((w) => !w.hidden);
  const counts = { needs: 0, running: 0, delivered: 0, all: shown.length };
  for (const w of shown) counts[w.bucket]++;
  const needle = (q.q ?? "").trim().toLowerCase();
  const work = shown
    .filter((w) => !q.bucket || q.bucket === "all" || w.bucket === q.bucket)
    .filter((w) => !needle || [w.title, w.issue_ref ?? "", w.origin_repo ?? "", w.latest.run_id].some((s) => s.toLowerCase().includes(needle)))
    .map(({ hidden: _h, ...w }) => w);
  return {
    work, counts,
    hidden: { count: hiddenItems.length, examples: [...new Set(hiddenItems.map((w) => w.title))].slice(0, HIDDEN_EXAMPLES) },
    considered: rows.length, truncated,
  };
}

// ---- GET /v1/runners ----
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
export function listRunners(db: Db, o: { repos?: string[]; owner: boolean }) {
  const where = o.repos ? (o.repos.length ? inArray(sql`lower(${runs.originRepo})`, o.repos) : sql`0`) : undefined;
  const lastAt = sql<string | null>`max(${runs.lastEventAt})`;
  const rows = db.select({ id: runs.sourceId, total: sql<number>`count(*)`, running: sql<number>`sum(case when ${runs.endedAt} is null then 1 else 0 end)`, last: lastAt })
    .from(runs).where(where).groupBy(runs.sourceId).orderBy(desc(lastAt), asc(runs.sourceId)).limit(RUNNERS_MAX).all();
  const ids = rows.map((r) => r.id);
  const names = new Map<string, string>();
  if (o.owner && ids.length) for (const x of db.select({ s: localRepos.sourceId, n: localRepos.name }).from(localRepos).where(inArray(localRepos.sourceId, ids)).all()) names.set(x.s, x.n);
  // the version a runner last reported: the loki_version its newest finished run sealed into receipt.json (read from the contained run directory)
  const newest = ids.length ? db.select({ s: runs.sourceId, r: runs.runId, at: sql<string>`max(${runs.startedAt})` }).from(runs)
    .where(and(where, inArray(runs.sourceId, ids), sql`${runs.endedAt} is not null`)).groupBy(runs.sourceId).all() : [];
  const versions = new Map<string, string>();
  for (const n of newest) {
    const loc = runDirFor(db, n.s, n.r);
    const v = loc ? readRunJson(loc.runDir, "receipt.json")?.["loki_version"] : null;
    if (typeof v === "string" && VERSION_RE.test(v)) versions.set(n.s, v);
  }
  return { runners: rows.map((r) => ({ id: r.id, name: names.get(r.id) ?? r.id, version: versions.get(r.id) ?? null, running: Number(r.running ?? 0), last_event_at: r.last ?? null, runs_total: Number(r.total) })) };
}

// ---- GET /v1/runs/:source/:run/checks ----
/** One item that holds the label. id and raw: the decisions route's id and the receipt's own line. A check that did not run also carries what the
 *  run recorded about it (its test.result event): the command (cmd), the folder it runs in when the check's name and the command pin it (cwd), and
 *  why it did not run (why), each null when the run did not record it. */
export interface CheckItem { id: string; kind: string; class: string; plain: string; file: string | null; raw: string; holds: true; diff: FileDiff | null; cmd?: string | null; cwd?: string | null; why?: string | null; advice?: HoldingItem["advice"] /* JUDGE: end-of-run advice {next, can_another_run_help, why} */ }
/** The folder a check's command runs in, when its name ("vitest:backend/tests/x.test.ts") ends with the path its command names ("tests/x.test.ts"):
 *  the part of the name before that path. Null when the two do not pin one folder (the command names no such path, or the name is the path). */
export function checkFolder(name: string, cmd: string): string | null {
  const path = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name;
  for (const tok of cmd.split(/\s+/).filter((t) => t.includes("/"))) {
    if (tok !== path && path.endsWith(`/${tok}`)) { const dir = path.slice(0, path.length - tok.length - 1); return /^[A-Za-z0-9._@()[\]-][A-Za-z0-9._@()[\]/ -]{0,200}$/.test(dir) && !dir.split("/").includes("..") ? dir : null; }
  }
  return null;
}
export function runChecks(db: Db, source: string, run: string, withDiff: boolean) {
  const d = runDetail(db, source, run);
  if (!d) return null;
  // The same holding items the decisions route and GET /v1/work read (runs.ts holdingItems): what the run's own label counts, nothing else.
  let dlItems: ReturnType<typeof displayLabel>["items"] = [];
  const evs = loadEvents(db, source, run);
  if (d.effective_verdict === "PARTIAL") { try { dlItems = displayLabel(displayFactsOf(evs, null, "PARTIAL")).items; } catch { dlItems = []; } }
  const hold = holdingItems(d.not_proven_plain, dlItems), held = new Set(hold.map((h) => h.raw));
  const results = new Map<string, Record<string, unknown>>();
  for (const e of evs) if (e.type === "test.result" && typeof e.data?.["name"] === "string") results.set(e.data["name"] as string, e.data as Record<string, unknown>);
  const items: CheckItem[] = [], seen = new Set<string>();
  const groups = new Map<string, { kind: string; plain: string; count: number }>();
  let disclosed = 0, diffs = 0, cut = 0;
  for (const h of d.not_proven_plain) {
    if (held.has(h.raw)) continue;
    disclosed++;
    const g = groups.get(h.kind) ?? { kind: h.kind, plain: h.plain, count: 0 };
    g.count++; groups.set(h.kind, g);
  }
  for (const h of hold) {
    const file = h.file ?? fileOfLine(h.kind, h.raw);
    const k = file !== null ? `file:${file}` : `plain:${h.kind}\n${h.raw}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (items.length >= CHECKS_MAX_ITEMS) { cut++; continue; }
    const tr = h.kind === "check not run" && file ? results.get(file) : undefined;
    if (tr) {
      const cmd = typeof tr["cmd"] === "string" ? (tr["cmd"] as string).slice(0, 2000) : null, why = typeof tr["reason"] === "string" ? (tr["reason"] as string).slice(0, 600) : null;
      items.push({ id: h.id, kind: h.kind, class: holdClassOf(h.kind), plain: h.plain, file, raw: h.raw, holds: true, diff: null, cmd, cwd: cmd ? checkFolder(file!, cmd) : null, why, ...(h.advice ? { advice: h.advice } : {}) });
      continue;
    }
    // A check name is not a file in the checkout: only a path is diffed.
    const read = file !== null && h.kind !== "check not run" && withDiff && diffs < CHECKS_MAX_DIFFS;
    if (read) diffs++;
    items.push({ id: h.id, kind: h.kind, class: holdClassOf(h.kind), plain: h.plain, file, raw: h.raw, holds: true, diff: read ? fileDiffFor(db, source, run, file!) : null, ...(h.advice ? { advice: h.advice } : {}) });
  }
  return { items, ...(cut ? { items_cut: cut } : {}), disclosed: { count: disclosed, groups: [...groups.values()] } };
}
/** The file or check a hold line names: the text after its first ": " when a known rule matched it (kind is not "other"), as displayLabel's items do. */
const fileOfLine = (kind: string, raw: string): string | null => (kind !== "other" && kind !== "disclosure" && raw.includes(": ") ? raw.slice(raw.indexOf(": ") + 2).trim().slice(0, 160) || null : null);

/** What this Hub can do from the page that asked: act (the run action routes are registered here and the caller is on this machine), queue (the
 *  work queue routes are on) and, for one attempt, repo_local (its repository folder is on this machine; null when no attempt was named). The UI's
 *  canDo reads these to draw a control that cannot succeed as disabled, with the reason. */
export interface WorkCaps { act: boolean; queue: boolean; repo_local: boolean | null }
export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const capsOf = (c: Parameters<RouteCtx["peerIsLoopback"]>[0], at: { source_id: string; run_id: string } | null): WorkCaps => ({
    act: ctx.act === ctx.app && ctx.peerIsLoopback(c), queue: !!ctx.queue, repo_local: at ? runFolderOf(db, at.source_id, at.run_id) !== null : null,
  });
  const scopedRepos = (): string[] | undefined => { const a = currentActor(); return a && a.kind !== "owner" ? orgRepos(db, a.orgId) : undefined; };
  app.get("/v1/work", (c) => {
    const q = c.req.query();
    if (q.bucket !== undefined && !BUCKETS.has(q.bucket)) return c.json({ error: "bucket must be needs, running, delivered or all" }, 400);
    if (q.include_hidden !== undefined && !["0", "1"].includes(q.include_hidden)) return c.json({ error: "include_hidden must be 0 or 1" }, 400);
    if ((q.repo ?? "").length > 200 || (q.q ?? "").length > 200) return c.json({ error: "repo and q are at most 200 characters" }, 400);
    return c.json({ ...listWork(db, { bucket: q.bucket, repo: q.repo || undefined, q: q.q, include_hidden: q.include_hidden === "1", repos: scopedRepos(), ...runFilterQuery(q) }), caps: capsOf(c, null) });
  });
  // One piece of work by its change id (any attempt's, so the page still opens after a retry that took a new id) or its item id, with every
  // attempt, newest first, and what this Hub can do for it (caps). The same rows and rules as GET /v1/work; a scoped token sees only its repositories.
  app.get("/v1/work/:id", (c) => {
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const w = listWork(db, { include_hidden: true, repos: scopedRepos(), change: id }).work[0];
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    return c.json({ work: w, caps: capsOf(c, w.latest) });
  });
  // DB reads plus, for a named changed file, a git diff in the run's discovered checkout. The diff is read only for the owner on a server where the
  // bearer token is the gate or the peer is loopback (probeAllowed, as the spawning reads); a scoped token gets the items with diff null.
  app.get("/v1/runs/:source/:run/checks", (c) => {
    const a = currentActor();
    const r = runChecks(db, c.req.param("source"), c.req.param("run"), (!a || a.kind === "owner") && probeAllowed(ctx, c));
    return r ? c.json(r) : c.json({ error: "run not found", code: "run_not_found" }, 404);
  });
}
