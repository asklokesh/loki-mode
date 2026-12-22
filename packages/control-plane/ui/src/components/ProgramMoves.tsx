// A change that spans several repositories, on Deploys: one card with the order its steps went in, where it stopped, and the one button that puts it live or takes it back.
// New file: Deploys.tsx draws one repository's places, and a change across repositories belongs to no single place. It reads `programs` of GET /v1/ship/history (the signed
// record of the home repository, loki-ts/src/ship/program_deploy.ts) and sends POST /v1/ship/program, which runs `loki deploy program` as the terminal does.
// The plan comes first: the order and the rules are shown before anything moves, a take-back asks for its reason, and production asks for its name. The move runs on
// its own, so the page asks again until it ended. What a card says of today is what the places hold today, not what the move left there.
import { useEffect, useRef, useState } from "react";
import { askMove, HttpError, moveProgram, type ProgramAnswer, type ProgramMove, type ProgramRow, type ShipEnvironment, type ShipProgram } from "../api";
import { ago, dot, goalTitle } from "../lib/model";
import { labelClass } from "../lib/pages";
import { Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const ASK_MS = 2000, READ_MS = 5000;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];
/** Date and minute, in UTC, so two people read the same time. */
export const stamp = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a step's end means, in words, and the chip that carries it. */
export const END: Record<string, [word: string, cls: string]> = {
  accepted: ["Live", labelClass("VERIFIED")], held: ["On hold, waiting for a yes", labelClass("NOT_PROVEN")], failed: ["Failed", labelClass("FAILED")],
  "rolled back": ["Taken back", labelClass("TESTED")], refused: ["Refused", labelClass("FAILED")], "not reached": ["Not reached", labelClass("")],
  "not there": ["Was not there", labelClass("")],
  "not passed": ["Did not pass, and its new build is not there", labelClass("FAILED")], // held, with the build before it back in place: nothing waits for a yes
};
/** What a step's place holds today, when that is not what the move left there. */
const SINCE: Record<string, [word: string, cls: string]> = { gone: ["not there any more", labelClass("STOPPED")], held: ["on hold since", labelClass("NOT_PROVEN")], unknown: ["not known since", labelClass("NOT_PROVEN")], live: ["accepted since", labelClass("VERIFIED")] };
const endOf = (e: string): [string, string] => END[e] ?? [cap(e), labelClass("")];

export interface StepEnd { step: string; /** the step in words */ name: string; end: string; /** a step that was live and then taken back */ then: string | null; /** its place holds something else today (SINCE) */ since: string | null }
/** A step in words. "." is the home repository, and names nothing on a page. */
const nameOf = (p: ShipProgram, step: string): string => p.titles?.[step] ?? step;
/** How each step of one recorded move ended, in the order the move gave. A step the line does not mention was not reached. */
export function stepsOf(p: ShipProgram): StepEnd[] {
  const d = p.data, row = (rows: readonly ProgramRow[], step: string): ProgramRow | undefined => rows.find((r) => r.step === step);
  return d.order.map((step) => {
    if (d.reverse) return { step, name: nameOf(p, step), end: row(d.rolled_back, step)?.end ?? "not reached", then: null, since: null };
    const ended = row(d.moved, step)?.end ?? "not reached", fwd = ended === "held" && d.waits !== step ? "not passed" : ended, back = row(d.rolled_back, step)?.end ?? null;
    const then = fwd === "accepted" && back ? back : null, now = p.now?.[step], left = fwd === "accepted" ? "live" : fwd === "held" ? "held" : null;
    return { step, name: nameOf(p, step), end: fwd, then, since: then === null && left !== null && now !== undefined && now !== left ? now : null };
  });
}
/** Where a move stopped, in a sentence, or null when it went through. */
export function stoppedAt(p: ShipProgram): string | null {
  if (p.data.ok) return null;
  const steps = stepsOf(p), at = steps.findIndex((x) => (p.data.reverse ? x.end !== "rolled back" && x.end !== "not there" : x.end !== "accepted"));
  if (p.data.end === "started") {
    const far = steps.filter((x) => x.end === (p.data.reverse ? "rolled back" : "accepted")).length, got = `${far} of ${steps.length} steps ${far === 1 ? "is" : "are"} ${p.data.reverse ? "taken back" : "there"}`;
    return p.running ? `It is moving now: ${got}.` : `It was cut off before it ended: ${got}${at < 0 ? "" : `, and what ${steps[at]!.name} holds is not known`}. Nothing was taken back by itself.`;
  }
  if (at < 0) return "It did not go through.";
  const x = steps[at]!, where = `step ${at + 1} of ${steps.length}, ${x.name}`;
  if (p.data.reverse) return `The take-back stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}. ${steps.slice(0, at).length ? `The steps before it were taken back. ` : ""}${steps.length - at - 1 ? "The steps after it were not touched, so they are still live." : ""}`.trim();
  const before = at === 0 ? "" : at === 1 ? "The step before it stays, because that build may need it. " : `The ${at} steps before it stay, because that build may need them. `;
  if (p.data.waits === x.step) {
    if (x.since === "live") return `${cap(x.name)}, ${where.split(",")[0]}, was accepted since. Put the change live again to go on with the rest.`;
    if (x.since === "gone") return `It waited at ${where}, and that build is not there any more. ${at === 0 ? "" : `The ${at === 1 ? "step before it is" : `${at} steps before it are`} still live. Take the change back, or put it live again.`}`.trim();
    return `It waits at ${where}: ${x.end === "held" ? "its new build is there, on hold" : "nobody knows whether its new build is there"}. ${before}${x.end === "held" ? "Accept that build on its own card, then put the change live again to go on with the rest, or take the change back." : "Look at it, then put the change live again, or take the change back."}`;
  }
  const back = steps.filter((y) => y.then === "rolled back").length, stuck = steps.filter((y) => y.then && y.then !== "rolled back");
  return `It stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}. ${back ? `The ${back === 1 ? "step" : `${back} steps`} before it ${back === 1 ? "was" : "were"} taken back. ` : ""}${stuck.length ? `${stuck.map((y) => y.name).join(", ")} could not be taken back and still ${stuck.length === 1 ? "runs" : "run"} there.` : ""}`.trim();
}

export type Standing = "live" | "changed" | "waiting" | "moving" | "cut off" | "taken back" | "stopped" | "take-back stopped";
/** What the newest line, and what its places hold today, say about one place. */
export const standingOf = (p: ShipProgram): Standing => {
  if (p.data.end === "started") return p.running ? "moving" : "cut off";
  if (p.data.reverse) return p.data.ok ? "taken back" : "take-back stopped";
  if (!p.data.ok) return p.data.waits ? "waiting" : "stopped";
  return stepsOf(p).some((x) => x.since) ? "changed" : "live";
};
/** What a move that went through says: what was so then, and what is so today only when the places were looked at. */
export function wentThrough(p: ShipProgram, today: boolean): string {
  if (p.data.reverse) return "Every step that was there was taken back.";
  const off = stepsOf(p).filter((x) => x.since);
  if (!today || !p.now || p.data.order.some((x) => !(x in p.now!))) return "Every step was live when it ended.";
  return off.length ? `Every step was live when it ended. Today ${off.map((x) => `${x.name} is ${SINCE[x.since!]?.[0] ?? x.since}`).join(", ")}.` : "Every step is live.";
}
const STAND: Record<Standing, [string, string]> = { changed: ["NOT ALL LIVE", labelClass("NOT_PROVEN")], waiting: ["WAITING", labelClass("NOT_PROVEN")], moving: ["MOVING", labelClass("RUNNING")], "cut off": ["CUT OFF", labelClass("FAILED")], live: ["LIVE", labelClass("VERIFIED")], "taken back": ["TAKEN BACK", labelClass("TESTED")], stopped: ["STOPPED", labelClass("NOT_PROVEN")], "take-back stopped": ["TAKE-BACK STOPPED", labelClass("FAILED")] };

export interface Change { program: string; lines: ShipProgram[]; latest: ShipProgram; /** the newest move of each place, by placeKey */ at: Map<string, ShipProgram> }
interface Spot { target: string; environment: ShipEnvironment }
const placeKey = (x: Spot): string => `${x.environment} of ${x.target}`;
/** The lines of one repository's record, one change for each program, the newest change first. */
export function changesOf(lines: readonly ShipProgram[]): Change[] {
  const by = new Map<string, ShipProgram[]>();
  for (const l of [...lines].sort((a, b) => a.at.localeCompare(b.at))) by.set(l.data.program, [...(by.get(l.data.program) ?? []), l]);
  return [...by.entries()].map(([program, ls]) => {
    const at = new Map<string, ShipProgram>();
    for (const l of ls) at.set(placeKey(l), l);
    return { program, lines: ls, latest: ls[ls.length - 1]!, at };
  }).sort((a, b) => b.latest.at.localeCompare(a.latest.at));
}
/** The change, or a part of it, is there. */
const holds = (p: ShipProgram): boolean => { const st = standingOf(p); return st !== "moving" && st !== "taken back" && (st !== "stopped" || stepsOf(p).some((x) => x.end === "accepted" && x.then !== "rolled back")); };
/** It can go on from where it is: the build it waited for was accepted, or it was cut off. */
const goesOn = (p: ShipProgram): boolean => (standingOf(p) === "cut off" && !p.data.reverse) || (standingOf(p) === "waiting" && stepsOf(p).some((x) => x.since === "live"));
/** Where a change that is there can still be put: past the furthest environment every step of it is live in, and where a part of it is. An environment before that has nothing to add. */
function openFor(c: Change): Spot[] {
  const liveAt = (x: Spot): boolean => { const p = c.at.get(placeKey(x)); return !!p && standingOf(p) === "live"; };
  const far = (target: string): number => Math.max(-1, ...ENVS.map((e, i) => (liveAt({ target, environment: e }) ? i : -1)));
  return spotsOf(c).filter((x) => { const p = c.at.get(placeKey(x)); return !liveAt(x) && (ENVS.indexOf(x.environment) > far(x.target) || (!!p && holds(p))); });
}
/** Which button a change leads with: a change that is there is taken back, one that can go on or is not there is put live. other: the second button, only when it can
 *  mean something. While it moves there is none. */
export function leadOf(c: Change): { lead: "live" | "back" | null; other: "live" | "back" | null } {
  if (standingOf(c.latest) === "moving") return { lead: null, other: null };
  const lead = holds(c.latest) && !goesOn(c.latest) ? "back" : "live";
  if (lead === "back") return { lead, other: openFor(c).length ? "live" : null };
  return { lead, other: [...c.at.values()].some(holds) ? "back" : null };
}
/** Every environment of every target this change was moved to; only preview, and where it was moved, when it moves one repository in two steps: past preview that
 *  is always refused. */
const spotsOf = (c: Change): Spot[] => [...new Set(c.lines.map((l) => l.target))].sort().flatMap((target) => ENVS.map((environment) => ({ target, environment })).filter((x) => !c.latest.twice || x.environment === "preview" || c.at.has(placeKey(x))));
/** The places a move can be asked for: a take-back offers only those that hold the change now, when there are any. */
export function placesFor(c: Change, kind: "live" | "back"): Spot[] {
  const all = spotsOf(c), held = all.filter((x) => { const p = c.at.get(placeKey(x)); return p && holds(p); });
  return kind === "back" && held.length ? held : all;
}
export function firstPlace(c: Change, kind: "live" | "back"): Spot {
  const all = placesFor(c, kind), last = all.find((x) => placeKey(x) === placeKey(c.latest));
  if (kind === "back") return last ?? [...all].reverse().find((x) => c.at.has(placeKey(x))) ?? all[0]!;
  return (standingOf(c.latest) === "live" ? openFor(c).find((x) => x.target === c.latest.target) : undefined) ?? last ?? all[0]!;
}

function Steps({ steps }: { steps: readonly StepEnd[] }) {
  return (
    <ol className="plainlist" style={{ listStyle: "none", paddingLeft: 0 }}>
      {steps.map((x, i) => { const [w, cls] = endOf(x.end); return <li key={`${x.step}-${i}`} className="clip"><span className="lbl">{i + 1}</span> <b>{x.name}</b> <span className={cls}>{w}</span>{x.then ? <> then <span className={endOf(x.then)[1]}>{endOf(x.then)[0].toLowerCase()}</span></> : null}{x.since ? <> <span className={SINCE[x.since]?.[1] ?? labelClass("")}>{SINCE[x.since]?.[0] ?? x.since}</span></> : null}</li>; })}
    </ol>
  );
}

/** The answer of one move, as the command gave it: each step's end and its own words, or the refusal and the command a terminal would run. */
export function Answer({ a, titles }: { a: ProgramAnswer; titles?: Record<string, string> }) {
  const me = useRef<HTMLDivElement>(null);
  useEffect(() => { me.current?.focus(); }, [a]); // the button that sent it was disabled while it worked, so the focus goes to what came of it
  if (a.ok && a.moving) return <div ref={me} tabIndex={-1} className="msg" role="status">It is moving now, one step after the other. This can take many minutes; it goes on when you leave this page.</div>;
  const move: ProgramMove | null = a.move, rows = move ? [...move.moved, ...move.rolled_back] : [];
  return (
    <div ref={me} tabIndex={-1} className={a.ok ? "msg" : "msg bad"} role={a.ok ? "status" : "alert"}>
      <div>{a.ok ? (a.move.rehearsal ? "It went through. This was a rehearsal: nothing left this computer." : "It went through.") : a.error}</div>
      {rows.length ? <ul className="plainlist">{rows.map((r, i) => <li key={`${r.step}-${i}`} className="clip"><b>{titles?.[r.step] ?? r.step}</b>: {endOf(r.end === "held" && !move?.rolled_back.includes(r) && move?.waits !== r.step ? "not passed" : r.end)[0].toLowerCase()}{r.say.length ? `. ${r.say.slice(0, 2).map((t) => dot(cap(t))).join(" ")}` : ""}</li>)}</ul> : null}
      {!a.ok && a.command ? <p className="note">In a terminal: <Say text={`\`${a.command}\``} /></p> : null}
    </div>
  );
}

/** The plan, the questions and the button of one move. The environment is chosen here; a take-back asks why, and production asks for its name. */
function MoveForm({ repo, c, kind, onDone, onClose }: { repo: string; c: Change; kind: "live" | "back"; onDone: () => void; onClose: () => void }) {
  const spots = placesFor(c, kind), [at, setAt] = useState<string>(placeKey(firstPlace(c, kind))), { target, environment: env } = spots.find((x) => placeKey(x) === at) ?? spots[0]!, [reason, setReason] = useState(""), [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false), [answer, setAnswer] = useState<ProgramAnswer | null>(null), [bad, setBad] = useState<string | null>(null);
  const moving = answer?.ok && answer.moving ? answer.id : null;
  const first = useRef<HTMLSelectElement>(null), id = `prog-${c.program}-${kind}`;
  useEffect(() => { first.current?.focus(); }, []);
  const back = kind === "back", prod = env === "production", why = reason.trim();
  const dash = why.startsWith("-"), ready = !busy && moving === null && (!back || (why.length > 0 && why.length <= 300 && !dash)) && (!prod || typed === "production");
  useEffect(() => { // the move runs on its own: ask until it ended
    if (moving === null) return;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => void askMove(moving).then((a) => { if (!live) return; if (a.ok && a.moving) timer = setTimeout(ask, ASK_MS); else { setAnswer(a); onDone(); if (a.ok) { setReason(""); setTyped(""); } } })
      .catch((e: unknown) => { if (!live) return; if (e instanceof HttpError && e.status === 404) { setAnswer(null); setBad(e.message); onDone(); } else timer = setTimeout(ask, ASK_MS); }); // the Hub did not answer for a moment: the move goes on
    timer = setTimeout(ask, ASK_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [moving]);
  const forward = c.latest.data.reverse ? [...c.latest.data.order].reverse() : c.latest.data.order, steps = back ? [...forward].reverse() : forward;
  const send = (): void => {
    if (!ready) return;
    setBusy(true); setBad(null); setAnswer(null);
    moveProgram({ repo, program: c.program, target, environment: env, ...(back ? { rollback: true as const, reason: why } : {}), ...(prod ? { confirm: "production" } : {}) })
      .then((a) => { setAnswer(a); onDone(); if (a.ok && !a.moving) { setReason(""); setTyped(""); } })
      .catch((e: unknown) => setBad((e as Error).message)).finally(() => setBusy(false));
  };
  return (
    <form className="ask" aria-label={back ? "Take this change back" : "Put this change live"} onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h3>{back ? "Take this change back" : "Put this change live"}</h3>
      <p className="plain">Plan first. {back ? "Every step that is there goes back, and each one is checked before it does." : "Every step is checked before the first one moves, and one refusal refuses all. The steps then move one after the other. If one fails, those that moved are taken back. If a new build is put on hold, the steps before it stay until you accept it or take the change back."}</p>
      <ol className="plainlist" style={{ paddingLeft: 22 }}>{steps.map((x, i) => <li key={`${x}-${i}`} className="clip"><b>{nameOf(c.latest, x)}</b></li>)}</ol>
      {back ? <p className="note">The signed statement gives the order. It is normally the reverse of how the change went live.</p> : null}
      {c.latest.twice && !back ? <p className="note">This change moves one repository in two steps, so only preview takes all of it at once. Past preview, move each step by itself, in this order, with <Say text="`loki deploy to`" /> in a terminal.</p> : null}
      <label className="f" htmlFor={`${id}-env`}>Where</label>
      <select className="inp" id={`${id}-env`} ref={first} value={placeKey({ target, environment: env })} onChange={(e) => { setAt(e.target.value); setTyped(""); }}>{spots.map((x) => <option key={placeKey(x)} value={placeKey(x)}>{cap(placeKey(x))}</option>)}</select>
      {back ? <><label className="f" htmlFor={`${id}-why`}>Why it is taken back</label><input className="inp" id={`${id}-why`} type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" aria-invalid={dash || undefined} aria-describedby={dash ? `${id}-dash` : undefined} />{dash ? <p className="msg bad" id={`${id}-dash`}>The reason must not start with a dash.</p> : null}</> : null}
      {prod ? <><label className="f" htmlFor={`${id}-name`}>Type production to {back ? "take it back" : "put it live"}</label><input className="inp" id={`${id}-name`} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></> : null}
      <div className="btns">
        <button type="submit" className={back ? "btn bad" : "btn pri"} disabled={!ready}>{busy ? "Working" : moving !== null ? "Moving" : back ? `Take it back in ${env}` : `Put it live in ${env}`}</button>
        <button type="button" className="btn" onClick={onClose}>{answer?.ok || moving !== null ? "Close" : "Cancel"}</button>
      </div>
      {bad ? <p className="msg bad" role="alert">{bad}</p> : null}
      {answer ? <Answer a={answer} titles={c.latest.titles} /> : null}
    </form>
  );
}

/** One change: what it is, where it stands in each environment, how its newest move ended step by step, and the button. */
export function ChangeCard({ repo, c, canDecide, onDone }: { repo: string; c: Change; canDecide: boolean; onDone: () => void }) {
  const [open, setOpen] = useState<"live" | "back" | null>(null), opener = useRef<HTMLButtonElement>(null);
  const p = c.latest, d = p.data, steps = stepsOf(p), stopped = stoppedAt(p), { lead, other } = leadOf(c), earlier = c.lines.slice(0, -1).reverse();
  const moving = standingOf(p) === "moving";
  useEffect(() => { // somebody's move, or this page's own after a reload: read the record again while it goes on
    if (!moving) return;
    const t = setInterval(onDone, READ_MS);
    return () => clearInterval(t);
  }, [moving, onDone]);
  const toggle = (k: "live" | "back"): void => setOpen(open === k ? null : k);
  const close = (): void => { setOpen(null); opener.current?.focus(); };
  const label = (k: "live" | "back"): string => (k === "back" ? "Take it back" : standingOf(p) === "live" ? `Put it in ${firstPlace(c, "live").environment} too` : "Put it live"), what = `change in ${d.order.length} step${s(d.order.length)}`;
  return (
    <div className="card">
      <div className="ihead" style={{ flexWrap: "wrap" }}><h3 className="clip">{p.goal_words ? goalTitle(p.goal_words) : `A ${what}`}</h3><span className={STAND[standingOf(p)][1]}>{STAND[standingOf(p)][0]}</span></div>
      <p className="sub" title={`Change ${c.program}`}>{p.goal_words ? `A ${what}, ` : `Change ${c.program}, `}{p.environment} of {p.target}</p>
      <p className="plain">
        {d.reverse ? "Taken back" : "Moved"}{p.by ? ` by ${p.by}` : ""}, <span title={p.at}>{ago(p.at)}</span>. {stopped ?? wentThrough(p, true)}
        {d.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}
      </p>
      {c.at.size > 1 ? <p className="plain">{spotsOf(c).filter((x) => c.at.has(placeKey(x))).map((x) => `${cap(placeKey(x))}: ${STAND[standingOf(c.at.get(placeKey(x))!)][0].toLowerCase()}`).join(". ")}.</p> : null}
      <Steps steps={steps} />
      {p.trusted ? null : <p className="note warn">This line is not signed by this computer, so nothing relies on it.</p>}
      {canDecide ? (
        <div className="btns">
          {lead ? <button type="button" ref={opener} className={lead === "live" ? "btn pri" : "btn bad"} aria-expanded={open === lead} onClick={() => toggle(lead)}>{label(lead)}</button> : null}
          {other ? <button type="button" className="btn" aria-expanded={open === other} onClick={() => toggle(other)}>{label(other)}</button> : null}
        </div>
      ) : <p className="plain"><Say text={`The person who runs this Hub decides this: \`loki deploy program ${c.program} --target ${p.target} --environment ${p.environment}\``} /></p>}
      {canDecide && open ? <MoveForm key={open} repo={repo} c={c} kind={open} onDone={onDone} onClose={close} /> : null}
      {earlier.length ? (
        <details><summary>Earlier moves ({earlier.length})</summary>
          <ul className="plainlist">{earlier.map((e) => <li key={e.id} className="clip">{e.data.reverse ? "Taken back" : "Moved"} in {placeKey(e)}{e.by ? `, by ${e.by}` : ""}, {stamp(e.at)}: {stoppedAt({ ...e, now: undefined }) ?? wentThrough(e, false)}</li>)}</ul>
        </details>
      ) : null}
    </div>
  );
}

/** The changes of one repository's record, as cards. Nothing is drawn when it holds none. */
export function ProgramMoves({ repo, programs, canDecide, onDone }: { repo: string; programs: readonly ShipProgram[] | undefined; canDecide: boolean; onDone: () => void }) {
  const changes = changesOf(programs ?? []);
  return <>{changes.map((c) => <ChangeCard key={c.program} repo={repo} c={c} canDecide={canDecide} onDone={onDone} />)}</>;
}
