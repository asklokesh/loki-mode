// The wide change routes as the page reads them (server routes/wide.ts). New file: api.ts holds the routes of runs and goals and is edited elsewhere now.
// Reads go through hubGet, posts through sendJson, so the token header and the error sentences are the ones every other page has. The words are pure.
import { sendJson, type Need } from "../api";
import type { AfterEnd, ItemPlace, Sign, UndoLine, WideCounts, WideEvent, WideExample, WideForecast, WideItem, WidePlan, WideRecord, WideSummary } from "../../../../../loki-ts/src/wide/types";
import { amountText, moneyText } from "./model";
import { hubGet } from "./pages";

export type { AfterEnd, Sign, UndoLine, WideCounts, WideEvent, WideExample, WideForecast, WideItem, WidePlan };
/** merged, said_no and not_started are absent from an older Hub: shown as unknown there, never as zero. */
export type OwnerRow = { owner: string; repos: number; open: number; merged?: number; said_no?: number; not_started?: number };
/** headline and by_owner come from the server (counts.headline, counts.byOwner); an older Hub sends neither. */
export type WideView = WideSummary & { headline?: string; by_owner?: OwnerRow[]; blockers?: { repo: string; needs: string[] }[]; needs: Need[]; can: { act: boolean; whole: boolean; start: boolean; why_not: string | null } };
export interface ItemQuery { place?: string; state?: string; wave?: number; owner?: string; repo?: string; sampled?: 1; cursor?: string; limit?: number }

const enc = encodeURIComponent;
const qs = (q: Readonly<Record<string, string | number | undefined | null>>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
};

export const createWide = (b: { text: string; only?: string[]; signs?: Sign[]; plan?: Partial<WidePlan>; example?: { kind: WideExample["kind"]; ref: string }; request_id?: string }, signal?: AbortSignal): Promise<{ id: string }> =>
  sendJson("POST", "/v1/wide", b, signal);
/** repo: only those that have this repository in scope. */
export const listWide = (state: "open" | "all", repo?: string): Promise<{ read_at: string; wide: WideView[] }> => hubGet(`/v1/wide${qs({ state, repo })}`);
export const getWide = (id: string): Promise<WideView> => hubGet(`/v1/wide/${enc(id)}`);
export const getWideItems = (id: string, q: ItemQuery): Promise<{ items: WideItem[]; next: string | null }> => hubGet(`/v1/wide/${enc(id)}/items${qs({ ...q })}`);
export const getWideEvents = (id: string, after: number): Promise<{ events: WideEvent[] }> => hubGet(`/v1/wide/${enc(id)}/events${qs({ after })}`);
export const changeScope = (id: string, b: { set?: { repo: string; to: "in" | "out"; reason: string }[]; pilot?: string[]; plan?: Partial<WidePlan>; go?: true }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/scope`, b);
export const changeWay = (id: string, b: { text?: string; approve?: true }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/way`, b);
/** items: a decision per repository; all (with note): the same decision for every one that has none. */
export const letGo = (id: string, b: { items?: { repo: string; do: AfterEnd; note?: string }[]; all?: AfterEnd; note?: string; others?: boolean; use_version?: string }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/go`, b);
/** One real diff of a pilot run: the run's own, cut at a size when it is long (cut says so). */
export const getWideDiff = (id: string, repo: string): Promise<{ repo: string; run_id: string; diff: string; cut: boolean }> => hubGet(`/v1/wide/${enc(id)}/diff${qs({ repo })}`);
/** The asker marks the verified draft pull requests ready for review; not: the ones that could not be, each with a reason. */
export const markReady = (id: string, repos?: string[]): Promise<{ marked: string[]; not: { repo: string; why: string }[] }> => sendJson("POST", `/v1/wide/${enc(id)}/ready`, repos ? { repos } : {});
/** Search again for what is left of the old way; read only. */
export const lookAgain = (id: string): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/look`, {});
export const stopWide = (id: string, reason: string): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/stop`, { reason });
export const undoWide = (id: string, b: { apply?: true; repos?: string[] }): Promise<{ plan: UndoLine[] }> => sendJson("POST", `/v1/wide/${enc(id)}/undo`, b);

const s = (n: number): string => (n === 1 ? "" : "s");

/** "41 of 43 repositories read. 3 need this change, 1 I am not sure about, 37 do not." Pure. */
export function scopeSentence(c: WideCounts): string {
  if (c.sources === 0) return "No repository was read.";
  const parts = [
    `${c.in} ${c.in === 1 ? "needs" : "need"} this change`,
    ...(c.unsure ? [`${c.unsure} I am not sure about`] : []),
    `${c.out} ${c.out === 1 ? "does" : "do"} not`,
  ];
  const unread = c.unread ? ` ${c.unread} could not be read.` : "";
  const left = c.left_out ? ` ${c.left_out} more ${c.left_out === 1 ? "was" : "were"} left out by a person.` : "";
  return `${c.read} of ${c.sources} repositories read. ${parts.join(", ")}.${left}${unread}`;
}

/** "4 in scope: 3 done, 1 needs you." Pure. Done means the run's own label is VERIFIED or already done; the pull request words follow. */
export function boardSentence(c: WideCounts, over = false): string {
  const n = c.in;
  if (n === 0) return "Nothing in scope yet.";
  const notStarted = Math.max(0, n - c.good - c.not_good - c.running - c.waiting);
  const parts = [
    c.good ? `${c.good} done` : "",
    c.running ? `${c.running} running` : "",
    c.waiting ? `${c.waiting} waiting` : "",
    c.not_good ? (over ? `${c.not_good} not good` : `${c.not_good} ${c.not_good === 1 ? "needs" : "need"} you`) : "",
    notStarted ? `${notStarted} not started` : "",
  ].filter(Boolean);
  const pr = [c.pr_open ? `${c.pr_open} open` : "", c.pr_merged ? `${c.pr_merged} merged` : "", c.pr_closed ? `${c.pr_closed} closed` : ""].filter(Boolean);
  return `${n} in scope: ${parts.join(", ")}.${pr.length ? ` Pull requests: ${pr.join(", ")}.` : ""}`;
}

/** The progress line's three parts as percentages of the items in scope: done, needs a person, running. Pure. */
export function progressParts(c: WideCounts): { done: number; need: number; run: number } {
  const n = c.in;
  if (n === 0) return { done: 0, need: 0, run: 0 };
  const pct = (v: number): number => Math.min(100, Math.round((v / n) * 1000) / 10);
  return { done: pct(c.good), need: pct(c.not_good), run: pct(c.running) };
}

export const PLACE_WORD: Record<ItemPlace, string> = { in: "Needs the change", unsure: "Not sure", out: "Does not need it", unread: "Not read" };
export const PLACE_ORDER: ItemPlace[] = ["in", "unsure", "out", "unread"];

/** A person's name or Loki, from a Who. */
export const whoName = (w: { kind: string; id: string } | null | undefined): string => (!w ? "" : w.kind === "loki" ? "Loki" : /^(user|service):/.test(w.id) ? w.id.replace(/^[a-z]+:|@[^@]*$/g, "") : w.id.replace(/^[a-z]+:/i, ""));
/** The same name from a recorded actor label such as user:tomas@main. */
export const byName = (label: string): string => whoName({ kind: "person", id: label });

/** What a stage means to the person looking at it, in one sentence. Pure. */
export function stageSentence(v: Pick<WideSummary, "stage" | "held" | "stopped" | "waves" | "counts">): string {
  switch (v.stage) {
    case "scoping": return "Loki is reading every connected repository.";
    case "scope_waiting": return "Waiting for you. Look at the list, then start with the pilot.";
    case "pilot": return `Trying it on the first ${v.waves[0]?.repos.length ?? 0} ${(v.waves[0]?.repos.length ?? 0) === 1 ? "repository" : "repositories"}.`;
    case "way_waiting": return "The pilot is done. Waiting for you to approve the way.";
    case "rolling": {
      const cur = v.waves.find((w) => w.n > 0 && w.started_at && !w.ended_at);
      return cur ? `Wave ${cur.n} of ${v.waves.filter((w) => w.n > 0).length} is running.` : "Carrying it through the other repositories.";
    }
    case "held": return v.held?.why ? `Held: ${v.held.why}` : "Held: waiting for you.";
    case "done": return `Finished. Every repository in scope has had its turn.${v.counts.not_good ? ` ${v.counts.not_good} did not come out good and ${v.counts.not_good === 1 ? "was" : "were"} let stand.` : ""}`;
    case "stopped": return v.stopped ? `Stopped by ${whoName(v.stopped.by)}. It can go on.` : "Stopped. It can go on.";
  }
}
/** The stage as one or two words for a table. */
export const STAGE_WORD: Record<WideRecord["stage"], string> = { scoping: "Reading", scope_waiting: "Needs you", pilot: "Pilot", way_waiting: "Needs you", rolling: "Rolling", held: "Needs you", done: "Done", stopped: "Stopped" };
/** A change that is over: no timer is needed to follow it. */
export const isOver = (stage: WideRecord["stage"]): boolean => stage === "done" || stage === "stopped";

const EVENT_WORDS: Record<WideEvent["kind"], string> = {
  "wide.created": "Asked for the change",
  "wide.scope.read": "Read the repositories",
  "wide.scope.proposed": "Proposed what the change applies to",
  "wide.scope.changed": "Changed what the change applies to",
  "wide.scope.approved": "Approved the scope and started the pilot",
  "wide.wave.started": "Started a wave",
  "wide.item.started": "Started a repository",
  "wide.item.ended": "A repository ended",
  "wide.wave.ended": "A wave ended",
  "wide.way.written": "Wrote the way",
  "wide.way.edited": "Edited the way",
  "wide.way.approved": "Approved the way",
  "wide.held": "Held for a decision",
  "wide.let_go": "Let it go on",
  "wide.item.again": "Sent a repository again",
  "wide.item.left_out": "Left a repository out",
  "wide.stopped": "Stopped",
  "wide.resumed": "Let a stopped change go on",
  "wide.done": "Finished",
  "wide.undo.planned": "Looked at what taking it back would do",
  "wide.undo.applied": "Took it back",
  "wide.scope.widened": "Searched again with other words", "wide.owner.told": "Told the owners", "wide.ready": "Marked ready for review", "wide.left.read": "Searched for what is left", "wide.answer.started": "Started an answer to the owners",
};
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One decision as a sentence: what was done, to which repository, and the reason when one was given. Pure. */
export function eventSentence(e: Pick<WideEvent, "kind" | "data">): string {
  const d = e.data ?? {};
  const str = (k: string): string => (typeof d[k] === "string" ? (d[k] as string) : "");
  const repo = str("repo"), why = [str("label"), str("reason") || str("why") || str("note") || str("said")].filter(Boolean).join("; ").replace(/[.\s]+$/, "");
  const list = (k: string): string => (Array.isArray(d[k]) ? (d[k] as unknown[]).filter((x) => typeof x === "string").join(", ") : "");
  if (e.kind === "wide.scope.changed" && repo) return `${repo} ${str("to") === "in" ? "needs the change" : "is left out"}${why ? ` (${why})` : ""}.`;
  if (e.kind === "wide.scope.proposed") return list("pilot") ? `The pilot is ${list("pilot")}, then ${plural(Array.isArray(d.waves) ? d.waves.length : 0, "wave", "waves")}.` : "Nothing is in scope yet.";
  if (e.kind === "wide.let_go" && (list("stood") || list("left_out"))) return `Let it go on${list("stood") ? `; let stand: ${list("stood")}` : ""}${list("left_out") ? `; left out: ${list("left_out")}` : ""}.`;
  return `${EVENT_WORDS[e.kind] ?? e.kind}${repo ? `: ${repo}` : ""}${why ? ` (${why})` : ""}.`;
}

/** The newest try that made the change, or null: a pass that answers an owner never stands for it (counts.ts changeTry). */
export const lastTry = (i: Pick<WideItem, "tries">): WideItem["tries"][number] | null => [...i.tries].reverse().find((t) => t.kind !== "answer") ?? null;

/** What an item is doing, in words. Pure. */
export function stateWord(i: Pick<WideItem, "place" | "state" | "wave" | "tries">): string {
  if (i.state === "left_out") return "Left out";
  if (i.place !== "in") return "";
  const w = i.wave === 0 ? "Pilot" : i.wave ? `Wave ${i.wave}` : "";
  const st = i.state === "running" ? "Running" : i.state === "waiting" ? "Waiting" : i.state === "ended" ? "Ended" : "Not started";
  return w ? `${w}, ${st.toLowerCase()}` : st;
}

/** The pull request as "#123" and its state, or null when there is none. The link is drawn only for an http address. Pure. */
export function prOf(t: { pr_url: string | null; pr_state: string | null } | null): { url: string | null; text: string; state: string } | null {
  if (!t?.pr_url) return null;
  const n = /\/pull\/(\d+)/.exec(t.pr_url)?.[1];
  return { url: /^https?:\/\//i.test(t.pr_url) ? t.pr_url : null, text: n ? `#${n}` : "pull request", state: t.pr_state ?? "" };
}

/** An amount a person set (where the work stops), not a measured cost. */
const amount = (n: number): string => amountText(n);
const span = (lo: number, hi: number): string => {
  const f = (m: number): string => (m >= 90 ? `${Math.round(m / 6) / 10} hours` : `${Math.max(1, Math.round(m))} minutes`);
  return Math.round(lo) === Math.round(hi) ? `about ${f(lo)}` : `${f(lo)} to ${f(hi)}`;
};
/** The numbers before Go as table rows: [what, value]. Every figure is the record's own; with no forecast the row says so. Pure. */
export function beforeGo(v: Pick<WideSummary, "plan" | "counts" | "forecast" | "waves"> & { by_owner?: WideView["by_owner"] }): [string, string][] {
  const c = v.counts, f: WideForecast | null | undefined = v.forecast, pilot = v.waves[0]?.repos.length ?? 0;
  const rows: [string, string][] = [["Runs", `${plural(f?.runs ?? c.in, "run", "runs")}, ${v.plan.at_once} at once.${pilot ? ` ${pilot === 1 ? "The first one is a draft" : `The first ${pilot} are drafts`} and nobody is told until you approve the way.` : ""}`]];
  if (!f || f.from === "nothing yet" || f.usd_low === null || f.usd_high === null) rows.push(["Cost and time", "No figure yet: this Hub has no finished run. The first runs will give one."]);
  else {
    const src = f.from === "the pilot" ? "the pilot" : `your last ${plural(f.n, "run", "runs")} on this Hub`;
    rows.push(["Cost", `About ${moneyText(f.usd_low)} to ${moneyText(f.usd_high)}, from ${src}.`]);
    if (f.minutes_low !== null && f.minutes_high !== null) rows.push(["Time", `${span(f.minutes_low, f.minutes_high).replace(/^a/, "A")} of run time in all.`]);
  }
  if (v.by_owner?.length) rows.push(["Pull requests per owner", v.by_owner.map((o) => `${o.owner} ${o.repos}${o.open ? ` (${o.open} open now)` : ""}`).join(", ")]);
  if (v.plan.stop_at_usd) rows.push(["Stops at", amount(v.plan.stop_at_usd)]);
  if (v.plan.per_owner_open) rows.push(["At most open per owner", String(v.plan.per_owner_open)]);
  return rows;
}

/** Not-good items filed by the run's own reason, the largest group first; a group of one is not a group. Pure. */
export function whyGroups(items: readonly WideItem[]): { why: string; repos: string[] }[] {
  const m = new Map<string, string[]>();
  for (const i of items) { const t = lastTry(i), w = (t?.why ?? t?.said ?? "").trim(); if (w) m.set(w, [...(m.get(w) ?? []), i.repo]); }
  return [...m].map(([why, repos]) => ({ why, repos })).filter((g) => g.repos.length > 1).sort((a, b) => b.repos.length - a.repos.length);
}

/** Days a pull request has been open, from the try that opened it; null when not known. Pure. */
export function daysOpen(t: { pr_opened_at?: string | null } | null, now = Date.now()): number | null {
  const at = t?.pr_opened_at ? Date.parse(t.pr_opened_at) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86400000)) : null;
}

/** What is left of the old way, in one sentence. Pure. */
export function leftSentence(l: WideRecord["left"] | undefined): string {
  if (!l) return "Not searched again yet.";
  const n = l.unread?.length ?? 0, couldNot = `${plural(n, "repository", "repositories")} could not be read`;
  if (l.places === 0) return n > 0 ? `What is left of the old way is not known: ${couldNot}.` : "The old way is in 0 places: none was found in any repository that was read.";
  return `The old way is in ${plural(l.places, "place", "places")} in ${plural(l.repos.length, "repository", "repositories")}${n > 0 ? `; ${couldNot}` : ""}.`;
}
export const LEFT_WORD: Record<NonNullable<WideRecord["left"]>["repos"][number]["what"], string> = { open: "A pull request is open", merged: "Merged, but still in the copy on this machine", no_pr: "No pull request", left_out: "Left out by a person", said_no: "The owner said no", new: "New since the scope", out: "Was never in scope" };
