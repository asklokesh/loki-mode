// The repository page's open issues card: which rows can be picked, what the Start bar says, and the exact body POST /v1/repos/start-issues takes.
// New file: no lib file owns the multi-issue start; pages.ts holds page captions and data.ts the loaders. Pure, so the legs check it from fixed data.
import type { IssueAnswer, IssueRow, StartIssuesBody } from "../api";

/** The server's limits (server/spawn.ts MANY_MAX, PARALLEL_MAX, PARALLEL_DEFAULT and its BUDGET pattern). */
export const ISSUES_AT_ONCE = 20, PARALLEL_MAX = 4, PARALLEL_DEFAULT = 3;
const BUDGET = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/;

/** Why a row cannot be picked, in plain words, or null when it can. A run working on it (a live lease) wins over one this Hub is starting, which
 *  wins over a covering pull request. */
export function issueBlock(i: Pick<IssueRow, "covered_by_pr" | "live" | "leased_by"> & { starting?: boolean }): string | null {
  if (i.live || i.leased_by) return "Another run is working on it now";
  if (i.starting) return "Starting now from this Hub";
  if (i.covered_by_pr) return "An open Loki pull request already covers it";
  return null;
}

/** An amount as a person types it ("$5", "5 dollars", "1,000"), as the server takes it; anything else stays as it is, for the server to refuse by name. */
export const dollarText = (t: string): string => t.trim().replace(/^\$\s*/, "").replace(/\s*(?:usd|dollars?)$/i, "").replace(/^(\d{1,3}(?:,\d{3})+)(?=\.|$)/, (n) => n.replace(/,/g, ""));
/** The cap the person typed, as a number, or null when it is empty (no cap) or the server would refuse it (not a USD amount, or zero). */
export function capOf(text: string): number | null {
  const t = dollarText(text);
  return BUDGET.test(t) && Number(t) > 0 ? Number(t) : null;
}

export type Where = "managed" | "checkout";
export interface StartForm { selected: readonly number[]; cap: string; parallel: number; where: Where; checkout: string | null }
export interface StartBar { count: number; cap: number | null; capInvalid: boolean; total: number | null; parallel: number; canStart: boolean; why: string | null }

/** How many run at once for this selection: what the person picked, never more than the count (1 for one issue, where the server ignores it). */
export const parallelFor = (f: Pick<StartForm, "parallel" | "selected">): number => Math.max(1, Math.min(f.parallel, f.selected.length || 1, PARALLEL_MAX));

/** What the selection bar shows: the count, the total (cap times count) and, when Start is off, the one reason. blocked is a reason that comes
 *  from the list itself (it failed to load, or this machine cannot start runs of the repository) and turns Start off whatever is selected. */
export function startBar(f: StartForm, prsChecked = true, blocked: string | null = null): StartBar {
  const count = f.selected.length, cap = capOf(f.cap);
  const total = cap !== null && count > 0 ? Math.round(cap * 100) * count / 100 : null;
  const why = blocked ? blocked
    : count === 0 ? "Select at least one issue."
    : count > ISSUES_AT_ONCE ? `Select ${ISSUES_AT_ONCE} issues or fewer; this is the most Loki starts at once.`
    : f.cap.trim() !== "" && cap === null ? "The cost cap must be a USD amount above 0, such as 5 or 5.50."
    : !Number.isInteger(f.parallel) || f.parallel < 1 || f.parallel > PARALLEL_MAX ? `Run 1 to ${PARALLEL_MAX} at once.`
    : f.where === "checkout" && !f.checkout ? "Choose the folder to run in."
    : !prsChecked ? "Loki could not read the open pull requests, so a start could repeat work already in review. Refresh to try again."
    : null;
  return { count, cap, capInvalid: f.cap.trim() !== "" && cap === null, total, parallel: parallelFor(f), canStart: why === null, why };
}

/** The cost line under the bar. One run: its own cap. Several: the engine holds them to one shared total (cap times count) today, so the line says
 *  exactly that and never promises a cap on each run. */
export function costLine(b: Pick<StartBar, "count" | "cap" | "total"> & { capInvalid?: boolean }, usd: (n: number) => string): string {
  if (b.capInvalid) return `${b.count} ${b.count === 1 ? "run" : "runs"} selected; the cost cap is not a USD amount, so nothing starts until it is fixed or left empty.`;
  if (b.cap === null || b.total === null) return `${b.count} ${b.count === 1 ? "run" : "runs"}, no cost cap: each run continues until it is done.`;
  if (b.count === 1) return `1 run, stopped when it reaches ${usd(b.cap)}.`;
  return `${b.count} runs share one cost cap of ${usd(b.total)} (${usd(b.cap)} times ${b.count}). Loki stops them when together they reach it, so one run may use more than ${usd(b.cap)}.`;
}

/** The cap a start was sent with, in words for the answer line, worded like costLine: "no cost cap", one run's own cap, or the shared total. */
export const capWords = (cap: number | undefined, count: number, usd: (n: number) => string): string =>
  cap === undefined ? "no cost cap" : count === 1 ? `cost cap ${usd(cap)}` : `one shared cost cap of ${usd(Math.round(cap * 100) * count / 100)}`;

/** The exact body of POST /v1/repos/start-issues: checkout only with where checkout (the server refuses it with managed). Null when Start is off. */
export function startBody(repo: string, f: StartForm, prsChecked = true, blocked: string | null = null): StartIssuesBody | null {
  const b = startBar(f, prsChecked, blocked);
  if (!b.canStart) return null;
  // no cap typed: per_run_usd is left out, so the server passes no --max-cost and each run continues until it is done
  const base = { repo, numbers: [...f.selected], where: f.where, ...(b.cap === null ? {} : { per_run_usd: b.cap }), parallel: b.parallel };
  return f.where === "checkout" ? { ...base, checkout: f.checkout! } : base;
}

/** Select all: every row that can be picked, in list order, at most ISSUES_AT_ONCE (the most one start takes). */
export const selectable = (issues: readonly IssueRow[]): number[] => issues.filter((i) => issueBlock(i) === null).map((i) => i.number);
export const selectFirst = (issues: readonly IssueRow[]): number[] => selectable(issues).slice(0, ISSUES_AT_ONCE);
/** The selection kept after a refresh: only numbers still listed and still free. */
export const keepSelected = (selected: readonly number[], issues: readonly IssueRow[]): number[] => {
  const free = new Set(selectable(issues));
  return selected.filter((n) => free.has(n));
};

/** One result line per issue after Start. A run id and a lease time are not shown: neither helps the person decide anything here. */
export function answerText(a: IssueAnswer): string {
  if (a.status === "started") return "Started";
  if (a.status === "queued") return a.code === "deduped" ? "Queued already: a runner will pick this up" : "Queued: a runner will pick this up";
  const why = a.code === "leased" ? "another run is working on this issue now"
    : a.code === "covered_by_pr" ? "an open Loki pull request already covers it"
    : a.code === "in_flight" ? "it is already starting from this Hub"
    : a.reason ?? "no reason given";
  return `${a.status === "skipped" ? "Skipped" : "Refused"}: ${why}`;
}

/** The sentence above the per-issue results. */
export function outcomeText(ok: boolean, issues: readonly IssueAnswer[], error?: string, capLine?: string): string {
  const n = issues.filter((a) => a.status === "started").length, q = issues.filter((a) => a.status === "queued").length;
  // the work queue took them (routes/queue.ts hubStartIssues answers status "queued"): a runner starts them, not this machine
  if (ok && q > 0 && n === 0) return `Queued ${q} ${q === 1 ? "issue" : "issues"}${capLine ? `, ${capLine}` : ""}. A runner will pick ${q === 1 ? "it" : "them"} up, and ${q === 1 ? "it shows" : "they show"} under All work as ${q === 1 ? "it begins" : "they begin"}.`;
  if (ok) return `Started ${n} ${n === 1 ? "run" : "runs"}${q > 0 ? ` and queued ${q} for a runner` : ""}${capLine ? `, ${capLine}` : ""}. They show under All work as they begin.`;
  if (issues.length > 0 && issues.every((a) => a.status === "skipped" && a.code === "covered_by_pr")) return "Nothing new to start: open Loki pull requests already cover these issues.";
  return `Nothing was started${error && error !== "nothing was started" ? `: ${error}` : "."}`;
}
