// The Goals page (#goals, #goal/<id>): one goal handed over and worked on in parts. What waits for a person comes first, then what the goal promised and
// what is proven, its parts, its pull request, and how to tell it something or stop it. New file: no component owns a program (WorkList and Changes own runs).
// It reads GET /v1/programs and GET /v1/programs/:id, which read the program's own record through `loki status`; nothing is kept on either side.
// GoalsView is pure in its props, so tests/min/fixtures/control-goals.ts draws every state from fixed data; Goals loads, and owns the focus.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { evidenceOf, REGISTRY } from "../../../../../loki-ts/src/cli/registry";
import { authToken, failIfNotOk, getPrState, getRunDetail, HttpError, startRun, STEER_MAX, steerLength, type PrStates, type QuestionCard as Card } from "../api";
import { useStartWatch } from "../lib/data";
import { ago, duration } from "../lib/model";
import { hubGet, labelClass, labelText, usd } from "../lib/pages";
import { href, useRoute, withQuery } from "../lib/router";
import { GitHubCard } from "./GitHubCard";
import { Icon, type IconId } from "./Icon";
import { cardOf, firstSentence, hasMore } from "./QuestionCard";
import { EmptyState, Loading } from "./Shell";

// ---- the routes' answers: the program object of `loki status --json` (loki-ts/src/commands/status.ts ProgramStatus) and what the Hub adds ----
export interface GoalPart {
  id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null; note: string | null;
  /** the verdict the part's receipt holds */ label?: string | null;
  /** the Hub's own row for the part's run, when it has one */ run?: { source_id: string; run_id: string; label: string | null } | null;
}
export interface GoalLine { id: string; text: string; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null }
export interface Goal {
  program_id: string; goal: string; repo: string; change_id?: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null; parts: GoalPart[];
  /** lines: every promised line. Absent from a status that only counts them: the page then gives the counts and the dropped lines. */
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[]; lines?: GoalLine[] };
  questions: { part: string; run_id: string; question: string; answer_with: string }[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string; pull_request?: { url: string; draft: boolean | null } | null;
  held?: string | null; /** what the record says it should be doing (stopped: a person or Loki stopped it, and only a person continues it), and why it stopped or is held */ wanted?: string | null; stop_reason?: string | null;
}
export interface GoalsAnswer { read_at: string; programs: Goal[]; skipped: { repo: string; why: string }[] }
/** One goal in one folder: the same goal text in two folders is two goals with one id. */
const keyOf = (g: { program_id: string; repo: string }): string => `${g.program_id} ${g.repo}`;
const twice = (g: Goal, all: readonly Goal[]): boolean => all.some((x) => x.program_id === g.program_id && x.repo !== g.repo);
const addressOf = (g: Goal, all: readonly Goal[]): string => withQuery(href.goal(g.program_id), twice(g, all) ? { repo: g.repo } : {});
const pick = (gs: readonly Goal[], id: string | null, repo: string | null): Goal | null => gs.find((g) => g.program_id === id && (!repo || g.repo === repo)) ?? null;
/** One read. data stays while a newer read runs or fails, so nothing vanishes under the reader. */
export interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number }

// ---- what a goal is called and what it says, in words ----
const s = (n: number): string => (n === 1 ? "" : "s");
/** The record's own reason in plain words: without the command it may end with. */
function stoppedLine(why: string | null | undefined): string {
  if (!why) return "Stopped: nothing is working on it now.";
  if (/^stopped by you\b/.test(why)) return "Stopped by you.";
  const rounds = /^(\d+) rounds in a row closed no goal line/.exec(why)?.[1];
  return `Stopped: ${rounds ? `${rounds} rounds in a row proved nothing new` : firstSentence(why.replace(/\s*;.*$/s, "").replace(/\s*\(.*\)\s*$/s, "")).replace(/[.\s]+$/, "")}.`;
}
/** What a person has to do before the goal can go on, or null. A goal whose process ended with a question open waits for the answer; one that was stopped
 *  waits for nothing: it takes an answer only after someone continues it. */
export function waitsFor(g: Goal): string | null {
  if (g.state === "finished" || g.wanted === "stopped") return null;
  if (g.questions.length) return `${g.questions.length} question${s(g.questions.length)}`;
  if (g.held) return "a decision about a repository";
  const why = `${g.waiting_for?.reason ?? ""} ${g.stop_reason ?? ""}`;
  if (/\blogin\b/.test(why)) return "sign in to your AI provider again";
  if (/provider credit/.test(why)) return "add credit with your AI provider";
  if (/the user's cap/.test(why)) return "it reached the spending limit you set";
  return g.waiting_for?.reason === "an answer" ? "an answer" : null;
}
/** Parts that still count: one planned again in a later round is replaced by its newer self. */
const liveParts = (g: Goal): GoalPart[] => g.parts.filter((p) => p.state !== "superseded");
const notProven = (g: Goal): number => g.acceptance.total - g.acceptance.proven - g.acceptance.dropped.length;

/** The one plain sentence of a goal. */
export function sentenceOf(g: Goal): string {
  const a = g.acceptance, dropped = a.dropped.length, parts = liveParts(g), done = parts.filter((p) => p.state === "done").length, wait = waitsFor(g);
  if (g.state === "finished") {
    if (!a.total) return "Finished. It wrote down no lines to prove.";
    const open = notProven(g), and = dropped ? ` and ${dropped} dropped` : "";
    return open > 0 ? `Finished with ${open} line${s(open)} not proven${and}.` : `Finished: ${a.proven} of ${a.total} line${s(a.total)} proven${and}.`;
  }
  if (wait) return `Waiting for you: ${wait}.`;
  if (g.state === "stopped") return stoppedLine(g.stop_reason);
  if (g.state === "unknown") return `Started on another computer (${g.opened_by.host}), so this page cannot tell whether it is running.`;
  if (g.state === "waiting") {
    const w = g.waiting_for, at = w?.resets_at ? Date.parse(w.resets_at) : NaN;
    if (w?.reason !== "usage_limit") return `Waiting: ${w?.reason ?? "for its next step"}.`;
    return `Waiting for your AI provider's usage limit to reset${Number.isFinite(at) ? `, ${new Date(at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : ""}.`;
  }
  const now = parts.flatMap((p, i) => (p.state === "running" ? [i + 1] : []));
  if (now.length) return `Working on part${s(now.length)} ${now.length > 1 ? `${now.slice(0, -1).join(", ")} and ${now[now.length - 1]}` : now[0]} of ${parts.length}.`;
  return parts.length ? `Planning the next parts. ${done} of ${parts.length} ${parts.length === 1 ? "is" : "are"} done.` : "Planning the first parts.";
}
/** What to do now, with no command in it: `loki status` words its own next step for a terminal, and that text is under Details. */
export function nextOf(g: Goal): string {
  if (g.state === "finished") return g.pull_request ? "Nothing more will run. Review the pull request when you are ready." : "Nothing more will run. Each part below carries its own proof.";
  if (g.questions.length && waitsFor(g)) return g.state === "stopped" ? "Answer below, then continue the goal." : "Answer below. Parts that do not depend on it go on.";
  if (waitsFor(g)) return g.state === "stopped" ? "Put that right, then continue the goal. Finished parts are kept." : "Put that right, and the goal goes on.";
  if (g.state === "stopped") return "Continue it when you like. Finished parts are kept.";
  if (g.state === "unknown") return "Open the Hub on that computer to follow it.";
  return g.state === "waiting" ? "Nothing to do. It goes on by itself." : "Nothing to do now.";
}
type Tone = "ok" | "warn" | "run" | "idle";
/** The chip of a goal, and the icon beside it. The colours are the one chip rule's (labelClass). */
export function chipOf(g: Goal): { word: string; cls: string; tone: Tone; icon: IconId } {
  if (g.state === "finished") return g.acceptance.total > 0 && g.acceptance.proven === g.acceptance.total ? { word: "Finished", cls: labelClass("VERIFIED"), tone: "ok", icon: "done" } : { word: "Finished", cls: labelClass("PARTIAL"), tone: "warn", icon: "why" };
  if (waitsFor(g)) return { word: "Needs you", cls: labelClass("BLOCKED"), tone: "warn", icon: "inbox" };
  if (g.state === "running") return { word: "Running", cls: labelClass("RUNNING"), tone: "run", icon: "run" };
  if (g.state === "stopped") return { word: "Stopped", cls: labelClass(""), tone: "idle", icon: "pause" };
  return g.state === "waiting" ? { word: "Waiting", cls: labelClass(""), tone: "idle", icon: "run" } : { word: "Not known", cls: labelClass(""), tone: "idle", icon: "why" };
}
const rank = (g: Goal): number => (waitsFor(g) ? 0 : { stopped: 1, running: 2, waiting: 2, unknown: 3, finished: 4 }[g.state]);
/** The goals that wait for a person first, then the stopped, the working and the finished ones; as read among equals. */
export const inOrder = (gs: readonly Goal[]): Goal[] => gs.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map((x) => x.g);
/** What it cost so far. A run without a price is named, never counted as nothing. */
export function costOf(g: Goal): string {
  if (!g.cost_runs) return "no part has run yet";
  if (!g.cost_measured || g.usd_so_far === null) return "not measured";
  return g.cost_measured < g.cost_runs ? `${usd(g.usd_so_far)} (${g.cost_measured} of ${g.cost_runs} parts priced)` : usd(g.usd_so_far);
}
/** The registry's own word on long goals: code only until a real run is recorded (loki-ts/src/cli/registry.ts, `loki start --program`). */
export const unprovenYet = (): boolean => { const f = REGISTRY.find((c) => c.name === "start")?.flags?.find((x) => x.name === "--program"); return !f || evidenceOf(f).cls === "code-only"; };
export const NEW_LINE = "Long goals are new: no run on a real project has been recorded yet. Every part still carries its own proof.";
export const NONE = "No long goal on this machine. Start one from New work: tick \"Work on this as a long goal, in parts\".";
export const NOT_HERE = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.";

// ---- one goal ----
const FG2 = { color: "var(--fg2)" }, WRAP = { gridColumn: "2/-1", whiteSpace: "normal", overflowWrap: "anywhere", color: "var(--fg2)" } as const;
/** The part an id names: the one whose receipt is asked for, else the one that counts now (an id planned again in a later round is in the list twice). */
const partOf = (g: Goal, id: string, receipt?: string): GoalPart | undefined => { const ps = g.parts.filter((p) => p.id === id); return ps.find((p) => receipt && p.receipt === receipt) ?? ps.find((p) => p.state !== "superseded") ?? ps.at(-1); };
/** A part's name, linked to its run's page when the Hub has that run. */
const PartName = ({ p }: { p: GoalPart }) => (p.run ? <a className="lnk" style={{ textDecoration: "underline" }} href={href.run(p.run.source_id, p.run.run_id)}>{p.title}</a> : <>{p.title}</>);
/** The label of a part's result: the Hub's own when it has the run (it checks the receipt), else the receipt's. None while it has no result, and none for a
 *  lost part, whose proof was for work that is gone. */
const resultOf = (p: GoalPart): string | null => { const l = p.run?.label ?? p.label ?? null; return p.run_id && p.state !== "lost" && l && l.toUpperCase() !== "RUNNING" ? l : null; };
const tampered = (p: GoalPart | undefined): boolean => /^TAMPERED/i.test(p ? resultOf(p) ?? "" : "");

function Promises({ g }: { g: Goal }) {
  const a = g.acceptance, lines: GoalLine[] | null = a.lines ?? null, over = g.state === "finished";
  const say: Record<GoalLine["state"], string> = { proven: "Proven", open: over ? "Not proven" : "Not proven yet", dropped: "Dropped" };
  const rows = lines ?? a.dropped.map((d): GoalLine => ({ ...d, state: "dropped", proven_by: null }));
  return (
    <div className="card">
      <div className="ihead"><h3>What the goal promised</h3>{a.total ? <span className="dim" style={FG2}>{a.proven} of {a.total} proven</span> : null}</div>
      {a.total === 0 ? <p className="plain">{over ? "No line was written down for this goal." : "Loki writes the lines here when it plans the first parts."}</p>
        : lines ? null : <p className="plain">{notProven(g) ? `${notProven(g)} ${notProven(g) === 1 ? "line is" : "lines are"} not proven${over ? "" : " yet"}. ` : ""}The words of each line are in the goal's own record, named under Details.</p>}
      {rows.length ? (
        <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{rows.map((l) => {
          const by = l.proven_by ? partOf(g, l.proven_by.part, l.proven_by.receipt) : undefined, broken = l.state === "proven" && tampered(by);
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

const GROUPS: { name: string; has: GoalPart["state"][]; tone: Tone; icon: IconId | null }[] = [
  { name: "Running", has: ["running"], tone: "run", icon: null }, { name: "Done", has: ["done"], tone: "ok", icon: "done" },
  { name: "Not started", has: ["not started"], tone: "idle", icon: null }, { name: "Held or lost", has: ["held", "lost"], tone: "warn", icon: "pause" },
];
/** Why a part stands where it stands, in plain words; a record's own note is kept, with part names in place of their ids. */
function noteOf(g: Goal, p: GoalPart): string | null {
  const waits = /^waits on (.+)$/.exec(p.note ?? "")?.[1];
  if (waits) return `Waits for ${waits.split(", ").map((id) => partOf(g, id)?.title ?? id).join(", ")}.`;
  if (/its process is gone/.test(p.note ?? "")) return "It stopped with the goal, and goes on when you continue it.";
  if (p.note) return p.note;
  return p.state === "held" ? "Its result was not proven, so Loki plans it again." : p.state === "lost" ? "Its work is no longer on the goal's branch, so Loki plans it again." : null;
}
function Parts({ g }: { g: Goal }) {
  const live = liveParts(g), done = live.filter((p) => p.state === "done").length, again = g.parts.length - live.length;
  return (
    <div className="card">
      <div className="ihead"><h3>Parts</h3>{live.length ? <span className="dim" style={FG2}>{done} of {live.length} done</span> : null}</div>
      {live.length === 0 ? <p className="plain">{g.state === "finished" ? "No part was recorded." : "Loki is still planning. Each part shows here as soon as it is planned."}</p> : null}
      {GROUPS.map(({ name, has, tone, icon }) => { const ps = live.filter((p) => has.includes(p.state)); return ps.length === 0 ? null : (
        <div key={name} className="blk" style={{ marginTop: 18 }}>
          <h4 style={{ margin: 0 }}>{name}</h4>
          <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>{ps.map((p) => {
            const label = resultOf(p), note = noteOf(g, p);
            return (
              <li key={`${p.wave}-${p.id}`} className="ln">
                <span className={`st ${tone}`}>{icon ? <Icon id={icon} /> : null}</span>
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
function Waiting({ g, onActed }: { g: Goal; onActed?: () => void }) {
  const [at, setAt] = useState<string | null>(null), wait = waitsFor(g), qs = wait ? g.questions : [], q = qs.find((x) => x.run_id === at) ?? qs[0] ?? null;
  const source = (q && g.parts.find((p) => p.run_id === q.run_id)?.run?.source_id) || null, id = q?.run_id ?? null;
  const [card, setCard] = useState<{ id: string; card: Card | null } | null>(null); // the run's own card: the offered answers and the whole question
  useEffect(() => {
    if (!source || !id) return;
    let alive = true;
    getRunDetail(source, id).then((d) => { if (alive) setCard({ id, card: cardOf(d.question, (d as { blocked_question?: string | null }).blocked_question) }); }).catch(() => { if (alive) setCard({ id, card: null }); });
    return () => { alive = false; };
  }, [source, id]);
  const [text, setText] = useState(""), [own, setOwn] = useState(false), [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null), said = useRef<HTMLParagraphElement>(null);
  useEffect(() => { setText(""); setOwn(false); }, [id]);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  if (!wait && !msg) return null;
  const note = msg ? <p ref={said} tabIndex={-1} className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null;
  if (!q) {
    const [what, how] = (g.held ?? "").split(/ Tell Loki where its checkout is: /), cmd = how?.replace(/, then run loki start$/, ""), up = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);
    return (
      <div className="card lead"><h3>Waiting on you</h3>
        {!wait ? <p className="plain">Nothing more now.</p> : <p className="plain">{up(g.held ? what! : wait)}{g.held ? "" : "."}</p>}
        {cmd ? <><p className="plain">Tell Loki where that repository is. Run this in the goal's folder, with the other folder's path filled in:</p><div className="raw">{cmd}</div></> : null}
        {note}
      </div>
    );
  }
  const part = partOf(g, q.part), rest = qs.filter((x) => x !== q), c = card?.id === q.run_id ? card.card : null, choices = c?.choices ?? [], typed = own || !(choices.length || c?.decidable);
  const send = async (body: { text: string } | { decide: true }): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const { applies } = await post(g, "answer", { run_id: q.run_id, ...body }); setMsg({ t: `${"decide" in body ? "Loki will decide, and tells you what it chose." : "Answer sent."} ${applies ?? ""}`.trim(), bad: false }); onActed?.(); }
    catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); }
  };
  return (
    <div className="card lead">
      <h3>Waiting on you</h3>
      {part ? <p className="sub" style={FG2}>About the part: {part.title}</p> : null}
      <p className="plain qsum" style={{ marginTop: 12, fontWeight: 600 }}>{c?.summary ?? q.question}</p>
      {choices.length || c?.decidable ? (
        <div className="btns qchoices">
          {choices.map((x) => <button key={x} type="button" className="btn qbtn" disabled={busy} onClick={() => void send({ text: x })}>{x}</button>)}
          {c?.decidable ? <button type="button" className={`btn qbtn qdecide${choices.length ? "" : " pri"}`} disabled={busy} onClick={() => void send({ decide: true })}>Let Loki decide</button> : null}
        </div>
      ) : null}
      {c?.decidable ? <p className="qhelp" style={FG2}>Let Loki decide: it picks the safest option from the goal and the project, and tells you what it chose.</p> : null}
      {typed ? (
        <form onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) void send({ text: text.trim() }); }}>
          <label className="f">Your answer<textarea className="inp" style={{ minHeight: 76, fontWeight: 400 }} value={text} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two" /></label>
          <div className="btns"><button type="submit" className="btn pri" disabled={busy || !text.trim()}>Send the answer</button></div>
        </form>
      ) : <button type="button" className="linkish" disabled={busy} onClick={() => setOwn(true)}>Write your own answer</button>}
      {c && hasMore(c) ? <details className="qdetails"><summary>Details</summary><div className="raw">{c.details}</div></details> : null}
      {note}
      {rest.length ? (
        <div className="blk"><h4 style={{ margin: 0 }}>Also waiting</h4>
          <ul className="plainlist">{rest.map((x) => <li key={x.run_id}>{x.question} <button type="button" className="linkish" style={{ marginTop: 0 }} onClick={() => setAt(x.run_id)} aria-label={`Answer this one: ${x.question}`}>Answer this one</button></li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

/** An action on a goal. repo names its folder, because the same goal may be open in two. The answer's own sentence says when Loki reads it. */
async function post(g: Goal, verb: "steer" | "answer" | "stop", body: object): Promise<{ applies?: string }> {
  const t = authToken();
  const res = await fetch(`${(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}/v1/programs/${encodeURIComponent(g.program_id)}/${verb}`, { method: "POST", headers: { "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: JSON.stringify({ ...body, repo: g.repo }) });
  await failIfNotOk(res);
  return (await res.json().catch(() => ({}))) as { applies?: string };
}

/** What a person did, for the loader: stopped it, set it going again, or anything else worth reading the goal again for. */
interface Acts { onStopped?: (g: Goal) => void; onContinued?: (g: Goal) => void; onActed?: () => void }
/** Tell it something, stop it, or continue a stopped one. */
function StepIn({ g, onStopped, onActed, onContinued }: { g: Goal } & Acts) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const sw = useStartWatch(), stop = useRef<HTMLButtonElement>(null), sure = useRef<HTMLButtonElement>(null), was = useRef(false), n = steerLength(text), over = n > STEER_MAX;
  useEffect(() => { if (asking) sure.current?.focus(); else if (was.current) stop.current?.focus(); was.current = asking; }, [asking]);
  if (g.state === "finished" || (g.state === "unknown" && !g.opened_by.this_host)) return null;
  const act = async (f: () => Promise<string>): Promise<void> => {
    setBusy(true); setMsg(null);
    try { setMsg({ t: await f(), bad: false }); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); setAsking(false); }
  };
  const goOn = async (): Promise<void> => {
    setMsg(null);
    const o = { repo: g.repo, program: true }; // the same goal, as a program, in its own folder: Loki finds its record there and goes on
    onContinued?.(g);
    const v = await sw.run(() => startRun(g.goal, o));
    if (v.phase !== "refused" && v.phase !== "exited") onActed?.();
  };
  return (
    <div className="card">
      {g.state === "stopped" ? (
        <>
          <h3>Continue this goal</h3>
          <p className="plain">It goes on where it stopped. {!g.questions.length ? "Parts that are done are not done again." : waitsFor(g) ? "Answer the question first, or it stops there again." : `It left ${g.questions.length} question${s(g.questions.length)} open: continue it first, then answer here.`}</p>
          <div className="btns"><button type="button" className={`btn${waitsFor(g) ? "" : " pri"}`} disabled={sw.busy} onClick={() => void goOn()}>{sw.busy ? "Continuing" : "Continue"}</button></div>
          {sw.view ? <p className={`msg${sw.view.phase === "refused" || sw.view.phase === "exited" ? " bad" : ""}`} role="status">{sw.view.phase === "refused" || sw.view.phase === "exited" || sw.view.phase === "queued" ? sw.view.text : "Continuing. Loki reads where it stopped, and the next part shows here when it starts."}</p> : null}
        </>
      ) : (
        <>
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
              <div className="btns"><button type="button" ref={sure} className="btn bad" disabled={busy} onClick={() => void act(async () => { await post(g, "stop", {}); onStopped?.(g); return "Stopped."; })}>{busy ? "Stopping" : "Stop the goal"}</button><button type="button" className="btn" onClick={() => setAsking(false)}>Keep going</button></div>
            </div>
          ) : null}
        </>
      )}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role={msg.bad ? "alert" : "status"}>{msg.t}</p> : null}
    </div>
  );
}

function Detail({ g, prs, children, ...acts }: { g: Goal; prs: PrStates | null; children?: ReactNode } & Acts) {
  const chip = chipOf(g), whole = g.goal.trim(), title = firstSentence(whole, 180), more = whole.startsWith(title) ? whole.slice(title.length).trim() : whole, o = g.opened_by, kept = g.parts.filter((p) => p.receipt);
  return (
    <div className="in">
      <a className="back" href={href.hub("goals")}><Icon id="back" />Goals</a>
      {children}
      <div className="dh">
        <p className="meta" style={{ ...FG2, marginTop: 4 }}>{g.repo}</p>
        <h2 tabIndex={-1}>{title}</h2>
        {!more ? null : more.length > 700 ? <details><summary>The whole goal</summary><p className="plain pre-wrap">{whole}</p></details> : <p className="plain pre-wrap">{more}</p>}
      </div>
      <div className="card">
        <span className={chip.cls}>{chip.word}</span>
        <p className="qsum" style={{ marginTop: 12, fontWeight: 600 }} role="status">{sentenceOf(g)}</p>
        <p className="plain">{nextOf(g)}</p>
      </div>
      <Waiting g={g} onActed={acts.onActed} />
      <Promises g={g} />
      <Parts g={g} />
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
          {g.state === "stopped" ? <><dt>Continue it from a terminal</dt><dd><span className="cmd">loki start --program</span> with the same goal, in its folder</dd></> : null}
        </dl>
        {kept.length ? <div className="blk"><h3>Receipts</h3><ul className="plainlist">{kept.map((p) => <li key={`${p.wave}-${p.id}`} className="clip">{p.title}: <span className="mono">{p.receipt}</span></li>)}</ul></div> : null}
      </details>
      <StepIn g={g} {...acts} />
      {g.change_id && g.parts.some((p) => p.run) ? <p className="note"><a href={href.change(g.change_id)} style={{ ...FG2, textDecoration: "underline" }}>All of its runs, as one change</a></p> : null}
    </div>
  );
}

// ---- the page ----
export interface GoalsViewProps extends Acts {
  list: Read<GoalsAnswer>; /** the goal in the address */ id?: string | null; /** its folder, when two hold the same goal */ repo?: string | null; /** that goal, read on its own: its parts then carry their runs */ one?: Read<Goal> | null;
  /** the detail is not on screen until a row is opened (a narrow window) */ narrow?: boolean; now?: number; prs?: PrStates | null; codeOnly?: boolean;
  onRefresh?: () => void;
}
const away = (r: Read<unknown> | null | undefined): boolean => r?.status === 403;

export function GoalsView({ list, id = null, repo = null, one = null, narrow = false, now = Date.now(), prs = null, codeOnly = unprovenYet(), onRefresh, ...acts }: GoalsViewProps) {
  const goals = inOrder(list.data?.programs ?? []), skipped = list.data?.skipped ?? [], row = id ? pick(goals, id, repo) : narrow ? null : goals[0] ?? null;
  const open = one?.data && (row ? keyOf(one.data) === keyOf(row) : one.data.program_id === id) ? one.data : row;
  const fresh = codeOnly ? <p className="note info" style={{ marginTop: 4 }}>{NEW_LINE}</p> : null;
  const again = <button type="button" className="btn" onClick={onRefresh} disabled={list.loading}>{list.loading ? "Reading" : "Try again"}</button>;
  const skips = skipped.map((k) => <div key={k.repo} className="note warn" role="status">Could not read {k.repo}. {k.why}</div>);

  if ((away(list) && !list.data) || (id && away(one) && !open)) return <section className="page"><div className="dwrap"><EmptyState say={NOT_HERE} /></div></section>;
  if (!open && !goals.length && !id) return (
    <section className="page" aria-label="Goals"><div className="dwrap">
      {list.data ? <>{skips}<EmptyState say={NONE} next={skipped.length ? again : null} />{codeOnly ? <p className="note" style={{ ...FG2, textAlign: "center", margin: "0 auto" }}>{NEW_LINE}</p> : null}</>
        : list.error ? <EmptyState say={list.error} next={again} /> : <Loading what="Reading the goals in this machine's folders" rows={5} />}
    </div></section>
  );
  return (
    <div className={`split${id ? " open" : ""}`} style={{ gridColumn: "1/-1" }}>
      <section className="list" aria-label="Goals" aria-busy={list.loading}>
        <div style={{ padding: "4px 8px 12px" }}>
          {fresh}
          <div className="ihead" style={{ marginTop: 8 }}>
            <p className="plain" style={{ marginTop: 0 }}>Handed over once, done in parts, each with its own proof.{list.data ? <span aria-live="off"> Read {ago(list.data.read_at, now)}.</span> : null}</p>
            <button type="button" className="btn ghost" onClick={onRefresh} disabled={list.loading}>{list.loading ? "Reading" : "Refresh"}</button>
          </div>
        </div>
        {list.error ? <div className="note warn" role="status">{list.error}</div> : null}
        {skips}
        {!list.data && !list.error ? <div style={{ padding: "0 8px" }}><Loading what="Reading the goals in this machine's folders" /></div> : null}
        {goals.map((g) => { const c = chipOf(g); return (
          <a key={keyOf(g)} className="row" href={addressOf(g, goals)} aria-current={open && keyOf(open) === keyOf(g) ? "true" : undefined} data-goal={keyOf(g)}>
            <span className="ic"><span className={`st ${c.tone}`}>{c.tone === "run" ? null : <Icon id={c.icon} />}</span></span>
            <span className="t">{firstSentence(g.goal, 110)}</span>
            <span className="r" style={{ gridRow: "auto" }}><span className={c.cls}>{c.word}</span></span>
            <span className="m" style={WRAP}>{g.repo}</span>
            <span className="m" style={{ ...WRAP, fontSize: 13, marginTop: 4 }}>{sentenceOf(g)}</span>
          </a>
        ); })}
        {list.data && !goals.length ? <p className="empty" style={FG2}>{NONE}</p> : null}
        {goals.length ? <p className="note" style={{ ...FG2, padding: "8px 8px 0" }}>Each repository shows the goal it is working on, or the last one it finished.</p> : null}
      </section>
      <section className="detail" aria-label="The goal">
        {open ? <Detail key={keyOf(open)} g={open} prs={prs} {...acts}>{narrow ? fresh : null}{one?.error ? <div className="note warn" role="status">Could not read this goal again. {one.error}</div> : null}</Detail>
          : id ? (
            <div className="in"><a className="back" href={href.hub("goals")}><Icon id="back" />Goals</a>
              {!one || (one.loading && !one.error) ? <Loading what="Reading the goal" rows={5} />
                : <EmptyState say={one.status === 404 ? "This goal is not shown on this machine now. It may have been stopped, its folder may be gone, or a newer goal took its place." : one.error ?? "The goal could not be read."} next={<div className="btns" style={{ justifyContent: "center", marginTop: 0 }}><a className="btn" href={href.hub("goals")}>See the goals here</a>{one.status === 404 ? null : again}</div>} />}
            </div>
          ) : null}
      </section>
    </div>
  );
}

// ---- loading: each read asks the folders through the command line, so the list is read once a minute at most and an open goal every 20 s; what was read
// is kept while the Hub is open, so coming back to the page is instant ----
const LIST = "/v1/programs", LIST_MS = 60_000, ONE_MS = 20_000, NEVER: Read<never> = { data: null, error: null, status: 0, loading: false, at: 0 };
const pathOf = (id: string, repo: string | null): string => `${LIST}/${encodeURIComponent(id)}${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`;
let reads: Readonly<Record<string, Read<unknown>>> = {}, stops: Readonly<Record<string, Stop>> = {};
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
/** A goal stopped on this page, kept in the page's memory: a machine that no longer lists a stopped goal would otherwise take it off the screen before it
 *  can be continued. at: when; going: it was set going again, so the machine's own word on it wins as soon as there is one. */
export interface Stop { goal: Goal; at: number; going?: boolean }
/** A list with the goals stopped here in the place of what was read before the stop, or of nothing. */
export function withStops(l: Read<GoalsAnswer>, kept: Readonly<Record<string, Stop>>): Read<GoalsAnswer> {
  if (!l.data) return l;
  const ps = l.data.programs, mine = Object.values(kept).filter((k) => !ps.some((p) => keyOf(p) === keyOf(k.goal)) || (!k.going && l.at < k.at));
  return mine.length ? { ...l, data: { ...l.data, programs: [...ps.filter((p) => !mine.some((k) => keyOf(k.goal) === keyOf(p))), ...mine.map((k) => k.goal)] } } : l;
}
/** The same for one goal's own read. */
export const oneWithStop = (r: Read<Goal> | null, k: Stop | undefined): Read<Goal> | null => (r && k && (!r.data || (!k.going && r.at < k.at)) ? { ...r, data: k.goal, error: null, status: 200 } : r);

export function Goals({ tick, id }: { tick: number; id: string | null }) {
  useSyncExternalStore(onChange, () => version);
  const [now, setNow] = useState(Date.now), [narrow, setNarrow] = useState(false), [prs, setPrs] = useState<PrStates | null>(null);
  const repo = useRoute().query?.["repo"] ?? null, all = withStops((reads[LIST] ?? NEVER) as Read<GoalsAnswer>, stops), goals = inOrder(all.data?.programs ?? []);
  const row = id ? pick(goals, id, repo) : narrow ? null : goals[0] ?? null, gid = id ?? row?.program_id ?? null, shown = gid ? pathOf(gid, repo ?? (row && twice(row, goals) ? row.repo : null)) : null;
  const one = shown ? oneWithStop((reads[shown] ?? null) as Read<Goal> | null, row ? stops[keyOf(row)] : undefined) : null;
  const look = useCallback((force = false): void => { read(LIST, LIST_MS, force); if (shown) read(shown, ONE_MS, force); }, [shown]);
  useEffect(() => { look(); }, [tick, look]); // a run's event may mean a part changed; the waits above keep that to a read now and then
  useEffect(() => { const t = setInterval(() => { setNow(Date.now()); if (!document.hidden) look(); }, 30_000); return () => clearInterval(t); }, [look]); // a planner at work sends no run event
  useEffect(() => { setNow(Date.now()); }, [all.at]);
  const pr = one?.data?.pull_request?.url ?? null;
  useEffect(() => { if (!pr) return; let alive = true; getPrState().then((x) => { if (alive) setPrs(x); }).catch(() => undefined); return () => { alive = false; }; }, [pr, tick]);
  const acted = useCallback((): void => look(true), [look]);
  const onStopped = useCallback((g: Goal): void => { stops = { ...stops, [keyOf(g)]: { goal: { ...g, state: "stopped", wanted: "stopped", waiting_for: null, stop_reason: "stopped by you" }, at: Date.now() } }; told(); look(true); }, [look]);
  const onContinued = useCallback((g: Goal): void => { const k = stops[keyOf(g)]; if (k) { stops = { ...stops, [keyOf(g)]: { ...k, going: true } }; told(); } }, []);

  // A narrow window shows the list or the goal, never both (styles.css), so no row may be marked as the one on screen while the goal is out of sight.
  const some = goals.length > 0;
  useLayoutEffect(() => {
    const fit = (): void => setNarrow([".split > .list", ".split > .detail"].some((x) => document.querySelector<HTMLElement>(x)?.offsetParent === null));
    fit(); addEventListener("resize", fit); return () => removeEventListener("resize", fit);
  }, [id, some]);
  // There the goal replaces the list, so the focus moves with it, and back to the same row.
  const was = useRef(id), here = !!one?.data || all.data?.programs.some((g) => g.program_id === id) === true, moved = useRef(false);
  useEffect(() => {
    const before = was.current; was.current = id; if (id !== before) moved.current = true;
    if (!moved.current || (id && !here)) return;
    moved.current = false;
    if (id && document.querySelector<HTMLElement>(".list")?.offsetParent === null) document.querySelector<HTMLElement>(".detail h2")?.focus();
    else if (!id && before && (!document.activeElement || document.activeElement === document.body)) document.querySelector<HTMLElement>(`.list a.row[data-goal^="${CSS.escape(before)}"]`)?.focus();
  }, [id, here]);
  // j, k and the arrows step the rows (App.tsx); Escape goes back to the list.
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      if (e.key !== "Escape" || !location.hash.startsWith("#goal/") || e.defaultPrevented || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName) || document.querySelector("dialog[open], .app.nav-open")) return;
      e.preventDefault(); location.hash = href.hub("goals");
    };
    addEventListener("keydown", on); return () => removeEventListener("keydown", on);
  }, []);
  return <GoalsView list={all} id={id} one={one} narrow={narrow} now={now} prs={prs} repo={repo} onRefresh={acted} onStopped={onStopped} onContinued={onContinued} onActed={acted} />;
}
