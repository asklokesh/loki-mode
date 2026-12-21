// Loki Hub read routes: GET /v1/work (runs grouped into pieces of work), GET /v1/work/:id (one piece of work with its attempts), GET /v1/runners (one runner per reporting source) and
// GET /v1/runs/:source/:run/checks (what holds a run's label, with the named file's diff).
// New file: no existing route module owns work grouping, runners or the checks view; runs.ts and diffstat.ts keep the per-run reads they share.
// Every route is read-only. A scoped token sees only its organisation's repositories (the same repos list /v1/runs uses; the checks route is
// checked by tenancyGuard through runInOrg). /v1/work counts every run in scope and pages the list by cursor, with a fixed number of queries per request, never one per run.
import { and, asc, desc, eq, inArray, like, sql } from "drizzle-orm";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import { orgRepos } from "../../db/tenancy.ts";
import { events, localRepos, prState, runs, workAcks } from "../../db/schema.ts";
import type { Db } from "../../db/migrate.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { fileDiffFor, readRunJson, runDirFor, type FileDiff } from "../diffstat.ts";
import { canonicalIssueRef } from "../../../../../loki-ts/src/engine10/events.ts";
import { displayLabel, holdClassOf } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import { effectiveVerdict } from "../integrity.ts";
import { runFolderOf } from "../repos.ts";
import { DISPLAY_TYPES, displayFacts, displayFor, holdingItems, liveInfo, loadEvents, parseRun, runDetail, runFilterQuery, runFilterSql, statementOf, titleOf, type HoldingItem, type RunFilter } from "../runs.ts";
import { goalInRepo, goalOfChange, type GoalView } from "./programs.ts";
import { costPerVerified, labelVersions, outcomeClass } from "./stats.ts";
import { unnamedFolders } from "./workspace.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";

export const WORK_MAX_ATTEMPTS = 50, RUNNERS_MAX = 200, HIDDEN_EXAMPLES = 5;
/** The checks route lists at most CHECKS_MAX_ITEMS items and reads a diff (one git spawn, at most 20 kB) for the first CHECKS_MAX_DIFFS named files only. */
export const CHECKS_MAX_ITEMS = 200, CHECKS_MAX_DIFFS = 20;
const BUCKETS = new Set(["needs", "running", "delivered", "history", "all"]);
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
/** The label pills over a list: a piece of work by the label of its newest attempt. */
const LABELS: Record<string, (label: string) => boolean> = {
  review: (l) => l === "TESTED", verified: (l) => l === "VERIFIED",
  work: (l) => /^(NOT PROVEN|SPEC CONFLICT|UNVERIFIED|FAILED|TAMPERED)/.test(l) || l.includes("NOT CHECKED") || l.includes("UNATTESTED"),
};
/** change: only the piece of work one of whose attempts carries this change id (or whose item id is this), for GET /v1/work/:id.
 *  limit and cursor page the list (newest first); the counts, the results and the facets always cover every run in scope.
 *  repo: owner/name, or the name of a folder whose runs name no repository. label: one of LABELS.
 *  goals: the long goals the caller may see. A goal's row stands for its part runs: they are left out of the list and the counts, and the goal is counted on its own
 *  list. A runner, person, model or period picks runs, so under one of those the parts are listed as work and the goals are not. */
export interface WorkQuery extends RunFilter { goals?: readonly GoalView[]; label?: string; bucket?: string; repo?: string; q?: string; include_hidden?: boolean; repos?: string[]; change?: string; limit?: number; cursor?: string }
const changeOf = (r: Row): string => r.changeId ?? r.runId;
const chunk = <T,>(xs: T[], n = 400): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const asEnv = (r: typeof events.$inferSelect): EventEnvelope => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }) as EventEnvelope;
export const WORK_PAGE = 100, WORK_PAGE_MAX = 200, FACET_MAX = 200;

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

/** Who a piece of work waits on, and why in one sentence. Null: nobody. */
export interface Waiting { on: "answer" | "review" | "decide" | "next_step" | "check"; why: string }
const OK_VERDICT = /^(VERIFIED|ALREADY_SATISFIED)/, INTEGRITY_VERDICT = /^(TAMPERED|UNVERIFIED)/, STOPPED_VERDICT = /^(STOPPED|CANCELLED)/;
/** The one rule for what waits on a person, over the newest attempt of a piece of work (and nothing a browser remembers):
 *  a question, a run whose log did not pass its check, a pull request nobody has merged or closed, items left to decide, or a failure that names its next step (the outcome event).
 *  A later attempt replaces the work's newest attempt, a merged or closed pull request ends the wait, and a person's acknowledgement (stored with who and when) holds for that attempt only. */
export function waitingOf(a: { verdict: string; pr: string | null | undefined; hasPr: boolean; outcome: { command?: unknown; ended?: unknown; next?: unknown } | null }): { bucket: "needs" | "delivered" | "history"; waiting: Waiting | null } {
  const v = a.verdict.toUpperCase();
  if (INTEGRITY_VERDICT.test(v)) return { bucket: "needs", waiting: { on: "check", why: "The run's log did not pass its integrity check, so its result cannot be trusted." } };
  if (v.startsWith("SPEC_CONFLICT")) return { bucket: "needs", waiting: { on: "answer", why: "The run stopped on a question that only a person can answer." } };
  if (a.hasPr) {
    if (a.pr === "merged") return { bucket: "delivered", waiting: null };
    if (a.pr === "closed") return { bucket: "history", waiting: null };
    if (!a.pr) return { bucket: "needs", waiting: { on: "review", why: "The Hub has not read its pull request from GitHub yet. Look at it there to see whether it still needs you." } };
    return { bucket: "needs", waiting: { on: "review", why: "Its pull request is open. Review it, then merge it or close it on GitHub." } };
  }
  if (OK_VERDICT.test(v)) return { bucket: "delivered", waiting: null };
  if (v.startsWith("NOT_PROVEN")) return { bucket: "needs", waiting: { on: "decide", why: "The run left items that need a decision." } };
  if (STOPPED_VERDICT.test(v) || a.outcome?.ended === "stopped") return { bucket: "history", waiting: null };
  if (typeof a.outcome?.command === "string" && a.outcome.command) return { bucket: "needs", waiting: { on: "next_step", why: typeof a.outcome.next === "string" && a.outcome.next ? a.outcome.next : "The run ended with a step Loki can take." } };
  return { bucket: "history", waiting: null };
}

const issueKeyOf = (r: Row): string | null => (r.issueRef ? (canonicalIssueRef(r.issueRef, r.originRepo) ?? r.issueRef.toLowerCase()) : null);
/** One piece of work: every attempt at one issue (any spelling of its reference), else every run of one change id (a brief's retry joins the run it retries), else the run alone. */
const groupOf = (r: Row): string => { const i = issueKeyOf(r); return i ? `issue:${i}` : r.changeId && r.changeId !== r.runId ? `change:${r.changeId}` : `run:${keyOf(r)}`; };
const asCursor = (r: Row): string => Buffer.from(JSON.stringify([r.startedAt ?? "", r.sourceId, r.runId])).toString("base64url");
/** True when run a is after the cursor in the list's order (newest start first, then source and run id). */
function afterCursor(r: Row, cursor: string): boolean {
  try {
    const [t, s, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string, string], at = r.startedAt ?? "";
    return at < t || (at === t && (r.sourceId > s || (r.sourceId === s && r.runId > id)));
  } catch { return false; }
}

/** The runs of one repository. Owner/Name and owner/name are one (GitHub ignores case); a run that recorded no repository is in the one its issue names, else in the
 *  folder it was made in, which a name without a slash means (as it means any owner's repository of that name). */
function inRepo(db: Db, repo: string) {
  const r = repo.toLowerCase(), named = sql`(${runs.originRepo} is null and substr(lower(${runs.issueRef}), 1, ${r.length + 1}) = ${`${r}#`})`;
  if (r.includes("/")) return sql`(lower(${runs.originRepo}) = ${r} or ${named})`;
  const folders = Object.entries(unnamedFolders(db)).filter(([, n]) => n.toLowerCase() === r).map(([s]) => s);
  return sql`(lower(${runs.originRepo}) = ${r} or substr(lower(${runs.originRepo}), ${-(r.length + 1)}) = ${`/${r}`} or ${folders.length ? sql`(${runs.originRepo} is null and ${inArray(runs.sourceId, folders)})` : sql`0`})`;
}

export function listWork(db: Db, q: WorkQuery) {
  const where = and(
    q.repo ? inRepo(db, q.repo) : undefined,
    q.repos ? (q.repos.length ? inArray(sql`lower(${runs.originRepo})`, q.repos) : sql`0`) : undefined,
  );
  // Every run in scope is read, so a count is a count of the store and never of a sample, and the newest attempt of a piece of work is the newest even when
  // a person, model or runner filter would not keep it. The filters choose pieces afterwards. The lookups below run once for all groups, in chunks.
  const rows = db.select().from(runs).where(where).orderBy(desc(runs.startedAt), asc(runs.sourceId), asc(runs.runId)).all();
  const verdictOf = (r: Row): string => String(effectiveVerdict({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1 }) ?? "UNKNOWN");
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const g = groupOf(r); const list = groups.get(g) ?? []; list.push(r); groups.set(g, list); }
  if (q.change !== undefined) for (const [g, list] of groups) if (g !== q.change && !list.some((r) => changeOf(r) === q.change || r.runId === q.change)) groups.delete(g);
  // runner, person and model keep a piece that has an attempt by them; the period keeps a piece whose newest attempt started in it.
  const by = runFilterSql({ ...q, since: undefined });
  const byKeys = by ? new Set(db.select({ sourceId: runs.sourceId, runId: runs.runId }).from(runs).where(by).all().map(keyOf)) : null;
  for (const [g, list] of groups) if ((byKeys && !list.some((r) => byKeys.has(keyOf(r)))) || (q.since && (list[0]!.startedAt ?? "") < q.since)) groups.delete(g);
  const latests = [...groups.values()].map((l) => l[0]!);

  // A single run with no issue, no pull request and a text task may be a Loki command typed as a task: its title and seal decide (hiddenRun).
  const maybeHidden = latests.filter((r) => groups.get(groupOf(r))!.length === 1 && !r.issueRef && !r.prUrl && (r.taskSource === null || r.taskSource === "text"));
  const titles = new Map<string, string | null>();
  const readTitles = (rs: Row[]): void => { for (const [k, evs] of eventsOf(db, rs.filter((r) => !titles.has(keyOf(r))), and(eq(events.type, "stage.completed"), eq(events.stage, "intake")))) titles.set(k, titleOf(evs[0]?.data as Record<string, unknown> | undefined)); for (const r of rs) if (!titles.has(keyOf(r))) titles.set(keyOf(r), null); };
  readTitles(maybeHidden);
  const sealed = new Set(maybeHidden.length ? eventsOf(db, maybeHidden, eq(events.type, "receipt.sealed")).keys() : []);

  // The pull request of a piece of work is the newest attempt's that has one: a later attempt that opened none does not take it away.
  const prOf = (list: Row[]): Row | undefined => list.find((r) => !!r.prUrl);
  const prs = new Map<string, { state: string; draft: boolean | null; checked_at: string }>();
  for (const urls of chunk([...new Set([...groups.values()].map((l) => prOf(l)?.prUrl).filter((u): u is string => !!u))])) for (const x of db.select().from(prState).where(inArray(prState.prUrl, urls)).all()) prs.set(x.prUrl, { state: x.state, draft: x.draft === null ? null : x.draft === 1, checked_at: x.checkedAt });
  const acks = new Map(db.select().from(workAcks).all().map((a) => [a.workId, a]));
  // The outcome event is read only for a failure that has no pull request: the one place a next step decides whether anyone is waiting.
  const failedNoPr = latests.filter((r) => r.endedAt && !prOf(groups.get(groupOf(r))!) && !OK_VERDICT.test(verdictOf(r)) && !INTEGRITY_VERDICT.test(verdictOf(r)) && !/^(SPEC_CONFLICT|NOT_PROVEN|STOPPED|CANCELLED)/.test(verdictOf(r)));
  const outcomes = failedNoPr.length ? eventsOf(db, failedNoPr, eq(events.type, "outcome")) : new Map<string, EventEnvelope[]>();

  interface Item { id: string; list: Row[]; latest: Row; bucket: "needs" | "running" | "delivered" | "history"; waiting: Waiting | null; ack: { by: string; at: string } | null; hidden: boolean }
  const items: Item[] = [];
  for (const [id, list] of groups) {
    const latest = list[0]!, prUrl = prOf(list)?.prUrl, pr = prUrl ? prs.get(prUrl) : undefined;
    let bucket: Item["bucket"], waiting: Waiting | null = null, ack: Item["ack"] = null;
    if (!latest.endedAt) bucket = "running";
    else {
      const w = waitingOf({ verdict: verdictOf(latest), pr: pr?.state, hasPr: !!prUrl, outcome: (outcomes.get(keyOf(latest))?.findLast((e) => e.type === "outcome")?.data as Record<string, unknown> | undefined) ?? null });
      bucket = w.bucket; waiting = w.waiting;
      const a = acks.get(id);
      if (waiting && a && a.runId === latest.runId) { bucket = "history"; waiting = null; ack = { by: a.actor, at: a.at }; }
    }
    items.push({ id, list, latest, bucket, waiting, ack, hidden: list.length === 1 && hiddenRun(latest, titles.get(keyOf(latest)) ?? null, sealed.has(keyOf(latest))) });
  }
  const hiddenItems = items.filter((w) => w.hidden), shown = q.include_hidden ? items : items.filter((w) => !w.hidden);
  // A goal and its parts are one thing on every list and in every count: the goal's row stands for the part runs, whatever list they would be on.
  const goals = by || q.since ? [] : (q.goals ?? []).filter((g) => !q.repo || goalInRepo(g, q.repo));
  const partOf = (w: Item, of: readonly GoalView[]): boolean => { const id = goalOfChange(w.latest.changeId); return !!id && of.some((g) => g.program_id === id); };
  const counts = { needs: 0, running: 0, delivered: 0, history: 0, all: 0 };
  for (const w of [...shown.filter((x) => !partOf(x, goals)), ...goals]) { counts[w.bucket]++; counts.all++; }

  // How much was verified, and what that cost: stats.ts outcomeClass and costPerVerified, the ones every report uses, over pieces of work instead of runs. A piece is its
  // newest attempt with the cost of all of them, so work that never became verified counts against the cost of what did.
  const priced = shown.map((w) => ({ ...w.latest, costUsd: w.list.every((r) => typeof r.costUsd === "number") ? w.list.reduce((n, r) => n + r.costUsd!, 0) : null }));
  const done = priced.filter((r) => r.endedAt), per = costPerVerified(labelVersions(db, done)), r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
  const results = {
    since: q.since ?? null, pieces: shown.length, ended: done.length, running: shown.length - done.length, verified: done.filter((r) => outcomeClass(r) === "verified").length, unchecked: done.filter((r) => outcomeClass(r) === "unchecked").length,
    spend_usd: r6(priced.reduce((n, r) => n + (r.costUsd ?? 0), 0)), unpriced: priced.filter((r) => r.costUsd === null).length, cost_per_verified_usd: per.value, cost_per_verified_n: per.n,
  };

  const needle = (q.q ?? "").trim().toLowerCase();
  if (needle) readTitles(shown.flatMap((w) => w.list));
  const titleFor = (w: Item): string => w.list.map((r) => titles.get(keyOf(r)) ?? null).find((t) => !!t) ?? w.latest.issueRef ?? w.latest.runId;
  const listed = !q.bucket || q.bucket === "all" ? null : q.bucket;
  const goalsFound = goals.filter((g) => !needle || `${g.goal} ${g.repo} ${g.origin ?? ""}`.toLowerCase().includes(needle)); // a part is listed as work when the search finds it and not its goal
  let matched = shown
    .filter((w) => (!listed || w.bucket === listed) && !partOf(w, goalsFound))
    .filter((w) => !needle || [titleFor(w), w.latest.issueRef ?? "", w.latest.originRepo ?? "", w.latest.runId].some((s) => s.toLowerCase().includes(needle)));
  const labelled = q.label ? LABELS[q.label] : undefined;
  if (labelled) {
    const ends = matched.map((w) => w.latest).filter((r) => r.endedAt), evs = eventsOf(db, ends.filter((r) => verdictOf(r) === "NOT_PROVEN"), inArray(events.type, DISPLAY_TYPES));
    matched = matched.filter((w) => w.latest.endedAt && labelled(String(verdictOf(w.latest) === "NOT_PROVEN" ? displayFor(db, w.latest.sourceId, w.latest.runId, "NOT_PROVEN", evs.get(keyOf(w.latest)) ?? []).display_label || "NOT_PROVEN" : verdictOf(w.latest)).toUpperCase().replace(/_/g, " ")));
  }
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : WORK_PAGE, 1), WORK_PAGE_MAX);
  const from = q.cursor ? matched.findIndex((w) => afterCursor(w.latest, q.cursor!)) : 0;
  const page = from < 0 ? [] : matched.slice(from, from + limit), more = from >= 0 && from + limit < matched.length;

  // The page's own reads: titles, the display events of NOT PROVEN attempts, the stage of running ones.
  const pageRows = page.flatMap((w) => w.list);
  readTitles(pageRows);
  const partial = page.flatMap((w) => w.list.slice(0, WORK_MAX_ATTEMPTS)).filter((r) => r.endedAt && verdictOf(r) === "NOT_PROVEN");
  const displayEvs = partial.length ? eventsOf(db, partial, inArray(events.type, DISPLAY_TYPES)) : new Map<string, EventEnvelope[]>();
  const running = page.map((w) => w.latest).filter((r) => !r.endedAt);
  const stageEvs = running.length ? eventsOf(db, running, like(events.type, "stage.%")) : new Map<string, EventEnvelope[]>();
  const statements = eventsOf(db, pageRows, inArray(events.type, ["run.started", "run.completed"]));
  const statementFor = (r: Row) => statementOf(statements.get(keyOf(r)) ?? [], r.model);
  const label = (r: Row): { label: string; reason: string | null; holds: { kind: string; raw: string }[] | null } => {
    if (!r.endedAt) return { label: "RUNNING", reason: null, holds: null };
    const d = displayFor(db, r.sourceId, r.runId, verdictOf(r), displayEvs.get(keyOf(r)) ?? []);
    return { label: d.display_label || verdictOf(r), reason: d.display_reason, holds: d.holds };
  };
  const work = page.map((w) => {
    const latest = w.latest, lp = parseRun(latest), l = label(latest), costs = w.list.map((r) => r.costUsd), prRun = prOf(w.list), pr = prRun?.prUrl ? prs.get(prRun.prUrl) : undefined;
    return {
      id: w.id, change_id: changeOf(latest), issue_ref: latest.issueRef, title: titleFor(w), origin_repo: w.list.map((r) => r.originRepo).find((o) => !!o) ?? null,
      label: l.label, reason: l.reason, holds: l.holds, bucket: w.bucket, waiting: w.waiting, ack: w.ack, attempts: w.list.length,
      cost_usd_total: costs.every((c) => typeof c === "number") ? r6((costs as number[]).reduce((a, b) => a + b, 0)) : null,
      pr: prRun?.prUrl ? { url: prRun.prUrl, state: pr?.state ?? null, draft: pr?.draft ?? parseRun(prRun).pr_draft, checked_at: pr?.checked_at ?? null } : null,
      latest: {
        source_id: latest.sourceId, run_id: latest.runId, status: lp.status, current_stage: latest.endedAt ? null : liveInfo(stageEvs.get(keyOf(latest)) ?? []).current_stage,
        started_at: latest.startedAt, ended_at: latest.endedAt, cost_usd: lp.cost_usd, elapsed_s: lp.elapsed_s, pr_url: latest.prUrl, ...statementFor(latest),
      },
      runs: w.list.slice(0, WORK_MAX_ATTEMPTS).map((r) => { const x = parseRun(r); return { source_id: r.sourceId, run_id: r.runId, change_id: changeOf(r), started_at: r.startedAt, label: label(r).label, cost_usd: x.cost_usd, elapsed_s: x.elapsed_s, ...statementFor(r) }; }),
    };
  });
  return {
    work, goals: labelled || q.cursor ? [] : goalsFound.filter((g) => !listed || g.bucket === listed), counts, results, total: matched.length, runs: matched.reduce((n, w) => n + w.list.length, 0), next_cursor: more ? asCursor(page[page.length - 1]!.latest) : null,
    hidden: { count: hiddenItems.length, examples: [...new Set(hiddenItems.map((w) => titleFor(w)))].slice(0, HIDDEN_EXAMPLES) },
    considered: rows.length,
  };
}

/** The people, models, runners and repositories the store holds, with how many runs each has, so a filter box offers every value and not the ones on screen.
 *  Scope (a scoped token's repositories) applies; the filters do not, or choosing one value would hide the rest. */
export function workFacets(db: Db, repos: string[] | undefined) {
  const scope = repos ? (repos.length ? inArray(sql`lower(${runs.originRepo})`, repos) : sql`0`) : undefined;
  const n = sql<number>`count(*)`;
  const by = (col: any) => db.select({ value: col, n }).from(runs).where(and(scope, sql`${col} is not null`)).groupBy(col).orderBy(desc(n), asc(col)).limit(FACET_MAX + 1).all() as { value: string; n: number }[];
  const cut = <T,>(xs: T[]): { values: T[]; more: boolean } => ({ values: xs.slice(0, FACET_MAX), more: xs.length > FACET_MAX });
  const runners = db.select({ value: runs.runnerId, name: sql<string | null>`max(${runs.runnerName})`, n }).from(runs).where(and(scope, sql`${runs.runnerId} is not null`)).groupBy(runs.runnerId).orderBy(desc(n), asc(runs.runnerId)).limit(FACET_MAX + 1).all() as { value: string; name: string | null; n: number }[];
  return { actors: cut(by(runs.actor)), models: cut(by(runs.model)), runners: cut(runners), repos: cut(by(runs.originRepo)) };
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
  if (d.effective_verdict === "NOT_PROVEN") { try { dlItems = displayLabel(displayFacts(evs)).items; } catch { dlItems = []; } }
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
  // The goals GET /v1/programs read in the folders of this machine, for the person whose machine it is; a scoped token sees only runs.
  const goalsFor = (c: Parameters<RouteCtx["peerIsLoopback"]>[0]): readonly GoalView[] => { const a = currentActor(); return ctx.act === ctx.app && ctx.peerIsLoopback(c) && (!a || a.kind === "owner") ? ctx.goals?.rows ?? [] : []; };
  // Reading the list is what keeps its pull requests true, on a shared Hub too: no page has to ask for that on the machine that runs Loki.
  const readPrs = (c: Parameters<RouteCtx["peerIsLoopback"]>[0]): boolean => probeAllowed(ctx, c) && !!ctx.prs?.read().checking;
  app.get("/v1/work", (c) => {
    const q = c.req.query();
    if (q.label !== undefined && !Object.hasOwn(LABELS, q.label)) return c.json({ error: `label must be ${Object.keys(LABELS).join(", ")}` }, 400);
    if (q.bucket !== undefined && !BUCKETS.has(q.bucket)) return c.json({ error: "bucket must be needs, running, delivered, history or all" }, 400);
    if (q.include_hidden !== undefined && !["0", "1"].includes(q.include_hidden)) return c.json({ error: "include_hidden must be 0 or 1" }, 400);
    if ((q.repo ?? "").length > 200 || (q.q ?? "").length > 200) return c.json({ error: "repo and q are at most 200 characters" }, 400);
    if (q.limit !== undefined && !/^[1-9][0-9]{0,3}$/.test(q.limit)) return c.json({ error: `limit must be a whole number from 1 to ${WORK_PAGE_MAX}` }, 400);
    const repos = scopedRepos(), checking = !q.cursor && readPrs(c);
    return c.json({ checking, ...listWork(db, { goals: goalsFor(c), label: q.label, bucket: q.bucket, repo: q.repo || undefined, q: q.q, include_hidden: q.include_hidden === "1", repos, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor || undefined, ...runFilterQuery(q) }), ...(q.cursor ? {} : { facets: workFacets(db, repos) }), caps: capsOf(c, null) });
  });
  // A person says "I have seen this" about a piece of work that waits on them. The server keeps who and when, so every browser agrees; the mark holds for the
  // attempt it was given on (the body names it, so a person never marks an attempt they have not seen), and a later attempt puts the work back in front of people. Only work that is waiting can be marked.
  const ackable = (c: Parameters<RouteCtx["peerIsLoopback"]>[0]) => (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") && probeAllowed(ctx, c);
  app.post("/v1/work/:id/ack", async (c) => {
    if (!ackable(c)) return c.json({ error: "acknowledging needs a JSON request from this machine or with the Hub's token", code: "ack_refused" }, 403);
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const seen = ((await c.req.json().catch(() => null)) as { run_id?: unknown } | null)?.run_id;
    if (typeof seen !== "string" || !seen || seen.length > 300) return c.json({ error: "run_id is the attempt the person was looking at", code: "bad_run_id" }, 400);
    const w = listWork(db, { include_hidden: true, repos: scopedRepos(), change: id }).work[0];
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    if (w.latest.run_id !== seen) return c.json({ error: "A newer attempt has arrived. Open it.", code: "newer_attempt", run_id: w.latest.run_id }, 409);
    if (w.bucket !== "needs") return c.json({ error: "Nothing is waiting on a person for this work.", code: "not_waiting" }, 409);
    const row = { workId: w.id, runId: w.latest.run_id, actor: actorLabel("local"), at: new Date().toISOString() };
    db.insert(workAcks).values(row).onConflictDoUpdate({ target: workAcks.workId, set: row }).run();
    audit(db, { kind: "work.ack", target: w.id, result: "ok", detail: row.runId });
    return c.json({ ok: true, work_id: w.id, run_id: row.runId, by: row.actor, at: row.at });
  });
  app.delete("/v1/work/:id/ack", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "this needs the Hub's token or a request from this machine", code: "ack_refused" }, 403);
    const w = listWork(db, { include_hidden: true, repos: scopedRepos(), change: c.req.param("id") }).work[0];
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    db.delete(workAcks).where(eq(workAcks.workId, w.id)).run();
    audit(db, { kind: "work.unack", target: w.id, result: "ok" });
    return c.json({ ok: true, work_id: w.id });
  });
  // One piece of work by its change id (any attempt's, so the page still opens after a retry that took a new id) or its item id, with every
  // attempt, newest first, and what this Hub can do for it (caps). The same rows and rules as GET /v1/work; a scoped token sees only its repositories.
  app.get("/v1/work/:id", (c) => {
    const id = c.req.param("id");
    if (!id || id.length > 300) return c.json({ error: "work id must be 1 to 300 characters", code: "bad_work_id" }, 400);
    const w = listWork(db, { include_hidden: true, repos: scopedRepos(), change: id }).work[0];
    if (!w) return c.json({ error: "No work with this id on this Hub.", code: "work_not_found" }, 404);
    return c.json({ work: w, checking: readPrs(c), caps: capsOf(c, w.latest) });
  });
  // DB reads plus, for a named changed file, a git diff in the run's discovered checkout. The diff is read only for the owner on a server where the
  // bearer token is the gate or the peer is loopback (probeAllowed, as the spawning reads); a scoped token gets the items with diff null.
  app.get("/v1/runs/:source/:run/checks", (c) => {
    const a = currentActor();
    const r = runChecks(db, c.req.param("source"), c.req.param("run"), (!a || a.kind === "owner") && probeAllowed(ctx, c));
    return r ? c.json(r) : c.json({ error: "run not found", code: "run_not_found" }, 404);
  });
}
