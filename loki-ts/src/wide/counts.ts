// The numbers of a wide change, defined once: the page, the command and the card on Needs you all print from here. New file: measures/ counts pieces of
// work over a period; this counts the repositories of one change.
import { usdText } from "../measures/compute.ts";
import type { ItemTry, WideCounts, WideEvent, WideForecast, WideItem, WideRecord, WideSummary } from "./types.ts";
import { escapeRegex } from "../util/regex_escape.ts";

const GOOD = new Set(["VERIFIED", "ALREADY_SATISFIED", "ALREADY DONE"]);

/** The newest try that made the change. A pass that answers an owner is not one: it never decides whether the repository is good, and it never fails a wave. */
export function changeTry(item: WideItem): ItemTry | undefined {
  for (let i = item.tries.length - 1; i >= 0; i--) { const t = item.tries[i]; if (t && t.kind !== "answer") return t; }
  return undefined;
}

/** The label words that mean the repository is done: the one rule isGood uses. */
export const isGoodLabel = (label: string | null): boolean => label !== null && GOOD.has(label);

/** The one rule: the newest try's label is VERIFIED, ALREADY_SATISFIED or ALREADY DONE, exactly. Any other word is not good, a marked one
 *  ("VERIFIED (signature not checked)") included. */
export function isGood(item: WideItem): boolean {
  const t = changeTry(item);
  return t !== undefined && t.ended_at !== null && t.label !== null && GOOD.has(t.label);
}

/** A person let the newest try stand although it is not good. It is still counted as not good. */
export function isStood(item: WideItem): boolean {
  const t = changeTry(item);
  return t !== undefined && t.ended_at !== null && !!t.stood;
}

export function counts(rec: WideRecord): WideCounts {
  const c: WideCounts = {
    sources: rec.read.sources, read: rec.read.read, unread: rec.read.unread, in: 0, out: 0, unsure: 0, left_out: 0,
    waiting: 0, running: 0, good: 0, not_good: 0, pr_open: 0, pr_merged: 0, pr_closed: 0, spent_usd: 0, unpriced: 0,
  };
  let spent = 0;
  for (const item of rec.items) {
    if (item.place === "out") c.out++;
    else if (item.place === "unsure") c.unsure++;
    else if (item.place === "in") {
      if (item.state === "left_out") c.left_out++;
      else {
        c.in++;
        if (item.state === "waiting") c.waiting++;
        else if (item.state === "running") c.running++;
        else if (item.state === "ended") { if (isGood(item)) c.good++; else c.not_good++; }
      }
    }
    const newest = changeTry(item);
    if (newest?.pr_state === "open") c.pr_open++;
    else if (newest?.pr_state === "merged") c.pr_merged++;
    else if (newest?.pr_state === "closed") c.pr_closed++;
    for (const t of item.tries) {
      if (t.cost_usd !== null) spent += t.cost_usd;
      else if (t.ended_at !== null && t.run_id !== null) c.unpriced++;
    }
  }
  c.spent_usd = c.unpriced > 0 ? null : spent;
  return c;
}

const lower = (repos: readonly string[]): Set<string> => new Set(repos.map((r) => r.toLowerCase()));

/** Takes the names a reader may not see out of a sentence that was written for everybody: a link that holds one, then the bare name. */
function masker(hidden: readonly string[]): (s: string) => string {
  const names = [...new Set(hidden)].filter(Boolean).sort((a, b) => b.length - a.length).map(escapeRegex);
  if (names.length === 0) return (s) => s;
  const one = `(?<![\\w-])(?:${names.join("|")})(?![\\w-])`, word = new RegExp(one, "gi"), link = new RegExp(`https?://[^\\s,;)]*${one}[^\\s,;)]*`, "gi");
  return (s) => s.replace(link, "a link").replace(word, "another repository").replace(/another repository(?:, another repository)+/g, "other repositories");
}
const heldWhy = (wave: number, theirs: number, kind?: unknown): string => (theirs > 0 && kind === "owner_no"
  ? `An owner closed a pull request of this change. ${theirs} of yours ${theirs === 1 ? "has" : "have"} not started.`
  : theirs > 0
  ? `${wave === 0 ? "The first repositories" : `Wave ${wave}`}: ${theirs} of yours did not come out good.`
  : `${wave === 0 ? "The first repositories wait" : `Wave ${wave} waits`} for a decision that is not yours to make.`);

/** The record as a reader held to some repositories may see it (lower case names; null: no such limit): the other items are gone from items, needs, waves,
 *  held, only and read, so counts() of the answer covers only theirs, and their names are gone from every sentence. Never changes its argument. */
export function seenBy(rec: WideRecord, repos: readonly string[] | null): WideRecord {
  if (repos === null) return rec;
  const mine = lower(repos);
  const seen = (r: string): boolean => mine.has(r.toLowerCase());
  const hidden = hiddenNames(rec, repos), say = masker(hidden), sayOr = (s: string | null): string | null => (s === null ? null : say(s));
  // A word that was looked for later came out of some repository: it is shown to somebody who may read one that has it, and to nobody else.
  const signs = hidden.length === 0 ? rec.signs : rec.signs.filter((s) => (s.from !== "found" && s.from !== "pilot") || rec.items.some((i) => seen(i.repo) && i.hits.some((h) => h.sign === s.id)));
  const words = new Set(signs.map((s) => s.query));
  const from = rec.example ? rec.example.ref.split(rec.example.kind === "commit" ? "@" : rec.example.kind === "issue" ? "#" : ":")[0]! : "";
  const items = rec.items.filter((i) => seen(i.repo)).map((i) => ({
    ...i, out_before_review: undefined, needs: i.needs.filter(seen), reason: say(i.reason), pilot_why: sayOr(i.pilot_why), note: sayOr(i.note), blocked: i.blocked ? say(i.blocked) : null,
    tries: i.tries.map((t) => ({ ...t, note: sayOr(t.note), said: sayOr(t.said), why: t.why === undefined ? t.why : sayOr(t.why), owner_said: t.owner_said === undefined ? t.owner_said : sayOr(t.owner_said) })),
  }));
  const unread = items.filter((i) => i.place === "unread").length;
  const waves = rec.waves
    .map((w) => ({ ...w, repos: w.repos.filter(seen) }))
    .filter((w) => w.repos.length > 0);
  const held = rec.held === null ? null : { ...rec.held, repos: rec.held.repos.filter(seen), ...(rec.held.waits ? { waits: rec.held.waits.filter((w) => seen(w.repo)) } : {}) };
  const left = rec.left === undefined || rec.left === null ? rec.left : (() => {
    const repos = rec.left.repos.filter((r) => seen(r.repo));
    return { ...rec.left, repos, places: repos.reduce((n, r) => n + r.places, 0), ...(rec.left.unread ? { unread: rec.left.unread.filter(seen) } : {}) };
  })();
  return {
    ...rec,
    items,
    ...(rec.owner_no && hidden.length > 0 ? { owner_no: rec.owner_no.filter((o) => items.some((i) => i.owners.includes(o))) } : {}),
    signs,
    waves,
    left,
    // A forecast of the whole change says how big it is: a reader held to some of it is not given it.
    forecast: rec.forecast === undefined ? undefined : null,
    rounds: rec.rounds === undefined ? undefined : rec.rounds.map((r) => ({ ...r, signs_added: r.signs_added.filter((q) => words.has(q)), moved: r.moved.filter(seen) })),
    example: rec.example === undefined || rec.example === null || seen(from) ? rec.example : { ...rec.example, ref: "" },
    only: rec.only === null ? null : rec.only.filter(seen),
    read: { sources: items.length, read: items.length - unread, unread },
    held: held === null || hidden.length === 0 ? held : { ...held, why: heldWhy(held.wave, held.repos.length, held.kind), owner: undefined },
    way: rec.way === null || hidden.length === 0 ? rec.way : { ...rec.way, text: say(rec.way.text), not_shown: rec.way.not_shown.filter((l) => items.some((i) => masker([i.repo])(l) !== l)).map(say) },
  };
}
/** Every repository of a record that a reader held to `repos` may not be told of. */
export function hiddenNames(rec: Pick<WideRecord, "items" | "only">, repos: readonly string[] | null): string[] {
  if (repos === null) return [];
  const mine = lower(repos);
  return [...rec.items.flatMap((i) => [i.repo, ...i.needs]), ...(rec.only ?? [])].filter((r) => !mine.has(r.toLowerCase()));
}

/** Numbers over the whole change, which a reader held to some of it is not given. */
const WHOLE_COUNTS = ["sources", "read", "unread", "in", "good", "not_good", "can", "from_runs", "not_shown", "places", "runs", "left_places"];
/** The same for events: one about a repository they may not read is left out, a list of repositories keeps theirs, and `hidden` (hiddenNames) is taken out of
 *  every sentence. */
export function eventsSeenBy(events: readonly WideEvent[], repos: readonly string[] | null, hidden: readonly string[] = []): WideEvent[] {
  if (repos === null) return [...events];
  const mine = lower(repos), say = masker(hidden);
  const seen = (r: unknown): boolean => typeof r === "string" && mine.has(r.toLowerCase());
  const out: WideEvent[] = [];
  for (const e of events) {
    const d: Record<string, unknown> = { ...e.data };
    if (typeof d["repo"] === "string" && !seen(d["repo"])) continue;
    let hiddenOnly = false;
    for (const key of ["repos", "pilot", "stood", "left_out", "only", "moved"]) {
      const v = d[key];
      if (!Array.isArray(v)) continue;
      const kept = v.filter(seen);
      if (key === "repos" && v.length > 0 && kept.length === 0) hiddenOnly = true;
      d[key] = kept;
    }
    if (hiddenOnly) continue;
    for (const key of ["waves", "lines"]) {
      const v = d[key];
      if (!Array.isArray(v)) continue;
      d[key] = (v as { repo?: unknown; repos?: unknown }[])
        .map((w) => (Array.isArray(w.repos) ? { ...w, repos: w.repos.filter(seen) } : w))
        .filter((w) => (Array.isArray(w.repos) ? w.repos.length > 0 : seen(w.repo)));
    }
    for (const k of WHOLE_COUNTS) delete d[k];
    for (const [k, v] of Object.entries(d)) if (typeof v === "string" && k !== "repo") d[k] = say(v);
    if (e.kind === "wide.held" && hidden.length > 0) d["why"] = heldWhy(typeof d["wave"] === "number" ? d["wave"] : 0, Array.isArray(d["repos"]) ? d["repos"].length : 0, d["kind"]);
    out.push({ ...e, data: d });
  }
  return out;
}

export function summary(rec: WideRecord): WideSummary {
  const { items: _items, asker: _asker, ...rest } = rec;
  return { ...rest, counts: counts(rec) };
}

// ---------------------------------------------------------------- one line, and the numbers before Go

const usd = usdText;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** The items a change is carried out in: in, and not left out by a person. */
const liveItems = (rec: Pick<WideRecord, "items">): WideItem[] => rec.items.filter((i) => i.place === "in" && i.state !== "left_out");

/** The one line for the board, the command and the card on Needs you. The same words wherever it is printed. */
export function headline(rec: WideRecord): string {
  const live = liveItems(rec);
  const c = counts(rec);
  let merged = 0, open = 0, saidNo = 0, failed = 0, todo = 0, unread = 0, noPr = 0;
  const owners = new Map<string, number>();
  for (const i of live) {
    const t = changeTry(i);
    if (t?.pr_state === "merged") merged++;
    else if (t?.pr_state === "open") { open++; for (const o of i.owners.length > 0 ? i.owners : ["no owner"]) owners.set(o, (owners.get(o) ?? 0) + 1); }
    else if (t?.pr_state === "closed") saidNo++;
    else if (i.state === "ended") { if (!isGood(i)) failed++; else if (t?.pr_url) unread++; else noPr++; }
    else todo++;
  }
  const parts: string[] = [];
  if (merged > 0) parts.push(`${merged} merged`);
  if (open > 0) {
    const top = [...owners].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const shown = top.slice(0, 3).map(([o, n]) => `${o} ${n}`).join(", ");
    parts.push(`${open} open (${shown}${top.length > 3 ? `, and ${top.length - 3} more` : ""})`);
  }
  if (saidNo > 0) parts.push(`${saidNo} the owner said no`);
  if (failed > 0) parts.push(`${failed} did not make it`);
  if (unread > 0) parts.push(`${unread} with a pull request whose state is not read yet`);
  if (noPr > 0) parts.push(`${noPr} done with no pull request`);
  if (todo > 0) parts.push(`${todo} not finished yet`);
  const lead = live.length === 0 ? "Nothing is in scope yet." : `${live.length} in scope${parts.length > 0 ? `: ${parts.join(", ")}` : ""}.`;
  const tried = rec.items.some((i) => i.tries.length > 0);
  const spent = !tried ? "" : c.spent_usd === null ? " Not every run has a price yet." : ` Spent ${usd(c.spent_usd)}${merged > 0 ? `, ${usd(c.spent_usd / merged)} per merged` : ""}.`;
  const notRead = rec.left?.unread?.length ?? 0, couldNot = `${plural(notRead, "repository", "repositories")} could not be read`;
  const left = rec.left === undefined || rec.left === null ? "not searched again yet"
    : rec.left.places === 0 ? (notRead > 0 ? `What is left of the old way is not known: ${couldNot}` : "No place with the old way was found")
    : `The old way is in ${plural(rec.left.places, "place", "places")} in ${plural(rec.left.repos.filter((r) => r.places > 0).length, "repository", "repositories")}${notRead > 0 ? `; ${couldNot}` : ""}`;
  const tail = rec.left === undefined || rec.left === null ? ` The old way: ${left}.` : ` ${left}.`;
  return `${lead}${spent}${tail}`;
}

/** Cost and minutes of the runs the pilot ended: what the forecast rests on once there are any. */
export function pilotPast(rec: WideRecord): { usd: number; minutes: number }[] {
  const out: { usd: number; minutes: number }[] = [];
  for (const i of rec.items) {
    if (i.wave !== 0) continue;
    for (const t of i.tries) {
      if (t.kind === "answer" || t.ended_at === null || t.cost_usd === null) continue;
      const m = (Date.parse(t.ended_at) - Date.parse(t.started_at)) / 60000;
      out.push({ usd: t.cost_usd, minutes: Number.isFinite(m) && m > 0 ? m : 0 });
    }
  }
  return out;
}

const pct = (sorted: readonly number[], p: number): number => {
  const at = (sorted.length - 1) * p, lo = Math.floor(at), hi = Math.ceil(at);
  return (sorted[lo] ?? 0) + ((sorted[hi] ?? 0) - (sorted[lo] ?? 0)) * (at - lo);
};
const cents = (n: number): number => Math.round(n * 100) / 100;

/** What the runs still to come may cost and take: the 10th and the 90th of what runs that ended cost, times the runs left. These are the model's costs the
 *  runs recorded, never a price of Loki. from is told by the caller; left out, it is "the pilot" when the pilot's own runs are what past holds. */
export function forecast(rec: WideRecord, past: readonly { usd: number; minutes: number }[], from?: WideForecast["from"]): WideForecast {
  const runs = liveItems(rec).filter((i) => i.state === "none" || i.state === "waiting").length;
  if (past.length === 0) return { runs, usd_low: null, usd_high: null, minutes_low: null, minutes_high: null, from: "nothing yet", n: 0 };
  const pilot = pilotPast(rec);
  const source = from ?? (pilot.length === past.length ? "the pilot" : "this hub");
  const usds = past.map((p) => p.usd).sort((a, b) => a - b);
  const mins = past.map((p) => p.minutes).sort((a, b) => a - b);
  return {
    runs, from: source === "nothing yet" ? "this hub" : source, n: past.length,
    usd_low: cents(runs * pct(usds, 0.1)), usd_high: cents(runs * pct(usds, 0.9)),
    minutes_low: Math.round(runs * pct(mins, 0.1)), minutes_high: Math.round(runs * pct(mins, 0.9)),
  };
}

const spanOf = (minutes: number): string => (minutes < 90 ? `${Math.max(1, Math.round(minutes))} minutes` : `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0)} hours`);
/** The forecast in words, for the plan block and the command. */
export function forecastText(f: WideForecast, plan: { pilot: number; at_once: number }): string {
  const lead = `${plural(f.runs, "run", "runs")}, ${plan.at_once} at once.`;
  if (f.from === "nothing yet" || f.usd_low === null || f.usd_high === null || f.minutes_low === null || f.minutes_high === null) {
    return `${lead} No figure yet: no finished run is known here. The first runs will give one.`;
  }
  const money = f.usd_low === f.usd_high ? usd(f.usd_low) : `${usd(f.usd_low)} to ${usd(f.usd_high)}`;
  const time = f.minutes_low === f.minutes_high ? spanOf(f.minutes_low) : `${spanOf(f.minutes_low)} to ${spanOf(f.minutes_high)}`;
  const basis = f.from === "the pilot" ? `from the ${plural(f.n, "run", "runs")} of the pilot` : `from your last ${plural(f.n, "run", "runs")} here`;
  return `${lead} About ${money} and about ${time} of run time, ${basis}.`;
}

/** Owners with the repositories they would get a pull request in, and how many of those are open now. Two owners of one repository are both counted. */
type OwnerRow = { owner: string; repos: number; open: number; merged: number; said_no: number; not_started: number };
export function byOwner(rec: WideRecord): OwnerRow[] {
  const by = new Map<string, OwnerRow>();
  for (const i of liveItems(rec)) {
    const pr = changeTry(i)?.pr_state;
    for (const o of i.owners.length > 0 ? i.owners : ["no owner"]) {
      const row = by.get(o) ?? { owner: o, repos: 0, open: 0, merged: 0, said_no: 0, not_started: 0 };
      row.repos++;
      if (pr === "open") row.open++; else if (pr === "merged") row.merged++; else if (pr === "closed") row.said_no++;
      if ((i.state === "none" || i.state === "waiting") && !changeTry(i)) row.not_started++; // one waiting for another try has started
      by.set(o, row);
    }
  }
  return [...by.values()].sort((a, b) => b.repos - a.repos || a.owner.localeCompare(b.owner));
}

/** What a run that did not make it says about itself: its own reason, else the line kept when no run began, else its label. */
export function whyOf(item: WideItem): string {
  const t = changeTry(item);
  const why = (t?.why ?? t?.said ?? "").replace(/\s+/g, " ").trim();
  return why !== "" ? why : t?.label ? `It ended ${t.label} and gave no reason.` : "No reason was kept.";
}

/** The repositories that did not come out good, grouped by the reason their run gave: the same text first, then the same first 80 characters. A person is
 *  asked once for each group. Left out: good ones, ones a person let stand, ones left out, and ones whose owner closed the pull request (their own answer). */
export function reasonGroups(items: readonly WideItem[]): { why: string; repos: string[] }[] {
  const exact = new Map<string, string[]>();
  for (const i of items) {
    const t = changeTry(i);
    if (i.place !== "in" || i.state !== "ended" || t === undefined || t.ended_at === null || isGood(i) || isStood(i) || t.pr_state === "closed") continue;
    const w = whyOf(i);
    exact.set(w, [...(exact.get(w) ?? []), i.repo]);
  }
  const merged = new Map<string, { why: string; repos: string[]; top: number }>();
  for (const [why, repos] of exact) {
    const key = why.slice(0, 80);
    const g = merged.get(key);
    if (!g) merged.set(key, { why, repos: [...repos], top: repos.length });
    else { g.repos.push(...repos); if (repos.length > g.top) { g.why = why; g.top = repos.length; } }
  }
  return [...merged.values()]
    .map((g) => ({ why: g.why, repos: g.repos.sort((a, b) => a.localeCompare(b)) }))
    .sort((a, b) => b.repos.length - a.repos.length || a.why.localeCompare(b.why));
}
