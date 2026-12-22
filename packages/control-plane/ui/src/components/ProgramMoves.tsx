// A change that spans several repositories, on Deploys: one card with the order its steps went in, where it stopped, and the one button that puts it live or takes it back.
// New file: Deploys.tsx draws one repository's places, and a change across repositories belongs to no single place. It reads `programs` of GET /v1/ship/history (the signed
// record of the home repository, loki-ts/src/ship/program_deploy.ts) and sends POST /v1/ship/program, which runs `loki deploy program` as the terminal does.
// The plan comes first: the order and the rules are shown before anything moves, a take-back asks for its reason, and production asks for its name.
import { useEffect, useRef, useState } from "react";
import { moveProgram, type ProgramAnswer, type ProgramMove, type ProgramRow, type ShipEnvironment, type ShipProgram } from "../api";
import { ago } from "../lib/model";
import { labelClass } from "../lib/pages";
import { Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];
/** Date and minute, in UTC, so two people read the same time. */
export const stamp = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a step's end means, in words, and the chip that carries it. */
export const END: Record<string, [word: string, cls: string]> = {
  accepted: ["Live", labelClass("VERIFIED")], held: ["On hold, waiting for a yes", labelClass("NOT_PROVEN")], failed: ["Failed", labelClass("FAILED")],
  "rolled back": ["Taken back", labelClass("TESTED")], refused: ["Refused", labelClass("FAILED")], "not reached": ["Not reached", labelClass("")],
};
const endOf = (e: string): [string, string] => END[e] ?? [cap(e), labelClass("")];

export interface StepEnd { step: string; end: string; /** a step that was live and then taken back */ then: string | null }
/** How each step of one recorded move ended, in the order the move gave. A step the line does not mention was not reached. */
export function stepsOf(p: ShipProgram): StepEnd[] {
  const d = p.data, row = (rows: readonly ProgramRow[], step: string): ProgramRow | undefined => rows.find((r) => r.step === step);
  return d.order.map((step) => {
    if (d.reverse) return { step, end: row(d.rolled_back, step)?.end ?? "not reached", then: null };
    const fwd = row(d.moved, step)?.end ?? "not reached", back = row(d.rolled_back, step)?.end ?? null;
    return { step, end: fwd, then: fwd === "accepted" && back ? back : null };
  });
}
/** Where a move stopped, in a sentence, or null when it went through. */
export function stoppedAt(p: ShipProgram): string | null {
  if (p.data.ok) return null;
  const steps = stepsOf(p), at = steps.findIndex((x) => (p.data.reverse ? x.end !== "rolled back" : x.end !== "accepted"));
  if (at < 0) return "It did not go through.";
  const x = steps[at]!, where = `step ${at + 1} of ${steps.length}, ${x.step}`;
  if (p.data.reverse) return `The take-back stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}. ${steps.slice(0, at).length ? `The steps before it were taken back. ` : ""}${steps.length - at - 1 ? "The steps after it were not touched, so they are still live." : ""}`.trim();
  const back = steps.filter((y) => y.then === "rolled back").length, stuck = steps.filter((y) => y.then && y.then !== "rolled back");
  return `It stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}. ${back ? `The ${back === 1 ? "step" : `${back} steps`} before it ${back === 1 ? "was" : "were"} taken back. ` : ""}${stuck.length ? `${stuck.map((y) => y.step).join(", ")} could not be taken back and still ${stuck.length === 1 ? "runs" : "run"} there.` : ""}`.trim();
}

export type Standing = "live" | "taken back" | "stopped" | "take-back stopped";
/** What the newest line says about one environment. */
export const standingOf = (p: ShipProgram): Standing => (p.data.reverse ? (p.data.ok ? "taken back" : "take-back stopped") : p.data.ok ? "live" : "stopped");
const STAND: Record<Standing, [string, string]> = { live: ["LIVE", labelClass("VERIFIED")], "taken back": ["TAKEN BACK", labelClass("TESTED")], stopped: ["STOPPED", labelClass("NOT_PROVEN")], "take-back stopped": ["TAKE-BACK STOPPED", labelClass("FAILED")] };

export interface Change { program: string; lines: ShipProgram[]; latest: ShipProgram; env: Map<ShipEnvironment, ShipProgram> }
/** The lines of one repository's record, one change for each program, the newest change first. */
export function changesOf(lines: readonly ShipProgram[]): Change[] {
  const by = new Map<string, ShipProgram[]>();
  for (const l of [...lines].sort((a, b) => a.at.localeCompare(b.at))) by.set(l.data.program, [...(by.get(l.data.program) ?? []), l]);
  return [...by.entries()].map(([program, ls]) => {
    const env = new Map<ShipEnvironment, ShipProgram>();
    for (const l of ls) env.set(l.environment, l);
    return { program, lines: ls, latest: ls[ls.length - 1]!, env };
  }).sort((a, b) => b.latest.at.localeCompare(a.latest.at));
}
const holds = (p: ShipProgram): boolean => standingOf(p) === "live" || standingOf(p) === "take-back stopped";
/** Which button a change leads with: a change that is live is taken back, any other is put live. other: the second button, only when it can mean something. */
export function leadOf(c: Change): { lead: "live" | "back"; other: "live" | "back" | null } {
  const lead = holds(c.latest) ? "back" : "live";
  if (lead === "back") return { lead, other: ENVS.some((e) => !c.env.has(e) || !holds(c.env.get(e)!)) ? "live" : null };
  return { lead, other: [...c.env.values()].some(holds) ? "back" : null };
}
/** The environments a move can be asked for: a take-back offers only those that hold the change now, when there are any. */
const envsFor = (c: Change, kind: "live" | "back"): ShipEnvironment[] => {
  if (kind === "live") return [...ENVS];
  const held = ENVS.filter((e) => { const p = c.env.get(e); return p && holds(p); });
  return held.length ? held : [...ENVS];
};
const firstEnv = (c: Change, kind: "live" | "back"): ShipEnvironment => {
  const all = envsFor(c, kind);
  if (kind === "back") return [...all].reverse().find((e) => c.env.has(e)) ?? all[0]!;
  const open = all.find((e) => { const p = c.env.get(e); return !p || standingOf(p) !== "live"; });
  return c.latest.data.ok && !c.latest.data.reverse ? open ?? c.latest.environment : c.latest.environment;
};

function Steps({ steps }: { steps: readonly StepEnd[] }) {
  return (
    <ol className="plainlist" style={{ listStyle: "none", paddingLeft: 0 }}>
      {steps.map((x, i) => { const [w, cls] = endOf(x.end); return <li key={`${x.step}-${i}`} className="clip"><span className="lbl">{i + 1}</span> <b>{x.step}</b> <span className={cls}>{w}</span>{x.then ? <> then <span className={endOf(x.then)[1]}>{endOf(x.then)[0].toLowerCase()}</span></> : null}</li>; })}
    </ol>
  );
}

/** The answer of one move, as the command gave it: each step's end and its own words, or the refusal and the command a terminal would run. */
export function Answer({ a }: { a: ProgramAnswer }) {
  const me = useRef<HTMLDivElement>(null);
  useEffect(() => { me.current?.focus(); }, [a]); // the button that sent it was disabled while it worked, so the focus goes to what came of it
  const move: ProgramMove | null = a.move, rows = move ? [...move.moved, ...move.rolled_back] : [];
  return (
    <div ref={me} tabIndex={-1} className={a.ok ? "msg" : "msg bad"} role={a.ok ? "status" : "alert"}>
      <div>{a.ok ? (a.move.rehearsal ? "It went through. This was a rehearsal: nothing left this computer." : "It went through.") : a.error}</div>
      {rows.length ? <ul className="plainlist">{rows.map((r, i) => <li key={`${r.step}-${i}`} className="clip"><b>{r.step}</b>: {endOf(r.end)[0].toLowerCase()}{r.say.length ? `. ${r.say.slice(0, 2).map(cap).join(" ")}` : ""}</li>)}</ul> : null}
      {!a.ok && a.command ? <p className="note">In a terminal: <Say text={`\`${a.command}\``} /></p> : null}
    </div>
  );
}

/** The plan, the questions and the button of one move. The environment is chosen here; a take-back asks why, and production asks for its name. */
function MoveForm({ repo, c, kind, onDone, onClose }: { repo: string; c: Change; kind: "live" | "back"; onDone: () => void; onClose: () => void }) {
  const envs = envsFor(c, kind), [env, setEnv] = useState<ShipEnvironment>(firstEnv(c, kind)), [reason, setReason] = useState(""), [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false), [answer, setAnswer] = useState<ProgramAnswer | null>(null), [bad, setBad] = useState<string | null>(null);
  const first = useRef<HTMLSelectElement>(null), id = `prog-${c.program}-${kind}`;
  useEffect(() => { first.current?.focus(); }, []);
  const back = kind === "back", prod = env === "production", why = reason.trim();
  const dash = why.startsWith("-"), ready = !busy && (!back || (why.length > 0 && why.length <= 300 && !dash)) && (!prod || typed === "production");
  const forward = c.latest.data.reverse ? [...c.latest.data.order].reverse() : c.latest.data.order, steps = (back ? [...forward].reverse() : forward).map((step): StepEnd => ({ step, end: "not reached", then: null }));
  const send = (): void => {
    if (!ready) return;
    setBusy(true); setBad(null); setAnswer(null);
    moveProgram({ repo, program: c.program, target: c.latest.target, environment: env, ...(back ? { rollback: true as const, reason: why } : {}), ...(prod ? { confirm: "production" } : {}) })
      .then((a) => { setAnswer(a); onDone(); if (a.ok) { setReason(""); setTyped(""); } })
      .catch((e: unknown) => setBad((e as Error).message)).finally(() => setBusy(false));
  };
  return (
    <form className="ask" aria-label={back ? "Take this change back" : "Put this change live"} onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h3>{back ? "Take this change back" : "Put this change live"}</h3>
      <p className="plain">Plan first. {back ? "Every step goes back, and each one is checked before it does." : "Every step is checked before the first one moves, and one refusal refuses all."} {back ? "" : "The steps then move one after the other, and if one does not end accepted, those that moved are taken back."}</p>
      <ol className="plainlist" style={{ paddingLeft: 22 }}>{steps.map((x, i) => <li key={`${x.step}-${i}`} className="clip"><b>{x.step}</b></li>)}</ol>
      {back ? <p className="note">The signed statement gives the order. It is normally the reverse of how the change went live.</p> : null}
      <label className="f" htmlFor={`${id}-env`}>Where, in {c.latest.target}</label>
      <select className="inp" id={`${id}-env`} ref={first} value={env} onChange={(e) => { setEnv(e.target.value as ShipEnvironment); setTyped(""); }}>{envs.map((e) => <option key={e} value={e}>{cap(e)}</option>)}</select>
      {back ? <><label className="f" htmlFor={`${id}-why`}>Why it is taken back</label><input className="inp" id={`${id}-why`} type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" aria-invalid={dash || undefined} aria-describedby={dash ? `${id}-dash` : undefined} />{dash ? <p className="msg bad" id={`${id}-dash`}>The reason must not start with a dash.</p> : null}</> : null}
      {prod ? <><label className="f" htmlFor={`${id}-name`}>Type production to {back ? "take it back" : "put it live"}</label><input className="inp" id={`${id}-name`} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></> : null}
      <div className="btns">
        <button type="submit" className={back ? "btn bad" : "btn pri"} disabled={!ready}>{busy ? "Working" : back ? `Take it back in ${env}` : `Put it live in ${env}`}</button>
        <button type="button" className="btn" onClick={onClose}>{answer?.ok ? "Close" : "Cancel"}</button>
      </div>
      {bad ? <p className="msg bad" role="alert">{bad}</p> : null}
      {answer ? <Answer a={answer} /> : null}
    </form>
  );
}

/** One change: what it is, where it stands in each environment, how its newest move ended step by step, and the button. */
export function ChangeCard({ repo, c, canDecide, onDone }: { repo: string; c: Change; canDecide: boolean; onDone: () => void }) {
  const [open, setOpen] = useState<"live" | "back" | null>(null), opener = useRef<HTMLButtonElement>(null);
  const p = c.latest, d = p.data, steps = stepsOf(p), stopped = stoppedAt(p), { lead, other } = leadOf(c), earlier = c.lines.slice(0, -1).reverse();
  const toggle = (k: "live" | "back"): void => setOpen(open === k ? null : k);
  const close = (): void => { setOpen(null); opener.current?.focus(); };
  const label = (k: "live" | "back"): string => (k === "live" ? "Put it live" : "Take it back");
  return (
    <div className="card">
      <div className="ihead" style={{ flexWrap: "wrap" }}><h3>A change in {d.order.length} step{s(d.order.length)}</h3><span className={STAND[standingOf(p)][1]}>{STAND[standingOf(p)][0]}</span></div>
      <p className="sub">Change {c.program}, {cap(p.environment)} of {p.target}</p>
      <p className="plain">
        {d.reverse ? "Taken back" : "Moved"}{p.by ? ` by ${p.by}` : ""}, <span title={p.at}>{ago(p.at)}</span>. {stopped ?? (d.reverse ? "Every step was taken back." : "Every step is live.")}
        {d.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}
      </p>
      {c.env.size > 1 ? <p className="plain">{ENVS.filter((e) => c.env.has(e)).map((e) => `${cap(e)}: ${STAND[standingOf(c.env.get(e)!)][0].toLowerCase()}`).join(". ")}.</p> : null}
      <Steps steps={steps} />
      {p.trusted ? null : <p className="note warn">This line is not signed by this computer, so nothing relies on it.</p>}
      {canDecide ? (
        <div className="btns">
          <button type="button" ref={opener} className={lead === "live" ? "btn pri" : "btn bad"} aria-expanded={open === lead} onClick={() => toggle(lead)}>{label(lead)}</button>
          {other ? <button type="button" className="btn" aria-expanded={open === other} onClick={() => toggle(other)}>{label(other)}</button> : null}
        </div>
      ) : <p className="plain"><Say text={`The person who runs this Hub decides this: \`loki deploy program ${c.program} --target ${p.target} --environment ${p.environment}\``} /></p>}
      {canDecide && open ? <MoveForm key={open} repo={repo} c={c} kind={open} onDone={onDone} onClose={close} /> : null}
      {earlier.length ? (
        <details><summary>Earlier moves ({earlier.length})</summary>
          <ul className="plainlist">{earlier.map((e) => <li key={e.id} className="clip">{e.data.reverse ? "Taken back" : "Moved"} in {e.environment}{e.by ? `, by ${e.by}` : ""}, {stamp(e.at)}: {stoppedAt(e) ?? (e.data.reverse ? "every step was taken back" : "every step is live")}</li>)}</ul>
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
