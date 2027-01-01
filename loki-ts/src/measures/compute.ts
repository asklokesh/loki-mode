// Every figure is made here from the rows of its measure (defs.ts): n is always the length of rowsOf, so a number and the list behind it cannot differ.
// Pure: facts in, numbers and words out. No database and no fetch.
import { CATEGORIES, categoryOf } from "../ship/change.ts";
import { resolveClaudeModel } from "../util/claude_model.ts";
import { chooseBuilder, kindAgrees, type KindMatch } from "./choose.ts";
import { approved, CHANGE_PCT_MIN, DAY_MS, firstUseful, MEASURES, newestTry, pieceAt, STAY_DAYS, sessionRows, unpricedSession, whenAsked } from "./defs.ts";
import { ALL_CHANGES, costPerKept, KEPT_MIN, keptText, RESULT_SAY, type Result } from "./kept.ts";
import type { Deploy, Facts, Figure, MeasureId, Period, Piece, Row, Scope, Whose } from "./types.ts";

/** The key a split uses for work that has no value for the dimension (no repository, no team, no model). */
export const NONE = "(none)";
/** What a row without that thing is called: NONE is its key in an address, never a word a person reads. */
const NONE_NAME = { repo: "No repository", org: "No organisation", team: "No team", model: "Model not recorded", person: "Person not recorded" } as const;
type Address = (id: MeasureId, more?: Record<string, string>) => string;

const same = (v: string | null | undefined, want: string | undefined): boolean => want === undefined || want === "" || (want === NONE ? v == null || v === "" : (v ?? "").toLowerCase() === want.toLowerCase());
const teamIs = (p: Piece, want: string | undefined): boolean => want === undefined || want === "" || (want === NONE ? p.teams.length === 0 : p.teams.some((t) => t.toLowerCase() === want.toLowerCase()));

/** The facts narrowed to a scope. A repository is one whatever its spelling (lower case). A model or person keeps only that model's or person's tries,
 *  and how the work stands now (ended, waiting, running) is counted only where its newest try is. Pure; the newest answer for one
 *  set of facts is kept, because every figure of a page asks for the same one. */
export function scoped(f: Facts, s: Scope): Facts {
  const key = JSON.stringify([s.org, s.team, s.repo, s.model, s.person, s.goal]), have = lastScope.get(f);
  if (have?.key === key) return have.facts;
  // a split asks once for each repository: look only at that one's work and deploys, never the whole set again
  const low = loweredOf(f), one = s.repo && s.repo !== NONE ? s.repo.toLowerCase() : null;
  let pieces: Piece[] = (one === null ? low.pieces : low.piecesOf.get(one) ?? []).filter((p) => same(p.org, s.org) && teamIs(p, s.team) && same(p.repo, s.repo) && same(p.goal_id, s.goal));
  if (s.model || s.person) {
    pieces = pieces.filter((p) => !p.run || (same(p.run.model, s.model) && same(p.run.person, s.person))).map((p) => { const tries = p.tries.filter((t) => same(t.model, s.model) && same(t.person, s.person)); return { ...p, tries, ...(tries[tries.length - 1] === p.tries[p.tries.length - 1] ? {} : { elsewhere: true }) }; }).filter((p) => p.tries.length > 0 || !!p.run);
  }
  const ids = new Set(pieces.map((p) => p.id)), repos = new Set(pieces.map((p) => p.repo));
  const keep = (d: Deploy): boolean => {
    if (!same(d.org, s.org) || !same(d.repo, s.repo)) return false;
    if (s.model || s.person || s.goal) return d.piece_id !== null && ids.has(d.piece_id);
    if (s.team) return repos.has(d.repo);
    return true;
  };
  const delivered = f.delivered?.filter((d) => same(d.org, s.org) && same(d.repo?.toLowerCase() ?? null, s.repo) && (!(s.model || s.person || s.goal) || (d.piece_id !== null && ids.has(d.piece_id))) && (!s.team || repos.has(d.repo?.toLowerCase() ?? null)));
  // a link belongs to a repository, not to a model, a person or a goal: under those scopes its counts are not known
  const linked = (x: { org: string | null; repo: string }): boolean => same(x.org, s.org) && same(x.repo.toLowerCase(), s.repo) && (!s.team || repos.has(x.repo.toLowerCase()));
  const journey = s.model || s.person || s.goal || !f.journey_repos?.some(linked) ? undefined : f.journey?.filter(linked).map((x) => ({ ...x, repo: x.repo.toLowerCase() }));
  const facts = { ...f, journey, pieces, deploys: (one === null ? low.deploys : low.deploysOf.get(one) ?? []).filter(keep), ...(delivered ? { delivered: delivered.map((d) => ({ ...d, repo: d.repo?.toLowerCase() ?? null })) } : {}) };
  lastScope.set(f, { key, facts });
  return facts;
}
const lastScope = new WeakMap<Facts, { key: string; facts: Facts }>();
/** The work and deploys of one set of facts with their repository lower-cased, and each by repository: made once, however many scopes are asked. */
interface Lowered { pieces: Piece[]; piecesOf: Map<string, Piece[]>; deploys: Deploy[]; deploysOf: Map<string, Deploy[]> }
const lowered = new WeakMap<Facts, Lowered>();
function loweredOf(f: Facts): Lowered {
  const have = lowered.get(f);
  if (have) return have;
  const byRepo = <T extends { repo: string | null }>(xs: T[]): Map<string, T[]> => { const out = new Map<string, T[]>(); for (const x of xs) { if (x.repo === null) continue; const l = out.get(x.repo); if (l) l.push(x); else out.set(x.repo, [x]); } return out; };
  const pieces = f.pieces.map((p) => ({ ...p, repo: p.repo === null ? null : p.repo.toLowerCase() })), deploys = f.deploys.map((d) => ({ ...d, repo: d.repo?.toLowerCase() ?? null }));
  const made = { pieces, piecesOf: byRepo(pieces), deploys, deploysOf: byRepo(deploys) };
  lowered.set(f, made);
  return made;
}

export function rowsOf(id: MeasureId, f: Facts, s: Scope, p: Period): Row[] {
  return [...rowsIn(id, scoped(f, s), s, p)];
}
/** The rows of one measure over already narrowed facts, made once for the object that holds them: one page asks for the same list many times over. Kept
 *  only as long as those facts, which belong to one request and so to one caller's view. Readers never change the list. */
function rowsIn(id: MeasureId, sf: Facts, s: Scope, p: Period): readonly Row[] {
  let held = rowsHeld.get(sf);
  if (!held) rowsHeld.set(sf, held = new Map());
  const key = JSON.stringify([id, p.from, p.to, s.cause, s.wait, s.stand]);
  let rows = held.get(key);
  if (!rows) held.set(key, rows = MEASURES[id].rows(sf, s, p));
  return rows;
}
const rowsHeld = new WeakMap<Facts, Map<string, readonly Row[]>>();

const plural = (n: number, one: string, many: string = `${one}s`): string => (n === 1 ? one : many);
export function usdText(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "Not measured";
  if (n > 0 && n < 0.005) return "under $0.01";
  return `$${n.toFixed(2)}`;
}
export function durText(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "not measured";
  if (ms < 90 * 60_000) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < 36 * 3_600_000) return `${Math.round(ms / 3_600_000)} hours`;
  return `${Math.round((ms / DAY_MS) * 10) / 10} days`;
}
const dayLabel = (days: number): string => `${days} ${plural(days, "day")}`;

/** A change against the equal period before, as a count. A percent only when both periods have CHANGE_PCT_MIN or more; before = 0 says so in words. */
export function changeText(now: number, before: number, days: number): string {
  const label = dayLabel(days);
  if (before === 0 && now === 0) return `none in the ${label} before either`;
  if (before === 0) return `none in the ${label} before`;
  const d = now - before;
  const head = d === 0 ? "the same as" : `${Math.abs(d)} ${d > 0 ? "more" : "fewer"} than`;
  const pct = now >= CHANGE_PCT_MIN && before >= CHANGE_PCT_MIN && d !== 0 ? ` (${Math.round((Math.abs(d) / before) * 100)}%)` : "";
  return `${head} the ${label} before${pct}`;
}

const median = (a: number[]): number | null => {
  if (a.length === 0) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const slowestTenth = (a: number[]): number | null => {
  if (a.length === 0) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]!;
};
const microsOf = (rows: readonly Row[]): number => rows.reduce((n, r) => n + Math.round((r.usd ?? 0) * 1e6), 0);
/** What these sessions cost in dollars, or null when none of them has a known price: that is not measured, never $0.00. */
const moneyOf = (rows: readonly Row[]): number | null => (rows.some((r) => r.usd !== null && (r.priced || r.usd > 0)) ? microsOf(rows) / 1e6 : null);
const tally = (rows: readonly Row[]): [string, number][] => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.result, (m.get(r.result) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};
const CHANGED: ReadonlySet<MeasureId> = new Set(["delivered", "not_delivered", "finished_no_pr", "sessions", "deploys", "rollbacks", "deploys_held"]);
const before = (p: Period): { prev: Period; days: number } => {
  const len = Date.parse(p.to) - Date.parse(p.from);
  return { prev: { from: new Date(Date.parse(p.from) - len).toISOString(), to: p.from }, days: Math.max(1, Math.round(len / DAY_MS)) };
};

/** "Cost per delivered piece": the money spent in the period, failed work included, over the pieces delivered in it. */
export function costPerDelivered(f: Facts, s: Scope, p: Period): string {
  const sf = scoped(f, s);
  const delivered = rowsIn("delivered", sf, s, p).length, rows = rowsIn("spent", sf, s, p), spent = moneyOf(rows);
  if (delivered === 0) return "Nothing delivered";
  if (spent === null) return usdText(null);
  // a session with no price, or an edited record, makes the total a floor: never a figure
  return rows.some((r) => !r.priced || r.result.toUpperCase().startsWith("TAMPERED")) ? "Not measured in full" : usdText(spent / delivered);
}

/** The money of every try of the settled changes, and of the work that ended in the period with nothing delivered, over the changes kept (reviewed or checked, and
 *  still standing); null when nothing was kept or the money is not fully known. */
function costPerKeptUsd(f: Facts, s: Scope, p: Period): number | null {
  const sf = scoped(f, s), settled = rowsIn("settled", sf, s, p);
  const ids = new Set(settled.map((r) => r.id)); // a closed pull request is settled and not delivered: once
  const paid = [...settled, ...rowsIn("not_delivered", sf, s, p).filter((r) => !ids.has(r.id))];
  const edited = (r: Row): boolean => !!pieceAt(sf, r.piece_id)?.tries.some((t) => t.label.toUpperCase().startsWith("TAMPERED"));
  const usd = paid.some((r) => !r.priced || r.usd === null || edited(r)) ? null : microsOf(paid) / 1e6;
  return costPerKept(usd, rowsIn("kept", sf, s, p).length);
}

/** "Cost per such change", in words. */
export function costPerKeptText(f: Facts, s: Scope, p: Period): string {
  if (rowsOf("settled", f, s, p).length < KEPT_MIN) return "Not enough yet";
  const per = costPerKeptUsd(f, s, p);
  return per === null ? "Not measured" : usdText(per);
}

/** One number with the rows it counts. n === rowsOf(...).length always; a count never reads 0 where nothing was recorded at all. */
export function figure(id: MeasureId, f: Facts, s: Scope, p: Period, address: Address): Figure {
  const m = MEASURES[id], sf = scoped(f, s);
  const forPeriod = (period: Period): readonly Row[] => id === "sessions" ? sessionRows(sf, period) : rowsIn(id, sf, s, period);
  const rows = forPeriod(p), n = rows.length;
  const base = { id, name: m.name, n, of: null as number | null, rows: address(id), change: null as string | null };
  const onLinks = id === "missed_dependencies" || id === "stale_links" || id === "regressions_prevented";
  if (onLinks && sf.journey === undefined) return { ...base, value: null, text: "Not available", note: "", unmeasured: m.unmeasured };
  if (!onLinks && f.pieces.length === 0 && f.deploys.length === 0 && id !== "person_acts" && id !== "opened_to_live" && !(id === "unattended" && f.delivered?.length)) return { ...base, value: null, text: "Nothing recorded yet", note: "", unmeasured: m.unmeasured };
  const other = (x: MeasureId): readonly Row[] => rowsIn(x, sf, s, p);
  let value: number | null = n, text = String(n), note = "", unmeasured: string | null = null;
  switch (id) {
    case "delivered": {
      const noPr = other("finished_no_pr").length, unread = other("pr_not_read").length;
      note = [noPr ? `${noPr} finished with no pull request` : "", unread ? `${unread} ${plural(unread, "pull request")} not read` : ""].filter(Boolean).join("; ");
      if (unread) unmeasured = m.unmeasured;
      break;
    }
    case "kept": {
      const settled = other("settled"), early = other("too_early").length;
      const count = (result: Result): number => settled.filter((r) => r.result === RESULT_SAY[result]).length;
      const edited = count("merged_edited"), back = count("taken_back"), closed = count("closed"), repaired = count("repaired"), unknown = count("merged_not_read"), unreviewed = other("merged_unreviewed").length;
      base.of = settled.length;
      value = settled.length === 0 ? null : n;
      text = keptText(n, settled.length);
      note = [edited ? `${edited} edited by a person first` : "", back ? `${back} taken back` : "", closed ? `${closed} closed without a merge` : "", unreviewed ? `${unreviewed} merged, not reviewed` : "", unknown ? `${unknown} merged, reviews not read` : "", repaired ? `${repaired} repaired later on the same lines` : "", early ? `${early} too early to say` : ""].filter(Boolean).join("; ");
      if (settled.length === 0 || unknown || early) unmeasured = m.unmeasured;
      break;
    }
    case "asked":
      // what a goal asks and an older paused try are rows that wait with no try: not pieces asked for
      if (sf.pieces.some((x) => whenAsked(x) === null && !(x.tries.length === 0 && x.waiting))) unmeasured = m.unmeasured;
      break;
    case "came_back": {
      // a merge not known to have come back, with its outcome or its later repair not read
      const counted = new Set(rows.map((r) => r.id)), merges = other("delivered"), prs = other("pr_not_read").length;
      const unread = merges.filter((r) => { const pr = pieceAt(sf, r.piece_id)?.pr; return !counted.has(r.id) && !!pr && (pr.fixed == null || (pr.stayed === null && pr.reverted === null)); }).length;
      note = [unread ? `${unread} ${plural(unread, "merge")} not read in full` : "", prs ? `${prs} ${plural(prs, "pull request")} not read` : ""].filter(Boolean).join("; ");
      if (unread || prs) unmeasured = m.unmeasured;
      if (n === 0 && (unread || prs)) { value = null; text = "Not measured"; }
      break;
    }
    case "merged_unreviewed":
      if (other("delivered").some((r) => sf.pieces.some((x) => x.id === r.id && x.pr?.grade === "not_read"))) unmeasured = m.unmeasured;
      break;
    case "standing_known": {
      const stood = other("standing").length, back = other("taken_back").length, early = other("too_early").length, delivered = other("delivered");
      const unread = Math.max(0, delivered.length - n - early); // old enough, and nobody has read yet whether it lasted
      value = stood;
      base.of = n;
      if (n > 0) text = `${stood} of ${n}`;
      else text = delivered.length === 0 ? "Nothing delivered" : unread > 0 ? "Not measured" : "Too early to say";
      if (n === 0) value = null;
      note = [n > 0 ? `merged ${STAY_DAYS} or more days ago` : unread > 0 || delivered.length === 0 ? "" : `nothing here is ${STAY_DAYS} days old yet`, unread ? `${unread} merged ${STAY_DAYS} or more days ago and not checked` : "", back ? `${back} taken back` : "", early ? `${early} too early to say` : ""].filter(Boolean).join("; ");
      if (n === 0 || early || unread) unmeasured = m.unmeasured;
      break;
    }
    case "waiting":
      note = !n ? "nothing waits" : rows[0]!.at === null ? "since when is not recorded" : `oldest ${durText(Date.parse(f.now) - Date.parse(rows[0]!.at))}`;
      break;
    case "not_delivered": {
      const top = tally(rows)[0];
      note = top ? `most often: ${top[0].toLowerCase()}` : "";
      break;
    }
    case "time_to_delivered": {
      const ms = rows.map((r) => r.ms!);
      value = median(ms);
      text = value === null ? "Nothing delivered" : durText(value);
      note = value === null ? "no time to show" : `middle case; slowest tenth over ${durText(slowestTenth(ms))}`;
      break;
    }
    case "first_useful": {
      const ms = rows.map((r) => r.ms!), left = firstUseful(sf, p).unread;
      value = median(ms);
      text = value === null ? "Not known" : durText(value);
      note = [n ? `middle of ${n} ${plural(n, "repository", "repositories")}` : left ? "" : "no repository had its first delivery here in this period", left ? `${left} left out: an earlier pull request was not read` : ""].filter(Boolean).join("; ");
      // "first" needs the whole history of each repository: removed runs or a narrower choice of work cannot show it
      const why = f.history_cut || f.removed_runs ? "older records were removed, so the first is not known" : s.team || s.model || s.person || s.goal ? "asked of a repository's whole history, not of this choice" : "";
      if (why) { value = null; text = "Not known"; note = why; }
      if (value === null || left) unmeasured = m.unmeasured;
      break;
    }
    case "approved_waiting": {
      const left = sf.pieces.filter((x) => x.pr?.state === null && !x.elsewhere && !x.distrusted && !x.pr_unapproved && approved(newestTry(x)?.label ?? "")).length;
      note = left ? `${left} approved ${plural(left, "pull request")} not read` : "";
      if (left) { unmeasured = m.unmeasured; if (!n) { value = null; text = "Not known"; } else text = `at least ${n}`; }
      break;
    }
    case "unattended": {
      if (sf.delivered === undefined) return { ...base, n: 0, value: null, text: "Not known", note: "no delivery record was read", unmeasured: m.unmeasured };
      const live = rowsIn("person_acts", sf, s, p).length;
      base.of = live;
      value = live < KEPT_MIN ? null : n;
      text = live === 0 ? "Not known" : live < KEPT_MIN ? `Not enough yet: ${n} of ${live} (${KEPT_MIN} are needed)` : `${n} of ${live} (${Math.round((n / live) * 100)}%)`;
      if (live < KEPT_MIN) unmeasured = m.unmeasured;
      break;
    }
    case "recovery_in_policy": {
      base.of = n;
      value = null;
      text = "Not known";
      note = n ? `${n} ${plural(n, "deploy")} failed or taken back; no recovery time is set` : "no deploy failed or was taken back";
      unmeasured = m.unmeasured;
      break;
    }
    case "person_acts": {
      value = n === 0 ? null : rows.reduce((t, r) => t + r.n!, 0) / n;
      text = value === null ? "not measured" : String(Math.round(value * 10) / 10);
      note = n === 0 ? "" : `over ${n} ${plural(n, "change")} that went live`;
      if (n === 0) unmeasured = m.unmeasured;
      break;
    }
    case "opened_to_live": {
      value = median(rows.map((r) => r.ms!));
      text = durText(value);
      note = value === null ? "" : "middle case";
      if (value === null) unmeasured = m.unmeasured;
      break;
    }
    case "spent": {
      const cut = rows.filter((r) => r.result.toUpperCase().startsWith("TAMPERED")).length;
      const unpriced = rows.filter(unpricedSession).length;
      value = moneyOf(rows);
      text = n === 0 ? "No sessions" : usdText(value);
      note = ["failed work included", unpriced ? `${unpriced} without a full price` : "", cut ? `the money of ${cut} edited ${plural(cut, "record")} left out` : ""].filter(Boolean).join("; ");
      if (unpriced || cut) unmeasured = m.unmeasured;
      break;
    }
    case "unpriced":
      if (n) unmeasured = m.unmeasured;
      break;
    case "deploys_held":
      unmeasured = m.unmeasured;
      if (n === 0 && !f.ship_records) { value = null; text = "Not measured"; }
      break;
    default:
      break;
  }
  if (CHANGED.has(id) && !m.now) {
    const b = before(p);
    base.change = changeText(n, forPeriod(b.prev).length, b.days);
  }
  return { ...base, value, text, note, unmeasured };
}

const periodTitle = (f: Facts, p: Period): string => {
  const { days } = before(p);
  if (Date.parse(p.to) >= Date.parse(f.now) - 60_000) return `the last ${dayLabel(days)}`;
  return `${p.from.slice(0, 10)} to ${new Date(Date.parse(p.to) - 1).toISOString().slice(0, 10)}`;
};

/** The one sentence at the top of the page, built only from the six figures. */
export function sentence(f: Facts, s: Scope, p: Period, figures: readonly Figure[] = []): string {
  if (f.pieces.length === 0 && f.deploys.length === 0) return "Nothing has been recorded yet, so there is nothing to count.";
  const read = (id: MeasureId) => figures.find((x) => x.id === id) ?? figure(id, f, s, p, () => "");
  const del = read("delivered"), wait = read("waiting"), nd = read("not_delivered");
  const title = periodTitle(f, p);
  if (del.n === 0 && nd.n === 0 && wait.n === 0) return `Nothing was delivered in ${title}, and nothing is waiting.`;
  return `Loki delivered ${del.n} ${plural(del.n, "piece")} of work in ${title}, ${del.change}. `
    + (wait.n ? `${wait.n} ${plural(wait.n, "waits", "wait")} on people${wait.note.startsWith("oldest ") ? `; the oldest has waited ${wait.note.slice(7)}` : ""}. ` : "Nothing waits on people. ")
    + (nd.n ? `${nd.n} ${plural(nd.n, "was", "were")} not delivered${nd.note ? `, ${nd.note}` : ""}.` : "");
}

export interface Week { from: string; to: string; delivered: number; not_delivered: number; settled: number; kept: number; /** null: sessions ran and none of them has a known price */ spent_usd: number | null; so_far: boolean }
/** The last `count` weeks (13 by default), each Monday to Monday in UTC, the one in progress last and marked. */
export function weeks(f: Facts, s: Scope, count = 13): Week[] {
  const sf = scoped(f, s), now = Date.parse(f.now), d = new Date(now);
  const thisMonday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY_MS;
  const span = 7 * DAY_MS, out: Week[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const from = thisMonday - i * span;
    out.push({ from: new Date(from).toISOString(), to: new Date(from + span).toISOString(),
      delivered: 0, not_delivered: 0, settled: 0, kept: 0, spent_usd: 0, so_far: from + span > now });
  }
  if (!out.length) return out;
  // The same dated rows as the drill-down, read once over the whole range. Keep the
  // cost rows together so a week with unpriced work stays distinct from an empty week.
  const period = { from: out[0]!.from, to: out[out.length - 1]!.to }, start = Date.parse(period.from);
  const week = (r: Row): number => Math.floor((Date.parse(r.at!) - start) / span);
  for (const id of ["delivered", "not_delivered", "settled", "kept"] as const) {
    for (const r of rowsIn(id, sf, s, period)) out[week(r)]![id]++;
  }
  const costs = out.map((): Row[] => []);
  for (const r of rowsIn("spent", sf, s, period)) costs[week(r)]!.push(r);
  costs.forEach((rows, i) => { if (rows.length) out[i]!.spent_usd = moneyOf(rows); });
  return out;
}

/** What the rows of a split mean, said under them. A piece two models worked on has sessions of both, and was delivered by both. */
export const splitNote = (by: string): string => (by !== "model" && by !== "person" ? "Each row counts the same way as the page."
  : `Work that waits, runs or was not delivered is counted once, under the ${by} of its newest try. Delivered work is counted under each ${by} that worked on it, so those rows can add up to more than the page.`);
export interface SplitRow { key: string; /** what people call it; the key when it has no other name */ name: string; delivered: Figure; kept: Figure; not_delivered: Figure; waiting: Figure; spent: Figure; per_delivered: string; time: string }
/** One row per repository, team, model, organisation or person; the most not delivered plus waiting first. People are listed by name, never ranked. */
export function split(f: Facts, s: Scope, p: Period, by: "repo" | "team" | "model" | "org" | "person", address: Address): SplitRow[] {
  const sf = scoped(f, s), keys = new Set<string>();
  for (const x of sf.pieces) {
    if (by === "repo") keys.add(x.repo ?? NONE);
    else if (by === "org") keys.add(x.org ?? NONE);
    else if (by === "team") (x.teams.length ? x.teams : [NONE]).forEach((t) => keys.add(t));
    else for (const t of x.tries) keys.add((by === "model" ? t.model : t.person) ?? NONE);
  }
  const out = [...keys].map((key) => {
    const sc: Scope = { ...s, [by]: key }, fig = (id: MeasureId): Figure => figure(id, f, sc, p, (i, more) => address(i, { ...more, [by]: key }));
    const time = fig("time_to_delivered");
    return { key, name: key === NONE ? NONE_NAME[by] : (by === "team" ? f.names?.teams[key] : by === "org" ? f.names?.orgs[key] : undefined) ?? key, delivered: fig("delivered"), kept: fig("kept"), not_delivered: fig("not_delivered"), waiting: fig("waiting"), spent: fig("spent"), per_delivered: costPerDelivered(f, sc, p), time: time.text };
  });
  const byKey = (a: SplitRow, b: SplitRow): number => a.key.localeCompare(b.key);
  return out.sort(by === "person" ? (a, b) => a.name.localeCompare(b.name) || byKey(a, b) : (a, b) => b.not_delivered.n + b.waiting.n - (a.not_delivered.n + a.waiting.n) || byKey(a, b));
}

/** The level table: what each model's settled changes did, on the rows split makes, for all changes and per kind of change. */
export interface LevelRow { model: string; kind: string; settled: number; kept: number; kept_text: string; cost_per_kept: string; cost_per_kept_usd: number | null; enough: boolean; /** settled changes whose build moved up from this model; absent: none */ moved_up?: number }
export const KIND_NOT_KNOWN = "kind not known";
/** A kind as a person reads it. */
export const kindName = (kind: string): string => kind.replace("user-interface", "user interface");
/** The kind of the change a run made, from the changed paths its verify stage stored; null when it stored none. */
export function kindOfRun(verifyData: readonly Record<string, unknown>[]): string | null {
  const stored = verifyData.findLast((d) => Array.isArray(d["changed_files"]))?.["changed_files"] as unknown[] | undefined;
  const paths = (stored ?? []).map(String).filter((f) => f && !f.startsWith(".loki/"));
  return paths.length ? categoryOf(paths) : null;
}

/** What a run's own events say about its routing: the kind predicted at the start (run.started) and the models its build moved up from. */
export function routingOfRun(events: readonly { type: string; data: Record<string, unknown> }[]): { predicted?: string; moved?: string[] } {
  const started = events.find((e) => e.type === "run.started")?.data["model_policy"] as { chosen?: { kind?: unknown } | null } | undefined;
  const predicted = started?.chosen?.kind;
  const moved = events.flatMap((e) => (e.type === "route.escalated" && typeof e.data["from"] === "string" && e.data["from"] ? [e.data["from"]] : []));
  return { ...(typeof predicted === "string" ? { predicted } : {}), ...(moved.length ? { moved } : {}) };
}
/** In how many runs with both a predicted and a made kind the two are the same. */
export function kindMatch(pieces: readonly Piece[]): KindMatch {
  const both = pieces.filter((x) => x.predicted && x.kind);
  return { matched: both.filter((x) => x.predicted === x.kind).length, of: both.length };
}

function levelRows(f: Facts, s: Scope, p: Period, address: Address, kind: string): LevelRow[] {
  return split(f, s, p, "model", address).map((r) => {
    const sc: Scope = { ...s, model: r.key }, rows = rowsOf("settled", f, sc, p), settled = rows.length, kept = rowsOf("kept", f, sc, p).length, enough = settled >= KEPT_MIN;
    const ids = new Set(rows.map((x) => x.piece_id)), from = resolveClaudeModel(r.name), movedUp = f.pieces.filter((x) => ids.has(x.id) && x.moved?.some((m) => resolveClaudeModel(m) === from)).length;
    return { model: r.name, kind, ...(movedUp ? { moved_up: movedUp } : {}), settled, kept, kept_text: enough ? keptText(kept, settled) : `not enough yet (${settled} of ${KEPT_MIN})`, cost_per_kept: costPerKeptText(f, sc, p), cost_per_kept_usd: enough ? costPerKeptUsd(f, sc, p) : null, enough };
  });
}

/** One "all changes" row per model. byKind adds, after those, a row per model and kind; without it the rows are what a run start chooses from. */
export function levels(f: Facts, s: Scope, p: Period, address: Address, byKind = false): LevelRow[] {
  const all = levelRows(f, s, p, address, ALL_CHANGES);
  if (!byKind) return all;
  const kinds = [...CATEGORIES, KIND_NOT_KNOWN].flatMap((k) => {
    const pieces = f.pieces.filter((x) => (x.kind ?? KIND_NOT_KNOWN) === k);
    return pieces.length ? levelRows({ ...f, pieces }, s, p, address, k) : [];
  });
  return [...all, ...kinds];
}
export interface LevelsAnswer { rows: (LevelRow & { would_choose: boolean; because: string | null })[]; note: string; say: string; /** absent until a run has a predicted kind */ kind_match?: string }
/** The one answer GET /v1/montrics/levels gives and `loki metrics --by model` prints. */
export function levelsAnswer(f: Facts, s: Scope, p: Period, address: Address, never: readonly string[]): LevelsAnswer {
  const every = levels(f, s, p, address, true), all = every.filter((r) => r.kind === ALL_CHANGES);
  // the same decider a run start asks (choose.ts); a run compares with its own usual model, and this table, which knows none, with the largest kept share; every model in the table has run, and the checker's are barred
  const named = all.filter((r) => r.model !== NONE_NAME.model);
  const pick = chooseBuilder({ on: true, pinned: null, usual: "", runnable: named.map((r) => r.model), never, repoRows: s.repo ? named : [], orgRows: s.repo ? [] : named });
  const rows = every.map((r) => { const chosen = r.kind === ALL_CHANGES && pick.chosen && pick.model === r.model; return { ...r, would_choose: chosen, because: chosen ? pick.because : null }; });
  const chosen = rows.filter((r) => r.would_choose);
  const say = chosen.length ? chosen.map((r) => `For ${r.kind} Loki would choose ${r.model}: ${r.because}.`).join(" ")
    : rows.length ? "Loki would not choose a model yet: no model it may choose has enough settled changes with a known cost." : "No work by any model in this period.";
  const m = kindMatch(scoped(f, s).pieces), how = kindAgrees(m) ? "A run's start chooses by the kind it predicts first, then across all kinds of change." : "A model is still chosen across all kinds of change.";
  return { rows, note: `${how} ${splitNote("model")}`, say, ...(m.of ? { kind_match: `predicted kind matched in ${m.matched} of ${m.of} runs` } : {}) };
}

const WHOSE_OF_LAYER: Readonly<Record<string, Whose>> = { task: "the task", environment: "the setup", tool: "the setup", model: "the change", harness: "Loki", routing: "Loki", unknown: "not known" };
const WHOSE: readonly Whose[] = ["the task", "the setup", "the change", "a person", "Loki", "not known"];
/** Why a piece was not delivered, and whose that is, from the run's outcome record and its label. "Not known" is always an answer. */
export function causeOf(outcome: Record<string, unknown> | null, label: string): { cause: string; whose: Whose } {
  const l = label.toUpperCase().replace(/ /g, "_");
  if (l === "CANCELLED" || l === "STOPPED") {
    const detail = outcome?.["stop_detail"] as Record<string, unknown> | undefined;
    if (detail?.trigger === "provider_limit") return { cause: "Provider usage limit reached", whose: "the setup" };
    if (detail?.signal === "SIGTERM" || detail?.signal === "SIGHUP")
      return { cause: `The runner received ${detail.signal}`, whose: "not known" };
    if (outcome?.["cause"] === "environment") return { cause: "The run was interrupted", whose: "the setup" };
    if (outcome?.["cause"] === null) return { cause: "The run was interrupted", whose: "not known" };
    return { cause: "A person stopped it", whose: "a person" };
  }
  const given = typeof outcome?.["cause"] === "string" ? (outcome["cause"] as string).replace(/\s+/g, " ").trim().slice(0, 160) : "";
  if (given) {
    const w = outcome?.["whose"], layer = outcome?.["layer"];
    const whose = typeof w === "string" && (WHOSE as readonly string[]).includes(w) ? (w as Whose) : typeof layer === "string" ? WHOSE_OF_LAYER[layer] ?? "not known" : "not known";
    return { cause: given.charAt(0).toUpperCase() + given.slice(1), whose };
  }
  if (l === "SPEC_CONFLICT" || l === "BLOCKED") return { cause: "The task was not clear enough", whose: "the task" };
  if (l === "NOT_PROVEN") return { cause: "The checks could not prove the change", whose: "the change" };
  if (l === "FAILED") return { cause: "Tests still failed", whose: "the change" };
  if (l === "TAMPERED") return { cause: "The record was edited", whose: "not known" };
  return { cause: "Not known", whose: "not known" };
}

const cell = (v: string | number | null): string => {
  const t = v === null ? "" : String(v);
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
/** The figures as CSV: measure,name,value,text,from,to,definition. more: columns a caller adds after them, the same on every line (the Hub's scope and read time). */
export function csvOf(figs: readonly Figure[], p: Period, more: readonly (readonly [string, string])[] = []): string {
  const head = ["measure,name,value,text,from,to,definition", ...more.map(([k]) => k)].join(",");
  return [head, ...figs.map((g) => [g.id, g.name, g.value, g.text, p.from, p.to, MEASURES[g.id].rule, ...more.map(([k, v]) => (k === "scope_stand" && g.id !== "asked" ? "" : v)) /* stand narrows Asked only */].map(cell).join(","))].join("\n") + "\n";
}
