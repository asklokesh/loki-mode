// The page of one goal (#goal/<id>), opened from its row in the work list: one goal handed over and worked on in parts. What waits for a person comes first, then what the goal promised and
// what is proven, its parts, its pull request, and how to tell it something or stop it. New file: no component owns a program (WorkList and Changes own runs).
// It reads GET /v1/programs and GET /v1/programs/:id, which read the program's own record through `loki status`; nothing is kept on either side.
// GoalsView is pure in its props, so tests/min/fixtures/control-goals.ts draws every state from fixed data; Goals loads.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { evidenceOf, REGISTRY } from "../../../../../loki-ts/src/cli/registry";
import { actOnGoal, getPrState, getRunDetail, giveGrant, HttpError, listGrantAsks, listGrants, startRun, STEER_MAX, steerLength, takeBackGrant, type Grant, type GrantAsk, type PrStates, type QuestionCard as Card } from "../api";
import { useAct, useStartWatch, useStops } from "../lib/data";
import { useLive } from "../lib/touch";
import { duration, goalWait, safeHttpsHref, type GoalRow } from "../lib/model";
import { hubGet, labelText, usd } from "../lib/pages";
import { href, useRoute } from "../lib/router";
import { GitHubCard } from "./GitHubCard";
import { RepoDoor } from "./AppDoor";
import { Button, Checkbox, ConfirmDialog, Fold, PageHead, Radio, TextArea, TextField } from "./Controls";
import { LabelWord, StateWord, type Weight } from "./LabelWord";
import { Mark } from "./Mark";
import { PlanStep } from "./PlanStep";
import { cardOf, firstSentence, hasMore } from "./QuestionCard";
import { choiceOptions, NO_CHOICE, RunChoices, type RunChoice } from "./RunChoices";
import { DataTable, type Column, type Group } from "./Table";
import { Empty, ErrorNote, FactList, LineBar, Loading, Note, Tag, type LineState, type WorkState, proofWord } from "./Status";
import { useFrame } from "./Shell";
import { dollarText } from "../lib/issues";

// ---- the routes' answers: the program object of `loki status --json` (loki-ts/src/commands/status.ts ProgramStatus) and what the Hub adds ----
export interface GoalPart {
  id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null; note: string | null;
  /** the verdict the part's receipt holds */ label?: string | null;
  /** the repository the part changes, in a goal of several; "." is the goal's own folder */ repo?: string;
  /** where the part runs, as the Hub reads it from its queue; waits: a person has something to do */ where?: { say: string; waits?: boolean; no_runner?: boolean } | null;
  /** the Hub's own row for the part's run, when it has one */ run?: { source_id: string; run_id: string; label: string | null } | null;
}
export interface GoalLine { id: string; text: string; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null }
/** The goal's ledger (loki-ts plan/ledger.ts goalLedger), as `loki status --json` prints it. A line is shown only by a landed order's proof, and left out only with a person's agreement. */
export interface LedgerLine {
  id: string; text: string; state: "shown" | "open" | "dropped"; shown_by?: { order: string; statement: string }; dropped?: { reason: string; agreed_by: string; at: string }; /** why Loki wants to leave it out; nobody has agreed yet */ proposed_drop?: string;
  /** the orders that carry it now */ carried_by: string[];
}
export interface Ledger { lines: LedgerLine[]; shown: number; open: number; dropped: number; asks: { total: number; open: { id: string; kind: string; text: string }[] }; days: number | null }
type WorkspaceChecks = { checked: false; held: string } | {
  checked: true; name: string; held: string | null;
  members: { id: string; base: string; head: string; expanded?: string }[];
  steps?: number;
  observations: { phase: "base" | "expanded" | "final" | "without" | "command" | "forward" | "reverse";
    service?: string; change?: "expand" | "update" | "retire"; without?: string; exit: number; result: "assertion" | "pass" | "unknown"; commits: Record<string, string> }[];
};
export interface Goal {
  workspace_checks?: WorkspaceChecks;
  origin?: string | null;
  /** present only for a goal that changes several repositories */ repos?: { name: string; parts_done: number; parts: number; pull_request: string | null; draft: boolean | null }[]; merge_order?: string[];
  /** the folders the Hub knows for the repository a held goal asks about */ repo_folders?: { name: string; folders: string[] } | null;
  /** absent from an older Loki, which keeps no ledger: the page then draws the promised lines */ ledger?: Ledger | null;
  program_id: string; goal: string; repo: string; change_id?: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null; parts: GoalPart[];
  /** lines: every promised line, with its words. Absent from an older Loki, which only counts them: the page then gives the counts and the dropped lines. */
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[]; lines?: GoalLine[] };
  /** answered: the answer given on this page, kept until the machine no longer lists the question (Goals below) */
  questions: { part: string; run_id: string; question: string; answer_with: string; answered?: string }[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string; pull_request?: { url: string; draft: boolean | null } | null;
  held?: string | null; /** what the record says it should be doing (stopped: a person or Loki stopped it, and only a person continues it), and why it stopped or is held */ wanted?: GoalRow["wanted"]; stop_reason?: string | null; /** its plan is shown and waits for a person's go */ plan_waits?: boolean; /** the list the goal is on, as the server decides it for every page */ bucket?: GoalRow["bucket"];
}
export interface GoalsAnswer { read_at: string; /** false: answered from an earlier read, and the Hub is reading again */ fresh?: boolean; programs: Goal[]; skipped: { repo: string; why: string }[] }
/** One goal in one folder: the same goal text in two folders is two goals with one id. */
const keyOf = (g: { program_id: string; repo: string }): string => `${g.program_id} ${g.repo}`;
const twice = (g: Goal, all: readonly Goal[]): boolean => all.some((x) => x.program_id === g.program_id && x.repo !== g.repo);
const pick = (gs: readonly Goal[], id: string | null, repo: string | null): Goal | null => gs.find((g) => g.program_id === id && (!repo || g.repo === repo)) ?? null;
/** One read. data stays while a newer read runs or fails, so nothing vanishes under the reader. */
export interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number }

// ---- what a goal is called and what it says, in words ----
const severalRepos = (g: Goal): boolean => (g.repos?.length ?? 0) > 1;
/** A repository's name in words: "." is the goal's own folder, and `<name>~contract` is the second step of one repository (knowledge/change_order.ts). */
const repoWords = (g: Goal, name: string): string => {
  const step = name.endsWith("~contract"), own = step ? name.slice(0, -"~contract".length) : name;
  return `${own === "." || own === "home" ? `${g.repo} (this folder)` : own}${step ? ", the contract step" : ""}`;
};
const partRepo = (g: Goal, p: GoalPart): string => (p.repo && p.repo !== "." ? repoWords(g, p.repo) : g.repo);
const s = (n: number): string => (n === 1 ? "" : "s");
/** The record's own reason in plain words: without the command it may end with. */
function stoppedLine(why: string | null | undefined): string {
  if (!why) return "Stopped: nothing is working on it now.";
  if (/^stopped by you\b/.test(why)) return "Stopped by you.";
  if (/^stopped by a signal\b/.test(why)) return "Stopped: the program working on it was ended.";
  const rounds = /^(\d+) rounds in a row closed no goal line/.exec(why)?.[1];
  return `Stopped: ${rounds ? `${rounds} rounds in a row proved nothing new` : firstSentence(why.replace(/\s*;.*$/s, "").replace(/\s*\(.*\)\s*$/s, "")).replace(/[.\s]+$/, "")}.`;
}
/** What the goal waits for a person to do: the one reading of it, for this page and for the goal's row (lib/model.ts goalWait). */
export { goalWait as waitsFor } from "../lib/model";
/** The questions nobody answered yet, here or anywhere. */
const openQuestions = (g: Goal): Goal["questions"] => g.questions.filter((q) => q.answered === undefined);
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
  const c = countOf(g), parts = liveParts(g), done = parts.filter((p) => p.state === "done").length, wait = goalWait(g), now = running(g);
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
  if (g.state === "finished" && g.workspace_checks?.held) return "Check the workspace record below before relying on these changes.";
  if (g.state === "finished") return countOf(g).changed ? "Nothing more will run. Look at the lines marked Check this before you rely on the result."
    : severalRepos(g) && g.repos!.some((r) => r.pull_request) ? "This goal is finished. Check each pull request on the code host to see whether it merged."
    : g.pull_request ? "This goal is finished. Check the pull request on the code host to see whether it merged." : "Nothing more will run. Each finished part below carries its own proof.";
  const wait = goalWait(g); if (wait) return wait.how;
  if (stopping(g)) return `No new part starts. When ${running(g).length === 0 ? "that step ends" : running(g).length === 1 ? "that part ends" : "those parts end"}, you can continue the goal.`;
  if (isStopped(g)) return "Continue it when you like. Finished parts are kept.";
  if (g.state === "unknown") return "Open the Hub on that computer to follow it.";
  const stuck = liveParts(g).filter((p) => p.where?.waits).length; // a part on a runner that a person has to help, listed under Waiting on you
  if (stuck) return `${stuck === 1 ? "One part waits" : `${stuck} parts wait`} for you. See Waiting on you below.`;
  return g.state === "waiting" ? "Nothing to do. It goes on by itself." : "Nothing to do now.";
}
/** The word and the mark of a goal that has no State mark of its own (finished, stopped, stopping, not known), and for the one that has. */
export function chipOf(g: Goal): { word: string; /** a person should look at it, or nothing moves */ weight?: Weight } {
  if (g.state === "finished") return g.acceptance.total > 0 && countOf(g).proven === g.acceptance.total ? { word: "Finished" } : { word: "Finished", weight: "look" };
  if (goalWait(g)) return { word: "Needs you", weight: "look" };
  if (stopping(g)) return { word: "Stopping", weight: "quiet" };
  if (isStopped(g)) return { word: "Stopped", weight: "quiet" };
  if (g.state === "running") return { word: "Running" };
  return g.state === "waiting" ? { word: "Waiting", weight: "quiet" } : { word: "Not known", weight: "quiet" };
}
/** What it cost so far. A run without a price is named, never counted as nothing. */
export function costOf(g: Goal): string {
  if (!g.cost_runs) return "no part has run yet";
  if (!g.cost_measured || g.usd_so_far === null) return "not measured";
  return g.cost_measured < g.cost_runs ? `${usd(g.usd_so_far)} (${g.cost_measured} of ${g.cost_runs} parts priced)` : usd(g.usd_so_far);
}
/** The registry's own word on long goals: code only until a real run is recorded (loki-ts/src/cli/registry.ts, `loki start --program`). */
export const unprovenYet = (): boolean => { const f = REGISTRY.find((c) => c.name === "start")?.flags?.find((x) => x.name === "--program"); return !f || evidenceOf(f).cls === "code-only"; };
const NEW_LINE = "Long goals are new: no run on a real project has been recorded yet. Each finished part carries its own proof.";
export const NOT_HERE = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.";

// ---- one goal ----
/** The part an id names: the one whose receipt is asked for, else the one that counts now (an id planned again in a later round is in the list twice). */
const partOf = (g: Goal, id: string, receipt?: string): GoalPart | undefined => { const ps = g.parts.filter((p) => p.id === id); return ps.find((p) => receipt && p.receipt === receipt) ?? ps.find((p) => p.state !== "superseded") ?? ps.at(-1); };
/** A part's name, linked to its run's page when the Hub has that run. */
const PartName = ({ p }: { p: GoalPart }) => (p.run ? <a href={href.run(p.run.source_id, p.run.run_id)}>{p.title}</a> : <>{p.title}</>);
/** The label of a part's result: the Hub's own when it has the run (it checks the receipt), else the receipt's. None while it has no result, and none for a
 *  lost part, whose proof was for work that is gone. */
const resultOf = (p: GoalPart): string | null => { const l = p.run?.label ?? p.label ?? null; return p.run_id && p.state !== "lost" && l && l.toUpperCase() !== "RUNNING" ? l : null; };
/** A line counted as proven whose proof the Hub found changed after it was sealed. */
const brokenProof = (g: Goal, l: GoalLine): boolean => l.state === "proven" && !!l.proven_by && tampered(partOf(g, l.proven_by.part, l.proven_by.receipt));
const tampered = (p: GoalPart | undefined): boolean => /^TAMPERED/i.test(p ? resultOf(p) ?? "" : "");
/** The Proof mark of a result label (the one display mapper, lib/model.ts through labelText); a label with no mark of its own is a Tag with its words. */
const ResultMark = ({ label }: { label: string }) => { const p = proofWord(labelText(label)); return p ? <LabelWord label={p} /> : <Tag>{labelText(label)}</Tag>; };
/** What came of an act, as a note; focus goes to it when the sender asks, so a screen reader hears it. */
const Told = ({ t, bad, hold }: { t: string; bad: boolean; hold?: RefObject<HTMLDivElement | null> }) => <div ref={hold} tabIndex={-1}><Note tone={bad ? "bad" : "ok"}>{t}</Note></div>;
/** One section of the goal's page. */
function Sect({ title, count, id, children }: { title: string; count?: string; id: string; children: ReactNode }) {
  return <section className="lk-sect" aria-label={title} data-testid={id}><h2>{title}{count ? <> <span className="lk-f3">{count}</span></> : null}</h2>{children}</section>;
}

type Impact = {
  workspace: string; seed: string; pin: string | null;
  affected: { repo: string; head: string | null; owners: { owner: string }[]; reasons: { repo: string; basis: string }[] }[];
  review: string[]; unconfirmed: string[];
};

export function ImpactReview({ preview, checked }: { preview: Impact; checked: boolean }) {
  return <div className="lk-field">
    <h3>Suggested scope for {preview.seed}</h3>
    <p>Review only. This preview adds no work to the plan.</p>
    {checked && <p role="status">The workspace still matches this preview.</p>}
    <ol>
      {preview.affected.map(item => <li key={item.repo} className="lk-long">
        <b>{item.repo}</b> <code>{item.head ?? "Revision unavailable"}</code>
        <p>Owners {item.owners.map(o => o.owner).join(", ") || "Unknown"}</p>
        {item.reasons.map(r => <p key={r.repo}>After {r.repo}. {r.basis}</p>)}
      </li>)}
    </ol>
    {preview.unconfirmed.length > 0 && <Note tone="warn">Unconfirmed checkouts. {preview.unconfirmed.join(", ")}. Check these before relying on the preview.</Note>}
    {preview.review.length > 0 && <><h3>Links and dependencies to review</h3>
      <ul>{preview.review.map((line, i) => <li className="lk-long" key={i}>{line}</li>)}</ul></>}
  </div>;
}

function WorkspaceReview({ goal }: { goal: Goal }) {
  const [options, setOptions] = useState<{ name: string; repos: string[] }[]>();
  const [preview, setPreview] = useState<Impact>();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const clear = () => { setPreview(undefined); setChecked(false); setError(""); };
  const load = async (selection?: string, pin?: string) => {
    clear();
    setBusy(true);
    try {
      const path = "/v1/workspace?" + new URLSearchParams({ impact: "1", goal: goal.program_id, repo: goal.repo });
      if (!selection) {
        const result = await hubGet<{ workspaces: { name: string; repos: string[] }[] }>(path);
        setOptions(result.workspaces);
      } else {
        const [workspace, seed] = JSON.parse(selection) as [string, string];
        const query = new URLSearchParams({ workspace, seed, ...(pin ? { pin } : {}) });
        const result = await hubGet<Impact>(path + "&" + query, { fresh: true, timeoutMs: 32_000 });
        if (result.workspace !== workspace || result.seed !== seed || (pin && result.pin !== pin)) throw new Error();
        setPreview(result);
        setChecked(!!pin);
      }
    } catch {
      setError(pin ? "The review could not be confirmed. Preview the workspace again." : "Workspace review unavailable. Check the local configuration and access.");
    } finally { setBusy(false); }
  };
  return <details>
    <summary className="lk-tap">Review workspace impact</summary>
    {!options ? <Button disabled={busy} onClick={() => void load()}>Find local workspaces</Button> :
      <form onSubmit={e => {
        e.preventDefault();
        const selection = new FormData(e.currentTarget).get("selection");
        if (typeof selection === "string" && selection) void load(selection);
      }}>
        <label>Workspace and starting repository
          <select name="selection" required disabled={busy} onChange={clear}>
            <option value="">Choose a repository</option>
            {options.flatMap(ws => ws.repos.map(seed => {
              const value = JSON.stringify([ws.name, seed]);
              return <option key={value} value={value}>{ws.name} / {seed}{seed === goal.origin ? " (goal repository)" : ""}</option>;
            }))}
          </select>
        </label>
        <Button type="submit" disabled={busy}>Preview impact</Button>
      </form>}
    {error && <p role="alert">{error}</p>}
    {preview && <ImpactReview preview={preview} checked={checked} />}
    {preview?.pin && <Button disabled={busy} onClick={() => void load(JSON.stringify([preview.workspace, preview.seed]), preview.pin!)}>Recheck revisions</Button>}
  </details>;
}

type WorkspaceReading = Extract<WorkspaceChecks, { checked: true }>["observations"][number];

function workspaceLabel(o: WorkspaceReading, index: number) {
  switch (o.phase) {
    case "base": return "Base";
    case "expanded": return "Before contract removal";
    case "final": return "Final";
    case "command": return "Integration command";
    case "without": return `Without the change in ${o.without}`;
    case "forward":
    case "reverse": {
      const undo = o.phase === "reverse";
      if (!o.service) return !undo && !index ? "Starting versions" : "Unidentified step";
      if (o.change === "retire") return `${undo ? "Restore" : "Remove"} the old interface in ${o.service}`;
      if (o.change === "expand") return `${undo ? "Remove" : "Add"} the new interface in ${o.service}`;
      return `${undo ? "Revert" : "Update"} ${o.service}`;
    }
    default: return "Other check";
  }
}

function WorkspaceRecord({ checks }: { checks: WorkspaceChecks }) {
  if (!checks.checked) return <Sect title="Workspace checks" id="goal-workspace"><Note tone="warn">{checks.held}</Note></Sect>;
  const goal = checks.observations.filter((r) => r.phase !== "forward" && r.phase !== "reverse");
  const upgrade = checks.observations.filter((r) => r.phase === "forward");
  const rollback = checks.observations.filter((r) => r.phase === "reverse");
  const phased = !!(checks.steps || upgrade.length || rollback.length);
  const group = (title: string, rows: WorkspaceReading[], due?: number) => {
    const missing = Math.max(0, (due ?? rows.length) - rows.length);
    return <>
      {phased ? <h3 className="lk-line">{title}</h3> : null}
      {rows.length ? <ol className="lk-left" aria-label={title}>{rows.map((o, i) => {
        const expectFailure = o.phase === "base" || o.phase === "without";
        const outcome = o.result === "assertion" && o.exit === 1 ? expectFailure ? "Failed as expected" : "Failed" : o.result === "pass" && o.exit === 0 ? expectFailure ? "Unexpected pass" : "Passed" : "Unconfirmed";
        return <li key={i}><span className="lk-f3">{i + 1}</span><details className="lk-long">
          <summary className="lk-tap">{workspaceLabel(o, i)}</summary>
          <p className="lk-sm lk-f2">Exit code {o.exit}</p>
          {checks.members.map((m) => <p key={m.id}>{m.id} <code>{o.commits[m.id] ?? "Not recorded"}</code></p>)}
        </details><span className="lk-sm">{outcome === "Passed" || outcome === "Failed as expected" ? outcome : <b>{outcome}</b>}</span></li>;
      })}</ol> : null}
      {missing ? <p className="lk-f2">{missing} {missing === 1 ? "step was" : "steps were"} not checked.</p> : null}
    </>;
  };
  return <Sect title="Workspace checks" id="goal-workspace">
    <p className="lk-long"><b>{checks.name}</b> · Signed record checked · {checks.members.length} {checks.members.length === 1 ? "repository" : "repositories"}</p>
    {checks.held ? <Note tone="warn">Held. {checks.held}</Note> : null}
    {checks.observations.length ? group("Goal checks", goal) : <p className="lk-f2">No workspace test was recorded.</p>}
    {phased ? <>
      <p className="lk-f2">Loki tested these versions together on local copies. Open a step to see the exact commits.</p>
      {group("Upgrade", upgrade, checks.steps ? checks.steps + 1 : undefined)}
      {group("Rollback", rollback, checks.steps)}
    </> : null}
    <details className="lk-long"><summary className="lk-tap">Commits by repository</summary>
      {checks.members.map((m) => <div key={m.id}><b>{m.id}</b><p>Base <code>{m.base}</code></p>{m.expanded ? <p>Before contract removal <code>{m.expanded}</code></p> : null}<p>Final <code>{m.head}</code></p></div>)}
    </details>
  </Sect>;
}

/** The marks of a list of lines: a mark, the words, the state, and under them why. */
function LineList({ rows, label }: { rows: { id: string; bar: LineState; text: string; word: ReactNode; why?: ReactNode }[]; label: string }) {
  return (
    <ul className="lk-left" aria-label={label} data-testid="goal-lines">
      {rows.map((r) => <li key={r.id}><LineBar state={r.bar} /><div><span>{r.text}</span>{r.why ? <p className="lk-f2 lk-sm">{r.why}</p> : null}</div><span className="lk-sm">{r.word}</span></li>)}
    </ul>
  );
}
function Promises({ g }: { g: Goal }) {
  const a = g.acceptance, n = countOf(g), lines: GoalLine[] | null = a.lines ?? null, over = g.state === "finished";
  const say: Record<GoalLine["state"], string> = { proven: "Proven", open: over ? "Not proven" : "Not proven yet", dropped: "Dropped" };
  const rows = lines ?? a.dropped.map((d): GoalLine => ({ ...d, state: "dropped", proven_by: null }));
  return (
    <Sect title="What the goal promised" id="goal-promises" count={a.total ? `${n.proven} of ${n.total} proven${n.changed ? `, ${n.changed} to check` : ""}` : undefined}>
      {a.total === 0 ? <p className="lk-f2">{over ? "No line was written down for this goal." : "Loki writes the lines here when it plans the first parts."}</p>
        : lines ? null : <p className="lk-f2">{n.open ? `${n.open} ${n.open === 1 ? "line is" : "lines are"} not proven${over ? "" : " yet"}. ` : ""}The words of each line are in the goal's own record, named under Details.</p>}
      {rows.length ? <LineList label="What the goal promised" rows={rows.map((l) => {
        const by = l.proven_by ? partOf(g, l.proven_by.part, l.proven_by.receipt) : undefined, broken = brokenProof(g, l);
        return {
          id: l.id, text: l.text, bar: broken ? "failed" : l.state === "proven" ? "proven" : l.state === "dropped" ? "unchecked" : "not",
          word: broken ? "Check this" : say[l.state],
          why: l.state === "proven" ? <>{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Proven by "}{by ? <PartName p={by} /> : "an earlier part"}</>
            : l.state === "dropped" ? (l.reason ? `Why: ${l.reason}` : "No reason was written down.") : undefined,
        };
      })} /> : null}
    </Sect>
  );
}

/** What an order that carries a line is doing, in words. */
const ORDER_WORD: Record<GoalPart["state"], string> = { done: "is done", running: "is being built now", held: "needs another try", lost: "is planned again", superseded: "was planned again", "not started": "has not started" };
/** An order of a line: its title, the page of its run, and the signed statement of what it proved. */
function Order({ g, id, statement }: { g: Goal; id: string; statement?: string }) {
  const p = partOf(g, id, statement);
  if (!p) return <>an order this page does not know ({id})</>;
  return <><PartName p={p} />{statement && p.run ? <> (<a href={href.run(p.run.source_id, p.run.run_id, "proof")}>its statement</a>)</> : null}</>;
}
function ledgerRow(g: Goal, l: LedgerLine): { id: string; bar: LineState; text: string; word: ReactNode; why: ReactNode } {
  const broken = !!l.shown_by && tampered(partOf(g, l.shown_by.order, l.shown_by.statement));
  const asks = l.state === "open" && !!l.proposed_drop;
  const word = broken ? "Check this" : l.state === "shown" ? "Shown" : l.state === "dropped" ? "Left out" : asks ? "Needs you" : g.state === "finished" ? "Not shown" : "Not shown yet";
  const orders = l.carried_by.filter((id) => partOf(g, id));
  const why = (
    <>
      {l.state === "shown" && l.shown_by ? <>{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Shown by "}<Order g={g} id={l.shown_by.order} statement={l.shown_by.statement} /></> : null}
      {l.state === "dropped" ? `${l.dropped?.reason ? `Why: ${l.dropped.reason.replace(/[.\s]+$/, "")}. ` : ""}Agreed by ${l.dropped?.agreed_by ?? "a person"}${l.dropped?.at ? ` on ${l.dropped.at.slice(0, 10)}` : ""}.` : null}
      {asks ? <>Loki proposes to leave it out: {l.proposed_drop!.replace(/[.\s]+$/, "")}. It stays until you agree. </> : null}
      {l.state === "open" && orders.length ? orders.map((id, i) => <span key={id}>{i ? "; " : ""}<Order g={g} id={id} /> {ORDER_WORD[partOf(g, id)!.state]}</span>) : null}
      {l.state === "open" && !orders.length && !asks ? "No order carries it yet." : null}
    </>
  );
  return { id: l.id, text: l.text, word, why, bar: broken ? "failed" : l.state === "shown" ? "proven" : l.state === "dropped" ? "unchecked" : "not" };
}
/** The goal line by line, from its ledger: what is shown and by which order, what is left and who works on it, what was left out and who agreed. */
function LedgerLines({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const total = ledger.shown + ledger.open + ledger.dropped;
  const rank = { open: 0, shown: 1, dropped: 2 } as const;
  const lines = [...ledger.lines].sort((a, b) => Number(!!b.proposed_drop) - Number(!!a.proposed_drop) || rank[a.state] - rank[b.state]);
  return (
    <Sect title="The goal, line by line" id="goal-ledger" count={total ? `${ledger.shown} of ${total} shown` : undefined}>
      <p className="lk-f2">{total === 0 ? (g.state === "finished" ? "No line was written down for this goal." : "Loki writes the lines here before it plans the first orders.")
        : `${ledger.open ? `${ledger.open} ${ledger.open === 1 ? "line is" : "lines are"} left` : "Nothing is left"}${ledger.dropped ? `, and ${ledger.dropped} ${ledger.dropped === 1 ? "was" : "were"} left out with agreement` : ""}.`}</p>
      {lines.length ? <LineList label="The goal, line by line" rows={lines.map((l) => ledgerRow(g, l))} /> : null}
    </Sect>
  );
}
/** Who has to do something for the goal to go on, now. The answers themselves are given below, or on Needs you with everything else that waits. */
function Needed({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const wait = goalWait(g);
  const asks = g.state === "finished" || isStopped(g) ? [] : ledger.asks.open.filter((a) => a.kind !== "repository" && a.kind !== "hold");
  const drops = ledger.lines.filter((l) => l.proposed_drop).length;
  const said = asks.filter((a) => a.kind !== "drop").map((a) => a.text);
  const you = wait !== null || asks.length > 0;
  const words = [wait ? `${wait.say.charAt(0).toUpperCase()}${wait.say.slice(1)}` : "", wait?.kind !== "ask" && asks.some((a) => a.kind === "drop") ? `${drops || 1} line${s(drops || 1)} Loki wants to leave out` : ""].filter(Boolean).join(", and ");
  return (
    <Sect title="Who is needed now" id="goal-needed">
      {!you ? <p className="lk-f2">{g.state === "finished" ? "Nobody. The goal is finished." : isStopped(g) ? "Nobody, until someone continues it." : "Nobody. It goes on by itself."}</p> : <>
        <p><b>You.</b> {words || (g.plan_waits ? "Its plan needs your go" : "Loki asked something about the goal")}.</p>
        {said.length ? <ul className="lk-left" aria-label="What Loki asked">{said.map((t) => <li key={t}><span>{t}</span><span /></li>)}</ul> : null}
        <div><Button href={href.home()}>Everything waiting on you</Button></div>
      </>}
    </Sect>
  );
}

const GROUPS: { name: string; /** once the goal is finished */ over?: string; /** while it is stopped */ still?: string; has: GoalPart["state"][] }[] = [
  { name: "Running", still: "Stopped midway", has: ["running"] }, { name: "Done", has: ["done"] },
  { name: "Not started", has: ["not started"] }, { name: "Needs another try", over: "Left out of the result", has: ["held", "lost"] },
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
const sentenceCase = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
const partId = (p: GoalPart): string => `${p.wave}-${p.id}`;
function Parts({ g }: { g: Goal }) {
  const live = liveParts(g), done = live.filter((p) => p.state === "done").length, again = g.parts.length - live.length;
  const groups: Group<GoalPart>[] = GROUPS.flatMap(({ name, over, still, has }) => { const ps = live.filter((p) => has.includes(p.state)); return ps.length ? [{ id: name, label: (g.state === "finished" ? over : isStopped(g) ? still : null) ?? name, count: ps.length, rows: ps }] : []; });
  const columns: Column<GoalPart>[] = [
    { key: "title", label: "Part", cell: (p) => <span className="lk-cut"><PartName p={p} /></span> },
    ...(severalRepos(g) ? [{ key: "repo", label: "Repository", w: 160, cell: (p: GoalPart) => <span className="lk-f2 lk-cut">{partRepo(g, p)}</span> }] : []),
    ...(live.some((p) => p.where) ? [{ key: "where", label: "Runs on", w: 220, cell: (p: GoalPart) => <span className="lk-f2">{p.where?.say}</span> }] : []),
    { key: "result", label: "Result", w: 150, cell: (p) => { const l = resultOf(p); return l ? <ResultMark label={l} /> : null; } },
    { key: "note", label: "Why", from: 1280, cell: (p) => <span className="lk-f2 lk-cut">{noteOf(g, p)}</span> },
  ];
  return (
    <Sect title="Parts" id="goal-parts" count={live.length ? `${done} of ${live.length} done` : undefined}>
      <DataTable label="Parts of the goal" columns={columns} rows={live} rowId={partId} groups={groups.length ? groups : undefined} wrap
        summary={(p) => ({ title: p.title, facts: `${p.where?.say ?? noteOf(g, p) ?? (resultOf(p) ? labelText(resultOf(p)) : sentenceCase(p.state))} · ${partRepo(g, p)}`, href: p.run ? href.run(p.run.source_id, p.run.run_id) : undefined })}
        empty={<p className="lk-f2">{g.state === "finished" ? "No part was recorded." : "Loki is still planning. Each part shows here as soon as it is planned."}</p>} />
      {again ? <p className="lk-f3 lk-sm">{again} earlier part{s(again)} {again === 1 ? "was" : "were"} planned again and {again === 1 ? "is" : "are"} not listed.</p> : null}
    </Sect>
  );
}

/** Every repository of a goal of several, with its parts and its pull request, and the order to merge them in. */
function Repositories({ g, prs }: { g: Goal; prs: PrStates | null }) {
  if (!severalRepos(g)) return null;
  type Row = NonNullable<Goal["repos"]>[number];
  const done = (r: Row): string => `${r.parts_done} of ${r.parts} part${s(r.parts)} done`;
  const pr = (r: Row): ReactNode => {
    if (!r.pull_request) return "Not opened yet";
    const to = safeHttpsHref(r.pull_request);
    return to ? <a href={to} target="_blank" rel="noreferrer">View pull request</a> : "Link unavailable";
  };
  const order = g.merge_order ?? [];
  const stateOfPr = (r: Row | undefined): string | null => (r?.pull_request ? prs?.states[r.pull_request]?.state ?? null : null);
  // advice for the person who merges: it changes no draft state and holds nothing back
  const turn = (r: Row): string | null => {
    const at = order.indexOf(r.name), now = stateOfPr(r);
    if (at < 0 || !r.pull_request || !prs) return null;
    if (now === "merged") return "Merged.";
    const before = order.slice(0, at).reverse().find((n) => { const x = g.repos!.find((q) => q.name === n); return x !== undefined && (x.pull_request ? stateOfPr(x) !== "merged" : g.state !== "finished"); }); // a finished goal has nothing to merge where it opened no pull request
    if (now === "closed") return "Closed without merging.";
    if (before !== undefined) return `Merge after ${repoWords(g, before)}.`;
    if (now !== "open") return null;
    return r.draft === false ? "Merge this one now." : "Next in order. Check whether the pull request is still a draft.";
  };
  const columns: Column<Row>[] = [
    { key: "name", label: "Repository", cell: (r) => <span className="lk-cut">{repoWords(g, r.name)}</span> },
    { key: "parts", label: "Parts", w: 150, cell: done },
    { key: "pr", label: "Pull request", w: 150, cell: pr },
    ...(g.repos!.some((r) => turn(r)) ? [{ key: "turn", label: "Turn", w: 220, cell: (r: Row) => <span className="lk-f2">{turn(r)}</span> }] : []),
  ];
  return (
    <Sect title="Repositories of this goal" id="goal-repos">
      <DataTable label="Repositories of this goal" columns={columns} rows={g.repos!} rowId={(r) => r.name} wrap
        summary={(r) => ({ title: repoWords(g, r.name), facts: [turn(r), done(r)].filter(Boolean).join(" · "), right: pr(r) })} />
      {order.length > 1 ? <p>Planned merge order: {order.map((n) => repoWords(g, n)).join(", then ")}. Check the code host for the result of each merge.</p> : null}
    </Sect>
  );
}

/** Which button of the page is the one filled button: the plan's Go, else Continue, else the answer. */
export type Lead = "plan" | "continue" | "answer" | null;
/** What waits for a person: one question at a time with its answers, the others named below it. The answer goes into the goal's own record, where the next
 *  round reads it (a part's run is never started again by hand, so this is not the run page's QuestionCard, which does that). */
function Waiting({ g, lead, onActed, onAnswered }: { g: Goal; lead: Lead } & Pick<Acts, "onActed" | "onAnswered">) {
  const [at, setAt] = useState<string | null>(null), wait = goalWait(g), qs = wait ? g.questions : g.questions.filter((x) => x.answered !== undefined);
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
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean; on: string } | null>(null), said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  const [used, setUsed] = useState<string | null>(null);
  const takeFolder = async (name: string, dir: string): Promise<void> => {
    setBusy(true); setMsg(null);
    try { await post(g, "answer", { folder: { name, dir } }); setUsed(g.held ?? name); setMsg({ t: `Loki uses ${dir} for ${name} when the goal goes on. Continue the goal below.`, bad: false, on: "" }); onActed?.(); }
    catch (e) { setMsg({ t: (e as Error).message, bad: true, on: "" }); } finally { setBusy(false); }
  };
  const stuck = liveParts(g).filter((p) => p.where?.waits);
  const onRunners = stuck.length ? (
    <ul className="lk-left" aria-label="Parts that wait for you">{stuck.map((p) => <li key={partId(p)}><span>{`Part ${p.title}: ${p.where!.say}`}</span>{p.where!.no_runner ? <Button kind="plain" small className="lk-tap" href={href.hub("runners")}>Runners</Button> : null}</li>)}</ul>
  ) : null;
  // a sign-in, credit or the limit: the card above says what to do, and the one below does it
  if (!msg && !q && wait?.kind !== "folder") return onRunners ? <Sect title="Waiting on you" id="goal-waiting">{onRunners}</Sect> : null;
  const note = msg && (!msg.bad || !q || msg.on === on) ? <Told hold={said} bad={msg.bad} t={on && msg.on !== on ? "Your answer to the question before this one was sent." : msg.t} /> : null;
  if (!q) {
    const [what, how] = (g.held ?? "").split(/ Tell Loki where its checkout is: /), cmd = how?.replace(/, then run loki start$/, ""), up = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);
    const known = g.held && g.repo_folders?.folders.length ? g.repo_folders : null;
    return (
      <Sect title="Waiting on you" id="goal-waiting">
        {!wait ? (stuck.length ? null : <p className="lk-f2">Nothing more now.</p>) : <p>{up(g.held ? what! : wait.say)}{g.held ? "" : "."}</p>}
        {known && used !== g.held ? <>
          <p>A part names the repository {known.name}. The Hub knows these folders for it on this machine.</p>
          <div className="lk-line" role="group" aria-label={`Folders for ${known.name}`}>{known.folders.map((dir) => <Button key={dir} disabled={busy} onClick={() => void takeFolder(known.name, dir)}>Use {dir}</Button>)}</div>
        </> : null}
        {cmd && !known ? <><p>Tell Loki where that repository is. Run this in the goal's folder, with the other folder's path filled in:</p><pre className="lk-code">{cmd}</pre></> : null}
        {note}
        {onRunners}
      </Sect>
    );
  }
  const part = partOf(g, q.part), rest = openQuestions(g).filter((x) => x !== q), c = card?.id === q.run_id ? card.card : null, choices = c?.choices ?? [], typed = own || text !== "" || !(choices.length || c?.decidable);
  const send = async (body: { text: string } | { decide: true }): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const { applies } = await post(g, "answer", { run_id: q.run_id, ...body }); setMsg({ t: `${"decide" in body ? "Loki will decide, and tells you what it chose." : "Your answer was sent."} ${applies ?? ""}`.trim(), bad: false, on: q.run_id }); onAnswered?.(g, q.run_id, "decide" in body ? "Let Loki decide" : body.text); onActed?.(); }
    catch (e) { setMsg({ t: (e as Error).message, bad: true, on: q.run_id }); } finally { setBusy(false); }
  };
  return (
    <Sect title="Waiting on you" id="goal-waiting">
      {part ? <p className="lk-f2 lk-sm">About the part: {part.title}</p> : null}
      <p><b>{c?.summary ?? q.question}</b></p>
      {q.answered !== undefined ? <p>You answered: <b>{q.answered}</b></p> : <>
        {choices.length || c?.decidable ? (
          <div className="lk-line" role="group" aria-label="Answers to choose from">
            {choices.map((x) => <Button key={x} disabled={busy} onClick={() => void send({ text: x })}>{x}</Button>)}
            {c?.decidable ? <Button kind={choices.length || lead !== "answer" ? "quiet" : "main"} disabled={busy} onClick={() => void send({ decide: true })}>Let Loki decide</Button> : null}
          </div>
        ) : null}
        {c?.decidable ? <p className="lk-help">Let Loki decide: it picks the safest option from the goal and the project, and tells you what it chose.</p> : null}
        {typed ? (
          <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) void send({ text: text.trim() }); }}>
            <TextArea label="Your answer" kind="text" value={text} onChange={(e) => write({ text: e.target.value })} placeholder="Say it in a sentence or two" />
            <div><Button type="submit" kind={lead === "answer" ? "main" : "quiet"} disabled={busy || !text.trim()}>Send the answer</Button></div>
          </form>
        ) : <div><Button kind="plain" small className="lk-tap" disabled={busy} onClick={() => write({ own: true })}>Write your own answer</Button></div>}
      </>}
      {c && hasMore(c) ? <details><summary className="lk-tap">Details</summary><pre className="lk-code">{c.details}</pre></details> : null}
      {note}
      {onRunners}
      {rest.length ? (
        <div><h3 className="lk-label">Also waiting</h3>
          <ul className="lk-left" aria-label="Also waiting">{rest.map((x) => <li key={x.run_id}><span>{x.question}</span><Button kind="plain" small className="lk-tap" disabled={busy} onClick={() => setAt(x.run_id)} aria-label={`Answer this one: ${x.question}`}>Answer this one</Button></li>)}</ul>
        </div>
      ) : null}
    </Sect>
  );
}

const post = (g: Goal, verb: "steer" | "answer" | "stop", body: object): ReturnType<typeof actOnGoal> => actOnGoal(g.program_id, verb, g.repo, body);

/** What a person did, for the loader: stopped it, set it going again (null: that start was refused), answered a question, sent the plan a go or a change, or anything else worth reading again for. */
interface Acts { onStopped?: (g: Goal) => void; onContinued?: (g: Goal, going: boolean) => void; onAnswered?: (g: Goal, run: string, text: string) => void; onPlanSent?: (g: Goal) => void; onActed?: () => void }

const AMOUNT = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/; // what POST /v1/start takes (server/spawn.ts BUDGET)
/** Continue a stopped goal. The goal's record keeps its parts and its answers, not the limit, the provider or the models of the start before: they are asked
 *  for again here, and a goal held at its limit does not go on until a person sets a new one or says there is none. */
function Continue({ g, going, lead, onContinued, onActed }: { g: Goal; /** set going a moment ago, and the machine has not said so yet */ going: boolean; lead: Lead } & Acts) {
  const sw = useStartWatch(), wait = goalWait(g), spent = wait?.kind === "limit", left = openQuestions(g).length;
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
    <form className="lk-sect lk-read" aria-label="Continue this goal" data-testid="goal-continue" onSubmit={(e) => { e.preventDefault(); if (ready) void goOn(); }}>
      <h2>Continue this goal</h2>
      <p>It goes on where it stopped. {!left ? "Parts that are done are not done again." : wait ? "Answer the question first, or it stops there again." : `It left ${left} question${s(left)} open: continue it first, then answer here.`}</p>
      <TextField label={spent ? "New limit, in USD" : "Stop at this cost (USD)"} width="s" inputMode="decimal" value={limit} disabled={none} onChange={(e) => setLimit(e.target.value)} placeholder={spent ? "More than before" : "No limit"}
        error={wrong ? "Write the limit as an amount in dollars, such as 5 or 7.50." : undefined}
        help={spent ? `What was spent under the old limit counts toward the new one, so set more than that one. Cost so far: ${costOf(g)}.` : "A limit you set before is not carried over, so set it again here if you want one. What was spent under it still counts."} />
      {spent ? <Checkbox label="Go on with no limit" checked={none} onChange={setNone} /> : null}
      <details><summary className="lk-tap">Provider and models</summary>
        <p className="lk-f2">A provider or a model you chose before is not carried over either. Default is what this folder is set up to use.</p>
        <div className="lk-sect"><RunChoices value={choice} onChange={setChoice} /></div>
      </details>
      <div><Button type="submit" kind={lead === "continue" ? "main" : "quiet"} busy={busy} disabled={!ready}>{busy ? "Continuing" : "Continue"}</Button></div>
      {sw.view || going ? <Told bad={bad} t={sw.view && (bad || sw.view.phase === "queued") ? sw.view.text : "Continuing. Loki reads where it stopped, and the next part shows here when it starts."} /> : null}
    </form>
  );
}
/** Tell a goal at work something, or stop it. onStop: it was stopped, and what the route says that does. */
// loaded on asking, so this page does not pull in the runners page
const StopDialog = lazy(() => import("./Runners").then((m) => ({ default: m.StopEverything })));

function StepIn({ g, onStop, onActed }: { g: Goal; onStop: (effect: string) => void } & Acts) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [stopping, setStopping] = useState(false), { mayStop } = useStops(0);
  const n = steerLength(text), over = n > STEER_MAX;
  const act = async (f: () => Promise<string | null>): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const t = await f(); setMsg(t ? { t, bad: false } : null); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); setAsking(false); }
  };
  return (
    <Sect title="Step in" id="goal-step-in">
      <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !over && !busy) void act(async () => { const { applies } = await post(g, "steer", { text: text.trim() }); setText(""); onActed?.(); return `Sent. ${applies ?? "Read before the next round of parts."}`; }); }}>
        <TextArea label="Tell it something" kind="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two"
          error={over ? `That is ${n} characters. Shorten it to ${STEER_MAX} to send it.` : undefined} help="Read before the next round of parts." />
        <div className="lk-line"><Button type="submit" disabled={busy || over || !text.trim()}>Send</Button><Button kind="harm" icon="pause" disabled={busy} onClick={() => { setMsg(null); setAsking(true); }}>Stop</Button>{mayStop && g.parts.some((q) => q.where) ? <Button kind="harm" icon="stop" disabled={busy} onClick={() => setStopping(true)}>Stop on every runner</Button> : null}</div>
      </form>
      {asking ? <ConfirmDialog title="Stop this goal?" say="No new part starts. A part that is running finishes its own work first." verb="Stop the goal" busy={busy} onClose={() => setAsking(false)} onConfirm={() => void act(async () => { onStop((await post(g, "stop", {})).effect ?? ""); return null; })} /> : null}
      {stopping ? <Suspense fallback={null}><StopDialog scope={{ kind: "goal", target: g.program_id, name: g.goal }} onClose={() => setStopping(false)} /></Suspense> : null}
      {msg ? <Told t={msg.t} bad={msg.bad} /> : null}
    </Sect>
  );
}

/** LOKI_PLAN_WAIT=go: the goal is held with its plan shown, and nothing works on it until somebody says go. */
export const planHeld = (g: Goal): boolean => isStopped(g) && g.wanted === "held" && g.plan_waits === true;
/** The goal's page draws the plan step: while the goal goes on, and when it is held by its plan. */
export const showsPlan = (g: Goal): boolean => g.state !== "finished" && (!isStopped(g) || planHeld(g));
/** The State mark of a goal that has one of the six states; a goal that finished, stopped or is not known is marked by a Tag (stateTag). */
const stateOf = (g: Goal): WorkState | null => (g.state === "finished" || stopping(g) || isStopped(g) ? null : goalWait(g) ? "waiting" : g.state === "running" ? "running" : g.state === "waiting" ? "waiting" : null);
/** What the goal's Details hold: the record, in the machine's own words, and each part's receipt. Pure; drawn only while Details are open. */
export function GoalRecord({ g, codeOnly }: { g: Goal; codeOnly: boolean }) {
  const o = g.opened_by, kept = g.parts.filter((p) => p.receipt), wrote = g.parts.filter((p) => p.note), still = isStopped(g);
  return (
    <>
      <FactList items={[
        ["Preview", codeOnly ? NEW_LINE : ""], ["Cost so far", costOf(g)], ["Time", g.elapsed_s === null ? "no part has started yet" : `${duration(g.elapsed_s)} since the first part started`],
        ["Rounds", `${g.wave} planned; a round is a set of parts planned together`], ["From people", g.answers ? `${g.answers} answer${s(g.answers)} or direction${s(g.answers)} given` : "no answer or direction given yet"],
        ["Started by", `${o.this_host ? "this computer" : "another computer"} (${o.host}), process ${o.pid}${o.alive === true ? ", working now" : o.alive === false ? ", no longer running" : ""}`],
        ["Record", g.record], ["Next, from the command line", g.next], ["Recorded reason", g.stop_reason && g.state !== "finished" ? g.stop_reason : ""],
        ["Continue it from a terminal", still ? "loki start --program with the same goal, in its folder" : ""],
      ]} />
      {kept.length ? <div><h3 className="lk-label">Receipts</h3><ul className="lk-left" aria-label="Receipts">{kept.map((p) => <li key={partId(p)}><span className="lk-long">{p.title}: <code>{p.receipt}</code></span><span /></li>)}</ul></div> : null}
      {wrote.length ? <div><h3 className="lk-label">What Loki wrote about the parts</h3><ul className="lk-left" aria-label="What Loki wrote about the parts">{wrote.map((p) => <li key={partId(p)}><span>{p.title}: <code>{p.note}</code></span><span /></li>)}</ul></div> : null}
    </>
  );
}
function Detail({ g, prs, going, back, notes, codeOnly, ...acts }: { g: Goal; prs: PrStates | null; going: boolean; back: Back; notes?: ReactNode; codeOnly: boolean } & Acts) {
  // What a stop does, in the route's words, for as long as it is true; the focus goes there, because the button that had it is gone. The same when a goal goes on.
  const [effect, setEffect] = useState<{ t: string; ending: boolean } | null>(null), now = useRef<HTMLParagraphElement>(null), ending = stopping(g), still = isStopped(g), did = useRef<"stop" | "go" | null>(null);
  useEffect(() => {
    if ((did.current === "stop" || (did.current === "go" && !still)) && (!document.activeElement || document.activeElement === document.body)) now.current?.focus();
    if (going) did.current = "go"; else if (!still || did.current === "stop") did.current = null;
  }, [effect, still, going]);
  const heldPlan = planHeld(g), lead: Lead = g.plan_waits && showsPlan(g) ? "plan" : still ? "continue" : goalWait(g)?.kind === "question" ? "answer" : null;
  const [more, setMore] = useState(false);
  const chip = chipOf(g), whole = g.goal.trim(), title = firstSentence(whole, 180), rest = whole.startsWith(title) ? whole.slice(title.length).trim() : whole, o = g.opened_by, mark = stateOf(g), n = countOf(g), pr = safeHttpsHref(g.pull_request?.url);
  useFrame({ title, repo: g.repo });
  const next = <p ref={now} tabIndex={-1}>{effect?.t && effect.ending === ending && (ending || still) ? effect.t : nextOf(g)}</p>;
  return (
    <div className="lk-split" data-testid="goal-page">
      <PageHead title={title} state={mark ?? undefined} seal={<Mark size="page" state={mark ?? (g.state === "finished" ? "ready" : "queued")} proven={n.proven} total={n.total} label={n.changed ? "not_proven" : undefined} say={`${chip.word}, ${n.proven} of ${n.total} lines proven`} />}
        facts={<>{mark ? null : <StateWord word={chip.word} weight={chip.weight} data-testid="goal-state" />}{codeOnly ? <Tag>Preview</Tag> : null}<span className="lk-f3">{g.repo}</span></>}
        actions={<><Button kind="plain" icon="back" href={back.href}>{back.label}</Button><Button onClick={acts.onActed}>Refresh</Button></>} />
      <div className="lk-grow">
        {notes}
        {g.state === "finished" ? <RepoDoor repo={g.repo} openOnly={!!g.workspace_checks?.held} /> : null}
        {!rest ? null : rest.length > 700 ? <details><summary className="lk-tap">The whole goal</summary><p className="lk-text">{whole}</p></details> : <Sect title="The goal" id="goal-text"><p className="lk-text">{rest}</p></Sect>}
        <Sect title="Result" id="goal-result"><p role="status">{sentenceOf(g)}</p></Sect>
        <Sect title="What to do now" id="goal-next">{next}</Sect>
        {g.plan_waits && showsPlan(g) ? <WorkspaceReview goal={g} /> : null}
        {showsPlan(g) ? <PlanStep id={g.program_id} repo={g.repo} held={heldPlan} stamp={`${g.wave} ${g.parts.length} ${g.state} ${g.wanted ?? ""}`} waits={g.plan_waits === true} onMoved={acts.onActed} onSent={() => acts.onPlanSent?.(g)} /> : null}
        {g.ledger ? <Needed g={g} ledger={g.ledger} /> : null}
        <Waiting g={g} lead={lead} onActed={acts.onActed} onAnswered={acts.onAnswered} />
        {still ? <Continue g={g} going={going} lead={lead} {...acts} /> : null}
        {g.ledger ? <LedgerLines g={g} ledger={g.ledger} /> : <Promises g={g} />}
        {g.workspace_checks ? <WorkspaceRecord checks={g.workspace_checks} /> : null}
        <Parts g={g} />
        <Repositories g={g} prs={prs} />
        <Grants g={g} />
        {g.pull_request && !severalRepos(g) ? <GitHubCard merge={null} prUrl={g.pull_request.url} prDraft={g.pull_request.draft} prState={prs?.states[g.pull_request.url] ?? null} checking={prs?.checking ?? false} /> : null}
        {still || ending || g.state === "finished" || (g.state === "unknown" && !g.opened_by.this_host) ? null : <StepIn g={g} {...acts} onStop={(t) => { const then: Goal = { ...g, wanted: "stopped" }; did.current = "stop"; setEffect({ t, ending: stopping(then) }); acts.onStopped?.(g); }} />}
        <section className="lk-sect" aria-label="Details" data-testid="goal-details">
          <Fold label="Details" open={more} onToggle={() => setMore(!more)} />
          {more ? <GoalRecord g={g} codeOnly={codeOnly} /> : null}
        </section>
      </div>
      <aside className="lk-rail" aria-label="About the goal" data-testid="goal-rail">
        <FactList rail items={[
          ["Repository", g.repo], ["Pull request", g.pull_request && pr && !severalRepos(g) ? <a href={pr} target="_blank" rel="noreferrer">View pull request</a> : ""],
          ["Cost", costOf(g)], ["Time", g.elapsed_s === null ? "" : duration(g.elapsed_s)], ["Rounds", g.wave ? String(g.wave) : ""],
          ["Started by", `${o.this_host ? "this computer" : o.host}`],
          ["Runs", g.change_id && g.parts.some((p) => p.run) ? <a href={href.work(g.change_id)}>All of its runs</a> : ""],
        ]} />
      </aside>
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
const ACTIONS = ["pr.open", "deploy.preview"];
const FAR = [["this_act", "Only this once"], ["this_repository", "For this repository"], ["this_goal", "For this goal"]] as const;
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** start: the question being answered; the form then asks only how far the yes goes and until when. */
function GiveForm({ goal, repo, start, onGiven, onClose }: { goal: string; repo: string; start?: GrantAsk; onGiven: () => void; onClose?: () => void }) {
  const [open, setOpen] = useState(!!start), [actions, setActions] = useState<string[]>([start?.action ?? "pr.open"]), [repos, setRepos] = useState(start?.repo ?? repo), [far, setFar] = useState<(typeof FAR)[number][0]>(start ? "this_act" : "this_goal"), [target, setTarget] = useState(start?.target ?? ""), [until, setUntil] = useState(start ? inDays(7) : ""), [limit, setLimit] = useState("5"), [usd, setUsd] = useState("");
  const { busy, said, act } = useAct(onGiven);
  if (!open) return <div><Button onClick={() => setOpen(true)}>Give leave</Button></div>;
  const once = far === "this_act", close = (): void => { setOpen(false); onClose?.(); };
  const give = (): void => void act(async () => {
    const day = until.length === 10 ? `${until}T23:59:59Z` : until;
    await giveGrant({ goal, actions, repos: repos.split(",").map((x) => x.trim()).filter(Boolean), targets: once && target.trim() !== "" ? [target.trim()] : [], widen: far, until: day, limit: once ? 1 : Number(limit), limit_usd: usd.trim() === "" ? null : Number(usd) });
    close();
    return "Given.";
  });
  return (
    <div className="lk-sect lk-read">
      {start ? null : <fieldset className="lk-sect"><legend className="lk-label">What it may do</legend>
        {ACTIONS.map((a) => <Checkbox key={a} label={actionWord(a)} checked={actions.includes(a)} onChange={(on) => setActions(on ? [...actions, a] : actions.filter((x) => x !== a))} />)}
      </fieldset>}
      <fieldset className="lk-sect"><legend className="lk-label">How far</legend>
        {FAR.map(([v, name]) => <Radio key={v} name="grant-far" label={name} checked={far === v} onChange={() => setFar(v)} />)}
      </fieldset>
      {once && !start ? <TextField label="Target (the one place or package this is for)" value={target} onChange={(e) => setTarget(e.target.value)} /> : null}
      {start ? null : <TextField label="Repositories (comma separated)" value={repos} onChange={(e) => setRepos(e.target.value)} />}
      <TextField label="Until (date)" type="date" width="s" value={until} onChange={(e) => setUntil(e.target.value)} />
      {once ? null : <TextField label="How many times" type="number" min={1} width="s" value={limit} onChange={(e) => setLimit(e.target.value)} />}
      {start ? null : <TextField label="Most to spend in dollars (optional)" type="number" min={0} width="s" value={usd} onChange={(e) => setUsd(e.target.value)} />}
      <div className="lk-line"><Button kind="quiet" busy={busy} disabled={actions.length === 0 || until === "" || !(once || Number(limit) >= 1)} onClick={give}>{start ? "Allow" : "Give"}</Button><Button kind="plain" disabled={busy} onClick={close}>Cancel</Button></div>
      {said ? <Told t={said.t} bad={said.bad} /> : null}
    </div>
  );
}
/** Pure in its props: grants null is loading. */
export function GrantsView({ grants, asked = [], error, goal, repo, onChanged }: { grants: Grant[] | null; asked?: GrantAsk[]; error: string | null; goal: string; repo: string; onChanged: () => void }) {
  const { busy, said, act } = useAct(onChanged), [answer, setAnswer] = useState<GrantAsk | null>(null);
  const back = (id: string): void => void act(async () => { await takeBackGrant(id); return "Taken back."; });
  return (
    <Sect title="What it may do without asking" id="goal-grants">
      {asked.length === 0 ? null : (
        <ul className="lk-left" aria-label="Loki asks">{(answer ? [answer] : asked).map((q) => <li key={`${q.action} ${q.repo} ${q.target}`}><span>{q.ask}</span>{answer ? <span /> : <Button small className="lk-tap" onClick={() => setAnswer(q)}>Answer</Button>}</li>)}</ul>
      )}
      {!grants ? (error ? <ErrorNote title="Its leave could not be read" what={error} /> : <Loading what="Reading its leave" rows={2} />) : grants.length === 0 ? asked.length ? null : <p className="lk-f2">No limits were set here, so it opens pull requests as your policy says. Once you give leave, it opens them alone only inside what you gave; any other is a draft.</p> : (
        <ul className="lk-left" aria-label="Leave given">{grants.map((gr) => { const l = grantLine(gr); return <li key={gr.id}><span>{l.say}</span>{l.live ? <Button small className="lk-tap" disabled={busy} onClick={() => back(gr.id)}>Take back</Button> : <span />}</li>; })}</ul>
      )}
      {said ? <Told t={said.t} bad={said.bad} /> : null}
      {asked.length && !answer ? null : <GiveForm key={answer ? `${answer.action} ${answer.repo} ${answer.target}` : "new"} goal={goal} repo={repo} {...(answer ? { start: answer } : {})} onGiven={onChanged} onClose={() => setAnswer(null)} />}
    </Sect>
  );
}
function Grants({ g }: { g: Goal }) {
  const [grants, setGrants] = useState<Grant[] | null>(null), [asked, setAsked] = useState<GrantAsk[]>([]), [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    listGrantAsks(g.program_id).then((x) => { if (live) setAsked(x); }).catch(() => undefined); // the list's own read below says when the Hub cannot be read
    listGrants(g.program_id).then((x) => { if (live) { setGrants(x); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [g.program_id, again]);
  return <GrantsView grants={grants} asked={asked} error={error} goal={g.program_id} repo={g.repo} onChanged={() => setAgain((n) => n + 1)} />;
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
  const gone = <Button href={back.href}>{back.label}</Button>;
  if ((away(list) && !list.data) || (away(one) && !open)) return <div className="lk-pad" data-testid="goal-page"><Empty title="Goals are not shown here" action={gone} center>{NOT_HERE}</Empty></div>;
  if (open) {
    const kept = !one?.data && list.data?.fresh === false ? Math.max(0, Math.round((Date.now() - Date.parse(list.data.read_at)) / 1000)) : null;
    const notes = <>
      {kept === null ? null : <p className="lk-f3 lk-sm" role="status">Read {kept} s ago, reading again</p>}
      {one?.error ? <Note>Could not read this goal again. {one.error} <Button small onClick={acts.onActed}>Try again</Button></Note> : null}
    </>;
    const shown = one?.error && open.workspace_checks ? { ...open, workspace_checks: { checked: false as const, held: "The workspace checks could not be refreshed." } } : open;
    return <Detail key={keyOf(open)} g={shown} prs={prs} going={going} back={back} notes={notes} codeOnly={codeOnly} {...acts} />;
  }
  return (
    <div className="lk-pad" data-testid="goal-page">
      {!one || (one.loading && !one.error) ? <Loading what="Reading the goal" rows={5} />
        : one.status === 404 ? <Empty title="This goal is not shown here" action={gone} center>This goal is not shown on this machine now. Its folder may be gone, or a newer goal took its place.</Empty>
        : <ErrorNote what={one.error ?? "The goal could not be read."} action={<><Button onClick={acts.onActed}>Try again</Button>{gone}</>} />}
    </div>
  );
}

// ---- loading: each read asks the folders through the command line, so the list is read once a minute at most and an open goal every 20 s; what was read
// is kept while the Hub is open, so coming back to the page is instant ----
const LIST = "/v1/programs", LIST_MS = 60_000, ONE_MS = 20_000, AGAIN_MS = 2_500, NEVER: Read<never> = { data: null, error: null, status: 0, loading: false, at: 0 };
const pathOf = (id: string, repo: string | null): string => `${LIST}/${encodeURIComponent(id)}${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`;
let reads: Readonly<Record<string, Read<unknown>>> = {}, answered: Readonly<Record<string, string>> = {}, due: Due | null = null;
let version = 0;
const subs = new Set<() => void>(), told = (): void => { version++; for (const f of subs) f(); };
const onChange = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
/** Reads path unless it was read in the last `every` ms. force: something changed, so a read already on its way may be too old and one more follows it
 *  (get's fresh). The promise rejects when the Hub gave no answer, so a poll waits longer; a goal that is not there (404) is an answer. */
function read(path: string, every: number, force = false): Promise<void> {
  const had = reads[path] ?? NEVER, at = Date.now(), put = (r: Partial<Read<unknown>>): void => { reads = { ...reads, [path]: { ...(reads[path] ?? NEVER), ...r } }; told(); };
  if (!force && (had.loading || at - had.at < every)) return Promise.resolve();
  put({ loading: true });
  const end = (r: Partial<Read<unknown>>): void => put({ ...r, loading: false, at });
  const done = hubGet<unknown>(path, { fresh: force }).then((data) => end({ data, error: null, status: 200 }), (e: unknown) => {
    end(e instanceof HttpError ? { error: e.message, status: e.status, ...(e.status === 404 || e.code === "goal_stopped" ? { data: null } : {}) } : { error: "The Hub did not answer. Check that it is running, then try again.", status: 0 });
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  });
  done.catch(() => undefined); // the page shows the error; only a poll acts on the rejection
  return done;
}
/** A stop the route accepted, put into what was read before it, so the page does not say the goal is working until the next read is in. */
function patchStopped(g: Goal): void {
  const f = (x: Goal): Goal => (keyOf(x) === keyOf(g) ? { ...x, wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" } : x);
  reads = Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, !v.data ? v : { ...v, data: k === LIST ? { ...(v.data as GoalsAnswer), programs: (v.data as GoalsAnswer).programs.map(f) } : f(v.data as Goal) }])); told();
}
/** A go or a changed line the route accepted: the plan no longer waits, whatever was read before it says, so the page does not show the old plan until the next read is in. */
function patchPlanSent(g: Goal): void {
  const f = (x: Goal): Goal => (keyOf(x) === keyOf(g) ? { ...x, plan_waits: false } : x);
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
  useSyncExternalStore(onChange, () => version, () => version);
  const [, setNow] = useState(Date.now), [prs, setPrs] = useState<PrStates | null>(null);
  const repo = useRoute().query?.["repo"] ?? null, raw = (reads[LIST] ?? NEVER) as Read<GoalsAnswer>, all = raw.data ? { ...raw, data: { ...raw.data, programs: raw.data.programs.map(withAnswers) } } : raw, goals = all.data?.programs ?? [];
  const row = pick(goals, id, repo), shown = pathOf(id, repo ?? (row && twice(row, goals) ? row.repo : null));
  const got = (reads[shown] ?? null) as Read<Goal> | null, one = got?.data ? { ...got, data: withAnswers(got.data) } : got, coming = due && (!arrived(due, raw) || (one?.data && isDue(due, one.data) && isStopped(one.data))) ? due : null; // both reads have to say so, or the open goal would look stopped again for a moment
  const look = useCallback((force = false): Promise<void> => { const both = Promise.all([read(LIST, LIST_MS, force), read(shown, ONE_MS, force)]).then(() => undefined); both.catch(() => undefined); return both; }, [shown]);
  useEffect(() => { void look(); }, [tick, look]); // a run's event may mean a part changed; the waits above keep that to a read now and then
  const askedAgain = useRef(false); // an answer from before gets one more read after a moment, not a chain of them
  useEffect(() => {
    if (raw.data?.fresh !== false) { askedAgain.current = false; return; }
    if (askedAgain.current) return;
    const t = setTimeout(() => { askedAgain.current = true; read(LIST, 0, true); }, AGAIN_MS);
    return () => clearTimeout(t);
  }, [raw.data]);
  useLive(() => { setNow(Date.now()); return look(); }, 30_000); // a planner at work sends no run event
  useLive(() => { if (due && Date.now() - due.at > DUE_FOR) { due = null; told(); return undefined; } return look(true); }, DUE_EVERY, !!coming);
  useEffect(() => { if (due && !coming) { due = null; look(true); } }, [coming, look]); // it is there: the goal's own read follows
  const pr = one?.data?.pull_request?.url ?? one?.data?.repos?.find((r) => r.pull_request)?.pull_request ?? null;
  useEffect(() => { if (!pr) return; let alive = true; getPrState().then((x) => { if (alive) setPrs(x); }).catch(() => undefined); return () => { alive = false; }; }, [pr, tick]);
  const acted = useCallback((): void => { void look(true); }, [look]);
  const onStopped = useCallback((g: Goal): void => { patchStopped(g); look(true); }, [look]);
  const onContinued = useCallback((g: Goal, going: boolean): void => { if (going) goalSetGoing(g.goal, g.repo); else goalNotStarted(g.goal); }, []);
  const onPlanSent = useCallback((g: Goal): void => { patchPlanSent(g); look(true); }, [look]);
  const onAnswered = useCallback((g: Goal, run: string, text: string): void => { answered = { ...answered, [answerKey(g, run)]: text }; told(); }, []);
  return <GoalsView list={all} id={id} one={one} prs={prs} repo={repo} back={back} going={!!coming && coming.repo !== null && isDue(coming, one?.data ?? row ?? { goal: "", repo: "" })} onStopped={onStopped} onContinued={onContinued} onAnswered={onAnswered} onPlanSent={onPlanSent} onActed={acted} />;
}
