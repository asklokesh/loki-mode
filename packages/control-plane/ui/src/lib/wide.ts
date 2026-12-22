// The wide change routes as the page reads them (server routes/wide.ts). New file: api.ts holds the routes of runs and goals and is edited elsewhere now.
// Reads go through hubGet, posts through sendJson, so the token header and the error sentences are the ones every other page has. The words are pure.
import { sendJson, type Need } from "../api";
import type { AfterEnd, ItemPlace, Sign, UndoLine, WideCounts, WideEvent, WideItem, WidePlan, WideRecord, WideSummary } from "../../../../../loki-ts/src/wide/types";
import { hubGet } from "./pages";

export type { AfterEnd, Sign, UndoLine, WideCounts, WideEvent, WideItem, WidePlan };
export type WideView = WideSummary & { needs: Need[]; can: { act: boolean; whole: boolean; start: boolean; why_not: string | null } };
export interface ItemQuery { place?: string; state?: string; wave?: number; owner?: string; repo?: string; cursor?: string; limit?: number }

const enc = encodeURIComponent;
const qs = (q: Readonly<Record<string, string | number | undefined | null>>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
};

export const createWide = (b: { text: string; only?: string[]; signs?: Sign[]; plan?: Partial<WidePlan> }): Promise<{ id: string }> => sendJson("POST", "/v1/wide", b);
/** repo: only those that have this repository in scope. */
export const listWide = (state: "open" | "all", repo?: string): Promise<{ read_at: string; wide: WideView[] }> => hubGet(`/v1/wide${qs({ state, repo })}`);
export const getWide = (id: string): Promise<WideView> => hubGet(`/v1/wide/${enc(id)}`);
export const getWideItems = (id: string, q: ItemQuery): Promise<{ items: WideItem[]; next: string | null }> => hubGet(`/v1/wide/${enc(id)}/items${qs({ ...q })}`);
export const getWideEvents = (id: string, after: number): Promise<{ events: WideEvent[] }> => hubGet(`/v1/wide/${enc(id)}/events${qs({ after })}`);
export const changeScope = (id: string, b: { set?: { repo: string; to: "in" | "out"; reason: string }[]; pilot?: string[]; plan?: Partial<WidePlan>; go?: true }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/scope`, b);
export const changeWay = (id: string, b: { text?: string; approve?: true }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/way`, b);
/** items: a decision per repository; all (with note): the same decision for every one that has none. */
export const letGo = (id: string, b: { items?: { repo: string; do: AfterEnd; note?: string }[]; all?: AfterEnd; note?: string }): Promise<WideView> => sendJson("POST", `/v1/wide/${enc(id)}/go`, b);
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
export const whoName = (w: { kind: string; id: string } | null | undefined): string => (!w ? "" : w.kind === "loki" ? "Loki" : w.id.replace(/^[a-z]+:/i, ""));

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
    case "stopped": return v.stopped ? `Stopped by ${whoName(v.stopped.by)}${v.stopped.reason ? `: ${v.stopped.reason}` : "."}` : "Stopped.";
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
  "wide.done": "Finished",
  "wide.undo.planned": "Looked at what taking it back would do",
  "wide.undo.applied": "Took it back",
  "wide.scope.widened": "searched again with other words", "wide.owner.told": "told the owners", "wide.ready": "marked ready for review", "wide.left.read": "searched for what is left", "wide.answer.started": "started an answer to the owners",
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

/** The newest try of an item, or null. */
export const lastTry = (i: Pick<WideItem, "tries">): WideItem["tries"][number] | null => i.tries[i.tries.length - 1] ?? null;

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
