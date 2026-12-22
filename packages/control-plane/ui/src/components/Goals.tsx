// The page of one goal (#goal/<id>), opened from its row in the work list: one goal handed over and worked on in parts. What waits for a person comes first, then what the goal promised and
// what is proven, its parts, its pull request, and how to tell it something or stop it. New file: no component owns a program (WorkList and Changes own runs).
// It reads GET /v1/programs and GET /v1/programs/:id, which read the program's own record through `loki status`; nothing is kept on either side.
// GoalsView is pure in its props, so tests/min/fixtures/control-goals.ts draws every state from fixed data; Goals loads.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { evidenceOf, REGISTRY } from "../../../../../loki-ts/src/cli/registry";
import { actOnGoal, getPrState, getRunDetail, getShipHistory, giveGrant, HttpError, listGrants, startRun, STEER_MAX, steerLength, takeBackGrant, type Grant, type PrStates, type QuestionCard as Card } from "../api";
import { useAct, useStartWatch } from "../lib/data";
import { duration, safeHttpsHref } from "../lib/model";
import { hubGet, labelClass, labelText, usd } from "../lib/pages";
import { href, useRoute } from "../lib/router";
import { GitHubCard } from "./GitHubCard";
import { Icon, type IconId } from "./Icon";
import { PlanStep } from "./PlanStep";
import { cardOf, firstSentence, hasMore } from "./QuestionCard";
import { choiceOptions, NO_CHOICE, RunChoices, type RunChoice } from "./RunChoices";
import { EmptyState, Loading, Said } from "./Shell";
import { dollarText } from "../lib/issues";

// ---- the routes' answers: the program object of `loki status --json` (loki-ts/src/commands/status.ts ProgramStatus) and what the Hub adds ----
export interface GoalPart {
  id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null; note: string | null;
  /** the verdict the part's receipt holds */ label?: string | null;
  /** the Hub's own row for the part's run, when it has one */ run?: { source_id: string; run_id: string; label: string | null } | null;
}
export interface GoalLine { id: string; text: string; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null }
/** The goal's ledger (loki-ts plan/ledger.ts goalLedger), as `loki status --json` prints it. A line is shown only by a landed order's proof, and left out only with a person's agreement. */
export interface LedgerLine {
  id: string; text: string; state: "shown" | "open" | "dropped"; shown_by?: { order: string; statement: string }; dropped?: { reason: string; agreed_by: string; at: string }; /** why Loki wants to leave it out; nobody has agreed yet */ proposed_drop?: string;
  /** the orders that carry it now */ carried_by: string[];
}
export interface Ledger { lines: LedgerLine[]; shown: number; open: number; dropped: number; asks: { total: number; open: { id: string; kind: string; text: string }[] }; days: number | null }
export interface Goal {
  /** absent from an older Loki, which keeps no ledger: the page then draws the promised lines */ ledger?: Ledger | null;
  program_id: string; goal: string; repo: string; change_id?: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null; parts: GoalPart[];
  /** lines: every promised line, with its words. Absent from an older Loki, which only counts them: the page then gives the counts and the dropped lines. */
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[]; lines?: GoalLine[] };
  /** answered: the answer given on this page, kept until the machine no longer lists the question (Goals below) */
  questions: { part: string; run_id: string; question: string; answer_with: string; answered?: string }[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string; pull_request?: { url: string; draft: boolean | null } | null;
  held?: string | null; /** what the record says it should be doing (stopped: a person or Loki stopped it, and only a person continues it), and why it stopped or is held */ wanted?: string | null; stop_reason?: string | null; /** its plan is shown and waits for a person's go */ plan_waits?: boolean;
}
export interface GoalsAnswer { read_at: string; programs: Goal[]; skipped: { repo: string; why: string }[] }
/** One goal in one folder: the same goal text in two folders is two goals with one id. */
const keyOf = (g: { program_id: string; repo: string }): string => `${g.program_id} ${g.repo}`;
const twice = (g: Goal, all: readonly Goal[]): boolean => all.some((x) => x.program_id === g.program_id && x.repo !== g.repo);
const pick = (gs: readonly Goal[], id: string | null, repo: string | null): Goal | null => gs.find((g) => g.program_id === id && (!repo || g.repo === repo)) ?? null;
/** One read. data stays while a newer read runs or fails, so nothing vanishes under the reader. */
export interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number }

// ---- what a goal is called and what it says, in words ----
const s = (n: number): string => (n === 1 ? "" : "s");
/** The record's own reason in plain words: without the command it may end with. */
function stoppedLine(why: string | null | undefined): string {
  if (!why) return "Stopped: nothing is working on it now.";
  if (/^stopped by you\b/.test(why)) return "Stopped by you.";
  if (/^stopped by a signal\b/.test(why)) return "Stopped: the program working on it was ended.";
  const rounds = /^(\d+) rounds in a row closed no goal line/.exec(why)?.[1];
  return `Stopped: ${rounds ? `${rounds} rounds in a row proved nothing new` : firstSentence(why.replace(/\s*;.*$/s, "").replace(/\s*\(.*\)\s*$/s, "")).replace(/[.\s]+$/, "")}.`;
}
/** What a person has to do before the goal can go on: say, the words after "Waiting for you:", and how, the step to take. */
export interface Wait { kind: "question" | "folder" | "login" | "credit" | "limit"; say: string; how: string }
/** The questions nobody answered yet, here or anywhere. */
const openQuestions = (g: Goal): Goal["questions"] => g.questions.filter((q) => q.answered === undefined);
/** What the goal waits for a person to do, or null. A goal whose process ended with a question open waits for the answer; one that was stopped waits for
 *  nothing: it takes an answer only after someone continues it. */
export function waitsFor(g: Goal): Wait | null {
  if (g.state === "finished" || g.wanted === "stopped") return null;
  const qs = openQuestions(g).length, on = g.state === "stopped" ? "then continue the goal here" : "and the goal goes on", why = `${g.waiting_for?.reason ?? ""} ${g.stop_reason ?? ""}`;
  if (qs) return { kind: "question", say: `${qs} question${s(qs)}`, how: g.state === "stopped" ? "Answer below, then continue the goal." : "Answer below. Parts that do not depend on it go on." };
  if (g.held) return { kind: "folder", say: "a decision about a repository", how: `See below what it needs, ${on}. Finished parts are kept.` };
  if (/\blogin\b/.test(why)) return { kind: "login", say: "sign in to your AI provider again", how: `Open a terminal on this computer and sign in to the AI tool Loki uses there (for Claude, run claude auth login), ${on}. Finished parts are kept.` };
  if (/provider credit/.test(why)) return { kind: "credit", say: "add credit with your AI provider", how: `The account Loki uses has none left. Add some on your AI provider's billing page, ${on}. Finished parts are kept.` };
  if (/the user's cap/.test(why)) return { kind: "limit", say: "the spending limit you set is used up", how: "Set a new limit below to go on. Finished parts are kept." };
  return null;
}
/** Parts that still count: one planned again in a later round is replaced by its newer self. */
const liveParts = (g: Goal): GoalPart[] => g.parts.filter((p) => p.state !== "superseded");
const running = (g: Goal): number[] => liveParts(g).flatMap((p, i) => (p.state === "running" ? [i + 1] : []));
/** Stopped by a person while Loki still works on it: no process is signalled, so the part or the planning that is under way ends first, and costs money until then. */
export const stopping = (g: Goal): boolean => g.wanted === "stopped" && g.state !== "finished" && g.opened_by.alive === true;
/** Stopped, with nothing at work: the only time it can be continued. */
export const isStopped = (g: Goal): boolean => !stopping(g) && g.state !== "finished" && (g.state === "stopped" || g.wanted === "stopped");
/** The promised lines, counted. changed: lines whose proof the Hub found changed after it was sealed; they are not counted as proven. */
export function countOf(g: Goal): { proven: number; changed: number; open: number; dropped: number; total: number } {
  const a = g.acceptance, dropped = a.dropped.length, changed = (a.lines ?? []).filter((l) => brokenProof(g, l)).length;
  return { proven: a.proven - changed, changed, open: a.total - a.proven - dropped, dropped, total: a.total };
}
const listed = (xs: readonly (string | number)[]): string => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : String(xs[0] ?? ""));
const partNames = (now: number[]): string => `part${s(now.length)} ${listed(now)}`;

/** The one plain sentence of a goal. */
export function sentenceOf(g: Goal): string {
  const c = countOf(g), parts = liveParts(g), done = parts.filter((p) => p.state === "done").length, wait = waitsFor(g), now = running(g);
  if (g.state === "finished") {
    if (!c.total) return "Finished. It wrote down no lines to prove.";
    const and = c.dropped ? ` and ${c.dropped} dropped` : "", check = `${c.changed} proof${c.changed === 1 ? " was changed afterwards and needs" : "s were changed afterwards and need"} a check`;
    if (c.open > 0) return `Finished with ${c.open} line${s(c.open)} not proven${and}.${c.changed ? ` Also, ${check}.` : ""}`;
    return c.changed ? `Finished, but ${check}.` : `Finished: ${c.proven} of ${c.total} line${s(c.total)} proven${and}.`;
  }
  if (wait) return `Waiting for you: ${wait.say}.`;
  if (stopping(g)) return now.length ? `Stopping. ${partNames(now).replace(/^p/, "P")} of ${parts.length} ${now.length === 1 ? "is" : "are"} still running.` : "Stopping. Loki is ending the step it is on.";
  if (isStopped(g)) return stoppedLine(g.stop_reason);
  if (g.state === "unknown") return `Started on another computer (${g.opened_by.host}), so this page cannot tell whether it is running.`;
  if (g.state === "waiting") {
    const w = g.waiting_for, at = w?.resets_at ? Date.parse(w.resets_at) : NaN;
    if (w?.reason === "an answer") return openQuestions(g).length || !g.questions.length ? "Waiting for an answer." : "Your answer was sent. Loki reads it before the next round of parts.";
    if (w?.reason !== "usage_limit") return `Waiting: ${w?.reason ?? "for its next step"}.`;
    return `Waiting for your AI provider's usage limit to reset${Number.isFinite(at) ? `, ${new Date(at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : ""}.`;
  }
  if (now.length) return `Working on ${partNames(now)} of ${parts.length}.`;
  return parts.length ? `Planning the next parts. ${done} of ${parts.length} ${parts.length === 1 ? "is" : "are"} done.` : "Planning the first parts.";
}
/** What to do now, with no command in it: `loki status` words its own next step for a terminal, and that text is under Details. */
export function nextOf(g: Goal): string {
  if (g.state === "finished") return countOf(g).changed ? "Nothing more will run. Look at the lines marked Check this before you rely on the result."
    : g.pull_request ? "Nothing more will run. Review the pull request when you are ready." : "Nothing more will run. Each finished part below carries its own proof.";
  const wait = waitsFor(g); if (wait) return wait.how;
  if (stopping(g)) return `No new part starts. When ${running(g).length === 0 ? "that step ends" : running(g).length === 1 ? "that part ends" : "those parts end"}, you can continue the goal.`;
  if (isStopped(g)) return "Continue it when you like. Finished parts are kept.";
  if (g.state === "unknown") return "Open the Hub on that computer to follow it.";
  return g.state === "waiting" ? "Nothing to do. It goes on by itself." : "Nothing to do now.";
}
type Tone = "ok" | "warn" | "run" | "idle";
/** The chip of a goal, and the icon beside it. The colours are the one chip rule's (labelClass). */
export function chipOf(g: Goal): { word: string; cls: string; tone: Tone; icon: IconId } {
  if (g.state === "finished") return g.acceptance.total > 0 && countOf(g).proven === g.acceptance.total ? { word: "Finished", cls: labelClass("VERIFIED"), tone: "ok", icon: "done" } : { word: "Finished", cls: labelClass("NOT_PROVEN"), tone: "warn", icon: "why" };
  if (waitsFor(g)) return { word: "Needs you", cls: labelClass("BLOCKED"), tone: "warn", icon: "inbox" };
  if (stopping(g)) return { word: "Stopping", cls: labelClass(""), tone: "run", icon: "pause" };
  if (isStopped(g)) return { word: "Stopped", cls: labelClass(""), tone: "idle", icon: "pause" };
  if (g.state === "running") return { word: "Running", cls: labelClass("RUNNING"), tone: "run", icon: "run" };
  return g.state === "waiting" ? { word: "Waiting", cls: labelClass(""), tone: "idle", icon: "run" } : { word: "Not known", cls: labelClass(""), tone: "idle", icon: "why" };
}
/** What it cost so far. A run without a price is named, never counted as nothing. */
export function costOf(g: Goal): string {
  if (!g.cost_runs) return "no part has run yet";
  if (!g.cost_measured || g.usd_so_far === null) return "not measured";
  return g.cost_measured < g.cost_runs ? `${usd(g.usd_so_far)} (${g.cost_measured} of ${g.cost_runs} parts priced)` : usd(g.usd_so_far);
}
/** The registry's own word on long goals: code only until a real run is recorded (loki-ts/src/cli/registry.ts, `loki start --program`). */
export const unprovenYet = (): boolean => { const f = REGISTRY.find((c) => c.name === "start")?.flags?.find((x) => x.name === "--program"); return !f || evidenceOf(f).cls === "code-only"; };
export const NEW_LINE = "Long goals are new: no run on a real project has been recorded yet. Each finished part carries its own proof.";
export const NOT_HERE = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.";

// ---- one goal ----
const FG2 = { color: "var(--fg2)" };
/** The part an id names: the one whose receipt is asked for, else the one that counts now (an id planned again in a later round is in the list twice). */
const partOf = (g: Goal, id: string, receipt?: string): GoalPart | undefined => { const ps = g.parts.filter((p) => p.id === id); return ps.find((p) => receipt && p.receipt === receipt) ?? ps.find((p) => p.state !== "superseded") ?? ps.at(-1); };
/** A part's name, linked to its run's page when the Hub has that run. */
const PartName = ({ p }: { p: GoalPart }) => (p.run ? <a className="lnk" style={{ textDecoration: "underline" }} href={href.run(p.run.source_id, p.run.run_id)}>{p.title}</a> : <>{p.title}</>);
/** The label of a part's result: the Hub's own when it has the run (it checks the receipt), else the receipt's. None while it has no result, and none for a
 *  lost part, whose proof was for work that is gone. */
const resultOf = (p: GoalPart): string | null => { const l = p.run?.label ?? p.label ?? null; return p.run_id && p.state !== "lost" && l && l.toUpperCase() !== "RUNNING" ? l : null; };
/** A line counted as proven whose proof the Hub found changed after it was sealed. */
const brokenProof = (g: Goal, l: GoalLine): boolean => l.state === "proven" && !!l.proven_by && tampered(partOf(g, l.proven_by.part, l.proven_by.receipt));
const tampered = (p: GoalPart | undefined): boolean => /^TAMPERED/i.test(p ? resultOf(p) ?? "" : "");

function Promises({ g }: { g: Goal }) {
  const a = g.acceptance, n = countOf(g), lines: GoalLine[] | null = a.lines ?? null, over = g.state === "finished";
  const say: Record<GoalLine["state"], string> = { proven: "Proven", open: over ? "Not proven" : "Not proven yet", dropped: "Dropped" };
  const rows = lines ?? a.dropped.map((d): GoalLine => ({ ...d, state: "dropped", proven_by: null }));
  return (
    <div className="card">
      <div className="ihead"><h3>What the goal promised</h3>{a.total ? <span className="dim" style={FG2}>{n.proven} of {n.total} proven{n.changed ? `, ${n.changed} to check` : ""}</span> : null}</div>
      {a.total === 0 ? <p className="plain">{over ? "No line was written down for this goal." : "Loki writes the lines here when it plans the first parts."}</p>
        : lines ? null : <p className="plain">{n.open ? `${n.open} ${n.open === 1 ? "line is" : "lines are"} not proven${over ? "" : " yet"}. ` : ""}The words of each line are in the goal's own record, named under Details.</p>}
      {rows.length ? (
        <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{rows.map((l) => {
          const by = l.proven_by ? partOf(g, l.proven_by.part, l.proven_by.receipt) : undefined, broken = brokenProof(g, l);
          return (
            <li key={l.id} className="ln">
              <span className={`st ${l.state === "proven" ? (broken ? "warn" : "ok") : "idle"}`}>{l.state === "proven" ? <Icon id={broken ? "why" : "done"} /> : l.state === "dropped" ? <Icon id="x" /> : null}</span>
              <span className="clip">{l.text}</span>
              <span className="ev" style={{ fontFamily: "var(--sans)" }}>{broken ? "Check this" : <span className={l.state === "proven" ? "g" : undefined}>{say[l.state]}</span>}</span>
              {l.state === "proven" ? <span className="why">{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Proven by "}{by ? <PartName p={by} /> : "an earlier part"}</span>
                : l.state === "dropped" ? <span className="why">{l.reason ? `Why: ${l.reason}` : "No reason was written down."}</span> : null}
            </li>
          );
        })}</ul>
      ) : null}
    </div>
  );
}

/** What an order that carries a line is doing, in words. */
const ORDER_WORD: Record<GoalPart["state"], string> = { done: "is done", running: "is being built now", held: "needs another try", lost: "is planned again", superseded: "was planned again", "not started": "has not started" };
/** An order of a line: its title, the page of its run, and the signed statement of what it proved. */
function Order({ g, id, statement }: { g: Goal; id: string; statement?: string }) {
  const p = partOf(g, id, statement);
  if (!p) return <>an order this page does not know ({id})</>;
  return <><PartName p={p} />{statement && p.run ? <> (<a className="lnk" style={{ textDecoration: "underline" }} href={href.run(p.run.source_id, p.run.run_id, "proof")}>its statement</a>)</> : null}</>;
}
function LedgerRow({ g, l }: { g: Goal; l: LedgerLine }) {
  const broken = !!l.shown_by && tampered(partOf(g, l.shown_by.order, l.shown_by.statement));
  const asks = l.state === "open" && !!l.proposed_drop;
  const word = broken ? "Check this" : l.state === "shown" ? "Shown" : l.state === "dropped" ? "Left out" : asks ? "Needs you" : g.state === "finished" ? "Not shown" : "Not shown yet";
  const orders = l.carried_by.filter((id) => partOf(g, id));
  return (
    <li className="ln">
      <span className={`st ${broken || asks ? "warn" : l.state === "shown" ? "ok" : "idle"}`}>{l.state === "shown" ? <Icon id={broken ? "why" : "done"} /> : l.state === "dropped" ? <Icon id="x" /> : null}</span>
      <span className="clip">{l.text}</span>
      <span className="ev" style={{ fontFamily: "var(--sans)" }}><span className={l.state === "shown" && !broken ? "g" : undefined}>{word}</span></span>
      <span className="why clip">
        {l.state === "shown" && l.shown_by ? <>{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Shown by "}<Order g={g} id={l.shown_by.order} statement={l.shown_by.statement} /></> : null}
        {l.state === "dropped" ? `${l.dropped?.reason ? `Why: ${l.dropped.reason.replace(/[.\s]+$/, "")}. ` : ""}Agreed by ${l.dropped?.agreed_by ?? "a person"}${l.dropped?.at ? ` on ${l.dropped.at.slice(0, 10)}` : ""}.` : null}
        {asks ? <>Loki proposes to leave it out: {l.proposed_drop!.replace(/[.\s]+$/, "")}. It stays until you agree. </> : null}
        {l.state === "open" && orders.length ? orders.map((id, i) => <span key={id}>{i ? "; " : ""}<Order g={g} id={id} /> {ORDER_WORD[partOf(g, id)!.state]}</span>) : null}
        {l.state === "open" && !orders.length && !asks ? "No order carries it yet." : null}
      </span>
    </li>
  );
}
/** The goal line by line, from its ledger: what is shown and by which order, what is left and who works on it, what was left out and who agreed. */
function LedgerLines({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const total = ledger.shown + ledger.open + ledger.dropped;
  const rank = { open: 0, shown: 1, dropped: 2 } as const;
  const lines = [...ledger.lines].sort((a, b) => Number(!!b.proposed_drop) - Number(!!a.proposed_drop) || rank[a.state] - rank[b.state]);
  return (
    <div className="card">
      <div className="ihead"><h3>The goal, line by line</h3>{total ? <span className="dim" style={FG2}>{ledger.shown} of {total} shown</span> : null}</div>
      <p className="plain">{total === 0 ? (g.state === "finished" ? "No line was written down for this goal." : "Loki writes the lines here before it plans the first orders.")
        : `${ledger.open ? `${ledger.open} ${ledger.open === 1 ? "line is" : "lines are"} left` : "Nothing is left"}${ledger.dropped ? `, and ${ledger.dropped} ${ledger.dropped === 1 ? "was" : "were"} left out with agreement` : ""}.`}</p>
      <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{lines.map((l) => <LedgerRow key={l.id} g={g} l={l} />)}</ul>
    </div>
  );
}
/** Who has to do something for the goal to go on, now. The answers themselves are given below, or on Needs you with everything else that waits. */
function Needed({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const wait = waitsFor(g);
  const asks = g.state === "finished" || isStopped(g) ? [] : ledger.asks.open.filter((a) => a.kind !== "repository" && a.kind !== "hold");
  const drops = ledger.lines.filter((l) => l.proposed_drop).length;
  const said = asks.filter((a) => a.kind !== "drop").map((a) => a.text);
  const you = wait !== null || asks.length > 0;
  return (
    <div className={you ? "card lead" : "card"}>
      <h3>Who is needed now</h3>
      {!you ? <p className="plain">{g.state === "finished" ? "Nobody. The goal is finished." : isStopped(g) ? "Nobody, until someone continues it." : "Nobody. It goes on by itself."}</p> : <>
        <p className="plain"><b>You.</b> {[wait ? `${wait.say.charAt(0).toUpperCase()}${wait.say.slice(1)}` : "", asks.some((a) => a.kind === "drop") ? `${drops || 1} line${s(drops || 1)} Loki wants to leave out` : ""].filter(Boolean).join(", and ") || "Loki asked something about the goal"}.</p>
        {said.length ? <ul className="plainlist">{said.map((t) => <li key={t} className="clip">{t}</li>)}</ul> : null}
        <div className="btns"><a className="btn" href={href.hub("needs")}>Everything waiting on you</a></div>
      </>}
    </div>
  );
}

const GROUPS: { name: string; /** once the goal is finished */ over?: string; /** while it is stopped */ still?: string; has: GoalPart["state"][]; tone: Tone; icon: IconId | null }[] = [
  { name: "Running", still: "Stopped midway", has: ["running"], tone: "run", icon: null }, { name: "Done", has: ["done"], tone: "ok", icon: "done" },
  { name: "Not started", has: ["not started"], tone: "idle", icon: null }, { name: "Needs another try", over: "Left out of the result", has: ["held", "lost"], tone: "warn", icon: "pause" },
];
/** Why a part stands where it stands, in plain words, worked out from its state: the record's own note is written for a terminal, and is under Details. */
function noteOf(g: Goal, p: GoalPart): string | null {
  const note = p.note ?? "", over = g.state === "finished", waits = /^waits on (.+?)(?:, which did not land)?$/.exec(note)?.[1], names = waits && listed(waits.split(", ").map((id) => partOf(g, id)?.title ?? id));
  if (p.state === "done") return null;
  if (p.state === "lost") return `Its work is no longer on the goal's branch${over ? "" : ", so Loki plans it again"}.`;
  if (p.state === "running") return /its process is gone/.test(note) || isStopped(g) ? "It stopped with the goal, and goes on when you continue it." : null;
  if (p.state === "held") {
    const q = over ? undefined : g.questions.find((x) => x.run_id === p.run_id), l = resultOf(p);
    if (q) return q.answered === undefined ? "It needs your answer." : "Your answer was sent, so Loki plans it again.";
    if (names) return over ? `It needed ${names} first.` : `It needs ${names} first, so Loki plans it again.`;
    if (l === "VERIFIED" || /^VERIFIED on its own base/.test(note)) return `Finished and proven, but it did not fit with the other parts${over ? "" : ", so Loki builds it again"}.`;
    return `${l ? "Its result was not proven" : "It ended without a result"}${over ? "" : ", so Loki plans it again"}.`;
  }
  if (names) return `Waits for ${names}.`;
  return p.run_id && !over ? "It did not finish before the goal paused, and runs again when the goal goes on." : null;
}
function Parts({ g }: { g: Goal }) {
  const live = liveParts(g), done = live.filter((p) => p.state === "done").length, again = g.parts.length - live.length;
  return (
    <div className="card">
      <div className="ihead"><h3>Parts</h3>{live.length ? <span className="dim" style={FG2}>{done} of {live.length} done</span> : null}</div>
      {live.length === 0 ? <p className="plain">{g.state === "finished" ? "No part was recorded." : "Loki is still planning. Each part shows here as soon as it is planned."}</p> : null}
      {GROUPS.map(({ name, over, still, has, tone, icon }) => { const ps = live.filter((p) => has.includes(p.state)); return ps.length === 0 ? null : (
        <div key={name} className="blk" style={{ marginTop: 18 }}>
          <h4 style={{ margin: 0 }}>{(g.state === "finished" ? over : isStopped(g) ? still : null) ?? name}</h4>
          <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{ps.map((p) => {
            const label = resultOf(p), note = noteOf(g, p);
            return (
              <li key={`${p.wave}-${p.id}`} className="ln">
                <span className={`st ${tone === "run" && isStopped(g) ? "idle" : tone}`}>{icon ? <Icon id={icon} /> : null}</span>
                <span className="clip"><PartName p={p} /></span>
                {label ? <span className={labelClass(label)}>{labelText(label)}</span> : <span />}
                {note ? <span className="why clip">{note}</span> : null}
              </li>
            );
          })}</ul>
        </div>
      ); })}
      {again ? <p className="note" style={FG2}>{again} earlier part{s(again)} {again === 1 ? "was" : "were"} planned again and {again === 1 ? "is" : "are"} not listed.</p> : null}
    </div>
  );
}

/** What waits for a person: one question at a time with its answers, the others named below it. The answer goes into the goal's own record, where the next
 *  round reads it (a part's run is never started again by hand, so this is not the run page's QuestionCard, which does that). */
function Waiting({ g, onActed, onAnswered }: { g: Goal } & Pick<Acts, "onActed" | "onAnswered">) {
  const [at, setAt] = useState<string | null>(null), wait = waitsFor(g), qs = wait ? g.questions : g.questions.filter((x) => x.answered !== undefined);
  // the question on screen stays while it is open, whatever a newer read puts before it: nobody answers a question that was swapped under their hand
  const q = qs.find((x) => x.run_id === at) ?? openQuestions(g).find((x) => qs.includes(x)) ?? null, on = q?.run_id ?? null;
  useEffect(() => { setAt(on); }, [on]);
  const source = (q && g.parts.find((p) => p.run_id === q.run_id)?.run?.source_id) || null, id = q?.run_id ?? null;
  const [card, setCard] = useState<{ id: string; card: Card | null } | null>(null); // the run's own card: the offered answers and the whole question
  useEffect(() => {
    if (!source || !id) return;
    let alive = true;
    getRunDetail(source, id).then((d) => { if (alive) setCard({ id, card: cardOf(d.question, (d as { blocked_question?: string | null }).blocked_question) }); }).catch(() => { if (alive) setCard({ id, card: null }); });
    return () => { alive = false; };
  }, [source, id]);
  const [drafts, setDrafts] = useState<Record<string, { text: string; own: boolean }>>({}), { text, own } = drafts[on ?? ""] ?? { text: "", own: false }; // one for each question, so moving between them loses nothing
  const write = (d: Partial<{ text: string; own: boolean }>): void => { if (on) setDrafts((all) => ({ ...all, [on]: { ...(all[on] ?? { text: "", own: false }), ...d } })); };
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean; on: string } | null>(null), said = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  if (!msg && !q && wait?.kind !== "folder") return null; // a sign-in, credit or the limit: the card above says what to do, and the one below does it
  const note = msg && (!msg.bad || msg.on === on) ? <p ref={said} tabIndex={-1} className={`msg${msg.bad ? " bad" : ""}`} role="status">{on && msg.on !== on ? "Your answer to the question before this one was sent." : msg.t}</p> : null;
  if (!q) {
    const [what, how] = (g.held ?? "").split(/ Tell Loki where its checkout is: /), cmd = how?.replace(/, then run loki start$/, ""), up = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);
    return (
      <div className="card lead"><h3>Waiting on you</h3>
        {!wait ? <p className="plain">Nothing more now.</p> : <p className="plain">{up(g.held ? what! : wait.say)}{g.held ? "" : "."}</p>}
        {cmd ? <><p className="plain">Tell Loki where that repository is. Run this in the goal's folder, with the other folder's path filled in:</p><div className="raw">{cmd}</div></> : null}
        {note}
      </div>
    );
  }
  const part = partOf(g, q.part), rest = openQuestions(g).filter((x) => x !== q), c = card?.id === q.run_id ? card.card : null, choices = c?.choices ?? [], typed = own || text !== "" || !(choices.length || c?.decidable);
  const send = async (body: { text: string } | { decide: true }): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const { applies } = await post(g, "answer", { run_id: q.run_id, ...body }); setMsg({ t: `${"decide" in body ? "Loki will decide, and tells you what it chose." : "Your answer was sent."} ${applies ?? ""}`.trim(), bad: false, on: q.run_id }); onAnswered?.(g, q.run_id, "decide" in body ? "Let Loki decide" : body.text); onActed?.(); }
    catch (e) { setMsg({ t: (e as Error).message, bad: true, on: q.run_id }); } finally { setBusy(false); }
  };
  return (
    <div className="card lead">
      <h3>Waiting on you</h3>
      {part ? <p className="sub" style={FG2}>About the part: {part.title}</p> : null}
      <p className="plain qsum" style={{ marginTop: 12, fontWeight: 600 }}>{c?.summary ?? q.question}</p>
      {q.answered !== undefined ? <p className="plain">You answered: <b>{q.answered}</b></p> : <>
      {choices.length || c?.decidable ? (
        <div className="btns qchoices">
          {choices.map((x) => <button key={x} type="button" className="btn qbtn" disabled={busy} onClick={() => void send({ text: x })}>{x}</button>)}
          {c?.decidable ? <button type="button" className={`btn qbtn qdecide${choices.length ? "" : " pri"}`} disabled={busy} onClick={() => void send({ decide: true })}>Let Loki decide</button> : null}
        </div>
      ) : null}
      {c?.decidable ? <p className="qhelp" style={FG2}>Let Loki decide: it picks the safest option from the goal and the project, and tells you what it chose.</p> : null}
      {typed ? (
        <form onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) void send({ text: text.trim() }); }}>
          <label className="f">Your answer<textarea className="inp" style={{ minHeight: 76, fontWeight: 400 }} value={text} onChange={(e) => write({ text: e.target.value })} placeholder="Say it in a sentence or two" /></label>
          <div className="btns"><button type="submit" className="btn pri" disabled={busy || !text.trim()}>Send the answer</button></div>
        </form>
      ) : <button type="button" className="linkish" disabled={busy} onClick={() => write({ own: true })}>Write your own answer</button>}
      </>}
      {c && hasMore(c) ? <details className="qdetails"><summary>Details</summary><div className="raw">{c.details}</div></details> : null}
      {note}
      {rest.length ? (
        <div className="blk"><h4 style={{ margin: 0 }}>Also waiting</h4>
          <ul className="plainlist">{rest.map((x) => <li key={x.run_id}>{x.question} <button type="button" className="linkish" style={{ marginTop: 0 }} disabled={busy} onClick={() => setAt(x.run_id)} aria-label={`Answer this one: ${x.question}`}>Answer this one</button></li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

const post = (g: Goal, verb: "steer" | "answer" | "stop", body: object): ReturnType<typeof actOnGoal> => actOnGoal(g.program_id, verb, g.repo, body);

/** What a person did, for the loader: stopped it, set it going again (null: that start was refused), answered a question, or anything else worth reading again for. */
interface Acts { onStopped?: (g: Goal) => void; onContinued?: (g: Goal, going: boolean) => void; onAnswered?: (g: Goal, run: string, text: string) => void; onActed?: () => void }

const AMOUNT = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/; // what POST /v1/start takes (server/spawn.ts BUDGET)
/** Continue a stopped goal. The goal's record keeps its parts and its answers, not the limit, the provider or the models of the start before: they are asked
 *  for again here, and a goal held at its limit does not go on until a person sets a new one or says there is none. */
function Continue({ g, going, onContinued, onActed }: { g: Goal; /** set going a moment ago, and the machine has not said so yet */ going: boolean } & Acts) {
  const sw = useStartWatch(), wait = waitsFor(g), spent = wait?.kind === "limit", left = openQuestions(g).length;
  const [limit, setLimit] = useState(""), [none, setNone] = useState(false), [choice, setChoice] = useState<RunChoice>(NO_CHOICE);
  const amount = dollarText(limit), wrong = amount !== "" && !(AMOUNT.test(amount) && Number(amount) > 0), busy = sw.busy || going, ready = !busy && !wrong && (!spent || none || amount !== "");
  const goOn = async (): Promise<void> => {
    const o = { repo: g.repo, ...choiceOptions(choice), ...(amount && !none ? { budget: amount } : {}), program: true }; // the same goal, as a program, in its own folder: Loki finds its record there and goes on
    onContinued?.(g, true);
    const v = await sw.run(() => startRun(g.goal, o));
    if (v.phase === "refused" || v.phase === "exited") onContinued?.(g, false); else onActed?.();
  };
  const bad = sw.view?.phase === "refused" || sw.view?.phase === "exited";
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); if (ready) void goOn(); }}>
      <h3>Continue this goal</h3>
      <p className="plain">It goes on where it stopped. {!left ? "Parts that are done are not done again." : wait ? "Answer the question first, or it stops there again." : `It left ${left} question${s(left)} open: continue it first, then answer here.`}</p>
      <div className="fields" style={{ marginTop: 14, maxWidth: 420 }}>
        <label>{spent ? "New limit, in USD" : "Stop at this cost (USD)"}<input inputMode="decimal" value={limit} disabled={none} onChange={(e) => setLimit(e.target.value)} placeholder={spent ? "More than before" : "No limit"} aria-describedby="goal-limit" aria-invalid={wrong || undefined} /></label>
      </div>
      {spent ? <label className="plain" style={{ display: "flex", gap: 10, alignItems: "center", cursor: "pointer" }}><input type="checkbox" checked={none} onChange={(e) => setNone(e.target.checked)} style={{ width: 16, height: 16 }} />Go on with no limit</label> : null}
      <p className="note" id="goal-limit" style={FG2}>{wrong ? "Write the limit as an amount in dollars, such as 5 or 7.50." : spent ? `What was spent under the old limit counts toward the new one, so set more than that one. Cost so far: ${costOf(g)}.` : "A limit you set before is not carried over, so set it again here if you want one. What was spent under it still counts."}</p>
      <details><summary>Provider and models</summary>
        <p className="plain">A provider or a model you chose before is not carried over either. Default is what this folder is set up to use.</p>
        <div className="fields" style={{ marginTop: 12 }}><RunChoices value={choice} onChange={setChoice} /></div>
      </details>
      <div className="btns"><button type="submit" className={`btn${wait && !spent ? "" : " pri"}`} disabled={!ready}>{busy ? "Continuing" : "Continue"}</button></div>
      {sw.view || going ? <p className={`msg${bad ? " bad" : ""}`} role="status">{sw.view && (bad || sw.view.phase === "queued") ? sw.view.text : "Continuing. Loki reads where it stopped, and the next part shows here when it starts."}</p> : null}
    </form>
  );
}
/** Tell a goal at work something, or stop it. onStop: it was stopped, and what the route says that does. */
function StepIn({ g, onStop, onActed }: { g: Goal; onStop: (effect: string) => void } & Acts) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const stop = useRef<HTMLButtonElement>(null), sure = useRef<HTMLButtonElement>(null), was = useRef(false), n = steerLength(text), over = n > STEER_MAX;
  useEffect(() => { if (asking) sure.current?.focus(); else if (was.current) stop.current?.focus(); was.current = asking; }, [asking]);
  const act = async (f: () => Promise<string | null>): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const t = await f(); setMsg(t ? { t, bad: false } : null); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); setAsking(false); }
  };
  return (
    <div className="card">
      <h3>Step in</h3>
      <form onSubmit={(e) => { e.preventDefault(); if (text.trim() && !over && !busy) void act(async () => { const { applies } = await post(g, "steer", { text: text.trim() }); setText(""); onActed?.(); return `Sent. ${applies ?? "Read before the next round of parts."}`; }); }}>
        <label className="f" style={{ marginTop: 12 }}>Tell it something
          <textarea className="inp" style={{ minHeight: 76, fontWeight: 400 }} value={text} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two" aria-describedby="goal-tell" /></label>
        <p className="note" id="goal-tell" style={FG2}>{over ? `That is ${n} characters. Shorten it to ${STEER_MAX} to send it.` : "Read before the next round of parts."}</p>
        {asking ? null : <div className="btns"><button type="submit" className="btn" disabled={busy || over || !text.trim()}>Send</button><button type="button" ref={stop} className="btn ghost" disabled={busy} onClick={() => { setMsg(null); setAsking(true); }}><Icon id="pause" />Stop</button></div>}
      </form>
      {asking ? (
        <div role="group" aria-label="Stop this goal?" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setAsking(false); } }}>
          <p className="plain"><b>Stop this goal?</b> No new part starts. A part that is running finishes its own work first.</p>
          <div className="btns"><button type="button" ref={sure} className="btn bad" disabled={busy} onClick={() => void act(async () => { onStop((await post(g, "stop", {})).effect ?? ""); return null; })}>{busy ? "Stopping" : "Stop the goal"}</button><button type="button" className="btn" onClick={() => setAsking(false)}>Keep going</button></div>
        </div>
      ) : null}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role={msg.bad ? "alert" : "status"}>{msg.t}</p> : null}
    </div>
  );
}

/** The next step while the plan waits: it is the only thing the person can do, and it builds by itself when the time is up. */
const PLAN_NEXT = "A plan waits for your go. Read it below, change or drop a line if you want, then press Go. It builds by itself when the time is up.";
const PLAN_HELD = "Its plan waits for your go. Read it below, change or drop a line if you want, press Go, and then continue the goal.";
/** LOKI_PLAN_WAIT=go: the goal is held with its plan shown, and nothing works on it until somebody says go. */
export const planHeld = (g: Goal): boolean => isStopped(g) && g.wanted === "held" && g.plan_waits === true;
/** The goal's page draws the plan step: while the goal goes on, and when it is held by its plan. */
export const showsPlan = (g: Goal): boolean => g.state !== "finished" && (!isStopped(g) || planHeld(g));
const BEST: readonly string[] = ["production", "staging", "preview"];
/** The address a deploy record of this goal's repository holds, the most settled environment first; null when no record holds one. */
export function appAddress(repos: readonly { repo: string; environments: readonly { environment: string; url: string | null }[] }[], repo: string): string | null {
  const name = repo.replace(/^github\.com\//, "");
  const found = repos.filter((r) => r.repo === repo || r.repo.replace(/^github\.com\//, "") === name || r.repo.endsWith(`/${name}`));
  const envs = found.flatMap((r) => r.environments).filter((e) => safeHttpsHref(e.url)).sort((a, b) => BEST.indexOf(a.environment) - BEST.indexOf(b.environment));
  return envs.length ? safeHttpsHref(envs[0]!.url) : null;
}
/** A finished goal opens with the app, when a deploy record holds an address for its repository; otherwise one sentence and the way to Deploys. */
function OpenApp({ repo }: { repo: string }) {
  const [at, setAt] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    getShipHistory().then((x) => { if (live) setAt(appAddress(x.repos, repo)); }).catch(() => { if (live) setAt(null); });
    return () => { live = false; };
  }, [repo]);
  if (at === undefined) return null;
  return at
    ? <div className="card"><div className="btns"><a className="btn pri" href={at} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open your app</a></div></div>
    : <div className="card"><p className="plain">No running address was recorded. <a className="lnk" href="#deploys">Open Deploys</a></p></div>;
}

function Detail({ g, prs, going, back, children, ...acts }: { g: Goal; prs: PrStates | null; going: boolean; back: Back; children?: ReactNode } & Acts) {
  // What a stop does, in the route's words, for as long as it is true; the focus goes there, because the button that had it is gone. The same when a goal goes on.
  const [effect, setEffect] = useState<{ t: string; ending: boolean } | null>(null), now = useRef<HTMLParagraphElement>(null), ending = stopping(g), still = isStopped(g), did = useRef<"stop" | "go" | null>(null);
  useEffect(() => {
    if ((did.current === "stop" || (did.current === "go" && !still)) && (!document.activeElement || document.activeElement === document.body)) now.current?.focus();
    if (going) did.current = "go"; else if (!still || did.current === "stop") did.current = null;
  }, [effect, still, going]);
  const heldPlan = planHeld(g);
  const [planOn, setPlanWait] = useState(false), planWait = planOn && !still && g.state !== "finished"; // the step is drawn only then
  const first = g.state !== "finished" && (g.state === "waiting" || still || waitsFor(g) !== null || planWait); // a paused or waiting goal shows its one next step before anything else
  const next = <p className="plain" ref={now} tabIndex={-1}>{effect?.t && effect.ending === ending && (ending || still) ? effect.t : heldPlan ? PLAN_HELD : planWait ? PLAN_NEXT : nextOf(g)}</p>;
  const chip = chipOf(g), whole = g.goal.trim(), title = firstSentence(whole, 180), more = whole.startsWith(title) ? whole.slice(title.length).trim() : whole, o = g.opened_by, kept = g.parts.filter((p) => p.receipt), wrote = g.parts.filter((p) => p.note);
  return (
    <div className="in">
      <div className="ihead"><a className="back" href={back.href}><Icon id="back" />{back.label}</a><button type="button" className="btn ghost" onClick={acts.onActed}>Refresh</button></div>
      {children}
      {g.state === "finished" ? <OpenApp repo={g.repo} /> : null}
      {first ? <div className="ask"><h3>Next step</h3>{next}</div> : null}
      <div className="dh">
        <p className="meta" style={{ ...FG2, marginTop: 4 }}>{g.repo}</p>
        <h2 tabIndex={-1}>{title}</h2>
        {!more ? null : more.length > 700 ? <details><summary>The whole goal</summary><p className="plain pre-wrap">{whole}</p></details> : <p className="plain pre-wrap">{more}</p>}
      </div>
      <div className="card">
        <span className={chip.cls}>{chip.word}</span>
        <p className="qsum" style={{ marginTop: 12, fontWeight: 600 }} role="status">{sentenceOf(g)}</p>
        {first ? null : next}
      </div>
      {showsPlan(g) ? <PlanStep id={g.program_id} repo={g.repo} held={heldPlan} stamp={`${g.wave} ${g.parts.length} ${g.state} ${g.wanted ?? ""}`} onWaiting={setPlanWait} /> : null}
      {g.ledger ? <Needed g={g} ledger={g.ledger} /> : null}
      <Waiting g={g} onActed={acts.onActed} onAnswered={acts.onAnswered} />
      {still ? <Continue g={g} going={going} {...acts} /> : null}
      {g.ledger ? <LedgerLines g={g} ledger={g.ledger} /> : <Promises g={g} />}
      <Parts g={g} />
      <Grants g={g} />
      {g.pull_request ? <GitHubCard merge={null} prUrl={g.pull_request.url} prDraft={g.pull_request.draft} prState={prs?.states[g.pull_request.url] ?? null} checking={prs?.checking ?? false} /> : null}
      <details className="card">
        <summary>Details</summary>
        <dl className="kv" style={{ marginTop: 14 }}>
          <dt>Cost so far</dt><dd>{costOf(g)}</dd>
          <dt>Time</dt><dd>{g.elapsed_s === null ? "no part has started yet" : `${duration(g.elapsed_s)} since the first part started`}</dd>
          <dt>Rounds</dt><dd>{g.wave} planned; a round is a set of parts planned together</dd>
          <dt>From people</dt><dd>{g.answers ? `${g.answers} answer${s(g.answers)} or direction${s(g.answers)} given` : "no answer or direction given yet"}</dd>
          <dt>Started by</dt><dd>{o.this_host ? "this computer" : "another computer"} ({o.host}), process {o.pid}{o.alive === true ? ", working now" : o.alive === false ? ", no longer running" : ""}</dd>
          <dt>Record</dt><dd className="mono">{g.record}</dd>
          <dt>Next, from the command line</dt><dd>{g.next}</dd>
          {g.stop_reason && g.state !== "finished" ? <><dt>Recorded reason</dt><dd>{g.stop_reason}</dd></> : null}
          {still ? <><dt>Continue it from a terminal</dt><dd><span className="cmd">loki start --program</span> with the same goal, in its folder</dd></> : null}
        </dl>
        {kept.length ? <div className="blk"><h3>Receipts</h3><ul className="plainlist">{kept.map((p) => <li key={`${p.wave}-${p.id}`} className="clip">{p.title}: <span className="mono">{p.receipt}</span></li>)}</ul></div> : null}
        {wrote.length ? <div className="blk"><h3>What Loki wrote about the parts</h3><ul className="plainlist">{wrote.map((p) => <li key={`${p.wave}-${p.id}`} className="clip">{p.title}: <span className="mono">{p.note}</span></li>)}</ul></div> : null}
      </details>
      {still || ending || g.state === "finished" || (g.state === "unknown" && !g.opened_by.this_host) ? null : <StepIn g={g} {...acts} onStop={(t) => { const then = { ...g, wanted: "stopped" }; did.current = "stop"; setEffect({ t, ending: stopping(then) }); acts.onStopped?.(g); }} />}
      {g.change_id && g.parts.some((p) => p.run) ? <p className="note"><a href={href.work(g.change_id)} style={{ ...FG2, textDecoration: "underline" }}>All of its runs, as one piece of work</a></p> : null}
    </div>
  );
}

// ---- what the goal was given leave to do (GET /v1/grants?goal=) ----
const ACTION_WORDS: Record<string, string> = { "pr.open": "open a pull request", "deploy.preview": "deploy a preview", "package.add": "add a package" };
const actionWord = (a: string): string => ACTION_WORDS[a] ?? (a.startsWith("merge:") ? `merge into ${a.slice(6)}` : a);
/** One grant in a sentence: what it allows, what is left and when it ends. Pure. */
export function grantLine(gr: Grant, now = Date.now()): { say: string; live: boolean } {
  const left = Math.max(0, gr.limit - gr.used), ended = Date.parse(gr.until) <= now;
  const what = gr.actions.map(actionWord).join(", ") || "nothing";
  const money = gr.limit_usd === null ? "" : `, $${Math.max(0, gr.limit_usd - gr.used_usd).toFixed(2)} of $${gr.limit_usd.toFixed(2)} left`;
  if (gr.taken_back_at) return { say: `Allowed to ${what}. Taken back${gr.taken_back_by ? ` by ${gr.taken_back_by}` : ""}.`, live: false };
  if (ended) return { say: `Allowed to ${what}. It ended on ${gr.until.slice(0, 10)}.`, live: false };
  return { say: `Allowed to ${what} in ${gr.repos.join(", ") || "no repository"}: ${left} of ${gr.limit} left${money}. Ends ${gr.until.slice(0, 10)}.`, live: true };
}
const ACTIONS = ["pr.open", "deploy.preview", "package.add", "merge:main"];
function GiveForm({ goal, repo, onGiven }: { goal: string; repo: string; onGiven: () => void }) {
  const [open, setOpen] = useState(false), [actions, setActions] = useState<string[]>(["pr.open"]), [repos, setRepos] = useState(repo), [until, setUntil] = useState(""), [limit, setLimit] = useState("5"), [usd, setUsd] = useState("");
  const { busy, said, act } = useAct(onGiven);
  if (!open) return <div className="btns"><button type="button" className="btn" onClick={() => setOpen(true)}>Give leave</button></div>;
  const give = (): void => void act(async () => {
    const day = until.length === 10 ? `${until}T23:59:59Z` : until;
    await giveGrant({ goal, actions, repos: repos.split(",").map((x) => x.trim()).filter(Boolean), targets: [], until: day, limit: Number(limit), limit_usd: usd.trim() === "" ? null : Number(usd) });
    setOpen(false);
    return "Given.";
  });
  return (
    <div className="blk">
      <div className="fields">
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}><legend className="sub">What it may do</legend>
          {ACTIONS.map((a) => <label key={a} style={{ display: "block", fontSize: 13 }}><input type="checkbox" checked={actions.includes(a)} onChange={(e) => setActions(e.target.checked ? [...actions, a] : actions.filter((x) => x !== a))} /> {actionWord(a)}</label>)}
        </fieldset>
        <label>Repositories (comma separated)<input className="inp" value={repos} onChange={(e) => setRepos(e.target.value)} /></label>
        <label>Until (date)<input className="inp" type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></label>
        <label>How many times<input className="inp" type="number" min={1} value={limit} onChange={(e) => setLimit(e.target.value)} /></label>
        <label>Most to spend in dollars (optional)<input className="inp" type="number" min={0} value={usd} onChange={(e) => setUsd(e.target.value)} /></label>
      </div>
      <div className="btns"><button type="button" className="btn pri" disabled={busy || actions.length === 0 || until === "" || !(Number(limit) >= 1)} onClick={give}>Give</button><button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button></div>
      <Said said={said} />
    </div>
  );
}
/** Pure in its props: grants null is loading. */
export function GrantsView({ grants, error, goal, repo, onChanged }: { grants: Grant[] | null; error: string | null; goal: string; repo: string; onChanged: () => void }) {
  const { busy, said, act } = useAct(onChanged);
  const back = (id: string): void => void act(async () => { await takeBackGrant(id); return "Taken back."; });
  return (
    <div className="card"><h3>What it may do without asking</h3>
      {!grants ? (error ? <div className="err" role="alert">{error}</div> : <Loading what="Reading its leave" />) : grants.length === 0 ? <p className="plain">No limits were set here, so it opens pull requests as your policy says. Once you give leave, it opens them alone only inside what you gave; any other is a draft.</p> : (
        <ul className="plainlist">{grants.map((gr) => { const l = grantLine(gr); return <li key={gr.id}>{l.say} {l.live ? <button type="button" className="btn" disabled={busy} onClick={() => back(gr.id)}>Take back</button> : null}</li>; })}</ul>
      )}
      <Said said={said} />
      <GiveForm goal={goal} repo={repo} onGiven={onChanged} />
    </div>
  );
}
function Grants({ g }: { g: Goal }) {
  const [grants, setGrants] = useState<Grant[] | null>(null), [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    listGrants(g.program_id).then((x) => { if (live) { setGrants(x); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [g.program_id, again]);
  return <GrantsView grants={grants} error={error} goal={g.program_id} repo={g.repo} onChanged={() => setAgain((n) => n + 1)} />;
}

// ---- the page ----
/** Where "back" goes: the list the goal was opened from. */
export interface Back { href: string; label: string }
export interface GoalsViewProps extends Acts {
  list: Read<GoalsAnswer>; /** the goal in the address */ id: string; /** its folder, when two hold the same goal */ repo?: string | null; /** that goal, read on its own: its parts then carry their runs */ one?: Read<Goal> | null;
  now?: number; prs?: PrStates | null; codeOnly?: boolean; /** the goal on screen was set going again a moment ago */ going?: boolean; back: Back;
}
const away = (r: Read<unknown> | null | undefined): boolean => r?.status === 403;

export function GoalsView({ list, id, repo = null, one = null, prs = null, codeOnly = unprovenYet(), going = false, back, ...acts }: GoalsViewProps) {
  const row = pick(list.data?.programs ?? [], id, repo);
  const open = one?.data && (row ? keyOf(one.data) === keyOf(row) : one.data.program_id === id) ? one.data : row;
  const fresh = codeOnly ? <p className="note info" style={{ marginTop: 4 }}>{NEW_LINE}</p> : null;
  const gone = <a className="btn" href={back.href}>{back.label}</a>;
  if ((away(list) && !list.data) || (away(one) && !open)) return <section className="page"><div className="dwrap"><EmptyState say={NOT_HERE} next={gone} /></div></section>;
  return (
    <section className="detail" aria-label="The goal">
      {open ? <Detail key={keyOf(open)} g={open} prs={prs} going={going} back={back} {...acts}>{fresh}{one?.error ? <div className="note warn" role="status">Could not read this goal again. {one.error}</div> : null}</Detail>
        : (
          <div className="in"><a className="back" href={back.href}><Icon id="back" />{back.label}</a>
            {!one || (one.loading && !one.error) ? <Loading what="Reading the goal" rows={5} />
              : <EmptyState say={one.status === 404 ? "This goal is not shown on this machine now. Its folder may be gone, or a newer goal took its place." : one.error ?? "The goal could not be read."} next={<div className="btns" style={{ justifyContent: "center", marginTop: 0 }}>{gone}</div>} />}
          </div>
        )}
    </section>
  );
}

// ---- loading: each read asks the folders through the command line, so the list is read once a minute at most and an open goal every 20 s; what was read
// is kept while the Hub is open, so coming back to the page is instant ----
const LIST = "/v1/programs", LIST_MS = 60_000, ONE_MS = 20_000, NEVER: Read<never> = { data: null, error: null, status: 0, loading: false, at: 0 };
const pathOf = (id: string, repo: string | null): string => `${LIST}/${encodeURIComponent(id)}${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`;
let reads: Readonly<Record<string, Read<unknown>>> = {}, answered: Readonly<Record<string, string>> = {}, due: Due | null = null;
let version = 0;
const subs = new Set<() => void>(), queued = new Set<string>(), told = (): void => { version++; for (const f of subs) f(); };
const onChange = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
function read(path: string, every: number, force = false): void {
  const had = reads[path] ?? NEVER, at = Date.now(), put = (r: Partial<Read<unknown>>): void => { reads = { ...reads, [path]: { ...(reads[path] ?? NEVER), ...r } }; told(); };
  if (had.loading) { if (force) queued.add(path); return; } // asked for after something changed: the read on its way may be too old, so one more follows it
  if (!force && at - had.at < every) return;
  put({ loading: true });
  const end = (r: Partial<Read<unknown>>): void => { put({ ...r, loading: false, at }); if (queued.delete(path)) read(path, every, true); };
  hubGet<unknown>(path).then((data) => end({ data, error: null, status: 200 }), (e: unknown) => end(e instanceof HttpError ? { error: e.message, status: e.status, ...(e.status === 404 || e.code === "goal_stopped" ? { data: null } : {}) } : { error: "The Hub did not answer. Check that it is running, then try again.", status: 0 }));
}
/** A stop the route accepted, put into what was read before it, so the page does not say the goal is working until the next read is in. */
function patchStopped(g: Goal): void {
  const f = (x: Goal): Goal => (keyOf(x) === keyOf(g) ? { ...x, wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" } : x);
  reads = Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, !v.data ? v : { ...v, data: k === LIST ? { ...(v.data as GoalsAnswer), programs: (v.data as GoalsAnswer).programs.map(f) } : f(v.data as Goal) }])); told();
}
/** The questions answered on this page say so until the machine no longer lists them: a status takes a while, and a second, different answer would be stored too. */
const answerKey = (g: Goal, run: string): string => `${keyOf(g)} ${run}`;
const withAnswers = (g: Goal): Goal => (g.questions.some((q) => answerKey(g, q.run_id) in answered) ? { ...g, questions: g.questions.map((q) => { const a = answered[answerKey(g, q.run_id)]; return a === undefined ? q : { ...q, answered: a }; }) } : g);
/** A goal set going from New work (repo null: the dialog names repositories its own way) or continued here, which the machine may take some seconds to show:
 *  the page reads every DUE_EVERY until it does, and for DUE_FOR at most. */
interface Due { goal: string; repo: string | null; at: number }
const DUE_EVERY = 3_000, DUE_FOR = 120_000;
export function goalSetGoing(goal: string, repo: string | null = null): void { due = { goal: goal.trim(), repo, at: Date.now() }; told(); read(LIST, 0, true); }
/** That start was refused, or ended before a goal was opened. */
export function goalNotStarted(goal: string): void { if (due?.goal === goal.trim()) { due = null; told(); } }
const isDue = (d: Due | null, g: Pick<Goal, "goal" | "repo">): boolean => !!d && d.goal === g.goal.trim() && (d.repo === null || d.repo === g.repo);
const arrived = (d: Due, l: Read<GoalsAnswer>): boolean => l.at >= d.at && (l.data?.programs ?? []).some((g) => isDue(d, g) && !isStopped(g) && g.state !== "finished");

export function Goals({ tick, id, back }: { tick: number; id: string; back: Back }) {
  useSyncExternalStore(onChange, () => version);
  const [, setNow] = useState(Date.now), [prs, setPrs] = useState<PrStates | null>(null);
  const repo = useRoute().query?.["repo"] ?? null, raw = (reads[LIST] ?? NEVER) as Read<GoalsAnswer>, all = raw.data ? { ...raw, data: { ...raw.data, programs: raw.data.programs.map(withAnswers) } } : raw, goals = all.data?.programs ?? [];
  const row = pick(goals, id, repo), shown = pathOf(id, repo ?? (row && twice(row, goals) ? row.repo : null));
  const got = (reads[shown] ?? null) as Read<Goal> | null, one = got?.data ? { ...got, data: withAnswers(got.data) } : got, coming = due && (!arrived(due, raw) || (one?.data && isDue(due, one.data) && isStopped(one.data))) ? due : null; // both reads have to say so, or the open goal would look stopped again for a moment
  const look = useCallback((force = false): void => { read(LIST, LIST_MS, force); read(shown, ONE_MS, force); }, [shown]);
  useEffect(() => { look(); }, [tick, look]); // a run's event may mean a part changed; the waits above keep that to a read now and then
  useEffect(() => { const t = setInterval(() => { setNow(Date.now()); if (!document.hidden) look(); }, 30_000); return () => clearInterval(t); }, [look]); // a planner at work sends no run event
  useEffect(() => { if (!coming) return; const t = setInterval(() => { if (due && Date.now() - due.at > DUE_FOR) { due = null; told(); } else look(true); }, DUE_EVERY); return () => clearInterval(t); }, [coming, look]);
  useEffect(() => { if (due && !coming) { due = null; look(true); } }, [coming, look]); // it is there: the goal's own read follows
  const pr = one?.data?.pull_request?.url ?? null;
  useEffect(() => { if (!pr) return; let alive = true; getPrState().then((x) => { if (alive) setPrs(x); }).catch(() => undefined); return () => { alive = false; }; }, [pr, tick]);
  const acted = useCallback((): void => look(true), [look]);
  const onStopped = useCallback((g: Goal): void => { patchStopped(g); look(true); }, [look]);
  const onContinued = useCallback((g: Goal, going: boolean): void => { if (going) goalSetGoing(g.goal, g.repo); else goalNotStarted(g.goal); }, []);
  const onAnswered = useCallback((g: Goal, run: string, text: string): void => { answered = { ...answered, [answerKey(g, run)]: text }; told(); }, []);
  return <GoalsView list={all} id={id} one={one} prs={prs} repo={repo} back={back} going={!!coming && coming.repo !== null && isDue(coming, one?.data ?? row ?? { goal: "", repo: "" })} onStopped={onStopped} onContinued={onContinued} onAnswered={onAnswered} onActed={acted} />;
}
