// The repository page's open issues card: which rows can be picked, what the Start bar says, and the exact body POST /v1/repos/start-issues takes.
// New file: no lib file owns the multi-issue start; pages.ts holds page captions and data.ts the loaders. Pure, so the legs check it from fixed data.
import type { IssueAnswer, IssueRow, StartIssuesBody } from "../api";
import type { RepoChoice } from "./data";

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

/** The numbers of the rows that can be picked, in list order. */
export const selectable = (issues: readonly IssueRow[]): number[] => issues.filter((i) => issueBlock(i) === null).map((i) => i.number);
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

// ---- The start box: one text box for an idea, an issue, a repository or a goal. What was typed is read here, and the line under the box says what was read. ----
const ISSUE_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\/?$/;
const REPO_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;
const OWNER_NAME_ISSUE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
const NAME_ISSUE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})#([1-9][0-9]{0,8})$/;
const ISSUE_ONLY = /^#([1-9][0-9]{0,8})$/;
const PULL_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#]\S*)?$/;
const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

/** What is sent for what was typed: an issue's address as owner/repo#N, else the words. A list that begins with "- " begins with "* ", the same list, because the
 *  command line reads a first dash as an option. */
export const normalizeTarget = (s: string): string => {
  const m = ISSUE_URL.exec(s.trim());
  return m ? `${m[1]}#${m[2]}` : s.trim().replace(/^-(?=\s)/, "*");
};

export interface StartReading {
  kind: "issue" | "repository" | "idea" | "pull";
  /** an issue's own repository is read from the text (a link or owner/name#N); false for a bare #N, which means the chosen repository, or none */
  own: boolean;
  repo: string | null;      // owner/name read from a link or owner/name#N, or the bare name of name#N
  known: boolean;           // a repository on this machine that this text names
  choice: RepoChoice | null; // that repository, as the start list holds it
  target: string;           // what to send
}

/** The repository of the list that a written name means: by its GitHub name (the label, when the list knows it), or by its folder name. */
function choiceNamed(choices: readonly RepoChoice[], written: string): RepoChoice | null {
  const w = written.toLowerCase(), bare = w.split("/").pop()!;
  return choices.find((c) => c.label.toLowerCase() === w) ?? (w.includes("/") ? choices.find((c) => c.label === c.value && c.value.toLowerCase() === bare) : choices.find((c) => c.value.toLowerCase() === bare || c.label.toLowerCase().endsWith(`/${bare}`))) ?? null;
}

/** Reads the start box: an issue link or owner/name#N picks its own repository (never the first of the list), a repository link or owner/name is only
 *  a repository, anything else is an idea (or a goal) in words. */
export function readStartText(text: string, choices: readonly RepoChoice[], chosen: RepoChoice | null = null): StartReading {
  const t = text.trim();
  if (PULL_URL.test(t)) return { kind: "pull", own: true, repo: null, known: false, choice: null, target: "" };
  const only = ISSUE_ONLY.exec(t);
  if (only) { // "#46" alone is issue 46 of the chosen repository, never a new app named 46
    const name = chosen ? (chosen.label.includes("/") ? chosen.label : chosen.value) : null;
    return { kind: "issue", own: false, repo: name, known: chosen !== null, choice: chosen, target: name ? `${name}#${only[1]}` : t };
  }
  const link = ISSUE_URL.exec(t), full = OWNER_NAME_ISSUE.exec(t), bare = NAME_ISSUE.exec(t);
  if (link || full) {
    const m = (link ?? full)!, repo = m[1]!, choice = choiceNamed(choices, repo);
    return { kind: "issue", own: true, repo, known: choice !== null, choice, target: `${repo}#${m[2]}` };
  }
  if (bare) {
    const choice = choiceNamed(choices, bare[1]!), name = choice && choice.label.includes("/") ? choice.label : bare[1]!;
    return { kind: "issue", own: true, repo: name, known: choice !== null, choice, target: `${name}#${bare[2]}` };
  }
  const r = REPO_URL.exec(t) ?? (OWNER_NAME.test(t) ? [t, t] : null);
  if (r && !/\s/.test(t)) { const choice = choiceNamed(choices, r[1]!); return { kind: "repository", own: true, repo: r[1]!, known: choice !== null, choice, target: "" }; }
  return { kind: "idea", own: true, repo: null, known: false, choice: null, target: normalizeTarget(t) };
}

/** A folder name made from the first words of an idea: lowercase letters, digits and hyphens, at most 40, never empty. */
export function appNameFrom(words: string): string {
  const slug = words.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 4).join("-").slice(0, 40).replace(/-+$/, "");
  return slug || "new-app";
}

/** The one line under the start box: what Loki read. chosen: the repository the person picked (its label), or null; app: the new folder's name. */
export function startLine(r: StartReading, o: { chosen: string | null; app: string }): string {
  if (r.kind === "pull") return "This is a pull request. Paste its issue, or say in words what should change.";
  if (r.kind === "issue" && r.repo === null) return `Which repository is issue ${r.target.replace("#", "")} in? Choose one under More options, or write owner/name${r.target}.`;
  if (r.kind === "issue") return `An issue of ${r.choice?.label ?? r.repo}`;
  if (r.kind === "repository") return `A repository: ${r.choice?.label ?? r.repo}. Now say what to do in it, or paste one of its issues.`;
  return o.chosen ? `An idea for ${o.chosen}` : `A new app, in a new folder named ${o.app}`;
}

/** A server refusal as one sentence with its next step: a known refusal is reworded, any other gets a plain way on. */
export function plainRefusal(msg: string): string {
  const m = msg.trim().replace(/\s+/g, " ");
  if (/repo is not a known project/i.test(m)) return "This repository is not on this machine yet. Add it, then press Start again.";
  if (/loopback JSON requests only|origin not allowed|loopback only/i.test(m)) return "Start only works from the Hub on the machine that runs Loki. Open the Hub there, then press Start again.";
  if (/already starting or running/i.test(m)) return "Loki is already working on this. Follow it under Work, or start again when it ends.";
  if (/no contract preview with this id|contract preview expired|previewed (run can|options) no longer/i.test(m)) return "That preview can no longer be started. Your words are still here: press See what it promises and costs first again.";
  if (m === "") return "The start did not go through. Press Start to try again.";
  const one = /[.!?]$/.test(m) ? m : `${m}.`;
  return /(again|instead|first|then|pick|change|choose|install|check|run |open|ask|wait|sign in)/i.test(one) ? one : `${one} Change it above and press Start again.`;
}
