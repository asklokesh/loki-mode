// The one place every number of Montrics is defined: its name, its plain sentence, the event it is counted from, its count rule and what it does not measure.
// A figure, a list of rows, the page, the CSV and `loki metrics` all read this table, so no two of them can count differently. rows() takes facts already
// narrowed to the scope (compute.ts scoped); the count of a figure is always the length of its rows.
import { isSettled, RESULT_SAY, resultOf, STAY_DAYS, type Settled } from "./kept.ts";
import type { Deploy, Facts, Measure, MeasureId, Period, Piece, Pr, Row, Scope, Try } from "./types.ts";

export { STAY_DAYS };
export const LOST_AFTER_MS = 30 * 60_000;
/** A change against the period before gets a percent only when both periods have at least this many. */
export const CHANGE_PCT_MIN = 20;
export const DAY_MS = 86_400_000;

const at = (t: string | null): number => (t === null ? NaN : Date.parse(t));
/** The bounds of the last period asked about: one page asks thousands of times about the same few, and reading a date is most of the work. */
let last = { from: "", to: "", a: NaN, b: NaN };
export const inPeriod = (t: string | null, p: Period): boolean => {
  if (t === null) return false;
  if (last.from !== p.from || last.to !== p.to) last = { from: p.from, to: p.to, a: Date.parse(p.from), b: Date.parse(p.to) };
  const v = Date.parse(t);
  return v >= last.a && v < last.b;
};
export const newestTry = (p: Piece): Try | null => p.tries[p.tries.length - 1] ?? null;
const micros = (usd: number): number => Math.round(usd * 1e6);
// the first letter first: the page asks this of every try many times over, and almost no label begins with a t
export const tampered = (t: Try): boolean => (t.label[0] === "T" || t.label[0] === "t") && t.label.toUpperCase().startsWith("TAMPERED");
const verified = (t: Try): boolean => /^(VERIFIED|ALREADY_SATISFIED)\b/i.test(t.label) && !tampered(t);
/** A try with no end that nothing was heard from for LOST_AFTER_MS (by the time the Hub received its last line), or one already marked lost. */
export function isLost(t: Try, now: string): boolean {
  if (t.ended_at !== null) return false;
  if (t.state === "lost") return true;
  if (t.state !== "running") return false;
  const heard = at(t.last_heard_at ?? t.started_at);
  return Number.isFinite(heard) && Date.parse(now) - heard > LOST_AFTER_MS;
}
const mergedIn = (p: Piece, per: Period): boolean => p.pr?.state === "merged" && inPeriod(p.pr.merged_at, per);

function workRow(p: Piece, result: string, when: string | null, ms: number | null = null): Row {
  const last = (p.shown && p.tries.find((t) => t.source_id === p.shown!.source_id && t.run_id === p.shown!.run_id)) ?? newestTry(p);
  let usd = 0, priced = true;
  for (const t of p.tries) { if (tampered(t)) continue; usd += t.usd ?? t.partial_usd; if (t.usd === null) priced = false; }
  return { kind: "work", id: p.id, piece_id: p.id, title: p.title, org: p.org, repo: p.repo, result, tries: p.tries.length, n: null, usd: p.tries.length ? micros(usd) / 1e6 : null, priced, at: when, source_id: last?.source_id ?? p.run?.source_id ?? null, run_id: last?.run_id ?? p.run?.run_id ?? null, trace_id: last?.trace_id ?? null, pr_url: p.pr?.url ?? null, ms };
}
/** Spend and sessions count the same tries. Order matters for lists, but a count can skip sorting. */
export function sessionRows(f: Facts, p: Period): Row[] {
  const rows: Row[] = [];
  for (const x of f.pieces) for (const t of x.tries) if (inPeriod(t.started_at, p)) rows.push(sessionRow(x, t, t.label, t.started_at));
  return rows;
}
export const unpricedSession = (r: Row): boolean => !r.priced && !r.result.toUpperCase().startsWith("TAMPERED");
function sessionRow(p: Piece, t: Try, result: string, when: string | null): Row {
  const left = tampered(t);
  return { kind: "session", id: `${t.source_id}/${t.run_id}`, piece_id: p.id, title: p.title, org: p.org, repo: p.repo, result, tries: p.tries.length, n: t.n, usd: left ? null : micros(t.usd ?? t.partial_usd) / 1e6, priced: t.usd !== null, at: when, source_id: t.source_id, run_id: t.run_id, trace_id: t.trace_id, pr_url: p.pr?.url ?? null, ms: null };
}
function deployRow(d: Deploy, f: Facts): Row {
  const p = pieceAt(f, d.piece_id);
  const result = d.status === "unconfirmed" ? "GitOps serving outcome unconfirmed" :
    d.status === "taken_back" ? "taken back" : d.status === "held" ? "held for a yes" : d.status;
  return { kind: "deploy", id: d.id, piece_id: d.piece_id, title: p?.title ?? `Deploy to ${d.env ?? "an environment"}`, org: d.org, repo: d.repo, result, tries: 0, n: null, usd: null, priced: true, at: d.at, source_id: d.run?.source_id ?? null, run_id: d.run?.run_id ?? null, trace_id: d.trace_id ?? null, pr_url: null, ms: null };
}

/** What the outside says of a change, for judging what Loki said of it: metrics/scorecard.ts outsideOf, read from the Hub's facts. "right": it stood as delivered
 *  (merged, stayed, not edited, reviewed by somebody else, no later repair). "wrong": merged, then taken back or repaired. null: nothing is known yet; a change
 *  merged with no review and one closed without a merge prove neither. */
export function outsideOf(pr: Pr | null): "right" | "wrong" | null {
  if (!pr || pr.state !== "merged") return null;
  if (pr.reverted === true || pr.stayed === false || pr.fixed === true) return "wrong";
  return pr.stayed === true && pr.edited === false && pr.fixed === false && pr.grade === "reviewed" ? "right" : null;
}
/** The numbers Montrics prints beside the table above, by Loki version: each with its one sentence, printed on the page and in docs/montrics.md. */
export const OUTSIDE_DEFINITIONS = {
  wrong_holds: { name: "Holds spoken against", rule: "Holds of a kind on a change that then stood as delivered: merged, reviewed by somebody else, not edited, not repaired and not taken back. n of the holds of that kind with a known outcome." },
  right_holds: { name: "Holds agreed with", rule: "Holds of a kind on a change that was merged and then taken back or repaired. n of the holds of that kind with a known outcome." },
  verified_taken_back: { name: "Verified, then taken back or repaired", rule: "Changes Loki called Verified that were merged and then taken back or repaired, n of the Verified changes with a known outcome." },
  wrong_approvals: { name: "Wrong approvals", rule: "Of the merged changes that were taken back or repaired, the ones Loki had approved (Verified or already satisfied). Work with no known outcome is in neither number and is counted as undecided." },
  wrong_holds_of_correct: { name: "Wrong holds", rule: "Of the merged changes that stood as delivered, reviewed by somebody else, the ones Loki had held." },
  flipped: { name: "Changes that read differently", rule: "Pieces of work finished by both Loki versions in the period whose label differs, newest finished run of each version." },
} as const;

const deliveredRows = (f: Facts, p: Period): Row[] =>
  f.pieces.filter((x) => mergedIn(x, p)).map((x) => workRow(x, x.distrusted ? "delivered, marked as not trusted" : "delivered", x.pr!.merged_at, whenAsked(x) !== null ? Date.parse(x.pr!.merged_at!) - Date.parse(whenAsked(x)!) : null))
    .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id));
/** Delivered changes that went live in the period and are still counted as live, newest first. n: acts by a person. ms: opened to live. */
const liveRows = (f: Facts, p: Period): Row[] =>
  (f.delivered ?? []).filter((d) => !d.taken_back && d.live_at !== null && inPeriod(d.live_at, p))
    .map((d): Row => ({ kind: "work", id: d.id, piece_id: d.piece_id, title: d.title, org: d.org, repo: d.repo, result: "live", tries: 0, n: d.acts, usd: null, priced: true, at: d.live_at, source_id: null, run_id: d.run_id, trace_id: null, pr_url: null, ms: Date.parse(d.live_at!) - Date.parse(d.opened_at) }))
    .sort(byAtDesc);
/** What the one rule (kept.ts) reads of a piece's pull request. */
const settledPiece = (x: Piece): Settled | null => (x.pr ? { state: x.pr.state, stayed: x.pr.reverted === true ? false : x.pr.stayed, edited: x.pr.edited, grade: x.pr.grade, fixed: x.pr.fixed } : null);
/** A merged one counts on its merge day, a closed one on the day its newest try ended. */
const settledRows = (f: Facts, p: Period): Row[] =>
  f.pieces.flatMap((x) => {
    const s = settledPiece(x);
    if (!s || !isSettled(s)) return [];
    const when = s.state === "merged" ? x.pr!.merged_at : newestTry(x)?.ended_at ?? null;
    return inPeriod(when, p) ? [workRow(x, RESULT_SAY[resultOf(s)], when)] : [];
  }).sort(byAtDesc);
const byId = new WeakMap<readonly Piece[], Map<string, Piece>>();
/** The piece with this id, through an index made once per list. */
export function pieceAt(f: Facts, id: string | null): Piece | undefined {
  let m = byId.get(f.pieces);
  if (!m) { m = new Map(f.pieces.map((p) => [p.id, p])); byId.set(f.pieces, m); }
  return id === null ? undefined : m.get(id);
}
const pieceOf = (f: Facts, r: Row): Piece | undefined => pieceAt(f, r.id);
/** The try that says how the work stands: the newest one, or null when a model or person scope left out the real newest. */
const standsBy = (x: Piece): Try | null => (x.elsewhere ? null : newestTry(x));
const endedIn = (x: Piece, p: Period): boolean => { const t = standsBy(x); return t !== null && inPeriod(t.ended_at, p); };
const endsNoPr = (x: Piece): boolean => { const t = standsBy(x); return t !== null && t.ended_at !== null && !x.goes_on && x.pr === null && (verified(t) || (!!x.app && /^TESTED\b/i.test(t.label))) && !x.later && x.waiting?.on !== "held" && x.waiting?.on !== "unknown"; };
const finishedNoPr = (x: Piece, p: Period): boolean => endsNoPr(x) && endedIn(x, p);
const undelivered = (x: Piece): boolean => {
  const t = standsBy(x);
  if (t === null || t.ended_at === null || x.goes_on) return false;
  if (x.pr !== null && (x.pr.state === "merged" || x.pr.state === "open" || x.pr.state === null)) return false;
  return !endsNoPr(x) && !waits(x) && !x.later;
};
const notDelivered = (x: Piece, p: Period): boolean => undelivered(x) && endedIn(x, p);
const waits = (x: Piece): boolean => x.waiting !== null && !x.elsewhere; // the same pieces Needs you lists, a merged one whose record needs a look included
const liveTries = (f: Facts): { p: Piece; t: Try }[] => f.pieces.flatMap((p) => { const t = standsBy(p); return t ? [{ p, t }] : []; });
const isRunning = (t: Try, now: string): boolean => t.state === "running" && t.ended_at === null && !isLost(t, now);
const comesBack = (x: Piece): boolean => !!x.later && !x.elsewhere;
const prUnread = (x: Piece): boolean => x.pr !== null && x.pr.state === null;
/** A merged change that was later taken back, or repaired on the same lines. */
const cameBack = (x: Piece): boolean => { const s = settledPiece(x), r = s && resultOf(s); return r === "taken_back" || r === "repaired"; };
/** How a piece asked for can stand, in the order they are tried and listed. */
export const STANDS = ["delivered, then came back", "delivered", "waiting on people", "running", "Loki comes back to it", "pull request open", "finished, no pull request", "pull request not read", "answered, or part of a goal still going on", "not delivered", "not known"] as const;
export type Stand = (typeof STANDS)[number];
/** How a piece stands now: the first that matches, so one per piece. */
export function standOf(x: Piece, now: string): Stand {
  if (x.pr?.state === "merged") return cameBack(x) ? "delivered, then came back" : "delivered";
  if (waits(x)) return "waiting on people";
  const t = standsBy(x);
  if (t && isRunning(t, now)) return "running";
  if (comesBack(x)) return "Loki comes back to it";
  if (x.pr?.state === "open") return "pull request open";
  if (endsNoPr(x)) return "finished, no pull request";
  if (prUnread(x)) return "pull request not read";
  if (x.goes_on && !x.elsewhere) return "answered, or part of a goal still going on";
  return undelivered(x) ? "not delivered" : "not known";
}
const stayedKnown = (r: Row, f: Facts): boolean => { const x = pieceOf(f, r); return x?.pr != null && (x.pr.stayed !== null || x.pr.reverted === true); };
const stayDays = (f: Facts, r: Row): boolean => r.at !== null && Date.parse(f.now) - Date.parse(r.at) >= STAY_DAYS * DAY_MS;
export const whenAsked = (x: Piece): string | null => x.asked_at ?? x.tries[0]?.started_at ?? null;

function def(m: Omit<Measure, "now" | "unit" | "kind"> & Partial<Pick<Measure, "now" | "unit" | "kind">>): Measure {
  return { now: false, unit: "count", kind: "work", ...m };
}
const D = STAY_DAYS;

export const MEASURES: Readonly<Record<MeasureId, Measure>> = {
  delivered: def({ id: "delivered", name: "Delivered", say: "Pieces of work whose pull request was merged in the period. A piece is one issue or task with every try at it, counted once, on the day it was merged.",
    event: "pull request merged", rule: "Pieces whose pull request is merged, by the day it was merged. A pull request that could not be read is counted under pr_not_read, never here.", unmeasured: "Pull requests that could not be read are not counted as delivered or as not delivered.",
    rows: (f, _s, p) => deliveredRows(f, p) }),
  settled: def({ id: "settled", name: "Settled", say: `Changes whose end is known: closed without a merge, or merged and either taken back or still there after ${D} days.`,
    event: "pull request outcome read", rule: `Pieces whose pull request is closed, or merged and taken back, or merged ${D} or more days ago and read since with no revert. A merged one counts on its merge day, a closed one on the day its newest try ended.`, unmeasured: "Open pull requests, merges too early to say and pull requests not read.",
    rows: (f, _s, p) => settledRows(f, p) }),
  kept: def({ id: "kept", name: "Kept: reviewed or checked, and still standing", say: `Of the settled changes, the ones somebody else reviewed, or that were VERIFIED with every host check green, with no commit of a person after Loki's, no later repair of the same lines, and not taken back ${D} days later.`,
    event: "pull request outcome read", rule: "Rows of settled that were merged, reviewed or checked, not edited by a person, not repaired later and still standing.", unmeasured: "A merge whose reviews, later commits or delivered commit could not be read is settled and not counted here.",
    rows: (f, _s, p) => settledRows(f, p).filter((r) => r.result === RESULT_SAY.kept) }),
  merged_unreviewed: def({ id: "merged_unreviewed", name: "Merged, not reviewed", say: "Delivered pieces that nobody else reviewed and that no green host check stands behind. Counted on the merge day.",
    event: "pull request merged", rule: "Delivered pieces whose result is merged, not reviewed, by the day they were merged, with no wait.", unmeasured: "Merges whose reviews could not be read; they read 'merged, reviews not read'.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => { const x = pieceOf(f, r), s = x ? settledPiece(x) : null; return s !== null && resultOf(s) === "merged_unreviewed"; }) }),
  standing_known: def({ id: "standing_known", name: "Still standing", say: `Delivered pieces merged ${D} or more days ago whose outcome could be read. The number shown is how many of them are still standing.`,
    event: "pull request outcome read", rule: `Delivered pieces whose pull request was merged ${D} or more days ago and whose outcome was read (stayed or reverted known).`, unmeasured: "Pieces merged less than the stay period ago, and repositories whose pull requests could not be read.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => stayedKnown(r, f)) }),
  standing: def({ id: "standing", name: "Still standing, held", say: `Delivered pieces merged ${D} or more days ago and not taken back since.`, event: "pull request outcome read", rule: "Rows of standing_known whose pull request stayed and was not reverted.", unmeasured: "Pieces too early to say and pieces not read.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => { const x = pieceOf(f, r); return stayedKnown(r, f) && x?.pr?.stayed === true && x.pr.reverted !== true; }) }),
  taken_back: def({ id: "taken_back", name: "Taken back", say: `Delivered pieces that were reverted or rolled back within ${D} days of the merge.`, event: "pull request outcome read", rule: "Rows of standing_known whose pull request did not stay or was reverted.", unmeasured: "Pieces too early to say and pieces not read.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => { const x = pieceOf(f, r); return stayedKnown(r, f) && (x?.pr?.stayed === false || x?.pr?.reverted === true); }) }),
  too_early: def({ id: "too_early", name: "Too early to say", say: `Delivered pieces merged less than ${D} days ago.`, event: "pull request merged", rule: `Delivered pieces merged less than ${D} days before the time of reading, with no outcome yet.`, unmeasured: "Nothing: these are named, not left out.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => { const x = pieceOf(f, r); return !stayDays(f, r) && !stayedKnown(r, f) && x?.pr?.reverted !== true; }) }),
  pr_not_read: def({ id: "pr_not_read", name: "Pull request not read", say: "Pieces with a pull request whose state could not be read, so what became of them is not known.", event: "pull request read", rule: "Pieces with a pull request whose state is not read and whose newest try ended in the period.",
    unmeasured: "Whether these were delivered.", rows: (f, _s, p) => f.pieces.filter((x) => prUnread(x) && endedIn(x, p)).map((x) => workRow(x, "pull request not read", newestTry(x)?.ended_at ?? null)) }),
  finished_no_pr: def({ id: "finished_no_pr", name: "Finished, no pull request", say: "Pieces whose newest try ended in the period with a verified result and no pull request, so nothing was merged. A new app in a folder of its own is one of them, and there a tested result counts too.", event: "run ended", rule: "Newest try ended in the period with a verified label and no pull request, and the queue neither holds the work nor goes on with it. A new app the Hub made has no code host, so it counts here when it is verified or tested, never as not delivered; until a person has looked at it, it is also under waiting.", unmeasured: "Whether the work was used.",
    rows: (f, _s, p) => f.pieces.filter((x) => finishedNoPr(x, p)).map((x) => workRow(x, x.app ? "finished, a new app with no pull request" : "finished, no pull request", newestTry(x)!.ended_at)) }),
  waiting: def({ id: "waiting", name: "Waiting on people", say: "Pieces of work that cannot go on until a person answers, reviews or decides. Counted now, not over the period.", event: "run waiting or paused", now: true, rule: "What Needs you counts, by the same decision, oldest first, except one thing: deploys held on the machine the Hub runs on are no piece of work, so Needs you counts them and this number does not. A long goal counts once for each thing it asks (a question, a line to leave out, a hold), and never again for its parts. A finished new app waits until a person has looked at it. An edited record a person marked as not trusted no longer waits, and neither does a question whose answer is on its way. A paused run counts here, an older try included, so does work the queue holds for a person (held, or unknown when nobody can tell whether something Loki sent arrived), and so does merged work whose record a person must look at.", unmeasured: "How long a person will take.",
    rows: (f, s) => f.pieces.filter((x) => waits(x) && (!s.wait || x.waiting!.on === s.wait)).sort((a, b) => (a.waiting!.since ?? "~").localeCompare(b.waiting!.since ?? "~") || a.id.localeCompare(b.id)).map((x) => workRow(x, x.waiting!.why || x.waiting!.on, x.waiting!.since)) }),
  not_now: def({ id: "not_now", name: "Not now", say: "Pieces of work Loki comes back to by itself: a limit or a service that was away stopped the last try, and the work is in the queue again. Counted now, not over the period.", event: "queue item handed back", now: true, rule: "Pieces whose queue item is in the queue again and is not held, longest first. They wait on nobody and are not counted as not delivered.", unmeasured: "Work started outside the queue: a run that a limit stopped there is counted by its own result.",
    rows: (f) => f.pieces.filter((x) => comesBack(x) && !waits(x)).sort((a, b) => (a.later!.since ?? "").localeCompare(b.later!.since ?? "") || a.id.localeCompare(b.id)).map((x) => workRow(x, x.later!.why, x.later!.since)) }),
  not_delivered: def({ id: "not_delivered", name: "Not delivered", say: "Pieces of work whose newest try ended in the period without a merged or open pull request.", event: "run ended", rule: "Newest try ended in the period, no merged or open pull request, not a part of a long goal that still goes on, not a question that has its answer, not finished with no pull request, not waiting on a person and not to be picked up again by Loki itself. Each row carries a cause and whose it is; Not known is always a cause.",
    unmeasured: "Pull requests that could not be read.", rows: (f, s, p) => f.pieces.filter((x) => notDelivered(x, p) && (!s.cause || (newestTry(x)!.cause ?? "Not known") === s.cause))
      .map((x) => workRow(x, newestTry(x)!.cause ?? "Not known", newestTry(x)!.ended_at)).sort(byAtDesc) }),
  time_to_delivered: def({ id: "time_to_delivered", name: "Time to delivered", say: "From the moment the work was asked for to the merge, for the pieces delivered in the period. The middle case, and the slowest tenth.", event: "pull request merged", unit: "ms",
    rule: "Delivered pieces with a known first try, merge time minus first try start, slowest first; the value is the median.", unmeasured: "Pieces delivered with no recorded start.",
    rows: (f, _s, p) => deliveredRows(f, p).filter((r) => r.ms !== null && r.ms >= 0).sort((a, b) => b.ms! - a.ms! || a.id.localeCompare(b.id)) }),
  spent: def({ id: "spent", name: "Spent", say: "What the models cost for every session started in the period, failed work included. A session with no price counts for its known part and is named.", event: "session started", kind: "session", unit: "usd",
    rule: "The tries of sessions, by the day they started; the value is the sum of each try's price, else its priced part, in whole millionths of a dollar. The money of a try whose record was edited is left out and named.", unmeasured: "People's review time and machines are not in it; sessions with no price are in it only for their known part.",
    rows: (f, _s, p) => sessionRows(f, p).sort(bySpend) }),
  unpriced: def({ id: "unpriced", name: "No full price", say: "Sessions started in the period whose cost was not measured in full.", event: "session started", kind: "session", rule: "Rows of spent whose try has no price. A try whose record was edited is not here: its money is left out and named.", unmeasured: "What these sessions cost beyond their known part.",
    rows: (f, s, p) => MEASURES.spent.rows(f, s, p).filter(unpricedSession) }),
  sessions: def({ id: "sessions", name: "Sessions", say: "Each time Loki started work on a piece. A piece tried three times is one piece and three sessions.", event: "session started", kind: "session", rule: "Tries by the day they started. A Loki command that was typed as a task (doctor --json) is not work: it is counted neither here nor in any other number, as on Work.", unmeasured: "Sessions of machines that have not sent their lines yet.",
    rows: (f, _s, p) => sessionRows(f, p).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id)) }),
  running: def({ id: "running", name: "Running now", say: "Sessions that are working at this moment.", event: "session started", kind: "session", now: true, rule: "Pieces whose newest try is running and was heard from in the last 30 minutes.", unmeasured: "Machines that stopped sending lines show under lost.",
    rows: (f) => liveTries(f).filter(({ t }) => isRunning(t, f.now)).map(({ p, t }) => sessionRow(p, t, "running", t.started_at)) }),
  lost: def({ id: "lost", name: "Lost", say: "Sessions with no end that nothing has been heard from for 30 minutes.", event: "session started", kind: "session", now: true, rule: "Newest try has no end and the Hub last heard from it more than 30 minutes ago, by the Hub's receive time.", unmeasured: "Whether the work is still going on a machine that cannot reach the Hub.",
    rows: (f) => liveTries(f).filter(({ t }) => isLost(t, f.now)).map(({ p, t }) => sessionRow(p, t, "lost", t.last_heard_at ?? t.started_at)) }),
  deploys: def({ id: "deploys", name: "Deploys", say: "Deploys recorded in the period.", event: "deploy recorded", kind: "deploy", rule: "Deploys by the day they were made: those told to the Hub and those in the ship record of the machine it runs on, each once. A change across repositories is one deploy for each build it moved. A rehearsal is never counted.", unmeasured: "Deploys made outside Loki, and deploys of another machine that does not tell the Hub.",
    rows: (f, _s, p) => f.deploys.filter((d) => inPeriod(d.at, p)).map((d) => deployRow(d, f)).sort(byAtDesc) }),
  rollbacks: def({ id: "rollbacks", name: "Deploys taken back", say: "Deploys in the period that were rolled back afterwards.", event: "deploy taken back", kind: "deploy", rule: "Deploys in the period with the status taken back: by the check after the deploy, by a person, or because another step of the same change did not hold.", unmeasured: "Rollbacks made outside Loki, and those of another machine that does not tell the Hub.",
    rows: (f, _s, p) => f.deploys.filter((d) => d.status === "taken_back" && inPeriod(d.at, p)).map((d) => deployRow(d, f)).sort(byAtDesc) }),
  deploys_held: def({ id: "deploys_held", name: "Deploys held", say: "Deploys in the period that are held until a person says yes.", event: "deploy held", kind: "deploy", rule: "Deploys in the period that are what is there now and wait, as Deploys and Needs you list them.", unmeasured: "Deploys held on another machine: they are listed on Deploys and in Needs you there, and this Hub is not told of them.",
    rows: (f, _s, p) => f.deploys.filter((d) => d.status === "held" && inPeriod(d.at, p)).map((d) => deployRow(d, f)).sort(byAtDesc) }),
  person_acts: def({ id: "person_acts", name: "Acts by a person per delivered change", say: "How often a person had to act on a change that Loki carried to live, for the changes that went live in the period.", event: "change live",
    rule: "Delivered changes that went live in the period and were not taken back; the value is the acts by a person summed over them, divided by the number of changes.", unmeasured: "Changes that are not live yet, changes taken back, and repositories where delivery is off.",
    rows: (f, _s, p) => liveRows(f, p) }),
  opened_to_live: def({ id: "opened_to_live", name: "Opened to live", say: "From the moment the pull request was opened to the change being live, for the changes that went live in the period. The middle case.", event: "change live", unit: "ms",
    rule: "Delivered changes that went live in the period and were not taken back, live time minus opening time, slowest first; the value is the median.", unmeasured: "Changes that are not live yet, changes taken back, and repositories where delivery is off.",
    rows: (f, _s, p) => liveRows(f, p).filter((r) => r.ms !== null && r.ms >= 0).sort((a, b) => b.ms! - a.ms! || a.id.localeCompare(b.id)) }),
  missed_dependencies: def({ id: "missed_dependencies", name: "Missed dependencies", say: "Times a journey broke through a service that nothing had linked it to beforehand.", event: "journey broken",
    rule: "A failure of a journey read after a change or a recorded incident in the period, where the journey had never passed a check on that service before the change and no person had stated the link.", unmeasured: "Dependencies that have not broken anything, failures no record names a journey for, and repositories with no copy on this machine.",
    rows: (f, _s, p) => journeyRows(f, "missed_dependency", p) }),
  stale_links: def({ id: "stale_links", name: "Stale journey links", say: "Links from a journey that no longer hold as recorded. Counted now, not over the period.", event: "link read", now: true,
    rule: "Standing links whose journey is no longer in the repository, or whose service has moved since the link was last seen to hold.", unmeasured: "Links to contracts, artifacts, effects, incidents and people are only stale when their journey is gone. Repositories with no copy on this machine.",
    rows: (f) => journeyRows(f, "stale_link", null) }),
  regressions_prevented: def({ id: "regressions_prevented", name: "Regressions prevented", say: "Builds that a journey check stopped before production.", event: "journey check failed",
    rule: "A check that had passed before failed ahead of production in the period, the same build never passed it afterwards and never reached production. Each journey and build once; a link a person withdrew does not count.", unmeasured: "Changes held before they were built, checks run only on a checkout, and repositories with no copy on this machine.",
    rows: (f, _s, p) => journeyRows(f, "prevented_regression", p) }),
  asked: def({ id: "asked", name: "Asked", say: "Pieces of work asked for in the period, each with how it stands now.", event: "work asked for",
    rule: "Pieces by the day they were asked for, else the start of their first try, oldest first. Each stands one way, the first that matches: delivered and then came back, delivered, waiting on people, running, Loki comes back to it, pull request open, finished with no pull request, pull request not read, answered, or part of a goal still going on, not delivered, not known.",
    unmeasured: "Pieces with no recorded start, and work asked for outside Loki.",
    rows: (f, s, p) => f.pieces.filter((x) => inPeriod(whenAsked(x), p)).map((x) => workRow(x, standOf(x, f.now), whenAsked(x))).filter((r) => !s.stand || r.result === s.stand)
      .map((r) => ({ r, t: Date.parse(r.at!) })).sort((a, b) => a.t - b.t || a.r.id.localeCompare(b.r.id)).map((x) => x.r) }),
  came_back: def({ id: "came_back", name: "Came back", say: "Pieces merged in the period that were later taken back, or repaired on the same lines.", event: "pull request outcome read",
    rule: "Delivered pieces whose result is taken back, or repaired later on the same lines, by the day they were merged.",
    unmeasured: "Merges whose outcome or later repair was not read. The day a change came back is not recorded, so it counts on the merge day.",
    rows: (f, _s, p) => f.pieces.filter((x) => mergedIn(x, p) && cameBack(x)).map((x) => workRow(x, RESULT_SAY[resultOf(settledPiece(x)!)], x.pr!.merged_at)).sort(byAtDesc) }),
  first_useful: def({ id: "first_useful", name: "Time to the first useful result", say: "For a repository whose first delivered change was merged in the period: from the first work asked for there to that merge. The middle repository.", event: "pull request merged", unit: "ms",
    rule: "One row a repository, by the work this Hub holds; merge time of its first merged pull request minus the earliest time work was asked for there; the value is the median.", unmeasured: "Repositories with an earlier pull request that was not read, and history this Hub does not hold.",
    rows: (f, _s, p) => firstUseful(f, p).rows }),
  approved_waiting: def({ id: "approved_waiting", name: "Approved, still waiting", say: "Changes Loki approved whose pull request is open now: nobody has merged them or said no.", event: "pull request open", now: true,
    rule: "Pieces whose newest try Loki labelled Verified or already satisfied and whose pull request is open, as it stands now.", unmeasured: "Approved pieces whose pull request was not read.",
    rows: (f) => f.pieces.filter((x) => x.pr?.state === "open" && !x.elsewhere && !x.distrusted && !x.pr_unapproved && approved(newestTry(x)?.label ?? "")).map((x) => workRow(x, "approved, not merged", whenAsked(x))).sort(byAtDesc) }),
  unattended: def({ id: "unattended", name: "Finished without a person", say: "Of the changes that went live in the period and were not taken back, the ones with no act by a person on their delivery record.", event: "change live",
    rule: "Delivered changes that went live in the period and were not taken back, with no act by a person recorded; n of all such changes.", unmeasured: "Changes that are not live, and repositories where delivery is off.",
    rows: (f, _s, p) => liveRows(f, p).filter((r) => r.n === 0) }),
  recovery_in_policy: def({ id: "recovery_in_policy", name: "Recovery within policy", say: "Of the deploys in the period that failed or were taken back, the ones recovered within the time the team set.", event: "deploy failed", kind: "deploy",
    rule: "No team has a way to set a recovery time yet, so this is not known; the rows are the deploys it would be judged over.", unmeasured: "Every one: there is no recovery time to judge against.",
    rows: (f, _s, p) => f.deploys.filter((d) => (d.status === "failed" || d.status === "taken_back") && inPeriod(d.at, p)).map((d) => deployRow(d, f)).sort(byAtDesc) }),
};
/** The labels that are Loki's approval of a change. */
export const approved = (label: string): boolean => label === "VERIFIED" || label === "ALREADY_SATISFIED";
/** For each repository whose first delivered change was merged in the period: that piece, with the time from the first work asked for there. A repository
 *  with a pull request nothing has read, asked for before that merge, is left out and counted: that one may have been first. */
export function firstUseful(f: Facts, p: Period): { rows: Row[]; unread: number } {
  const have = usefulHeld.get(f);
  if (have && have.from === p.from && have.to === p.to) return have.found;
  const found = firstUsefulIn(f, p);
  usefulHeld.set(f, { from: p.from, to: p.to, found });
  return found;
}
const usefulHeld = new WeakMap<Facts, { from: string; to: string; found: { rows: Row[]; unread: number } }>();
function firstUsefulIn(f: Facts, p: Period): { rows: Row[]; unread: number } {
  const repos = new Map<string, Piece[]>();
  // pushed, never copied: a repository holds thousands of pieces and a copy for each one is what made the page slow
  for (const x of f.pieces) {
    if (!x.repo) continue;
    const at = repos.get(x.repo);
    if (at) at.push(x); else repos.set(x.repo, [x]);
  }
  const rows: Row[] = [];
  let unread = 0;
  for (const pieces of repos.values()) {
    const first = pieces.filter((x) => x.pr?.state === "merged" && x.pr.merged_at).sort((a, b) => Date.parse(a.pr!.merged_at!) - Date.parse(b.pr!.merged_at!))[0];
    const asked = pieces.flatMap((x) => { const t = whenAsked(x); return t === null ? [] : [Date.parse(t)]; });
    if (!first || !inPeriod(first.pr!.merged_at, p) || !asked.length) continue;
    const merged = Date.parse(first.pr!.merged_at!);
    // with no time it was asked, or one after its merge, there is no time to measure
    if (!(Date.parse(whenAsked(first) ?? "") <= merged)) continue;
    // a pull request not read, or merged at a time nothing recorded, may have been first
    if (pieces.some((x) => (x.pr?.state === null && Date.parse(whenAsked(x) ?? "") < merged) || (x.pr?.state === "merged" && !x.pr.merged_at))) { unread++; continue; }
    rows.push(workRow(first, "first delivered", first.pr!.merged_at, merged - Math.min(...asked)));
  }
  return { rows: rows.sort((a, b) => b.ms! - a.ms! || a.id.localeCompare(b.id)), unread };
}
/** period null: as it stands now. Callers narrow f.journey to the scope first (compute.ts scoped). */
function journeyRows(f: Facts, what: string, p: Period | null): Row[] {
  return (f.journey ?? []).filter((x) => x.what === what && (p === null || inPeriod(x.at, p)))
    .map((x): Row => ({ kind: "work", id: x.id, piece_id: null, title: x.title, org: x.org, repo: x.repo, result: x.detail, tries: 0, n: null, usd: null, priced: true, at: x.at, source_id: null, run_id: null, trace_id: null, pr_url: null, ms: null }))
    .sort(byAtDesc);
}
function byAtDesc(a: Row, b: Row): number { return (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id); }
function bySpend(a: Row, b: Row): number { return (b.usd ?? 0) - (a.usd ?? 0) || (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id); }

/** The six numbers the page leads with, in its order. */
export const SIX: readonly MeasureId[] = ["delivered", "kept", "waiting", "not_delivered", "time_to_delivered", "spent"];
