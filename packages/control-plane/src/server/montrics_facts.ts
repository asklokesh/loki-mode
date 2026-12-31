// The one read of the Hub's runs that every number on the Montrics page is counted from. It reads the runs of the caller's view once, groups them into pieces of work
// with the same key GET /v1/work uses (routes/work.ts groupOf), joins what became of each pull request once, and hands the result to the pure measures module
// (loki-ts/src/measures), which counts it. Nothing here counts a measure: a figure and the rows behind it come from the same rowsOf call (routes/montrics.ts).
import { changeMark, keeper } from "../db/reads.ts";
import { and, eq, getTableColumns, gte, inArray, isNotNull, lt, sql, type SQL } from "drizzle-orm";
import { compareDelivery, type DeliveryOutcome, type CardParts } from "../../../../loki-ts/src/metrics/scorecard.ts";
import { settledOf, STAY_DAYS } from "../../../../loki-ts/src/measures/kept.ts";
import { approved, LOST_AFTER_MS } from "../../../../loki-ts/src/measures/defs.ts";
import { causeOf, kindOfRun, routingOfRun } from "../../../../loki-ts/src/measures/compute.ts";
import type { Delivered, Deploy, Facts, MeasureId, Period, Piece, Pr, Scope, Try } from "../../../../loki-ts/src/measures/types.ts";
import { currentLabel } from "../../../../loki-ts/src/engine10/types.ts";
import { wideOfChange } from "../../../../loki-ts/src/wide/types.ts";
import { personOfRun } from "../../../../loki-ts/src/e10ext/runner_report.ts";
import type { projectDeliveryFacts } from "../../../../loki-ts/src/ship/deliver.ts";
import { deployEnds, readShipJournal, type DeployEnd, type ReadLine } from "../../../../loki-ts/src/ship/ledger.ts";
import { paymentIncidents } from "../../../../loki-ts/src/ship/after_ship.ts";
import { recordsHere, registeredCheckouts, repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { riskOf } from "./risk_reading.ts";
import { covers, within, type View } from "../db/company.ts";
import type { Db } from "../db/migrate.ts";
import { holdsOf, tenantOf } from "../db/tenancy.ts";
import { currentActor } from "./actor.ts";
import { changes, events, localRepos, orgs, projectRepos, runs, scorecards, teamRepos, teams } from "../db/schema.ts";
import { endSealSeq, readResult, SEAL_TYPES } from "./integrity.ts";
import { ruleOf, type Rule } from "./routes/stats.ts";
import { titleOf } from "./runs.ts";
import { shownOf } from "./result_lines.ts";
import { goalOfChange, type GoalView } from "./routes/programs.ts";
import { goalWaits, groupOf, hiddenRun, pausedRuns, pausedSay, prSnapshot, prRunOf, retriedRuns, standReader } from "./routes/work.ts";

const DAY_MS = 86_400_000;
/** A stored event payload as an object, or null when the cell is damaged: that event says nothing, and the page stays up. */
const cellObject = (text: string): Record<string, unknown> | null => {
  try { const v = JSON.parse(text) as unknown; return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
};

export const FACTS_TTL_MS = 30_000;
type Run = typeof runs.$inferSelect;
const keyOf = (r: { sourceId: string; runId: string }): string => `${r.sourceId}/${r.runId}`;
const RUN_COLUMNS = sql.join(Object.entries(getTableColumns(runs)).map(([key, column]) => sql`${column} as ${sql.identifier(key)}`), sql`, `);
/** Every column of the runs a condition names, as db.select().from(runs) gives them (no column of this table is converted on the way out). The store names the
 *  columns itself: mapping each row in JavaScript cost more than reading it, over every run of the view. */
const runRows = (db: Db, where: SQL | undefined): Run[] => db.all<Run>(where ? sql`select ${RUN_COLUMNS} from ${runs} where ${where}` : sql`select ${RUN_COLUMNS} from ${runs}`);
const chunk = <T,>(xs: T[], n = 400): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const iso = (ms: number): string => new Date(ms).toISOString();

/** The repository a piece of work is in, lower case: the one its runs recorded, else the one its issue reference names. */
const repoOf = (r: Run): string | null => {
  if (r.originRepo) return r.originRepo.toLowerCase();
  const m = /^([\w.-]+\/[\w.-]+)#\d+$/.exec(r.issueRef ?? "");
  return m ? m[1]!.toLowerCase() : null;
};

/** What the scorecard rows and the accuracy ledger say became of each pull request: reverted, stayed, edited, reviewed and repaired, by the pull request's address. The ledger's rule (routes/stats.ts
 *  ledgerRows) leads: a person's override decides, then a revert either of them knows, because a card made before the revert cannot know of it. */
type Said = Pick<Pr, "reverted" | "stayed" | "edited" | "grade" | "fixed">;
function outcomesOf(db: Db, view: View | undefined, urls: readonly string[], recorded: ReturnType<typeof prSnapshot>["outcomes"]): Map<string, Said> {
  const out = new Map<string, Said>();
  const want = new Set(urls);
  const cards = view ? (view.orgs.length ? db.select().from(scorecards).where(inArray(scorecards.orgId, [...view.orgs])).all() : []) : db.select().from(scorecards).all();
  // Two organisations that held one repository each keep a card naming the same pull requests: one entry per pull request, the newest card's.
  for (const c of cards.sort((a, b) => cmp(a.sentAt, b.sentAt))) {
    let parts: CardParts;
    try { parts = JSON.parse(c.body) as CardParts; } catch { continue; }
    for (const r of Array.isArray(parts?.rows) ? parts.rows : []) {
      if (!r || !want.has(r.pr_url) || r.outcome?.state !== "merged") continue; // a card's stayed is false for a pull request that never merged; only a merge says anything here
      const s = r.outcome.edit ? settledOf(r.outcome, r.stayed) : null;
      out.set(r.pr_url, { reverted: typeof r.outcome.reverted === "boolean" ? r.outcome.reverted : null, stayed: r.stayed, edited: s?.edited ?? null, grade: s?.grade ?? "not_read", fixed: s?.fixed ?? null });
    }
  }
  for (const o of recorded) {
    const have = out.get(o.prUrl), merged = o.state === "merged", said = (o.override === "reverted" || o.override === "not_reverted") && (merged || o.state === null) ? o.override : null;
    const seen = !merged ? null : o.revert === "reverted" ? true : o.revert === "none" ? false : null;
    const reverted = said ? said === "reverted" : have?.reverted === true || seen === true ? true : have?.reverted ?? seen;
    let stayed: boolean | null = false;
    if (reverted !== true) {
      stayed = have?.reverted === true ? null : have?.stayed ?? null; // a card that called it reverted was overruled, so what it says of staying is too
      const readAt = said ? o.overrideAt : o.revertCheckedAt;
      if (stayed === null && merged && reverted === false && o.mergedAt && readAt && Date.parse(readAt) - Date.parse(o.mergedAt) >= STAY_DAYS * DAY_MS) stayed = true;
    }
    out.set(o.prUrl, { reverted, stayed, edited: have?.edited ?? null, grade: have?.grade ?? (merged ? "not_read" : null), fixed: have?.fixed ?? null }); // the ledger knows nothing of edits or reviews
  }
  return out;
}

type ShipHold = "repository_scope" | "journal_unconfirmed" | "change_unconfirmed";
/** Canonical repository keys stay attached until observations are scoped to the viewer. */
export interface ShipRecord {
  key: string; repo: string | null; ends: DeployEnd[]; delivered: ReturnType<typeof projectDeliveryFacts>;
  state: "public" | "local" | Exclude<ShipHold, "change_unconfirmed">; observed: boolean;
  ambiguousEnds?: DeployEnd[];
  localActs?: string[];
}

/** One signed deployment identity must resolve before it contributes to a cohort. */
export function observedDeployEnds(lines: readonly ReadLine[]) {
  const localOnly = (line: ReadLine) => line.data.scope === "offline_simulation" || line.data.scope === "rehearsal" ||
    line.data.rehearsal === true || line.data.provider === "rehearsal";
  const real = lines.filter(line => !localOnly(line));
  const localActs = lines.filter(line => localOnly(line) && ["deploy", "accept", "rollback"].includes(line.kind) && line.data.end !== "started")
    .map(({ id }) => id);
  const counts = new Map<string, number>();
  const candidates = deployEnds(real);
  for (const end of candidates) counts.set(end.id, (counts.get(end.id) ?? 0) + 1);
  for (const id of localActs) if (counts.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  return { real, localActs, ends: candidates.filter(end => counts.get(end.id) === 1),
    ambiguousEnds: candidates.filter(end => counts.get(end.id) !== 1) };
}
export type MontricsFacts = Facts & {
  ship_holds: { org: string | null; repo: string | null; reason: ShipHold; at?: string }[];
};
const deployIdentity = (d: { id: string; org: string | null; repo: string | null }): string => JSON.stringify([d.org, d.repo, d.id]);
const deployStatus = (s: string | null): Deploy["status"] | null => {
  if (s === "succeeded" || s === "deployed") return "live";
  if (s === "rolled_back" || s === "deploy_rolled_back") return "taken_back";
  if (s === "failed" || s === "deploy_failed") return "failed";
  return null; // a deploy that is only started is not yet one the page counts
};

/** A long goal as Needs you and Work count it: it stands for its parts, and waits once for each thing it asks of a person (routes/work.ts goalWaits). open: it has not ended. */
interface Standing { id: string; goal: string; repo: string | null; open: boolean; waits: { id: string; on: "answer" | "decide" | "held"; why: string; run_id: string | null; since: string | null }[] }
const ON = { question: "answer", approval: "decide", hold: "held", plan: "decide", outcome: "held" } as const;
const standingOf = (g: GoalView): Standing => ({
  id: g.program_id, goal: g.goal, repo: g.origin?.toLowerCase() ?? null, open: g.bucket === "needs" || g.bucket === "running",
  waits: g.bucket === "needs" ? goalWaits(g).map((w) => ({ id: w.id, on: ON[w.kind], why: w.asked ?? w.why, run_id: w.run_id, since: w.since })) : [],
});

/** The titles of these runs, by run key: what the intake stage said of the task. */
function titlesOf(db: Db, want: ReadonlySet<string>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const x of db.select({ s: events.sourceId, r: events.runId, d: events.data }).from(events).where(and(eq(events.type, "stage.completed"), eq(events.stage, "intake"))).all()) { const k = `${x.s}/${x.r}`; if (want.has(k) && !out.has(k)) out.set(k, titleOf(x.d as Record<string, unknown>)); }
  return out;
}

/** The checks each of these runs executed, by run key: for every check name the folders it ran in. A check recorded not_run did not execute. Lines after the run's
 *  end seal are not read. A run with no recorded check list is absent from the answer: its set is unknown, not empty. */
export function checkSetsOf(db: Db, keys: readonly { source: string; run: string }[]): Map<string, Map<string, Set<string>>> {
  const want = new Set(keys.map((k) => `${k.source}/${k.run}`)), ids = [...new Set(keys.map((k) => k.run))];
  const lines = new Map<string, { seq: number; type: string; stage: string | null; data: Record<string, unknown> }[]>();
  for (const part of chunk(ids)) {
    const found = db.select({ s: events.sourceId, r: events.runId, seq: events.seq, type: events.type, stage: events.stage, data: events.data }).from(events)
      .where(and(inArray(events.runId, part), inArray(events.type, [...SEAL_TYPES, "stage.completed", "stage.failed"]))).orderBy(events.seq).all();
    for (const e of found) {
      const k = `${e.s}/${e.r}`;
      if (want.has(k)) (lines.get(k) ?? lines.set(k, []).get(k)!).push({ seq: e.seq, type: e.type, stage: e.stage, data: (e.data ?? {}) as Record<string, unknown> });
    }
  }
  const out = new Map<string, Map<string, Set<string>>>();
  for (const [k, evs] of lines) {
    const seals = evs.filter((e) => (SEAL_TYPES as readonly string[]).includes(e.type)).map((e) => ({ v: 1 as const, ts: "", run: "", ...e }));
    const upTo = endSealSeq(seals as Parameters<typeof endSealSeq>[0]);
    for (const e of evs) {
      const checks = e.data["checks"];
      if ((e.stage !== "verify" && e.stage !== "deep") || (upTo !== null && e.seq > upTo) || !Array.isArray(checks)) continue;
      const set = out.get(k) ?? out.set(k, new Map()).get(k)!;
      for (const c of checks as { name?: unknown; cwd?: unknown; result?: unknown }[]) {
        if (typeof c?.name !== "string" || c.result === "not_run") continue;
        (set.get(c.name) ?? set.set(c.name, new Set()).get(c.name)!).add(typeof c.cwd === "string" ? c.cwd : "");
      }
    }
  }
  return out;
}

function build(db: Db, view: View | undefined, now: number, goals: readonly Standing[], ships: readonly ShipRecord[]): MontricsFacts {
  // What is read from the store is kept until it changes (db/reads.ts). What depends on the clock, this machine's files or the person asking is worked out each time.
  const keep = keeper(db.$client), of = JSON.stringify(view ?? null);
  // oldest first, exactly the reverse of Work's order, so the newest try is the same one
  const rows = keep(`runs ${of}`, () => runRows(db, view ? within(view, runs.orgId, runs.originRepo) : undefined)
    .sort((a, b) => cmp(a.startedAt ?? "", b.startedAt ?? "") || cmp(b.sourceId, a.sourceId) || cmp(b.runId, a.runId)));
  const groups = new Map<string, Run[]>();
  const isRun = keep("retried", () => retriedRuns(db));
  for (const r of rows) { const g = groupOf(r, isRun); const l = groups.get(g); if (l) l.push(r); else groups.set(g, [r]); }
  // a Loki command line that was recorded as a task is not work: Work does not list it (routes/work.ts hiddenRun), so nothing here counts it
  const paused = new Map(keep("paused", () => pausedRuns(db, null)).map((p) => [`${p.source_id}/${p.run_id}`, p]));
  const titles = keep(`titles ${of}`, () => titlesOf(db, new Set([...[...groups.values()].map((l) => keyOf(l[l.length - 1]!)), ...paused.keys()])));
  const commands = [...groups].filter(([, l]) => l.length === 1 && hiddenRun(l[0]!, titles.get(keyOf(l[0]!)) ?? null, false));
  const sealed = keep(`sealed ${of}`, () => new Set(chunk(commands).flatMap((part) => db.select({ s: events.sourceId, r: events.runId }).from(events).where(and(eq(events.type, "receipt.sealed"), inArray(events.runId, part.map(([, l]) => l[0]!.runId)))).all().map((x) => `${x.s}/${x.r}`))));
  for (const [id, l] of commands) if (!sealed.has(keyOf(l[0]!))) groups.delete(id);
  const newest = [...groups.values()].map((l) => l[l.length - 1]!);

  // the Hub's own receive time of the last line of every try that has not ended
  const heard = new Map<string, string>();
  const open = new Set(rows.filter((r) => !r.endedAt).map(keyOf));
  if (open.size) for (const x of keep("heard", () => db.$client.query("select e.source_id s, e.run_id r, max(e.received_at) m from events e join runs u on u.source_id = e.source_id and u.run_id = e.run_id where u.ended_at is null group by e.source_id, e.run_id").all() as { s: string; r: string; m: string }[])) if (open.has(`${x.s}/${x.r}`)) heard.set(`${x.s}/${x.r}`, x.m);

  // the outcome of each piece's newest try
  const wantKeys = new Set(newest.map(keyOf));
  const outcomes = new Map<string, Record<string, unknown>>();
  for (const x of keep("outcomes", () => db.select({ s: events.sourceId, r: events.runId, d: events.data, q: events.seq }).from(events).where(eq(events.type, "outcome")).orderBy(events.seq).all())) if (wantKeys.has(`${x.s}/${x.r}`)) outcomes.set(`${x.s}/${x.r}`, x.d as Record<string, unknown>);

  const prUrls = [...new Set([...groups.values()].flat().map((r) => r.prUrl).filter((u): u is string => !!u))];
  const { prs, outcomes: recorded } = keep(`prs ${of}`, () => prSnapshot(db, prUrls));
  const outcome = keep(`said ${of}`, () => outcomesOf(db, view, prUrls, recorded));

  const teamsOf = new Map<string, string[]>();
  for (const t of keep("team repos", () => db.select().from(teamRepos).all())) { const k = `${t.orgId}/${t.repo.toLowerCase()}`; const l = teamsOf.get(k); if (l) l.push(t.teamId); else teamsOf.set(k, [t.teamId]); }

  const standOf = standReader(db, now), goalBy = new Map(goals.map((g) => [g.id, g])), partOf = new Map<string, Piece>(); // the newest part of each goal

  const pieces: Piece[] = [], asked = new Set<string>(); // asked: the paused runs a piece of work asks for
  const speaks: { piece: Piece; run: Run }[] = []; // the run each piece of work is told by, for what is read of all of them at once
  for (const [id, list] of groups) {
    const latest = list[list.length - 1]!;
    const prRun = prRunOf([...list].reverse(), (u) => prs.get(u)?.state);
    const url = prRun?.prUrl ?? null;
    const seen = url ? prs.get(url) : undefined, state = seen?.state ?? null;
    const pr: Pr | null = url ? {
      url, state: state === "merged" || state === "open" || state === "closed" ? state : null, merged_at: seen?.merged_at ?? null,
      reverted: outcome.get(url)?.reverted ?? null, stayed: state === "merged" ? outcome.get(url)?.stayed ?? null : null, edited: outcome.get(url)?.edited ?? null, grade: state === "merged" ? outcome.get(url)?.grade ?? "not_read" : null, fixed: outcome.get(url)?.fixed ?? null, checked_at: seen?.checked_at ?? null,
    } : null;
    const verdict = (r: Run): string => String(readResult({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1, reread: r.reread }).word ?? "UNKNOWN");
    const latestVerdict = verdict(latest), sayOutcome = outcomes.get(keyOf(latest)) ?? null;
    const delivered = pr?.state === "merged", openPr = pr?.state === "open";
    const tries: Try[] = list.map((r, i) => {
      const k = keyOf(r), last = !r.endedAt ? heard.get(k) ?? null : null, isNewest = r === latest;
      const stateOf: Try["state"] = r.endedAt ? "ended" : paused.has(k) ? "paused" : last !== null && now - Date.parse(last) > LOST_AFTER_MS ? "lost" : "running";
      const label = currentLabel(isNewest ? latestVerdict : verdict(r));
      const said = isNewest && r.endedAt && !delivered && !openPr ? causeOf(sayOutcome, label) : null;
      return {
        source_id: r.sourceId, run_id: r.runId, n: i + 1, started_at: r.startedAt, ended_at: r.endedAt, last_heard_at: last, state: stateOf, label, model: r.model, person: personOfRun(r),
        usd: r.conflict ? null : r.costUsd, partial_usd: r.conflict ? 0 : r.partialUsd, agent_sessions: r.totalSessions, trace_id: r.traceId, cause: said?.cause ?? null, whose: said?.whose ?? null,
      };
    });
    // what it waits for is the Hub's own answer (routes/work.ts standReader), the one Needs you, Work and the badge count
    const p = latest.endedAt ? undefined : paused.get(keyOf(latest));
    const s = standOf({ id, latest, verdict: latestVerdict, pr: pr?.state, hasPr: !!url, outcome: sayOutcome, paused: p ? pausedSay(p.why) : null });
    const shown = shownOf({ latest, prRun: prRun ?? null, prState: pr?.state, bucket: s.bucket, distrust: s.distrusted });
    const later: Piece["later"] = s.later ? { since: s.later.since, why: s.later.why } : null;
    let waiting: Piece["waiting"] = s.waiting ? { on: s.waiting.on, since: p ? p.at : s.waiting.on === s.queue?.ending ? s.queue.since : latest.endedAt, why: s.waiting.why } : null;
    if (p) asked.add(keyOf(latest));
    // its item is back in the queue, so no process works on it: a try with no end is waiting, never running or lost
    else if ((later || waiting) && !latest.endedAt) tries[tries.length - 1]!.state = "waiting";
    const repo = repoOf(latest), org = latest.orgId, goal = goalBy.get(goalOfChange(latest.changeId) ?? "");
    if (goal && waiting?.on !== "paused") waiting = null; // the goal's row asks for all of its parts; a part the watch paused is asked for by itself, as in Needs you
    pieces.push({
      ...(prRun && !approved(currentLabel(verdict(prRun))) ? { pr_unapproved: true } : {}),
      id, kind: null, title: titles.get(keyOf(latest)) ?? latest.issueRef ?? latest.runId, org, teams: org && repo ? teamsOf.get(`${org}/${repo}`) ?? [] : [], repo, asked_at: list[0]!.startedAt,
      goal_id: goalOfChange(latest.changeId) ?? list.findLast((r) => !!r.goalId)?.goalId ?? wideOfChange(latest.changeId) ?? null, tries, ...(shown !== latest ? { shown: { source_id: shown.sourceId, run_id: shown.runId } } : {}), pr, waiting, later, ...(goal?.open || s.answered ? { goes_on: true } : {}), ...(s.app ? { app: true } : {}), ...(s.distrusted && prRun === latest ? { distrusted: true } : {}),
    });
    speaks.push({ piece: pieces[pieces.length - 1]!, run: shown });
    if (goal) { const p = pieces[pieces.length - 1]!, have = partOf.get(goal.id); if (!have || (latest.startedAt ?? "") > (have.tries[have.tries.length - 1]!.started_at ?? "")) partOf.set(goal.id, p); }
  }
  // what the told run of each piece verified and how it was routed: read for all pieces together, never once for each
  const shownIds = [...new Set(speaks.map((t) => t.run.runId))], shownList = shownIds.join(" ");
  const ofShown = (where: string): Map<string, { type: string; data: Record<string, unknown> }[]> => keep(`shown ${where} ${shownList}`, () => {
    const out = new Map<string, { type: string; data: Record<string, unknown> }[]>(), q = db.$client.query(`select source_id s, run_id r, type, data from events where run_id in (select value from json_each(?)) and ${where} order by seq`);
    for (const part of chunk(shownIds)) for (const x of q.all(JSON.stringify(part)) as { s: string; r: string; type: string; data: string }[]) {
      const data = cellObject(x.data), k = `${x.s}/${x.r}`;
      if (data) (out.get(k) ?? out.set(k, []).get(k)!).push({ type: x.type, data });
    }
    return out;
  });
  const verified = ofShown("stage = 'verify'"), routed = ofShown("type || '' in ('run.started', 'route.escalated')"); // the joined empty text: looked up by run, not by type
  for (const { piece, run } of speaks) {
    const k = keyOf(run), checked = verified.get(k), route = routed.get(k);
    piece.kind = checked ? kindOfRun(checked.map((x) => x.data)) : null;
    if (route) Object.assign(piece, routingOfRun(route));
  }
  for (const g of goals) {
    const part = partOf.get(g.id), newestTry = part?.tries[part.tries.length - 1];
    for (const w of g.waits) {
      const own = w.run_id ? rows.find((r) => r.runId === w.run_id) : undefined, since = w.since ?? own?.endedAt ?? newestTry?.ended_at ?? newestTry?.started_at ?? null;
      pieces.push({ id: w.id, title: g.goal, org: part?.org ?? null, teams: part?.teams ?? [], repo: part?.repo ?? g.repo, asked_at: null, goal_id: g.id, tries: [], pr: null, waiting: { on: w.on, since, why: w.why } });
    }
  }
  // a paused run that no piece above asks for (an older try, a command typed as a task) is still a card of Needs you, so it is a row here: it is counted nowhere else
  for (const r of rows) {
    const k = keyOf(r), p = paused.get(k), org = r.orgId, repo = repoOf(r);
    if (!p || r.endedAt || asked.has(k)) continue;
    pieces.push({ id: `paused:${k}`, title: titles.get(k) ?? r.issueRef ?? r.runId, org, teams: org && repo ? teamsOf.get(`${org}/${repo}`) ?? [] : [], repo, asked_at: null, goal_id: null, tries: [], run: { source_id: r.sourceId, run_id: r.runId, model: r.model, person: personOfRun(r) }, pr: null, waiting: { on: "paused", since: p.at, why: pausedSay(p.why) } });
  }

  const pieceOfChange = new Map<string, Set<string>>();
  const runAt = new Map<string, { piece: string | null; row: Run }[]>();
  const scopedRunKey = (org: string | null, repo: string | null, id: string): string => JSON.stringify([org, repo, id]);
  for (const [id, list] of ships.length ? groups : []) {
    const scope = new Set(list.map(r => JSON.stringify([r.orgId, r.originRepo?.toLowerCase() ?? null])));
    for (const r of list) {
      const repo = r.originRepo?.toLowerCase() ?? null;
      if (scope.size === 1 && r.changeId && !r.tampered && !r.conflict) {
        const key = scopedRunKey(r.orgId, repo, r.changeId), candidates = pieceOfChange.get(key) ?? new Set<string>();
        candidates.add(id); pieceOfChange.set(key, candidates);
      }
      const key = scopedRunKey(r.orgId, repo, r.runId), candidates = runAt.get(key) ?? [];
      candidates.push({ piece: scope.size === 1 ? id : null, row: r }); runAt.set(key, candidates);
    }
  }
  const onePiece = (org: string | null, repo: string | null, change: string): string | null => {
    const seen = pieceOfChange.get(scopedRunKey(org, repo, change));
    return seen?.size === 1 ? [...seen][0]! : null;
  };
  const oneRun = (org: string | null, repo: string | null, run: string, trace?: string | null) => {
    const seen = runAt.get(scopedRunKey(org, repo, run));
    const candidate = seen?.length === 1 ? seen[0] : undefined;
    return candidate && !candidate.row.tampered && !candidate.row.conflict && (!trace || candidate.row.traceId === trace) ? candidate : undefined;
  };
  const deploys: Deploy[] = [], told = new Map<string, (string | null)[]>();
  const ship_holds: MontricsFacts["ship_holds"] = [];
  const localShipIds = new Set<string>();
  const actAt = (org: string | null, repo: string | null, env: string | null, at: string): string =>
    JSON.stringify([org, repo, env, Date.parse(at)]);
  const delivered: Delivered[] = [];
  const owners = new Map<string, Set<string>>();
  if (ships.length) for (const r of keep("project repos", () => db.select({ repo: projectRepos.repo, org: projectRepos.orgId }).from(projectRepos).all())) {
    const repo = r.repo.toLowerCase(), memberships = owners.get(repo) ?? new Set<string>();
    memberships.add(r.org); owners.set(repo, memberships);
  }
  const orgFor = (repo: string | null): string | null => {
    const members = repo ? owners.get(repo) : undefined;
    return members?.size === 1 ? [...members][0]! : null;
  };
  let shipRecords = 0;
  for (const s of ships) {
    const org = orgFor(s.repo);
    const candidates = s.repo ? owners.get(s.repo) : undefined;
    if (candidates && candidates.size > 1) {
      if (s.observed) for (const candidate of candidates)
        if (!view || covers(view, candidate, s.repo)) ship_holds.push({ org: candidate, repo: s.repo, reason: "repository_scope" });
      continue;
    }
    if (view && !covers(view, org, s.repo)) continue;
    if (s.state === "repository_scope" || s.state === "journal_unconfirmed") {
      if (s.observed) ship_holds.push({ org, repo: s.repo, reason: s.state });
      continue;
    }
    if (s.observed) shipRecords++;
    for (const id of s.localActs ?? []) {
      localShipIds.add(deployIdentity({ id, org, repo: s.repo }));
    }
    for (const d of s.ambiguousEnds ?? []) {
      ship_holds.push({ org, repo: s.repo, reason: "journal_unconfirmed", at: d.at });
      for (const at of d.acts) {
        const key = actAt(org, s.repo, d.environment, at), matches = told.get(key) ?? [];
        matches.push(null);
        told.set(key, matches);
      }
    }
    for (const { trace_id, ...d } of s.delivered) {
      const piece_id = s.repo && d.run_id ? oneRun(org, s.repo, d.run_id, trace_id)?.piece ?? null : null;
      delivered.push({ ...d, org, repo: s.repo, piece_id });
    }
    for (const d of s.ends) {
      const run = s.repo && d.run ? oneRun(org, s.repo, d.run, d.trace_id) : undefined;
      const piece = run?.piece ?? (!d.run && s.repo && d.work ? onePiece(org, s.repo, d.work) : null);
      const row: Deploy = { id: d.id, piece_id: piece, org, repo: s.repo, env: d.environment, at: d.at, status: d.status,
        run: run ? { source_id: run.row.sourceId, run_id: run.row.runId } : null, trace_id: d.trace_id };
      deploys.push(row);
      for (const at of d.acts) {
        const key = actAt(org, s.repo, d.environment, at), matches = told.get(key) ?? [];
        matches.push(d.work); told.set(key, matches);
      }
    }
  }
  for (const c of keep(`changes ${of}`, () => db.select().from(changes).where(view ? within(view, changes.orgId, changes.repo) : undefined).all())) {
    const status = deployStatus(c.deployStatus);
    if (!status || !c.deployAt) continue;
    const repo = c.repo?.toLowerCase() ?? null;
    const time = actAt(c.orgId, repo, c.deployEnv, c.deployAt);
    const known = told.get(time);
    if (known?.length === 1 && known[0] === c.changeId) continue;
    if (localShipIds.has(deployIdentity({ id: c.changeId, org: c.orgId, repo }))) continue;
    // The legacy projection has no deployment scope. Even a trusted Change
    // receipt cannot tell whether it describes real delivery or a rehearsal.
    ship_holds.push({ org: c.orgId, repo, reason: "change_unconfirmed", at: c.deployAt });
  }

  // a machine that went silent, by the name a person knows it by: its runner's, else the folder it works in, and the repository. The id of its source says nothing to a reader.
  const folders = new Map(keep("folders", () => db.select({ id: localRepos.sourceId, name: localRepos.name }).from(localRepos).all()).map((x) => [x.id, x.name])), runnerOf = new Map(newest.map((r) => [keyOf(r), r.runnerName]));
  const lateBy = new Map<string, string>();
  for (const p of pieces) {
    const t = p.tries[p.tries.length - 1]; // a goal's own row has no try
    if (t?.state !== "lost" || !t.last_heard_at) continue;
    const name = runnerOf.get(`${t.source_id}/${t.run_id}`) || folders.get(t.source_id), what = `${name ? `${name}` : "A machine"}${p.repo ? ` (${p.repo})` : ""}`, have = lateBy.get(what);
    if (!have || t.last_heard_at > have) lateBy.set(what, t.last_heard_at);
  }
  // the names of the organisations and teams of the pieces in view; one id used by two organisations under two names reads as both
  const seenOrgs = new Set(pieces.map((p) => p.org)), seenTeams = new Set(pieces.flatMap((p) => p.teams)), names = { orgs: {} as Record<string, string>, teams: {} as Record<string, string> };
  for (const o of keep("orgs", () => db.select({ id: orgs.id, name: orgs.name }).from(orgs).all())) if (seenOrgs.has(o.id) && o.name) names.orgs[o.id] = o.name;
  for (const t of keep("teams", () => db.select({ org: teams.orgId, id: teams.id, name: teams.name }).from(teams).all())) if (seenOrgs.has(t.org) && seenTeams.has(t.id) && t.name) { const have = names.teams[t.id]; names.teams[t.id] = have && have !== t.name ? `${have} or ${t.name}` : t.name; }
  const lastRun = rows.reduce((m, r) => (r.lastEventAt && r.lastEventAt > m ? r.lastEventAt : m), "");
  const gone = keep(`removed ${of}`, () => removedRuns(db, view));
  return {
    now: iso(now), pieces, deploys, delivered, ship_holds, ship_records: shipRecords,
    read_at: { runs: lastRun || iso(now), now: iso(now), prs: [...prs.values()].map((s) => s.checked_at).sort().pop() ?? null },
    late: [...lateBy].map(([what, last]) => ({ what, last })).sort((a, b) => a.what.localeCompare(b.what)), removed_runs: gone, history_cut: gone > 0 || keep(`aged ${of}`, () => agedOut(db, view)), names,
  };
}

/** Compare only observed deployment ends with an exact, signed run link. A team
 * is the current assignment of a repository. Never infer it from a name, an
 * issue reference, or the latest run of a group containing several attempts. */
export function deliveryBaseline(db: Db, view: View | undefined, scope: Scope, period: Period, facts: MontricsFacts) {
  const team = scope.team;
  if (!team || scope.person || scope.model || scope.goal || scope.cause || scope.wait) return null;
  const split = Date.parse(period.from), until = Math.min(Date.parse(period.to), Date.parse(facts.now));
  const from = split - (until - split);
  if (!(from >= 0 && split < until)) return null;
  const groups: { repo: string; target: string; environment: string; risk: string; rows: DeliveryOutcome[] }[] = [];
  const missing = { links: 0, risk: 0, history: 0 };
  const visible = db.select().from(teamRepos).where(eq(teamRepos.teamId, team)).all()
    .filter(t => (!scope.org || t.orgId === scope.org) && (!scope.repo || t.repo.toLowerCase() === scope.repo) &&
      (!view || covers(view, t.orgId, t.repo)));
  const orgs = [...new Set(visible.map(t => t.orgId))];
  if (orgs.length !== 1) return null;
  const org = orgs[0]!;
  const actor = currentActor();
  if (!actor || actor.kind === "service" || (actor.kind === "user" && (actor.orgId !== org ||
      (!actor.scopes.includes("org:admin") && (!actor.userId || !holdsOf(db, org, actor.userId).includes("team:" + team)))))) return null;
  const owner = db.select().from(teams).where(and(eq(teams.id, team), eq(teams.orgId, org))).get();
  if (!owner || !(Date.parse(owner.createdAt) <= from)) return null;
  const records = recordsHere();
  const enterpriseSlugs = new Set(registeredCheckouts().flatMap(dir => {
    try {
      const id = repoId(dir);
      return id.local || id.host.toLowerCase() === "github.com" ? [] : [id.segments.join("/").toLowerCase()];
    } catch { return []; }
  }));
  const incomplete = removedRuns(db, { orgs: [org], repos: null }) > 0;
  const assignments = db.select().from(teamRepos).where(eq(teamRepos.orgId, org)).all();
  for (const assignment of visible) {
    const repo = assignment.repo.toLowerCase();
    const owners = assignments.filter(t => t.repo.toLowerCase() === repo);
    const local = records.filter(r => !r.key.startsWith("local/") && r.key.slice(r.key.indexOf("/") + 1).toLowerCase() === repo);
    if (owners.length !== 1 || tenantOf(db, repo) !== org || enterpriseSlugs.has(repo) || local.length !== 1 ||
        local[0]!.key.toLowerCase() !== "github.com/" + repo) { missing.history++; continue; }
    const record = local[0]!, journal = readShipJournal(record.dir);
    // The baseline and run index are keyed by a hostless repository slug.
    // An enrolled line cannot become a healthy legacy deployment merely
    // because the legacy incident reader omits its corresponding failure.
    if (!journal.complete || journal.lines.some(line =>
      (line.kind === "deploy" || line.kind === "journey") && line.data.incident_scope !== undefined)) {
      missing.history++; continue;
    }
    let incidents: ReturnType<typeof paymentIncidents>;
    try {
      incidents = paymentIncidents(record.dir, record.key);
      if (JSON.stringify(journal) !== JSON.stringify(readShipJournal(record.dir))) { missing.history++; continue; }
    } catch { missing.history++; continue; }
    const { ends, real, ambiguousEnds } = observedDeployEnds(journal.lines);
    missing.history += new Set(ambiguousEnds.filter(end => Date.parse(end.at) >= from && Date.parse(end.at) < until)
      .map(end => end.id)).size;
    // Change-only observations lack the signed deployment link. A missing
    // record must not turn the remaining measured rows into a complete trend.
    missing.links += facts.ship_holds.filter(d => d.reason === "change_unconfirmed" && d.org === org && d.repo === repo && d.at &&
      Date.parse(d.at) >= from && Date.parse(d.at) < until).length;
    const linked = db.select().from(runs).where(and(eq(runs.orgId, org), eq(runs.originRepo, repo))).all();
    for (const end of ends) {
      const deployed = Date.parse(end.at);
      if (!Number.isFinite(deployed)) { missing.history++; continue; }
      if (deployed < from || deployed >= until) continue;
      const line = real.findLast(l => l.id === end.id && l.kind === "deploy" && l.data.end !== "started");
      const candidates = linked.filter(r => r.runId === end.run);
      const r = candidates[0];
      if (!line?.target || !line.commit || candidates.length !== 1 || !r || r.tampered || r.conflict || !r.endedAt ||
          (end.trace_id !== null && end.trace_id !== r.traceId) ||
          r.attested !== 1 || r.sigChecked !== 1 || line.data.verified !== true || !(Date.parse(r.endedAt) <= deployed)) { missing.links++; continue; }
      const piece = facts.pieces.find(p => p.org === org && p.repo === repo && p.teams.length === 1 && p.teams[0] === team &&
        p.tries.some(t => t.source_id === r.sourceId && t.run_id === r.runId));
      if (!piece || piece.distrusted) { missing.links++; continue; }
      const risk = riskOf(db, r.sourceId, r.runId, null, actor)?.tier;
      if (!risk) { missing.risk++; continue; }
      const sameScope = incidents.filter(i => i.target === line.target && i.environment === end.environment && i.release === line.commit);
      const matches = sameScope.filter(i => i.deploy_id === line.id);
      const cutoff = deployed < split ? split : until;
      const unconfirmed = end.status === "unconfirmed";
      const failures = unconfirmed ? [] : matches.filter(i => i.team === team &&
        Date.parse(i.opened) >= deployed && Date.parse(i.opened) < cutoff);
      // A legacy match supplies no deployment ID. Its possible overlap leaves
      // the outcome unknown; another deployment with the same build is distinct.
      const ambiguous = matches.length !== failures.length || sameScope.some(i => !i.deploy_id) ||
        end.acts.some(at => !Number.isFinite(Date.parse(at)) || Date.parse(at) >= cutoff);
      // Several confirmed incidents still affect just one deployment. Recovery
      // stays unknown until every incident attributed to it is confirmed closed.
      const failed = failures.length > 0 ? true : ambiguous || unconfirmed || end.status === "replaced" ? null :
        end.status !== "live" || line.data.end !== "accepted";
      const incidentAt = failures.length ? Math.min(...failures.map(i => Date.parse(i.opened))) : null;
      const recoveredAt = !ambiguous && failures.length && failures.every(i => i.recovered_at)
        ? Math.max(...failures.map(i => Date.parse(i.recovered_at!))) : null;
      const pr = piece.pr;
      const rework = pr?.state === "merged" && r.prUrl === pr.url && pr.checked_at &&
        Date.parse(pr.checked_at) >= deployed && Date.parse(pr.checked_at) < cutoff ? pr.fixed : null;
      const row = { id: end.id, team, repo, risk, started: !unconfirmed && r.startedAt ? Date.parse(r.startedAt) : null,
        deployed, failed, rework, incident_at: incidentAt, verified_recovery: recoveredAt };
      let group = groups.find(g => g.repo === repo && g.target === line.target && g.environment === end.environment && g.risk === risk);
      if (!group) {
        group = { repo, target: line.target, environment: end.environment, risk, rows: [] };
        groups.push(group);
      }
      group.rows.push(row);
    }
  }
  const comparisons = groups.flatMap(({ repo, target, environment, risk, rows }) => {
    const result = compareDelivery(team, { team, repo, risk, from, split, until }, rows);
    if (!result) { missing.history++; return []; }
    return [{ target, environment, ...result }];
  });
  const partial = incomplete || Object.values(missing).some(n => n > 0);
  return { team, org, from, split, until, missing, partial,
    comparisons: comparisons.map(c => partial ? { ...c, delta: null } : c) };
}

/** How many runs of the caller's organisations were removed, within the period when one is given. */
export function removedRuns(db: Db, view: View | undefined, period?: { from: string; to: string }): number {
  const where = `action = 'run.remove'${view ? ` and org_id in (${view.orgs.map(() => "?").join(",") || "null"})` : ""}${period ? " and ts >= ? and ts < ?" : ""}`;
  return (db.$client.query(`select count(*) n from audit where ${where}`).get(...(view ? view.orgs : []), ...(period ? [period.from, period.to] : [])) as { n: number }).n;
}

/** True when work may be missing from the earliest history: retention removed runs or events (of an organisation or a team), or removed the audit rows that
 *  say a run was removed, or `loki control prune` ran. A prune names no organisation, so it counts for every caller. */
function agedOut(db: Db, view: View | undefined): boolean {
  const orgs = view ? [...view.orgs] : [], where = view ? ` and org_id in (${orgs.map(() => "?").join(",") || "null"})` : "";
  return !!db.$client.query(`select 1 from actions where (kind = 'retention.team_retired' or (kind = 'retention.prune' and target in ('runs', 'events', 'audit')))${where} limit 1`).get(...orgs)
    || !!db.$client.query("select 1 from audit where action = 'prune' limit 1").get();
}

/** The rule line of the page: the caller's runs that ended in the period, or all of them when none is given. */
export function ruleFor(db: Db, view: View | undefined, period?: { from: string; to: string }): Rule {
  // Only a recorded reread can lower a label. Retain the verdict reader's tamper and signature checks.
  const rows = db.select({ endedAt: runs.endedAt, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested,
    sigChecked: runs.sigChecked, reread: runs.reread }).from(runs).where(and(isNotNull(runs.reread),
      view ? within(view, runs.orgId, runs.originRepo) : undefined,
      period ? and(gte(runs.endedAt, period.from), lt(runs.endedAt, period.to)) : undefined)).all();
  return ruleOf(db, rows);
}

const cache = new WeakMap<object, Map<string, { at: number; mark: string | null; facts: MontricsFacts }>>();
/** The next question reads the store again: called after every request that changed something on this Hub (app.ts), so Montrics and Needs you say the same at once. */
export const forgetFacts = (db: Db): void => void cache.delete(db.$client);
/** Every piece of work in the caller's view with its tries, pull request, deploys and what became of them. Kept per view until something changes on this Hub, 30 seconds at
 *  most (another server of the same store, or a pull request read in the background, may change it too); a caller that names `now` (a fixture, a check that must see the
 *  store as it is) gets a fresh read. goals: the long goals the caller sees (routes/work.ts goalsSeenBy); each stands for its parts, as on Work and in Needs you. ships: the ship records of
 *  this machine, reread before every host-scoped deployment projection. */
export function factsOf(db: Db, view: View | undefined, now?: number, goals: readonly GoalView[] = [], ships?: () => ShipRecord[]): MontricsFacts {
  const standing = goals.map(standingOf);
  if (now !== undefined || ships) return build(db, view, now ?? Date.now(), standing, ships?.() ?? []);
  const at = Date.now(), key = JSON.stringify([view ?? null, standing]);
  let per = cache.get(db.$client);
  if (!per) { per = new Map(); cache.set(db.$client, per); }
  const hit = per.get(key);
  const mark = changeMark(db.$client); // null inside a transaction: the facts read just before it stand
  if (hit && at - hit.at < FACTS_TTL_MS && (mark === null || mark === hit.mark)) return hit.facts;
  const facts = build(db, view, at, standing, []);
  for (const [k, v] of per) if (at - v.at >= FACTS_TTL_MS) per.delete(k);
  per.set(key, { at, mark, facts });
  return facts;
}

/** The address that lists the rows behind a figure, carrying the scope and the period the figure was made under. */
export function address(scope: Scope, p: Period): (id: MeasureId, more?: Record<string, string>) => string {
  return (id, more = {}) => {
    const q = new URLSearchParams({ measure: id, from: p.from, to: p.to });
    for (const [k, v] of Object.entries({ ...scope, ...more })) if (typeof v === "string" && v !== "") q.set(k, v);
    return `/v1/montrics/rows?${q}`;
  };
}
