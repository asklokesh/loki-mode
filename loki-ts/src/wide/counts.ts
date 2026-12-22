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

/** The record as a reader held to some repositories may see it (lower case names; null: no such limit): the other items are gone from items, needs, waves,
 *  held, only and read, so counts() of the answer covers only theirs. Never changes its argument. */
export function seenBy(rec: WideRecord, repos: readonly string[] | null): WideRecord {
  if (repos === null) return rec;
  const mine = lower(repos);
  const seen = (r: string): boolean => mine.has(r.toLowerCase());
  const items = rec.items.filter((i) => seen(i.repo)).map((i) => ({ ...i, needs: i.needs.filter(seen) }));
  const unread = items.filter((i) => i.place === "unread").length;
  const waves = rec.waves
    .map((w) => ({ ...w, repos: w.repos.filter(seen) }))
    .filter((w) => w.repos.length > 0);
  return {
    ...rec,
    items,
    waves,
    only: rec.only === null ? null : rec.only.filter(seen),
    read: { sources: items.length, read: items.length - unread, unread },
    held: rec.held === null ? null : { ...rec.held, repos: rec.held.repos.filter(seen) },
  };
}

const READ_COUNTS = ["sources", "read", "unread"];
/** The same for events: one about a repository they may not read is left out, and a list of repositories keeps theirs. */
export function eventsSeenBy(events: readonly WideEvent[], repos: readonly string[] | null): WideEvent[] {
  if (repos === null) return [...events];
  const mine = lower(repos);
  const seen = (r: unknown): boolean => typeof r === "string" && mine.has(r.toLowerCase());
  const out: WideEvent[] = [];
  for (const e of events) {
    const d: Record<string, unknown> = { ...e.data };
    if (typeof d["repo"] === "string" && !seen(d["repo"])) continue;
    let hiddenOnly = false;
    for (const key of ["repos", "pilot", "stood", "left_out"]) {
      const v = d[key];
      if (!Array.isArray(v)) continue;
      const kept = v.filter(seen);
      if (key === "repos" && v.length > 0 && kept.length === 0) hiddenOnly = true;
      d[key] = kept;
    }
    if (hiddenOnly) continue;
    if (Array.isArray(d["waves"])) {
      d["waves"] = (d["waves"] as { n: number; repos?: unknown }[])
        .map((w) => ({ ...w, repos: Array.isArray(w.repos) ? w.repos.filter(seen) : [] }))
        .filter((w) => w.repos.length > 0);
    }
    if (e.kind === "wide.scope.read") for (const k of READ_COUNTS) delete d[k];
    out.push({ ...e, data: d });
  }
  return out;
}

export function summary(rec: WideRecord): WideSummary {
  const { items: _items, asker: _asker, ...rest } = rec;
  return { ...rest, counts: counts(rec) };
}
