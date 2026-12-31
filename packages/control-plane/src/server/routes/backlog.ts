// The sorted backlog of a repository: one press reads every open issue, sorts it, and keeps the sort. The sort starts nothing and posts nothing.
// A standing take, set by a person, starts up to their number of ready issues a day. A member's comment on the issue answers a run's waiting question.
// Where the person also asked for it, words written on Loki's pull request, its failed checks or Loki's own next step start its issue again, inside the same number a day.
// New file: no route owns the sorted backlog.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import type { Expected } from "../../../../../loki-ts/src/measures/expected.ts";
import type { FixGroup } from "../../../../../loki-ts/src/supply/findings.ts";
import { pickForTake, sortBacklog, type Group, type Sorted, type SweepItem } from "../../../../../loki-ts/src/features/backlog_sweep.ts";
import { canonicalIssueRef } from "../../../../../loki-ts/src/engine10/events.ts";
import { modelEndpoint } from "../../../../../loki-ts/src/runner/providers.ts";
import { endpointRefusal, setPolicy } from "../../../../../loki-ts/src/util/company_endpoints.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { policyFor } from "../../db/endpoints.ts";
import { ownerOrg, startRight, tenantOf } from "../../db/tenancy.ts";
import { audit, recordAction } from "../audit.ts";
import { isAgentActor } from "../agent_actor.ts";
import { currentActor, personKey } from "../auth.ts";
import { background } from "../error_words.ts";
import { choiceLabel, CONFLICT_CHOICES, conflictCards, conflictOwners, goalConflicts, type ConflictChoice, type GoalConflicts } from "../goal_conflicts.ts";
import { continueHere, startAgain } from "./control.ts";
import { defaultGh, resolveRepo, type GhRunner } from "../repos.ts";
import { resultLines } from "../result_lines.ts";
import { stoppedFor } from "../stopper.ts";
import { expectedFor } from "./expected.ts";
import { holeRows } from "./holes.ts";
import { sameOrigin } from "./session_control.ts";
import { goalsSeenBy, ownerHere } from "./work.ts";
import { syncWork } from "../work_index.ts";
import type { RouteCtx } from "./index.ts";
import { wroteOf } from "./needs.ts";
import { normRepo } from "./queue.ts";
import { heldHere, startBrief } from "./start.ts";
import { switchOn } from "./switches.ts";

const GROUPS: readonly [Group, string][] = [["ready", "Ready"], ["ask", "Needs one answer"], ["split", "Too big for one run"], ["same", "Same as another"], ["not", "Not for an agent"]];
const MEMBERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const JQ = '{n: length, items: [.[] | select(.pull_request | not) | {number, title, body: ((.body // "")[0:20000]), labels: [.labels[].name], by: .author_association}]}';
const UNREAD = "The code host could not be read.";
const OUTSIDE_PREFIX = "written by someone outside";
const NOT_SORTED = "The open issues of this repository have not been sorted.";
const SORT_OFF = "Sorting the backlog is off. An administrator turns it on in Settings.";
const TICK_MS = 60_000, FIRST_PAUSE_MS = 60_000, LONGEST_PAUSE_MS = 3_600_000;
/** A program is not a member: a comment made by an app or a bot account is marked, whoever it speaks for. */
const COMMENT_JQ = '[.[] | {id, bot: (.user.type == "Bot" or .performed_via_github_app != null), url: .html_url, body: ((.body // "")[0:4000]), by: .author_association, login: .user.login, at: .created_at}]';
const OWN_MARK = "<!-- loki", OFF = "Turn on Backlog in Settings, Connections first.";
const OTHER_SAY = "A comment on the issue is from somebody outside the repository's members, so Loki did not use it.";
/** The bits of backlog_take.answer_comments: people's words; failed checks and Loki's own turn; a yes to a sentence that named parts. A stored 1 stays words only. */
const ON_WORDS = 1, ON_ITSELF = 2, ON_PARTS = 4;
/** What the take last said about a pull request: kept over the daily count. */
const ABOUT_PR = /^(Went on with |Did not go on |Pull request )/;
const WEEK_MS = 7 * 24 * 3_600_000, WROTE_EVERY_MS = 2 * 60_000;
type Ran = { source: string; run: string; issue: string; pr: string; provider: string | null };
type Comment = { id: number; bot?: boolean; url: string; body: string; by: string; login: string; at: string };
type Waiting = { source: string; run: string; ref: string; origin: string | null; asked: string };
type Answered = { source: string; issue: string; url: string | null; by_login: string; at: string; used: number; asked: string | null };
const ONE_JQ = '{title, body: ((.body // "")[0:4000]), state, by: .author_association}';
type Take = { org_id: string; repo: string; per_day: number; groups: string; by: string; last_day: string | null; taken_today: number; last_say: string | null; answer_comments: number };
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const today = (at: Date = new Date()): string => at.toLocaleDateString("sv-SE");
const groupsOf = (v: unknown): Group[] | null => (Array.isArray(v) && v.length > 0 && v.every((g) => GROUPS.some(([k]) => k === g)) ? (v as Group[]) : null);
type Read = { n: number; items: { number: number; title: string; body: string; labels: string[]; by: string }[] };
type Row = { issue: string; title: string; grp: string; reason: string; question: string | null; same_as: string | null; expected: string | null; at: string };

/** The stored expected range of a sorted issue; a broken cell reads as no figure. */
function expectedOfRow(cell: string | null): Expected | null {
  if (!cell) return null;
  const range = (v: unknown): boolean => v === null || (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n)));
  try {
    const e = JSON.parse(cell) as Expected | null;
    return e && range(e.usd) && range(e.minutes) ? e : null;
  } catch { return null; }
}

export interface FirstWork {
  kind: "issue" | "hole";
  /** owner/name#N for an issue; the package and the version it moves to for a known hole */
  ref: string;
  /** shown as text only */
  title: string;
  /** one sentence: why this one is small and safe, from facts the Hub already holds */
  why: string;
  /** "about 8 to 14 minutes", from finished runs on this Hub; "not measured" when none finished */
  time: string;
  /** "about $0.60 to $1.10", the same way; "not measured" when no finished run has a measured cost */
  cost: string;
  /** how many finished runs the two figures come from; 0 with "not measured" */
  from_runs: number;
  /** what the existing start takes: the issue reference, or the words of the fix */
  start: { repo: string; issue: string | null; words: string | null };
}
/** null with `none`: one sentence that says why nothing is proposed and the one press that changes it. */
export interface FirstAnswer { first: FirstWork | null; none: string | null }

type ReadyRow = { issue: string; title: string; reason: string; expected: Expected | null };

/** The one small piece of work to propose, from stored facts only. `now` is the expected range asked at read time; only a range from finished runs is shown.
 *  `sorted` is the number of sorted issues. Pure: reads nothing and starts nothing. */
export function firstOf(repo: string, ready: readonly ReadyRow[], taken: ReadonlySet<string>, now: Expected, hole: FixGroup | null, o: { sorted: number; on: boolean; canSort: boolean }): FirstAnswer {
  const measured = now.basis === "runs here" || now.basis === "runs in the organization";
  const time = measured && now.minutes ? `about ${now.minutes[0]} to ${now.minutes[1]} minutes` : "not measured";
  const cost = measured && now.usd ? `about $${now.usd[0].toFixed(2)} to $${now.usd[1].toFixed(2)}` : "not measured";
  const figures = { time, cost, from_runs: time === "not measured" && cost === "not measured" ? 0 : now.runs };
  const open = ready.filter((r) => !r.reason.startsWith(OUTSIDE_PREFIX));
  // smallest stored range first, a missing figure last, then the oldest
  const order = (a: number, b: number): number => (a === b ? 0 : a < b ? -1 : 1);
  const top = (range: [number, number] | null | undefined): number => range?.[1] ?? Infinity;
  const left = open.filter((r) => !taken.has(r.issue));
  const pick = left.sort((a, b) =>
    order(top(a.expected?.minutes), top(b.expected?.minutes)) || order(top(a.expected?.usd), top(b.expected?.usd)) || Number(a.issue) - Number(b.issue))[0];
  if (pick) {
    const ref = `${repo}#${pick.issue}`;
    const sized = !!pick.expected?.minutes || !!pick.expected?.usd;
    const why = left.length === 1 ? "It is the only ready issue not started yet." : sized ? "Of the ready issues not started yet, it is the oldest with the smallest expected run." : "It is the oldest ready issue not started yet.";
    return { first: { kind: "issue", ref, title: pick.title, why: `Loki sorted this issue as ready: ${pick.reason.replace(/\.+$/, "")}. ${why}`, ...figures, start: { repo, issue: ref, words: null } }, none: null };
  }
  const step = hole?.steps[0];
  if (hole && step) {
    const more = hole.steps.length - 1;
    const ref = `${step.name} ${step.from} to ${step.to}${more > 0 ? ` and ${more} more` : ""}`;
    // no words: a start by words would not claim the finding, so the daily safe rule could start the same fix again
    return { first: { kind: "hole", ref, title: `Update ${ref}`, why: "No issue is ready. This update clears a known hole and brings no new one.", ...figures, start: { repo, issue: null, words: null } }, none: null };
  }
  const none = !o.on ? SORT_OFF
    : o.sorted === 0 ? `Loki has not read the open issues of this repository yet. ${o.canSort ? "Press Sort." : "An administrator sorts them on the repository page."}`
    : open.length > 0 ? `Every ready issue is already queued or was started before.${o.canSort ? " Press Sort again after new issues arrive." : ""}`
    : `None of the ${o.sorted} sorted issues is ready for a run yet. Open the repository page to answer one.`;
  return { first: null, none };
}

/** Every open issue with its author's standing, a page of 100 at a time; null when the code host could not be read. */
async function openIssues(gh: GhRunner, ownerName: string): Promise<SweepItem[] | null> {
  const all: SweepItem[] = [];
  for (let page = 1; ; page++) {
    const r = await gh(["api", `repos/${ownerName}/issues?state=open&per_page=100&page=${page}`, "--jq", JQ]);
    if (r.code !== 0) return null;
    let read: Read;
    try { read = JSON.parse(r.stdout) as Read; if (!Array.isArray(read.items)) return null; } catch { return null; }
    all.push(...read.items.map((i) => ({ issue: String(i.number), title: String(i.title).slice(0, 300), body: String(i.body), labels: i.labels.map(String), by_member: MEMBERS.has(i.by) })));
    if (read.n < 100) return all;
  }
}

/** Takes one of today's places before anything starts, so a crash, a stop or a second Hub never starts more than the person's number. False when none is left or the take is off. */
export function claimTake(sqlite: Database, org: string, repo: string, day: string): boolean {
  const r = sqlite.query("select per_day, last_day, taken_today from backlog_take where org_id = ? and repo = ? and on_now = 1").get(org, repo) as { per_day: number; last_day: string | null; taken_today: number } | null;
  if (!r) return false;
  const taken = r.last_day === day ? r.taken_today : 0;
  if (taken >= r.per_day) return false;
  return sqlite.query("update backlog_take set last_day = ?, taken_today = ? where org_id = ? and repo = ? and on_now = 1 and taken_today = ? and coalesce(last_day, '') = ?")
    .run(day, taken + 1, org, repo, r.taken_today, r.last_day ?? "").changes === 1;
}
/** The place of an issue that did not start is free again. */
export function giveBackTake(sqlite: Database, org: string, repo: string, day: string): void {
  sqlite.query("update backlog_take set taken_today = taken_today - 1 where org_id = ? and repo = ? and last_day = ? and taken_today > 0").run(org, repo, day);
}

/** True when the try before this one of the same work left no more open than this one did, or has no result: Loki then does not go on for its own next step. */
export function closedNothing(db: RouteCtx["db"], source: string, run: string, leftNow: number): boolean {
  const before = db.$client.query("select r.source_id source, r.run_id run from work_runs me join work_runs o on o.work_id = me.work_id join runs r on r.source_id = o.source_id and r.run_id = o.run_id where me.source_id = ? and me.run_id = ? and not (o.source_id = me.source_id and o.run_id = me.run_id) order by r.started_at desc limit 1").get(source, run) as { source: string; run: string } | null;
  if (!before) return false;
  const left = resultLines(db, before.source, before.run, "open")?.left_count;
  return left === undefined || leftNow >= left;
}

const NOT_READ = "The goals have not been read since this Hub started, so they are not compared yet. Open Goals once.";
const DECIDED = "goal.conflict";
type ConflictDecision = { choice: string; by: string; at: string };

/** The last recorded choice for one finding, in its own organisation's rows. */
const decisionOf = (sqlite: Database, org: string, id: string): ConflictDecision | null =>
  (sqlite.query("select result choice, actor by, ts at from actions where org_id = ? and target = ? and kind = ? order by id desc limit 1").get(org, id, DECIDED) as ConflictDecision | null) ?? null;

/** The findings about the goals this reader may open (work.ts goalsSeenBy), and no others. */
function conflictsSeen(ctx: RouteCtx, c: Context): GoalConflicts {
  return goalConflicts(goalsSeenBy(ctx, c), (repo) => tenantOf(ctx.db, repo));
}

/** Needs you: one card for each finding nobody has decided. Empty for anyone who may not open the goals. */
export function goalConflictNeeds(ctx: RouteCtx, c: Context) {
  return conflictCards(conflictsSeen(ctx, c).findings.filter((f) => !decisionOf(ctx.db.$client, f.org, f.id)));
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = db.$client;
  const gh = ctx.ghImpl ?? defaultGh;
  /** The organisation that runs this Hub; "" on a store that never had organisations on. */
  const hubOrg = (): string => ownerOrg(db) ?? "";
  const tenant = (repo: string): string => tenantOf(db, repo) ?? "";
  const orgOfCaller = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const mayDecide = (org: string): boolean => {
    const a = currentActor();
    return org === hubOrg() && (!a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")));
  };
  /** The sentence a person agrees to, and its hash. */
  const offer = (org: string, repo: string, perDay: number, groups: readonly Group[], bits: number): { sentence: string; shown: string } => {
    const e = expectedFor(db, org, repo, "");
    const range = e.usd ? `${e.usd[0].toFixed(2)} to ${e.usd[1].toFixed(2)} USD` : "an unknown cost";
    const ready = groups.length === 1 && groups[0] === "ready", names = GROUPS.filter(([k]) => groups.includes(k)).map(([, name]) => name).join(", ");
    const sentence = `Start up to ${perDay} ${ready ? "ready issues" : "issues"} of ${repo} a day${ready ? "" : ` from these groups: ${names}`}, written by members, expected ${range} each${groups.includes("split") ? "; an issue too big for one run is built in parts" : ""}${bits & ON_WORDS ? "; also go on when people write on Loki's pull requests" : ""}${bits & ON_ITSELF ? "; also go on when checks fail on them or the next step is Loki's own" : ""}`;
    return { sentence, shown: sha(sentence) };
  };
  const takeOf = (org: string, repo: string): Take | null => sqlite.query("select org_id, repo, per_day, groups, by, last_day, taken_today, last_say, answer_comments from backlog_take where org_id = ? and repo = ? and on_now = 1").get(org, repo) as Take | null;
  const answeredWeek = (org: string, repo: string): number =>
    Number((sqlite.query("select count(*) n from issue_answers where org_id = ? and used = 1 and at >= ? and issue like ?").get(org, new Date(Date.now() - WEEK_MS).toISOString(), `${repo.toLowerCase()}#%`) as { n: number }).n);
  const answer = (org: string, repo: string) => {
    const rows = sqlite.query("select issue, title, grp, reason, question, same_as, expected, at from backlog_sort where org_id = ? and repo = ?").all(org, repo) as Row[];
    rows.sort((a, b) => Number(a.issue) - Number(b.issue));
    const groups = GROUPS.map(([grp, name]) => ({
      grp, name,
      rows: rows.filter((r) => r.grp === grp).map((r) => ({ issue: r.issue, title: r.title, reason: r.reason, question: r.question, same_as: r.same_as, expected: expectedOfRow(r.expected) })),
    })).filter((g) => g.rows.length > 0);
    const on = switchOn(sqlite, org, "backlog");
    const sort = on && mayDecide(org);
    const t = takeOf(org, repo);
    // a take Loki ended itself says why until a person sets or stops one
    const ended = t ? null : (sqlite.query("select last_say from backlog_take where org_id = ? and repo = ? and on_now = 0").get(org, repo) as { last_say: string | null } | null)?.last_say ?? null;
    const take = t ? { per_day: t.per_day, groups: JSON.parse(t.groups) as Group[], taken_today: t.last_day === today() ? t.taken_today : 0, last_say: t.last_say, comments: (t.answer_comments & ON_WORDS) !== 0, itself: (t.answer_comments & ON_ITSELF) !== 0 } : null;
    const say = rows.length > 0 ? `${rows.length} open issue${rows.length === 1 ? "" : "s"} sorted: ${groups.map((g) => `${g.rows.length} ${g.name.toLowerCase()}`).join(", ")}.`
      : on ? NOT_SORTED : SORT_OFF;
    return { repo, groups, sorted_at: rows[0]?.at ?? null, on, take, say: ended ? `${say} ${ended}` : say, can: { sort, take: on && mayDecide(org) }, answered_week: answeredWeek(org, repo) };
  };
  const nameOf = (given: string): string => normRepo(resolveRepo(db, given)?.ownerName ?? given);

  /** Reads every open issue, sorts, and keeps the sort; null when the code host could not be read. */
  const sortNow = async (org: string, ownerName: string): Promise<SweepItem[] | null> => {
    const repo = normRepo(ownerName), sweep = randomBytes(8).toString("hex");
    const detail = JSON.stringify({ work: null, run: null, trace_id: traceOfAct(null, `backlog.sort:${sweep}`) });
    const record = (result: string): void => void audit(db, { kind: "backlog.sort", target: repo, result, detail, org: org || undefined });
    record("intent");
    const items = await openIssues(gh, ownerName);
    if (!items) {
      record("failed");
      return null;
    }
    const at = new Date().toISOString();
    const text = new Map(items.map((i) => [i.issue, `${i.title}\n\n${i.body}`]));
    const rows = sortBacklog(items).map((s) => ({ ...s, expected: s.grp === "ready" ? JSON.stringify(expectedFor(db, org, ownerName, text.get(s.issue)!)) : null }));
    sqlite.transaction(() => {
      sqlite.query("delete from backlog_sort where org_id = ? and repo = ?").run(org, repo);
      const put = sqlite.query("insert into backlog_sort (org_id, repo, issue, title, grp, reason, question, same_as, expected, sweep_id, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of rows) put.run(org, repo, r.issue, r.title, r.grp, r.reason, r.question, r.same_as, r.expected, sweep, at);
    })();
    record("ok");
    return items;
  };

  /** The issues of this repository a take already queued. org: count this organisation's items only, for an answer a person reads. A start leaves it out, so no issue is ever started twice. */
  const takenOf = (repo: string, org?: string): Set<string> => {
    const prefix = `take:${repo}#`, out = new Set<string>();
    for (const r of sqlite.query("select request, org_id from queue_items where repo = ?").all(repo) as { request: string; org_id: string | null }[]) {
      if (org !== undefined && r.org_id !== null && r.org_id !== org) continue;
      try {
        const via = (JSON.parse(r.request) as { via?: unknown }).via;
        if (typeof via === "string" && via.startsWith(prefix)) out.add(via.slice(prefix.length));
      } catch { /* not a request of a take */ }
    }
    return out;
  };

  /** The issues of this repository this organisation already gave to Loki, by any road: a take, a press, the command line. Each has its own page, so none is proposed as new. */
  const begunOf = (org: string, repo: string): Set<string> => {
    const out = takenOf(repo, org), prefix = `${repo.toLowerCase()}#`;
    const had = sqlite.query(`select ref i, null o from queue_items where repo = ? and kind = 'start' and state in ('queued', 'leased') and coalesce(org_id, ?) = ?
      union select issue_ref i, origin_repo o from runs where issue_ref is not null and coalesce(org_id, ?) = ?`).all(repo, org, org, org, org) as { i: string; o: string | null }[];
    for (const r of had) {
      const ref = canonicalIssueRef(r.i, r.o);
      if (ref?.startsWith(prefix)) out.add(ref.slice(prefix.length));
    }
    return out;
  };

  /** The first piece of work to propose for a repository: reads only; starts nothing. A known hole is read only when no ready issue is left. */
  const firstFor = (org: string, repo: string, made: ReturnType<typeof answer>): FirstAnswer => {
    const ready = made.groups.find((g) => g.grp === "ready")?.rows ?? [], taken = begunOf(org, repo);
    let hole: FixGroup | null = null;
    if (!ready.some((r) => !taken.has(r.issue) && !r.reason.startsWith(OUTSIDE_PREFIX))) {
      try {
        const safe = holeRows(db, sqlite, { orgs: [org], repos: null }, new Date().toISOString()).rows.flatMap((h) =>
          h.f.repo.toLowerCase() === repo.toLowerCase() && h.state === "open" && h.group?.kind === "safe" && h.group.steps.every((s) => s.to !== null && s.comes.length === 0) ? [h.group] : []);
        hole = safe.sort((a, b) => a.key.localeCompare(b.key))[0] ?? null;
      } catch (e) { background("the first piece of work", e); }
    }
    const sorted = made.groups.reduce((n, g) => n + g.rows.length, 0);
    return firstOf(repo, ready, taken, expectedFor(db, org, repo, ""), hole, { sorted, on: made.on, canSort: made.can.sort });
  };

  /** Why the person who set the take may not start this work any more, or null. The Hub's own owner always may. */
  const lostRight = (org: string, person: string, repo: string): string | null => {
    const right = startRight(db, org, person, [repo]);
    return right === "ok" ? null : right === "gone" ? "is no longer in this organisation" : "may no longer start work here";
  };
  const pauses = new Map<string, { tries: number; at: number; why: string }>();
  /** A take that could not go on waits, each time longer. True when the reason is a new one, which is the only time it is written in the audit log. */
  const wait = (key: string, why: string): boolean => {
    const was = pauses.get(key), tries = (was?.tries ?? 0) + 1;
    pauses.set(key, { tries, why, at: Date.now() + Math.min(FIRST_PAUSE_MS * 2 ** (tries - 1), LONGEST_PAUSE_MS) });
    return was?.why !== why;
  };

  const runTake = async (t: Take): Promise<void> => {
    const { org_id: org, repo } = t, key = `${org}\0${repo}`, pause = pauses.get(key);
    if (!switchOn(sqlite, org, "backlog") || stoppedFor(sqlite, { org })) return;
    const lost = lostRight(org, t.by, repo);
    if (lost) {
      const why = `The standing take ended: the person who set it ${lost}.`;
      takeRecord("backlog.take_off", repo, org, () => { sqlite.query("update backlog_take set on_now = 0, last_say = ? where org_id = ? and repo = ? and by = ?").run(why, org, repo, t.by); }, why);
      return;
    }
    if (pause && Date.now() < pause.at) return;
    const day = today();
    const note = (say: string): void => void sqlite.query("update backlog_take set taken_today = case when last_day = ? then taken_today else 0 end, last_day = ?, last_say = ? where org_id = ? and repo = ?").run(day, day, say, org, repo);
    if (t.last_day === day && t.taken_today >= t.per_day) return;
    const ownerName = resolveRepo(db, repo)?.ownerName;
    if (!ownerName) return note("This repository is not known on the code host.");
    const last = sqlite.query("select max(at) m from backlog_sort where org_id = ? and repo = ?").get(org, repo) as { m: string | null } | null;
    if ((!last?.m || today(new Date(last.m)) !== day) && t.last_day !== day) {
      if (!(await sortNow(org, ownerName))) {
        sqlite.query("update backlog_take set last_say = ? where org_id = ? and repo = ?").run(UNREAD, org, repo);
        return void wait(key, UNREAD);
      }
    }
    const sorted = sqlite.query("select issue, title, grp, reason, question, same_as from backlog_sort where org_id = ? and repo = ?").all(org, repo) as Sorted[];
    const known = sorted.map((s) => ({ issue: s.issue, title: s.title, body: "", labels: [], by_member: !s.reason.startsWith(OUTSIDE_PREFIX) }));
    let started = false, inParts = "", held = false;
    for (const p of pickForTake(sorted, known, JSON.parse(t.groups) as Group[], sorted.length, takenOf(repo))) {
      // Read again at the moment of the start: it may be closed or changed since the sort.
      const r = await gh(["api", `repos/${ownerName}/issues/${p.issue}`, "--jq", ONE_JQ]);
      if (r.code !== 0) { wait(key, UNREAD); return note(UNREAD); }
      let issue: { title: string; body: string; state: string; by: string };
      try { issue = JSON.parse(r.stdout) as typeof issue; } catch { break; }
      if (issue.state !== "open" || !MEMBERS.has(issue.by)) continue;
      if (stoppedFor(sqlite, { org }) || !switchOn(sqlite, org, "backlog") || !takeOf(org, repo)) return;
      const via = `take:${repo}#${p.issue}`;
      if ((held = heldHere(sqlite, !!ctx.queue, ownerName))) break;
      if (!claimTake(sqlite, org, repo, day)) break;
      const detail = JSON.stringify({ by: t.by, work: null, run: null, trace_id: traceOfAct(null, via) });
      const record = (result: string): void => void audit(db, { kind: "backlog.take_start", target: `${repo}#${p.issue}`, result, detail, org: org || undefined });
      if (!pauses.get(key)?.why.startsWith("Not started")) record("intent"); // a second try of the same start is one more row only when its reason is new
      const brief = maskForModel(`Resolve issue #${p.issue} of ${ownerName}: ${String(issue.title)}\n\n${String(issue.body)}`).replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").slice(0, 4000);
      const parts = p.grp === "split" && (t.answer_comments & ON_PARTS) !== 0; // only a yes that named parts covers them
      const q = startBrief(sqlite, !!ctx.queue, { brief, repo: ownerName, via, by: t.by, ...(parts ? { opts: { split: true } } : {}) });
      const no = q.status === 200 || q.status === 201 ? await q.begun : String(q.body.error ?? "the queue refused it");
      if (no) {
        giveBackTake(sqlite, org, repo, day);
        const why = `Not started: ${no}`.slice(0, 300);
        if (wait(key, why)) record("failed");
        return note(why);
      }
      // the work was queued already (another Hub's tick, or a person): this take used none of the day's places
      if (q.status === 200) { giveBackTake(sqlite, org, repo, day); record("already queued"); continue; }
      record("ok");
      started = true;
      if (parts) inParts = `Started issue ${p.issue} in parts.`;
      pauses.delete(key);
    }
    pauses.delete(key);
    const now = takeOf(org, repo), taken = now?.last_day === day ? now.taken_today : 0;
    // what a comment started stays said until the take itself starts something
    if (!started && now?.last_day === day && (ABOUT_PR.test(now.last_say ?? "") || (now.last_say ?? "").endsWith(" in parts."))) return;
    note(inParts || (taken === 0 ? (held ? "Waits for the work that runs in this repository on this computer." : "Nothing ready today.") : `Took ${taken} of ${now?.per_day ?? t.per_day} today.`));
  };

  /** What the take says about a pull request, written only when it differs; it never covers a start of another pull request. */
  const tell = (org: string, repo: string, num: string, say: string): void => {
    const was = takeOf(org, repo)?.last_say ?? "";
    if (was === say || (was.startsWith("Went on with ") && !new RegExp(`pull request ${num}\\b`).test(was))) return;
    // the day is left alone: writing it here would skip today's sort after one that could not be read
    sqlite.query("update backlog_take set last_say = ? where org_id = ? and repo = ?").run(say, org, repo);
  };
  /** Loki may go on by itself after this run: not one a person or a limit stopped, nor one a person marked as not trusted. */
  const mayFollow = (org: string, w: Ran): boolean => {
    const lines = resultLines(db, w.source, w.run, "open");
    if (!lines || lines.ended === "stopped" || stoppedFor(sqlite, { org, run: w.run })) return false;
    return !sqlite.query("select 1 x from run_trust where source_id = ? and run_id = ? and state = 'not_trusted'").get(w.source, w.run);
  };
  /** Keeps whether the checks of a pull request hold Loki back, for Needs you (needs.ts byItself), which promises nothing while they do. */
  const markHeld = (org: string, pr: string, held: boolean): void => {
    if (held) sqlite.query("insert into comment_acts (org_id, pr_url, words_sha, at) values (?, ?, 'held', ?) on conflict (org_id, pr_url, words_sha) do update set at = excluded.at").run(org, pr, new Date().toISOString());
    else sqlite.query("delete from comment_acts where org_id = ? and pr_url = ? and words_sha = 'held'").run(org, pr);
  };
  /** True while a start of this issue is still queued or with a runner: nothing is said about a try that has not ended. */
  const onItsWay = (repo: string, issue: string): boolean =>
    !!sqlite.query("select 1 x from queue_items where repo = ? and lower(ref) = ? and state in ('queued', 'leased')").get(repo, `${repo}#${issue.slice(issue.lastIndexOf("#") + 1)}`);
  const acted = (org: string, pr: string, words: string): boolean => !!sqlite.query("select 1 x from comment_acts where org_id = ? and pr_url = ? and words_sha = ?").get(org, pr, words);

  /** Why to go on: the key this cause is acted on once by, and the sentence said after the start. */
  type Cause = { words: string; say: string };
  /** The names of the failed checks of a commit of the base branch; null when they could not be read. */
  const failedOn = async (name: string, ref: string): Promise<Set<string> | null> => {
    const out = new Set<string>();
    for (const [path, jq] of [["check-runs?per_page=100", '[.check_runs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | .name]'], ["status", '[.statuses[] | select(.state == "failure" or .state == "error") | .context]']] as const) {
      const r = await gh(["api", `repos/${name}/commits/${encodeURIComponent(ref)}/${path}`, "--jq", jq]);
      if (r.code !== 0) return null;
      try { for (const x of JSON.parse(r.stdout) as unknown[]) out.add(String(x)); } catch { return null; }
    }
    return out;
  };
  /** Failed checks of the repository on the pull request's head. "hold" starts nothing at all, not for Loki's turn either; "unread" is a host that did not answer. */
  const redChecks = async (org: string, repo: string, w: Ran, name: string, num: string): Promise<Cause | "hold" | "unread" | null> => {
    const r = await gh(["api", `repos/${name}/pulls/${num}`, "--jq", "{state, head: .head.sha, base: .base.ref}"]);
    if (r.code !== 0) return "unread";
    let pr: { state?: string; head?: string; base?: string };
    try { pr = JSON.parse(r.stdout) as typeof pr; } catch { return "unread"; }
    if (pr.state !== "open") return "hold";
    if (!pr.head || !pr.base) return "unread";
    // gh exits non-zero while checks are pending or failed and still prints the list
    const c = await gh(["pr", "checks", num, "--repo", name, "--json", "name,bucket,state"]);
    let rows: { name?: unknown; bucket?: unknown; state?: unknown }[];
    try { rows = JSON.parse(c.stdout) as typeof rows; if (!Array.isArray(rows)) return "unread"; } catch { return /no checks reported/i.test(c.stderr) ? null : "unread"; }
    const theirs = rows.filter((x) => !String(x.name ?? "").startsWith("loki/"));
    if (theirs.some((x) => x.bucket === "pending")) return "hold";
    // gh counts a check that asks a person to act as failed; no start of Loki can answer it
    const failed = [...new Set(theirs.filter((x) => x.bucket === "fail" && x.state !== "ACTION_REQUIRED").map((x) => String(x.name ?? "")))].sort();
    if (failed.length === 0) return null;
    const base = await failedOn(name, pr.base);
    if (!base) return "unread";
    const own = failed.filter((x) => !base.has(x));
    if (own.length === 0) {
      tell(org, repo, num, `Pull request ${num} waits for you: these checks fail on the main branch as well.`);
      return "hold";
    }
    const names = sha(JSON.stringify(own));
    const last = (sqlite.query("select words_sha w from comment_acts where org_id = ? and pr_url = ? and words_sha like 'checks:%' order by at desc limit 1").get(org, w.pr) as { w: string } | null)?.w.split(":");
    if (last && (last[1] === names || last[2] === pr.head)) {
      if (last[1] === names && !onItsWay(repo, w.issue)) tell(org, repo, num, `Pull request ${num} waits for you: the same checks still fail after Loki's last try.`);
      return "hold";
    }
    return { words: `checks:${names}:${pr.head}`, say: `Went on with pull request ${num} after ${own.length} check${own.length === 1 ? "" : "s"} of the repository failed.` };
  };
  /** The next step is Loki's own. It goes on only after a first try, or one that left fewer things open than the try before: the guard against a paid circle. */
  const ownTurn = (org: string, repo: string, w: Ran, num: string): Cause | null => {
    const lines = resultLines(db, w.source, w.run, "open");
    if (!lines?.can_rerun || lines.who !== "loki") return null;
    const words = sha(`turn:${w.run}`);
    if (acted(org, w.pr, words)) return null;
    if (closedNothing(db, w.source, w.run, lines.left_count)) {
      tell(org, repo, num, `Pull request ${num} waits for you: the last try closed nothing more.`);
      return null;
    }
    return { words, say: `Went on with pull request ${num}: the next step was Loki's own, ${lines.left_count} thing${lines.left_count === 1 ? " was" : "s were"} left.` };
  };

  /** When each pull request was last read. */
  const readAt = new Map<string, number>();
  /** A waiting pull request of Loki starts its issue again by the card's own retry: for words written on it, else failed checks, else Loki's own turn, as the take
   *  was told; at most one start, once for the same cause and inside the number a day. Everything that may stop a start is asked again before each one. */
  const goOn = async (org: string, repo: string): Promise<void> => {
    const may = (): Take | null => {
      const t = takeOf(org, repo);
      if (!t || !(t.answer_comments & (ON_WORDS | ON_ITSELF)) || !switchOn(sqlite, org, "backlog") || stoppedFor(sqlite, { org }) || lostRight(org, t.by, repo)) return null;
      return t.last_day === today() && t.taken_today >= t.per_day ? null : t;
    };
    if (!may() || tenant(repo) !== org) return;
    syncWork(db);
    const waiting = sqlite.query("select w.latest_source source, w.latest_run run, r.issue_ref issue, r.pr_url pr, r.provider provider from work_index w join runs r on r.source_id = w.latest_source and r.run_id = w.latest_run where coalesce(w.org_id, '') = ? and w.state in ('waiting', 'ready') and coalesce(w.waiting_on, '') not in ('answer', 'paused') and w.harm is null and w.hidden = 0 and r.issue_ref is not null and r.pr_url is not null").all(org) as Ran[];
    for (const w of waiting) {
      const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})$/.exec(w.pr);
      // only an issue of the pull request's own repository leads a start back to that pull request
      if (!m || m[1]!.toLowerCase() !== repo || w.issue.trim().replace(/#[1-9]\d*$/, "").toLowerCase() !== repo) continue;
      const key = `${org}\0${w.pr}`, pause = pauses.get(key);
      if ((pause && Date.now() < pause.at) || Date.now() - (readAt.get(key) ?? 0) < WROTE_EVERY_MS) continue;
      const bits = may()?.answer_comments;
      if (!bits) return;
      readAt.set(key, Date.now());
      let cause: Cause | null = null;
      if (bits & ON_WORDS) {
        let wrote: Awaited<ReturnType<typeof wroteOf>>;
        try { wrote = await wroteOf(gh, m[1]!, Number(m[2])); } catch { wait(key, UNREAD); continue; }
        if (wrote) {
          const words = sha(wrote.text);
          if (!acted(org, w.pr, words)) cause = { words, say: `Went on with pull request ${m[2]} after ${wrote.say.split(" wrote")[0]} wrote.` };
          else if (!onItsWay(repo, w.issue)) tell(org, repo, m[2]!, `Did not go on with pull request ${m[2]}: these words were answered once already. Write what is different.`);
        }
      }
      if (!cause && bits & ON_ITSELF && mayFollow(org, w)) {
        const red = await redChecks(org, repo, w, m[1]!, m[2]!);
        markHeld(org, w.pr, red === "hold" || red === "unread");
        if (red === "unread") { wait(key, UNREAD); continue; }
        if (red === "hold") continue;
        cause = red ?? ownTurn(org, repo, w, m[2]!);
      }
      if (!cause) continue;
      const t = may();
      if (!t) return;
      const held = { ...process.env };
      setPolicy(held, policyFor(db, org));
      if (endpointRefusal(modelEndpoint(w.provider ?? "claude", held), held) !== null) continue;
      const words = cause.words, day = today();
      // the row and the place are written together, before the start: a crash can lose a start and never makes two
      const claimed = sqlite.transaction((): boolean => {
        if (sqlite.query("insert or ignore into comment_acts (org_id, pr_url, words_sha, at) values (?, ?, ?, ?)").run(org, w.pr, words, new Date().toISOString()).changes !== 1) return false;
        if (claimTake(sqlite, org, repo, day)) return true;
        sqlite.query("delete from comment_acts where org_id = ? and pr_url = ? and words_sha = ?").run(org, w.pr, words);
        return false;
      })();
      if (!claimed) continue;
      const detail = JSON.stringify({ by: t.by, work: null, run: w.run, trace_id: traceOfAct(null, `backlog.comment:${w.source}/${w.run}`) });
      const record = (result: string): void => void audit(db, { kind: "backlog.comment_start", target: w.pr, result, detail, org: org || undefined });
      record("intent");
      // the start is the person's who set the take: it counts toward what they may spend
      const res = await startAgain(ctx, sqlite, w.source, w.run, JSON.stringify(t.by === personKey(null) ? {} : { by: t.by }), null);
      const body = (await res.json().catch(() => null)) as { error?: string; deduped?: boolean; item?: { state?: string } } | null;
      if (res.status !== 200) {
        giveBackTake(sqlite, org, repo, day);
        sqlite.query("delete from comment_acts where org_id = ? and pr_url = ? and words_sha = ?").run(org, w.pr, words);
        const why = `Not started: ${String(body?.error ?? `refused (${res.status})`)}`.slice(0, 300);
        if (wait(key, why)) record("failed");
        sqlite.query("update backlog_take set last_say = ? where org_id = ? and repo = ?").run(why, org, repo);
        continue;
      }
      if (body?.deduped) {
        giveBackTake(sqlite, org, repo, day);
        // a start still in the queue reads these words when it begins; one a runner already took may have read the comments before them, so they are kept for later
        if (body.item?.state === "queued") pauses.delete(key);
        else sqlite.query("delete from comment_acts where org_id = ? and pr_url = ? and words_sha = ?").run(org, w.pr, words);
        if (body.item?.state === "queued" || wait(key, "A runner already works on this issue.")) record("waits");
        continue;
      }
      pauses.delete(key);
      record("ok");
      sqlite.query("update backlog_take set last_say = ? where org_id = ? and repo = ?").run(cause.say, org, repo);
    }
  };

  /** Waiting questions whose issue has a later comment from somebody outside the members only. Read again on every tick. */
  const otherWaits = new Set<string>();
  /** Every comment made after the question; null when the code host could not be read. */
  const commentsSince = async (name: string, n: string, since: string): Promise<Comment[] | null> => {
    const all: Comment[] = [];
    for (let page = 1; ; page++) {
      const r = await gh(["api", `repos/${name}/issues/${n}/comments?since=${encodeURIComponent(since)}&per_page=100&page=${page}`, "--jq", COMMENT_JQ]);
      if (r.code !== 0) return null;
      let read: Comment[];
      try { read = JSON.parse(r.stdout) as Comment[]; if (!Array.isArray(read)) return null; } catch { return null; }
      all.push(...read.filter((x) => Date.parse(x.at) > Date.parse(since)));
      if (read.length < 100) return all;
    }
  };
  /** A member's comment answers the question on the road chat uses, once for each question. A comment from before the switch was turned on answers nothing, and
   *  only the issues of a repository this organisation holds are read: the members of another one do not steer its work. */
  const answerFromIssues = async (org: string): Promise<void> => {
    if (!switchOn(sqlite, org, "backlog") || stoppedFor(sqlite, { org })) return;
    const since = (sqlite.query("select at from org_switches where org_id = ? and name = 'backlog'").get(org) as { at: string } | null)?.at ?? "";
    syncWork(db);
    const waiting = sqlite.query("select w.latest_source source, w.latest_run run, w.issue_ref ref, w.origin_repo origin, r.ended_at asked from work_index w join runs r on r.source_id = w.latest_source and r.run_id = w.latest_run where coalesce(w.org_id, '') = ? and w.waiting_on = 'answer' and w.issue_ref is not null and r.ended_at is not null").all(org) as Waiting[];
    for (const w of waiting) {
      const issue = canonicalIssueRef(w.ref, w.origin), m = issue ? /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(issue) : null;
      if (!issue || !m || tenant(m[1]!) !== org || !resolveRepo(db, m[1]!)) continue;
      // a run goes on under its own name, so a row for an earlier question of it does not answer this one
      if (sqlite.query("select 1 from issue_answers where org_id = ? and source_id = ? and run_id = ? and asked_at = ?").get(org, w.source, w.run, w.asked)) continue;
      const key = `${org}\0${w.source}\0${w.run}`, pause = pauses.get(key);
      if (pause && Date.now() < pause.at) continue;
      const comments = await commentsSince(m[1]!, m[2]!, Date.parse(since) > Date.parse(w.asked) ? since : w.asked);
      if (!comments) { wait(key, UNREAD); continue; }
      pauses.delete(key);
      const people = comments.filter((x) => !x.bot && !x.body.includes(OWN_MARK));
      const first = people.find((x) => MEMBERS.has(x.by));
      if (!first) {
        if (people.length > 0) otherWaits.add(key); else otherWaits.delete(key);
        continue;
      }
      otherWaits.delete(key);
      if (stoppedFor(sqlite, { org }) || !switchOn(sqlite, org, "backlog")) return;
      // written first, as not used: the row makes a second answer to this question impossible, and a Hub that stops halfway never says it was answered
      const put = sqlite.query("insert into issue_answers (org_id, source_id, run_id, issue, comment_id, comment_url, by_login, asked_at, at, used) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) on conflict (org_id, source_id, run_id) do update set issue = excluded.issue, comment_id = excluded.comment_id, comment_url = excluded.comment_url, by_login = excluded.by_login, asked_at = excluded.asked_at, at = excluded.at, used = 0 where issue_answers.asked_at <> excluded.asked_at")
        .run(org, w.source, w.run, issue, first.id, first.url, first.login, w.asked, new Date().toISOString());
      if (put.changes !== 1) continue;
      const record = (result: string, note?: string): void => void audit(db, { kind: "backlog.answer", target: issue, result, detail: JSON.stringify({ by: first.login, comment: first.url, ...(note ? { note } : {}), work: null, run: w.run, trace_id: traceOfAct(null, `backlog.answer:${w.source}/${w.run}`) }), org: org || undefined });
      record("intent");
      const said = maskForModel(first.body).replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(0, 4000);
      let failed: string | null = null;
      try {
        const res = await app.request(`http://127.0.0.1/v1/runs/${encodeURIComponent(w.source)}/${encodeURIComponent(w.run)}/answer`, {
          method: "POST",
          headers: { "content-type": "application/json", host: "127.0.0.1", ...(ctx.token ? { authorization: `Bearer ${ctx.token}` } : {}) },
          body: JSON.stringify({ answer: said, by: first.login, from: "tracker" }),
        });
        const body = (await res.json().catch(() => null)) as { error?: string; queued?: unknown; queue_error?: string } | null;
        if (res.status !== 200 || body?.queued === null) failed = String(body?.error ?? body?.queue_error ?? `refused (${res.status})`).slice(0, 300);
      } catch (e) { failed = String(e).slice(0, 300); }
      if (!failed) sqlite.query("update issue_answers set used = 1 where org_id = ? and source_id = ? and run_id = ? and asked_at = ?").run(org, w.source, w.run, w.asked);
      record(failed ? "failed" : "ok", failed ?? undefined);
      // a run of this machine goes on by the resume button's own road; one a runner holds was handed to it above
      if (!failed) {
        const on = await continueHere(sqlite, w.source, w.run, null);
        if (on && !on.ok) record("waits", on.error);
      }
    }
  };

  if (ctx.sqlite && !ctx.far) {
    let busy = false;
    const tick = async (): Promise<void> => {
      for (const t of sqlite.query("select org_id, repo, per_day, groups, by, last_day, taken_today, last_say, answer_comments from backlog_take where on_now = 1").all() as Take[]) {
        await runTake(t);
        await goOn(t.org_id, t.repo);
      }
      await answerFromIssues(hubOrg());
    };
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      // a closed database ends the loop
      void tick().catch((e) => {
        if (/closed/i.test(String(e))) clearInterval(timer);
        else background("the standing take", e);
      }).finally(() => { busy = false; });
    }, TICK_MS);
    timer.unref?.();
    ctx.onClose?.(() => clearInterval(timer));
  }

  /** A person of the organisation that runs this Hub; else the refusal. */
  const takeGate = (c: Context, org: string): Response | null => {
    if (!switchOn(sqlite, org, "backlog")) return c.json({ error: OFF, code: "off" }, 404);
    if (org !== hubOrg()) return c.json({ error: "Only the organisation that runs this Hub can set a standing take.", code: "owner_only" }, 403);
    if (currentActor()?.kind === "service" || !mayDecide(org)) return c.json({ error: "A person does this.", code: "person_only" }, 403);
    return null;
  };
  const takeRecord = (kind: string, repo: string, org: string, work: () => void, why?: string): void => {
    const detail = JSON.stringify({ ...(why ? { say: why } : {}), work: null, run: null, trace_id: traceOfAct(null, `${kind}:${repo}:${Date.now()}`) });
    const record = (result: string): void => void audit(db, { kind, target: repo, result, detail, org: org || undefined });
    record("intent");
    try { work(); } catch (e) { record("failed"); throw e; }
    record("ok");
  };

  app.put("/v1/backlog/take", async (c) => {
    const org = orgOfCaller(), no = takeGate(c, org);
    if (no) return no;
    const b = await c.req.json().catch(() => null) as { repo?: unknown; per_day?: unknown; groups?: unknown; yes?: unknown; shown?: unknown; comments?: unknown; itself?: unknown } | null;
    const known = typeof b?.repo === "string" ? resolveRepo(db, b.repo) : null;
    if (!known?.ownerName) return c.json({ error: "repo is owner/name of a repository Loki has run on, on the code host", code: "bad_repo" }, 400);
    const per = b?.per_day, groups = groupsOf(b?.groups);
    if (typeof per !== "number" || !Number.isInteger(per) || per < 1 || !groups) return c.json({ error: "Give per_day as a whole number and at least one group.", code: "bad_body" }, 400);
    const repo = normRepo(known.ownerName);
    const bits = (b?.comments === true ? ON_WORDS : 0) | (b?.itself === true ? ON_ITSELF : 0) | (groups.includes("split") ? ON_PARTS : 0);
    if (b?.yes !== true || b.shown !== offer(org, repo, per, groups, bits).shown) return c.json({ error: "The text changed since it was shown. Read it again.", code: "text_changed" }, 409);
    takeRecord("backlog.take_on", repo, org, () => {
      sqlite.query("insert into backlog_take (org_id, repo, per_day, groups, on_now, by, at, answer_comments) values (?, ?, ?, ?, 1, ?, ?, ?) on conflict (org_id, repo) do update set per_day = excluded.per_day, groups = excluded.groups, on_now = 1, by = excluded.by, at = excluded.at, last_say = null, answer_comments = excluded.answer_comments").run(org, repo, per, JSON.stringify(groups), personKey(currentActor()), new Date().toISOString(), bits);
      pauses.delete(`${org}\0${repo}`);
    }, [bits & ON_WORDS ? "It also goes on when people write on Loki's pull requests." : "", bits & ON_ITSELF ? "It also goes on when checks fail on them or the next step is Loki's own." : ""].filter(Boolean).join(" ") || undefined);
    return c.json({ ...answer(org, repo), say: `The standing take is on: up to ${per} a day.` });
  });

  app.delete("/v1/backlog/take", (c) => {
    const org = orgOfCaller(), no = takeGate(c, org);
    if (no) return no;
    const repo = nameOf(c.req.query("repo") ?? "");
    if (!takeOf(org, repo)) return c.json({ error: "There is no standing take for this repository.", code: "not_found" }, 404);
    takeRecord("backlog.take_off", repo, org, () => {
      sqlite.query("update backlog_take set on_now = 0, last_say = null where org_id = ? and repo = ?").run(org, repo);
    });
    return c.json({ ...answer(org, repo), say: "The standing take is stopped." });
  });

  app.get("/v1/backlog/answers", (c) => {
    const run = c.req.query("run") ?? "", org = orgOfCaller(), a = currentActor();
    const work = sqlite.query("select latest_source source, issue_ref ref, origin_repo origin, waiting_on waiting from work_index where coalesce(org_id, '') = ? and latest_run = ?").get(org, run) as { source: string; ref: string | null; origin: string | null; waiting: string | null } | null;
    const kept = sqlite.query("select source_id source, issue, comment_url url, by_login, at, used, asked_at asked from issue_answers where org_id = ? and run_id = ?").get(org, run) as Answered | null;
    // the run may wait on a later question than the one that was answered
    const asked = work?.waiting === "answer" ? (sqlite.query("select ended_at e from runs where source_id = ? and run_id = ?").get(work.source, run) as { e: string | null } | null)?.e : null;
    const row = kept && asked && kept.asked !== asked ? null : kept;
    const issue = row?.issue ?? (work?.ref ? canonicalIssueRef(work.ref, work.origin) : null);
    const m = issue ? /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(issue) : null;
    if ((!work && !row) || (a && a.kind !== "owner" && a.repos !== null && m && !a.repos.includes(m[1]!.toLowerCase()))) return c.json({ error: "There is no such run.", code: "not_found" }, 404);
    const answered = row && row.used === 1 ? { by: row.by_login, at: row.at, url: row.url } : null;
    const open = !!m && switchOn(sqlite, org, "backlog") && (work?.waiting === "answer" || !!row);
    const waiting_other = !row && work?.waiting === "answer" && otherWaits.has(`${org}\0${work.source}\0${run}`);
    const say = waiting_other ? OTHER_SAY : row && row.used !== 1 ? "A comment on the issue could not be used as the answer. Answer here." : null;
    return c.json({ issue_url: open ? `https://github.com/${m![1]}/issues/${m![2]}` : null, answered, waiting_other, say, can: {} });
  });

  // ctx.goals.rows is replaced by each read of the goals (routes/programs.ts); until then an empty list means nobody looked.
  const unreadGoals = ctx.goals?.rows;
  const GOALS_HERE = { error: "Goals are compared for the owner, on the machine that serves the Hub.", code: "loopback_only" };

  app.get("/v1/backlog/goal-conflicts", (c) => {
    if (!ownerHere(ctx, c)) return c.json(GOALS_HERE, 403);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    c.header("Cache-Control", "no-store");
    if (!ctx.goals || ctx.goals.rows === unreadGoals) return c.json({ checked: false, say: NOT_READ, findings: [] });
    const got = conflictsSeen(ctx, c);
    return c.json({ checked: true, open: got.open, unread: got.unread, findings: got.findings.map((f) => ({ ...f, owners: conflictOwners(f),
      choices: CONFLICT_CHOICES.map((id) => ({ id, label: choiceLabel(f, id) })), decision: decisionOf(sqlite, f.org, f.id) })) });
  });

  app.post("/v1/backlog/goal-conflicts/decide", async (c) => {
    if (!ownerHere(ctx, c) || !ctx.local(c)) return c.json(GOALS_HERE, 403);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    const actor = currentActor();
    if (actor && isAgentActor(actor)) return c.json({ error: "A person does this.", code: "person_only" }, 403);
    const body = await c.req.json().catch(() => null) as { id?: unknown; choice?: unknown } | null;
    const choice = body?.choice as ConflictChoice;
    if (typeof body?.id !== "string" || !CONFLICT_CHOICES.includes(choice)) return c.json({ error: `id and choice (${CONFLICT_CHOICES.join(", ")}) are needed`, code: "bad_request" }, 400);
    const f = conflictsSeen(ctx, c).findings.find((x) => x.id === body.id);
    if (!f) return c.json({ error: "There is no such finding among the open goals.", code: "not_found" }, 404);
    try {
      recordAction(sqlite, { kind: DECIDED, target: f.id, result: choice, org: f.org,
        detail: JSON.stringify({ kind: f.kind, goals: [f.a.program_id, f.b.program_id], repos: f.repos, owners: [f.a.owner, f.b.owner] }) });
    } catch (e) {
      background("a choice about two goals", e);
      return c.json({ error: "The choice could not be written down, so nothing was recorded.", code: "write_failed" }, 500);
    }
    return c.json({ ok: true, decision: decisionOf(sqlite, f.org, f.id) });
  });

  app.get("/v1/backlog", (c) => {
    const given = c.req.query("repo") ?? "";
    if (!given) return c.json({ error: "repo is owner/name", code: "bad_repo" }, 400);
    const a = currentActor();
    const repo = nameOf(given);
    if (a && a.kind !== "owner" && a.repos !== null && !a.repos.includes(repo)) return c.json({ error: "There is no such repository.", code: "not_found" }, 404);
    const org = orgOfCaller(), per = Number(c.req.query("per_day") ?? "");
    const made = answer(org, repo), groups = groupsOf((c.req.query("groups") ?? "ready").split(","));
    let first: FirstAnswer = { first: null, none: null };
    try { first = firstFor(org, repo, made); } catch (e) { background("the first piece of work", e); } // a proposal that cannot be read never takes the sorted backlog away
    const body = { ...made, first };
    return c.json(made.can.take && groups && Number.isInteger(per) && per > 0 ? { ...body, take_offer: offer(org, repo, per, groups, (c.req.query("comments") === "1" ? ON_WORDS : 0) | (c.req.query("itself") === "1" ? ON_ITSELF : 0)) } : body);
  });

  app.post("/v1/backlog/sort", async (c) => {
    const org = orgOfCaller();
    if (!switchOn(sqlite, org, "backlog")) return c.json({ error: "Sorting the backlog is off.", code: "off" }, 404);
    if (org !== hubOrg()) return c.json({ error: "Only the organisation that runs this Hub can sort a backlog.", code: "owner_only" }, 403);
    if (currentActor()?.kind === "service") return c.json({ error: "A person does this.", code: "person_only" }, 403);
    if (stoppedFor(sqlite, { org })) return c.json({ error: "Everything is stopped.", code: "stopped" }, 409);
    const body = await c.req.json().catch(() => null) as { repo?: unknown } | null;
    const known = typeof body?.repo === "string" ? resolveRepo(db, body.repo) : null;
    if (!known?.ownerName) return c.json({ error: "repo is owner/name of a repository Loki has run on, on the code host", code: "bad_repo" }, 400);
    const repo = normRepo(known.ownerName);
    const items = await sortNow(org, known.ownerName);
    if (!items) return c.json({ error: "The code host could not be read, so the last sort is kept.", code: "host_unread" }, 502);
    const made = answer(org, repo);
    return c.json(items.length === 0 ? { ...made, say: "There are no open issues to sort." } : made);
  });
}
