// The repository page's open issues card: which rows can be picked, what the Start bar says, and the exact body POST /v1/repos/start-issues takes.
// New file: no lib file owns the multi-issue start; pages.ts holds page captions and data.ts the loaders. Pure, so the legs check it from fixed data.
import type { IssueAnswer, IssueRow, KeptWorktree, StartIssuesBody, WorkItem } from "../api";

/** The server's limits (server/spawn.ts MANY_MAX, PARALLEL_MAX, PARALLEL_DEFAULT and its BUDGET pattern). */
export const ISSUES_AT_ONCE = 20, PARALLEL_MAX = 4, PARALLEL_DEFAULT = 3;
const BUDGET = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/;

/** Why a row cannot be picked, in plain words, or null when it can. A live lease (a run working on it right now) wins over a covering pull request. */
export function issueBlock(i: Pick<IssueRow, "covered_by_pr" | "live" | "leased_by">): string | null {
  if (i.live || i.leased_by) return i.leased_by ? `Being worked on now by run ${i.leased_by.run_id}` : "Being worked on now";
  if (i.covered_by_pr) return "An open Loki pull request already covers it";
  return null;
}

/** The cap the person typed, as a number, or null when the server would refuse it (empty, not a USD amount, or zero). */
export function capOf(text: string): number | null {
  const t = text.trim().replace(/^\$/, "");
  return BUDGET.test(t) && Number(t) > 0 ? Number(t) : null;
}

export type Where = "managed" | "checkout";
export interface StartForm { selected: readonly number[]; cap: string; parallel: number; where: Where; checkout: string | null }
export interface StartBar { count: number; cap: number | null; total: number | null; canStart: boolean; why: string | null }

/** What the selection bar shows: the count, the total (cap times count) and, when Start is off, the one reason the server would refuse. */
export function startBar(f: StartForm, prsChecked = true): StartBar {
  const count = f.selected.length, cap = capOf(f.cap);
  const total = cap !== null && count > 0 ? Math.round(cap * count * 100) / 100 : null;
  const why = count === 0 ? "Select at least one issue."
    : count > ISSUES_AT_ONCE ? `Select ${ISSUES_AT_ONCE} issues or fewer; this is the most Loki starts at once.`
    : f.cap.trim() === "" ? "Set a cost cap per run in USD."
    : cap === null ? "The cost cap must be a USD amount above 0, such as 5 or 5.50."
    : !Number.isInteger(f.parallel) || f.parallel < 1 || f.parallel > PARALLEL_MAX ? `Run 1 to ${PARALLEL_MAX} at once.`
    : f.where === "checkout" && !f.checkout ? "Choose the folder to run in."
    : !prsChecked ? "Loki could not read the open pull requests, so a start could repeat work already in review. Refresh to try again."
    : null;
  return { count, cap, total, canStart: why === null, why };
}

/** The exact body of POST /v1/repos/start-issues: checkout only with where checkout (the server refuses it with managed). Null when Start is off. */
export function startBody(repo: string, f: StartForm, prsChecked = true): StartIssuesBody | null {
  const b = startBar(f, prsChecked);
  if (!b.canStart || b.cap === null) return null;
  const base = { repo, numbers: [...f.selected], where: f.where, per_run_usd: b.cap, parallel: f.parallel };
  return f.where === "checkout" ? { ...base, checkout: f.checkout! } : base;
}

/** Select all: every row that can be picked, in list order. */
export const selectable = (issues: readonly IssueRow[]): number[] => issues.filter((i) => issueBlock(i) === null).map((i) => i.number);
/** The selection kept after a refresh: only numbers still listed and still free. */
export const keepSelected = (selected: readonly number[], issues: readonly IssueRow[]): number[] => {
  const free = new Set(selectable(issues));
  return selected.filter((n) => free.has(n));
};

/** One result line per issue after Start. */
export function answerText(a: IssueAnswer): string {
  if (a.status === "started") return "Started";
  const why = a.reason ?? (a.code === "covered_by_pr" ? "an open Loki pull request already covers it" : a.code === "leased" ? "another run holds it" : a.code === "in_flight" ? "it is already starting from this Hub" : "no reason given");
  return `${a.status === "skipped" ? "Skipped" : "Refused"}: ${why}`;
}

/** Folders that ran Loki on this repository, from the work list's attempts (newest first, one per source id). The server takes only a folder it
 *  registered as a person's checkout of this repository; any other id is refused with a reason, which the page shows. */
export function checkoutChoices(work: readonly WorkItem[] | null): { id: string; last: string | null }[] {
  const seen = new Map<string, string | null>();
  for (const w of work ?? []) for (const r of w.runs) {
    if (!/^[0-9a-f]{16}$/.test(r.source_id)) continue;
    const prev = seen.get(r.source_id);
    if (prev === undefined || (r.started_at && (!prev || r.started_at > prev))) seen.set(r.source_id, r.started_at);
  }
  return [...seen].map(([id, last]) => ({ id, last })).sort((a, b) => (b.last ?? "").localeCompare(a.last ?? ""));
}

/** Plain words for why a worktree was kept (repo_record.ts kept_reason values). */
export function keptText(k: Pick<KeptWorktree, "kept_reason">): string {
  switch (k.kept_reason) {
    case "no_pr": return "no pull request was opened";
    case "not_pushed": return "its branch was not pushed";
    case "push_differs": return "the pushed branch differs from the folder";
    case "dirty": return "it has changes that were not committed";
    case "not_managed": return "Loki did not create this folder";
    case "fetch_failed": return "Loki could not check the pushed branch";
    default: return k.kept_reason ? k.kept_reason.replace(/_/g, " ") : "no reason recorded";
  }
}
