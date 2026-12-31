// The work record (release 12.0.0): one record per change, keyed by its issue or by its goal's text, and the one decision every start, continue and
// answer takes over it (nextStep). New file: repo_record.ts keeps the runs, outcomes and leases of a repository; no module owned a change across runs.
// It holds pointers and outcomes only. Everything in it is rebuilt from the run folders, runs.jsonl and outcomes.jsonl (workOf), so losing it loses nothing.
//   ~/.loki/repos/<repo>/work/<id>.json   (0600, written under a gate). The claim is never in the file: it is read live from the lease.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalIssueRef, changeIdFor, fold, questionOf, readEvents } from "../engine10/events.ts";
import { FIX_RUN_HEAD } from "../engine10/sizing.ts"; import { ISSUE_CONTEXT_HEAD } from "../engine10/fetch_issue.ts";
import { readReceiptJson, readRunResult, RESULT_FILE, runEndedOf, runResultOf, type LeftItem, type RunEnded } from "../engine10/hold_labels.ts";
import { receiptDollars } from "./child_ledger.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { readShip, standings, type Standing } from "../ship/ledger.ts";
import { PUBLISHED_FILE, readPublished } from "./run_outputs.ts";
import { blindDirOf, ensureSub, listRuns, readLease, readOutcomes, withGate, writeAtomic, type RunOutcome } from "./repo_record.ts";

/** id is the change id the run's log already carries (events.ts changeIdFor for an issue, program-<hash> for a goal), so the Hub's rows join on it. */
export interface WorkRef { id: string; kind: "issue" | "goal"; key: string /* "owner/repo#12", "jira:ABC-1", or the sha256 of the goal's text */ }
/** The ref of an issue, or of a goal's text; null when the issue names no repository anyone else can share. */
export function workRefOf(o: { issueRef?: string | null; originRepo?: string | null; goal?: string | null }): WorkRef | null {
  if (o.issueRef) { const key = canonicalIssueRef(o.issueRef, o.originRepo ?? null); return key ? { id: changeIdFor({ issueRef: key, runId: "" }), kind: "issue", key } : null; }
  const goal = (o.goal ?? "").trim(); if (!goal) return null;
  const key = createHash("sha256").update(goal).digest("hex"); // plan/record.ts programKey
  return { id: `program-${key.slice(0, 16)}`, kind: "goal", key };
}

/** The ref a run's own log names; null for a run from before logs had a change id. */
export function workRefOfRun(ev: readonly EventEnvelope[]): WorkRef | null {
  const d = ev.find((e) => e.type === "run.started")?.data, id = str(d?.["change_id"]), issue = str(d?.["issue_ref"]);
  return id ? { id, kind: issue ? "issue" : "goal", key: (issue && canonicalIssueRef(issue)) ?? id } : null;
}

export interface WorkAttempt {
  run_id: string; started_at: string; ended_at: string | null; ended: RunEnded; verdict: string | null;
  folder: string | null; // where its events and receipt can be read: the record's copy, else the run folder in its checkout
  checkout: string | null; // the folder it ran in, where its branch and its uncommitted work are
  branch: string | null; settled: string[]; // the stages with a stage.completed, in order: none of them is paid for twice
  usd: number | null; // null: not measured
  there?: { base: string | null; target: string | null; tested: boolean }; // only when it ended because the work was there: the commit it read, the branch that commit was the tip of, and whether a test ran on it
}
/** state null: nobody has read it from the forge yet, so it is treated as open (a second pull request is never opened on a guess). */
export interface WorkPr { url: string; state: "open" | "draft" | "merged" | "closed" | null; head: string | null; run_id: string | null; merged_at: string | null; read_at: string | null }
export interface WorkClaim { run_id: string; host_id: string; where: string; heartbeat_at: string; live: boolean /* judged when it was read, never stored */; batch?: true }
export interface WorkRecord extends WorkRef {
  v: 1; title: string; attempts: WorkAttempt[]; // oldest first
  branch: string | null; pr: WorkPr | null;
  items: (LeftItem & { run_id: string })[]; // what is still open, from the newest attempt that finished; lane 5 adds review comments and red CI
  question: { run_id: string; text: string } | null; // a run that waits for an answer
  asked_sha256: string | null; // the text the newest attempt was given, so an edited issue is seen
  cost: { usd: number; unmeasured: number /* attempts whose cost is not known */ };
  outcome: RunOutcome | null; // what became of the pull request
  claim: WorkClaim | null; updated_at: string;
  /** #966: a long goal's ledger, as its driver last wrote it (plan/ledger.ts goalLedger, built from the goal record): each line shown, open or dropped with
   *  agreement, the orders, what was asked of a person, days and dollars. It is not in the run folders, so a rebuild keeps the stored one. */
  ledger?: import("../plan/ledger.ts").GoalLedger;
  environments?: (Standing & { of_this_work: boolean })[]; // what is in preview, staging and production of each target now, read live from the ship record and never stored
  tests?: TestHistory[]; // #938: how steady each blind test was; absent when label version 2 never measured this work
}
export const emptyWork = (ref: WorkRef): WorkRecord => ({ v: 1, ...ref, title: "", attempts: [], branch: null, pr: null, items: [], question: null, asked_sha256: null, cost: { usd: 0, unmeasured: 0 }, outcome: null, claim: null, updated_at: "" });

// ---------- label version 2: how steady each test was (#938) ----------
/** What engine10/label_v2.ts writes for a run: <repo_record.ts blindDirOf>/<run id>/statement.json, beside the tests. */
export const BLIND_REPORT = "statement.json";
/** One blind test over the measurements of this work: the line it checks, the writer, and each measurement's runs before and after the change. */
export interface TestHistory {
  test: string;
  line: string;
  runs: { run_id: string; at: string; before: string; after: string; flaky: boolean }[];
  flaky: number; // how many of the measurements it was flaky in
}
/** Read from the statements of the work's runs, so it is built again with the record. */
export function testHistoryOf(blindDir: string, runIds: readonly string[]): TestHistory[] {
  const out = new Map<string, TestHistory>();
  for (const run_id of runIds) {
    const s = readReceiptJson(join(blindDir, run_id, BLIND_REPORT));
    const lines = new Map((Array.isArray(s?.["lines"]) ? (s["lines"] as { n?: unknown; line?: unknown }[]) : []).map((l) => [Number(l.n), String(l.line ?? "")]));
    for (const t of Array.isArray(s?.["tests"]) ? (s["tests"] as { writer?: unknown; line?: unknown; test?: unknown; before?: unknown; after?: unknown; flaky?: unknown }[]) : []) {
      const line = lines.get(Number(t.line)) ?? "";
      const key = `${String(t.writer)}\n${line}`;
      const h = out.get(key) ?? { test: "", line, runs: [], flaky: 0 };
      const words = (x: unknown): string => (Array.isArray(x) ? x.map(String).join(", ") : "");
      h.test = `writer ${String(t.writer)}, ${String(t.test ?? "")}`;
      h.runs.push({ run_id, at: String(s?.["at"] ?? ""), before: words(t.before), after: words(t.after), flaky: t.flaky === true });
      h.flaky = h.runs.filter((r) => r.flaky).length;
      out.set(key, h);
    }
  }
  return [...out.values()];
}

// ---------- the decision ----------
export interface WorkRequest {
  run_id?: string | null; // the caller's own run: its claim never refuses it
  fresh?: boolean; // --fresh
  no_pr?: boolean; // --no-pr: no pull request is continued or closed
  answer?: boolean; // the caller brings the answer the work waits for
  asked_sha256?: string | null; // the text asked now
  there_moved?: boolean | null; // has the target moved since the newest attempt found the work there (base_guard.ts baseMoved)? Only a plain false keeps that answer
}
/** say: the one plain sentence the start prints and work.step records. */
export type NextStep = { say: string } & (
  | { kind: "refuse"; holder: WorkClaim }
  | { kind: "wait"; run_id: string; items: WorkRecord["items"] } // a person has to answer first
  | { kind: "continue_attempt"; run_id: string; settled: string[] }
  | { kind: "continue_pr"; pr: WorkPr; items: WorkRecord["items"] }
  | { kind: "already_done"; pr: WorkPr | null; run_id: string; items?: WorkRecord["items"] /* what a merged one left that needs no change in the code */ }
  | { kind: "start"; closes: WorkPr | null; items: WorkRecord["items"] }); // closes: the open pull request a start over replaces; items: what a merged one left open
const stages = (n: number): string => `${n} settled step${n === 1 ? "" : "s"}`, things = (n: number): string => `${n} open item${n === 1 ? "" : "s"}`;
/** The stopped attempt to go on with: the newest one with a settled stage since the last that finished. One that never started is passed over. */
function unfinishedAttempt(r: WorkRecord): WorkAttempt | null {
  for (const a of [...r.attempts].reverse()) { if (a.ended === "finished") return null; if (a.ended !== "not_started" && a.settled.length) return a; }
  return null;
}
/** Whether the work moved on without an attempt that stopped or was never published: its pull request was merged since, or a later run (or one nobody can
 *  name) is on the open one. Run ids sort by their start time. */
export const movedOn = (a: WorkAttempt, pr: WorkPr | null): boolean => !!pr && pr.state !== "closed" && (pr.state === "merged" ? !!pr.merged_at && Date.parse(pr.merged_at) > Date.parse(a.started_at) : !pr.run_id || pr.run_id > a.run_id);
/** What this work has cost so far, for the start line; null before the first run. */
export function spentSay(w: WorkRecord): string | null {
  const n = w.attempts.length, un = w.cost.unmeasured; if (!n) return null;
  const known = w.cost.usd;
  const usd = un === 0 ? `$${known.toFixed(2)}` : known === 0 ? "cost not measured" :
    `at least $${known.toLocaleString("en-US", { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 8, roundingMode: "floor" })} (${un} ${un === 1 ? "run" : "runs"} without a full price)`;
  return `This ${w.kind === "issue" ? "issue" : "goal"} so far: ${n} run${n === 1 ? "" : "s"}, ${usd}`;
}
/** The open items a run of Loki can work on: not what only a person can settle, and not what could not be read yet. */
export const workItems = (items: WorkRecord["items"]): WorkRecord["items"] => items.filter((i) => i.cause !== "person" && i.kind !== "unread");
/** The open items that need a change in the code. The others are a check this machine or Loki could not run: the same code, checked again, settles them. */
export const codeItems = (items: WorkRecord["items"]): WorkRecord["items"] => workItems(items).filter((i) => i.cause !== "environment" && i.cause !== "loki" && i.kind !== "check not run");
/** A check that did not run: nothing to build, so it is named beside the work and never handed to a run as its task. */
export const isUnrun = (i: Pick<LeftItem, "kind">): boolean => i.kind === "check not run";
/** What a merged pull request left, in one sentence each: the checks that could not run by name, then what waits for a person. */
function leftBeside(items: WorkRecord["items"]): string {
  const un = items.filter(isUnrun).map((i) => i.what.replace(/^a check did not run: /, "")), other = items.filter((i) => !isUnrun(i)).map((i) => i.what.replace(/\.$/, "")), some = (xs: string[]): string => `${xs.slice(0, 3).join("; ")}${xs.length > 3 ? ` and ${xs.length - 3} more` : ""}`;
  return `${un.length ? `. Nothing is left to build; ${un.length === 1 ? "one check" : `${un.length} checks`} could not run: ${some(un)}` : ""}${other.length ? `. Still for a person to decide: ${some(other)}` : ""}`;
}
/** What to do next on this change. Pure: the same record and request always give the same step. */
export function nextStep(r: WorkRecord, q: WorkRequest = {}): NextStep {
  if (r.claim?.live && r.claim.run_id !== q.run_id) return { kind: "refuse", holder: r.claim, say: `Run ${r.claim.run_id} is working on this now (${r.claim.where}, last seen ${r.claim.heartbeat_at}), so nothing was started${r.claim.batch ? ". It is free when that issue's run ends" : ""}` };
  const open = r.pr && r.pr.state !== "merged" && r.pr.state !== "closed" && !q.no_pr ? r.pr : null, merged = r.pr?.state === "merged" ? r.pr : null;
  const edited = editedSince(r, q.asked_sha256), last = r.attempts.findLast((a) => a.ended === "finished");
  if (q.fresh) return { kind: "start", closes: open, items: [], say: open ? `Starting over; this replaces ${open.url}, which will be closed` : "Starting over" };
  if (r.question && q.answer) return { kind: "continue_attempt", run_id: r.question.run_id, settled: r.attempts.find((a) => a.run_id === r.question!.run_id)?.settled ?? [], say: `Going on with run ${r.question.run_id} with your answer` };
  const a = unfinishedAttempt(r), stale = !!a && edited && !open;
  if (a && !edited && !movedOn(a, open ?? merged)) return { kind: "continue_attempt", run_id: a.run_id, settled: a.settled, say: `Going on with run ${a.run_id} after its ${stages(a.settled.length)}` };
  if (r.question && !edited && !merged) return { kind: "wait", run_id: r.question.run_id, items: [], say: `Run ${r.question.run_id} waits for your answer: ${r.question.text}` };
  const work = workItems(r.items), unread = r.items.find((i) => i.kind === "unread");
  if (open && !edited && !work.length && unread) return { kind: "wait", run_id: open.run_id ?? "", items: [unread], say: `${unread.what} (${open.url}), so nothing was started` }; // a check still runs, or GitHub did not answer: a run now would work on a guess
  if (open && !edited && !work.length && r.items.length) return { kind: "wait", run_id: r.items[0]!.run_id, items: r.items, say: `${open.url} waits for you: ${r.items[0]!.what}${r.items.length > 1 ? ` (and ${r.items.length - 1} more)` : ""}` };
  if (open && (r.items.length || edited)) return { kind: "continue_pr", pr: open, items: r.items, say: `Going on with ${open.url}: ${r.items.length ? things(r.items.length) : "the request was edited since"}` };
  if (open) return { kind: "already_done", pr: open, run_id: open.run_id ?? last?.run_id ?? "", say: `Nothing is left for Loki to do; ${open.url} waits for your review` };
  if (merged && r.items.some((i) => i.kind === "reverted")) return { kind: "start", closes: null, items: r.items, say: `${merged.url} was merged and then reverted, so its work is not there now; starting again` };
  const unsure = r.items.some((i) => i.kind === "already there, not shown"), left = r.items.length > 0 && (codeItems(r.items).length > 0 || r.items.some((i) => i.kind === "unread" || /check fails$/.test(i.kind)));
  if (merged && unsure && !codeItems(r.items).length) return { kind: "start", closes: null, items: [], say: `${merged.url} was merged, but run ${last?.run_id ?? r.items[0]!.run_id} could not show that all of it is there, so the code is read again` };
  if (merged && left) return { kind: "start", closes: null, items: r.items, say: `${merged.url} was merged with ${things(r.items.length)}; starting from there` };
  const there = last?.verdict === "ALREADY_SATISFIED", stands = there && !!last.there?.base && q.there_moved === false;
  if (!edited && (merged || stands)) return { kind: "already_done", pr: merged, run_id: merged?.run_id ?? last?.run_id ?? "", ...(merged && r.items.length ? { items: r.items } : {}), say: merged ? `${merged.url} already merged this${merged.merged_at ? ` on ${merged.merged_at.slice(0, 10)}` : ""}${leftBeside(r.items)}` : last!.there!.tested ? `Run ${last!.run_id} found that the code already does this, and nothing was merged since` : `Run ${last!.run_id} read the code and found this already there; no test ran to show it, and nothing was merged since` };
  if (!edited && there) return { kind: "start", closes: null, items: [], say: q.there_moved ? `The code changed since run ${last.run_id} found this already there, so it is asked again` : `Loki could not tell whether the code changed since run ${last.run_id} found this already there, so it is asked again` };
  return { kind: "start", closes: null, items: [], say: edited && merged ? `The issue changed since ${merged.url} was merged, so a new run starts from what it asks now` : stale ? `The issue changed after run ${a!.run_id} read it, so a new run starts from what it asks now` : r.attempts.length ? "Starting again; no earlier work is open" : "Starting" };
}

// ---------- reading and writing ----------
export interface RunSource { folder: string; run_id?: string; checkout?: string | null; branch?: string | null; started_at?: string; ended_at?: string | null }
const str = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
// What a continued run's intake adds to the text it was given (commands/issues_run.ts), so the same request still reads as the same text.
export const LEFT_HEAD = "What an earlier pull request left open", CONTINUE_HEAD = "Continue the draft pull request";
/** The hash of what a person wrote: the issue's title and body as fetched, before any masking, with what Loki or the tracker added to them cut off (the labels
 *  and fields under ISSUE_CONTEXT_HEAD, what an earlier pull request left open). The mark in front tells it from the bare hash older runs stored of another text. */
export const askedSha = (text: string): string => `text:${createHash("sha256").update(ownWords(text).replace(/\s+/g, " ").trim()).digest("hex")}`;
/** What a person wrote, without what a tracker or a continued run added to it. */
export function ownWords(text: string): string {
  const cuts = [ISSUE_CONTEXT_HEAD, `## ${LEFT_HEAD}`, `## ${CONTINUE_HEAD}`, `## ${FIX_RUN_HEAD}`].map((h) => text.lastIndexOf(`\n\n${h}\n`)).filter((i) => i >= 0);
  return cuts.length ? text.slice(0, Math.min(...cuts)) : text;
}
/** Was the request edited since the newest attempt read it? The bare hash of an older run is of a masked text with Loki's own labels in it, so it says nothing. */
export const editedSince = (r: Pick<WorkRecord, "asked_sha256">, asked: string | null | undefined): boolean => !!asked && !!r.asked_sha256 && !/^[0-9a-f]{64}$/.test(r.asked_sha256) && asked !== r.asked_sha256;
/** The ref a run's log says it worked for: its change id, or the goal text's when it ran before goals had one. */
const belongs = (ref: WorkRef, ev: readonly EventEnvelope[]): boolean => {
  if (ev.find((e) => e.type === "run.started")?.data["change_id"] === ref.id) return true;
  const task = ev.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data;
  const text = ref.kind === "goal" && task?.["source"] === "text" ? str(task["task"]) : null;
  return text !== null && [text, ownWords(text)].some((t) => workRefOf({ goal: t })?.id === ref.id); // a run that went on with the goal's pull request had what was left open added to the words
};
/** Oldest first. Runs stamped at the same moment order by run id, which sorts by start time: never by the order a folder happens to list them in. */
export const byStart = (a: string, aId: string, b: string, bId: string): number => (a === b ? aId.localeCompare(bId) : a < b ? -1 : 1);
/** The record built from stored run folders (runs of other work are left out) and what the forge said of their pull requests. */
export function workOf(ref: WorkRef, runs: readonly RunSource[], outcomes: ReadonlyMap<string, RunOutcome> = new Map()): WorkRecord {
  const w = emptyWork(ref), read = runs.map((s) => ({ s, ev: readEvents(join(s.folder, "events.jsonl")) })).filter((x) => x.ev.length > 0 && belongs(ref, x.ev))
    .sort((a, b) => byStart(a.ev[0]!.ts, a.s.run_id ?? basename(a.s.folder), b.ev[0]!.ts, b.s.run_id ?? basename(b.s.folder)));
  for (const { s, ev } of read) {
    const receipt = readReceiptJson(join(s.folder, "receipt.json")), run_id = s.run_id ?? ev[0]!.run ?? basename(s.folder), intake = ev.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data, end = ev.findLast((e) => e.type === "run.completed");
    const res = readRunResult(s.folder, run_id) ?? runResultOf({ runId: run_id, events: ev, receipt }), ended = runEndedOf(ev), pr_url = res.pr_url ?? readPublished(s.folder)?.url ?? null;
    const branch = s.branch ?? str(ev.find((e) => e.type === "run.started")?.data["branch"]);
    const { costUsd, partial } = receiptDollars(receipt?.["cost"] ?? { usd: res.cost_usd });
    w.attempts.push({ run_id, started_at: s.started_at ?? ev[0]!.ts, ended_at: s.ended_at ?? end?.ts ?? null, ended, verdict: res.label === "ALREADY_SATISFIED" ? res.label : ended === "stopped" ? res.verdict : res.verdict ?? str(end?.data["verdict"]), folder: s.folder, checkout: s.checkout ?? null, branch, settled: fold(ev).completed, usd: costUsd,
      ...(res.label === "ALREADY_SATISFIED" ? { there: { base: str(receipt?.["base_sha"]), target: str((intake?.["pr_base"] as { target?: unknown } | undefined)?.target), tested: Array.isArray(receipt?.["checks"]) && (receipt["checks"] as { result?: unknown }[]).some((c) => c?.result === "pass") || (receipt?.["proof_rerun"] as { exit?: unknown } | null | undefined)?.exit === 0 } } : {}) });
    if (costUsd === null) w.cost.unmeasured++;
    w.cost.usd += costUsd ?? partial?.usd ?? 0;
    w.title = str(intake?.["title"]) ?? w.title; if (intake) w.asked_sha256 = str(intake["asked_sha256"]); w.branch = branch ?? w.branch;
    if (pr_url) { const o = outcomes.get(run_id) ?? null; w.outcome = o; w.pr = { url: pr_url, state: o?.state ?? null, head: o?.final_head ?? null, run_id, merged_at: o?.merged_at ?? null, read_at: o?.read_at ?? null }; }
    if (ended !== "finished") continue;
    const blocked = str(end?.data["verdict"]) === "SPEC_CONFLICT";
    w.question = blocked ? { run_id, text: questionOf(ev)?.summary ?? res.next.say } : null; w.items = blocked ? [] : res.left.map((i) => ({ ...i, run_id }));
  }
  return w;
}
const workPath = (dir: string, id: string): string => join(dir, "work", `${id}.json`);
const stored = (dir: string, ref: WorkRef): WorkRecord | null => { try { const j = JSON.parse(readFileSync(workPath(dir, ref.id), "utf8")) as WorkRecord; return j?.v === 1 && j.id === ref.id && Array.isArray(j.attempts) && Array.isArray(j.items) ? { ...emptyWork(ref), ...j } : null; } catch { return null; } };
/** The claim on an issue as this machine knows it: its lease. Another machine's claim is a ref on origin, read by a start (commands/issues_run.ts readClaimRef). */
export function leaseClaim(dir: string, issue: number, now: Date = new Date()): WorkClaim | null {
  const l = readLease(dir, issue, now);
  return l ? { run_id: l.lease.run_id, host_id: l.lease.host_id, where: l.lease.batch ? `a run over several issues, process ${l.lease.pid}` : l.lease.run_dir, heartbeat_at: l.lease.heartbeat_at, live: l.live, ...(l.lease.batch ? { batch: true as const } : {}) } : null;
}
/** The record of a change in a repository's record folder (repo_record.ts repoRecord().dir): the stored one, else built from the runs. A run that wrote
 *  to its log or got its result or its pull request after it was stored means it is built again, so a run that crashed or was answered is in it. Never null: work nobody began has no attempts. */
export function loadWorkRecord(dir: string, ref: WorkRef, now: Date = new Date()): WorkRecord {
  const issue = ref.kind === "issue" ? Number(/#(\d+)$/.exec(ref.key)?.[1]) : 0, runs = listRuns(dir).filter((r) => !issue || r.start.issue === null || r.start.issue === issue), kept = stored(dir, ref);
  const folderOf = (r: (typeof runs)[number]): string | undefined => [join(r.start.path, ".loki", "runs", r.start.run_id), join(dir, "runs", r.start.run_id)].find((d) => existsSync(join(d, "events.jsonl"))); // where it ran comes first: a stopped run that went on wrote there
  const wroteSince = (r: (typeof runs)[number]): boolean => ["events.jsonl", RESULT_FILE, PUBLISHED_FILE].some((f) => { try { return statSync(join(folderOf(r) ?? "", f)).mtime.toISOString() > kept!.updated_at; } catch { return false; } });
  const w: WorkRecord = kept && !runs.some(wroteSince) ? kept : { ...(kept?.ledger ? { ledger: kept.ledger } : {}), ...workOf(ref, runs.flatMap((r) => {
    const { start: s, end } = r, folder = folderOf(r);
    return folder ? [{ folder, run_id: s.run_id, checkout: s.path, branch: s.branch, started_at: s.started_at, ended_at: end?.ended_at ?? null }] : [];
  }), readOutcomes(dir)) };
  const mine = new Set([w.pr?.head, w.outcome?.delivered_head, w.outcome?.merge_sha].filter(Boolean));
  const lines = readShip(dir);
  const environments = standings(lines).map(s => {
    // No checkout or current target policy is bound to a stored Work record.
    const gitops = s.state === "live" && lines.some(l => l.trusted && l.target === s.target &&
      l.environment === s.environment && l.data.provider === "gitops" &&
      (l.id === s.deploy || (l.kind === "accept" && l.data.accepts === s.deploy)));
    return gitops ? { ...s, state: "unknown" as const, healthy: false, verified: false, url: null, commit: null, of_this_work: false }
      : { ...s, of_this_work: mine.has(s.commit) };
  });
  const tests = testHistoryOf(blindDirOf(dir), w.attempts.map((a) => a.run_id));
  return { ...w, ...(tests.length > 0 ? { tests } : {}), claim: issue ? leaseClaim(dir, issue, now) : null, ...(environments.length ? { environments } : {}) };
}
/** Changes the record: reads it, applies f and writes it, one process at a time, so a start and a pull request watcher never overwrite each other. */
export function saveWorkRecord(dir: string, ref: WorkRef, f: (w: WorkRecord) => WorkRecord, now: Date = new Date()): WorkRecord {
  ensureSub(dir, "work"); const path = workPath(dir, ref.id);
  return withGate(`${path}.gate`, () => { const w: WorkRecord = { ...f(loadWorkRecord(dir, ref, now)), ...ref, v: 1, updated_at: now.toISOString() }; writeAtomic(path, `${JSON.stringify({ ...w, claim: null, environments: undefined }, null, 2)}\n`); return w; });
}
