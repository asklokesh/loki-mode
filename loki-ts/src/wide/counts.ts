// The numbers of a wide change, defined once: the page, the command and the card on Needs you all print from here. New file: measures/ counts pieces of
// work over a period; this counts the repositories of one change.
import type { WideCounts, WideEvent, WideItem, WideRecord, WideSummary } from "./types.ts";

const GOOD = new Set(["VERIFIED", "ALREADY_SATISFIED", "ALREADY DONE"]);

/** The one rule: the newest try's label is VERIFIED, ALREADY_SATISFIED or ALREADY DONE, exactly. Any other word is not good, a marked one
 *  ("VERIFIED (signature not checked)") included. */
export function isGood(item: WideItem): boolean {
  const t = item.tries[item.tries.length - 1];
  return t !== undefined && t.ended_at !== null && t.label !== null && GOOD.has(t.label);
}

/** A person let the newest try stand although it is not good. It is still counted as not good. */
export function isStood(item: WideItem): boolean {
  const t = item.tries[item.tries.length - 1];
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
    const newest = item.tries[item.tries.length - 1];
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
  const names = [...new Set(hidden)].filter(Boolean).sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (names.length === 0) return (s) => s;
  const one = `(?<![\\w-])(?:${names.join("|")})(?![\\w-])`, word = new RegExp(one, "gi"), link = new RegExp(`https?://[^\\s,;)]*${one}[^\\s,;)]*`, "gi");
  return (s) => s.replace(link, "a link").replace(word, "another repository").replace(/another repository(?:, another repository)+/g, "other repositories");
}
const heldWhy = (wave: number, theirs: number): string => (theirs > 0
  ? `${wave === 0 ? "The first repositories" : `Wave ${wave}`}: ${theirs} of yours did not come out good.`
  : `${wave === 0 ? "The first repositories wait" : `Wave ${wave} waits`} for a decision that is not yours to make.`);

/** The record as a reader held to some repositories may see it (lower case names; null: no such limit): the other items are gone from items, needs, waves,
 *  held, only and read, so counts() of the answer covers only theirs, and their names are gone from every sentence. Never changes its argument. */
export function seenBy(rec: WideRecord, repos: readonly string[] | null): WideRecord {
  if (repos === null) return rec;
  const mine = lower(repos);
  const seen = (r: string): boolean => mine.has(r.toLowerCase());
  const hidden = hiddenNames(rec, repos), say = masker(hidden), sayOr = (s: string | null): string | null => (s === null ? null : say(s));
  const items = rec.items.filter((i) => seen(i.repo)).map((i) => ({
    ...i, needs: i.needs.filter(seen), reason: say(i.reason), pilot_why: sayOr(i.pilot_why), note: sayOr(i.note),
    tries: i.tries.map((t) => ({ ...t, note: sayOr(t.note), said: sayOr(t.said) })),
  }));
  const unread = items.filter((i) => i.place === "unread").length;
  const waves = rec.waves
    .map((w) => ({ ...w, repos: w.repos.filter(seen) }))
    .filter((w) => w.repos.length > 0);
  const held = rec.held === null ? null : { ...rec.held, repos: rec.held.repos.filter(seen) };
  return {
    ...rec,
    items,
    waves,
    only: rec.only === null ? null : rec.only.filter(seen),
    read: { sources: items.length, read: items.length - unread, unread },
    held: held === null || hidden.length === 0 ? held : { ...held, why: heldWhy(held.wave, held.repos.length) },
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
const WHOLE_COUNTS = ["sources", "read", "unread", "in", "good", "not_good", "can", "from_runs", "not_shown"];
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
    for (const key of ["repos", "pilot", "stood", "left_out", "only"]) {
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
    if (e.kind === "wide.held" && hidden.length > 0) d["why"] = heldWhy(typeof d["wave"] === "number" ? d["wave"] : 0, Array.isArray(d["repos"]) ? d["repos"].length : 0);
    out.push({ ...e, data: d });
  }
  return out;
}

export function summary(rec: WideRecord): WideSummary {
  const { items: _items, asker: _asker, ...rest } = rec;
  return { ...rest, counts: counts(rec) };
}
