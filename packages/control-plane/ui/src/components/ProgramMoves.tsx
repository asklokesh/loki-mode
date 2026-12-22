// A change that spans several repositories, on Deploys: one card with the order its steps went in, where it stopped, and the one button that puts it live or takes it back.
// New file: Deploys.tsx draws one repository's places, and a change across repositories belongs to no single place. It reads `programs` of GET /v1/ship/history (the signed
// record of the home repository, loki-ts/src/ship/program_deploy.ts) and sends POST /v1/ship/program, which runs `loki deploy program` as the terminal does.
// The plan comes first: the order and the rules are shown before anything moves, a take-back asks for its reason, and production asks for its name. The move runs on
// its own, so the page asks again until it ended. What a card says of today is what the places hold today, not what the move left there.
import { useEffect, useRef, useState } from "react";
import { askMove, HttpError, moveProgram, type ProgramAnswer, type ProgramMove, type ProgramRow, type ShipEnvironment, type ShipProgram } from "../api";
import { ago, dot, goalTitle } from "../lib/model";
import { Button, Select, TextField } from "./Controls";
import { type IconId, type Tone } from "./Icon";
import { Note, Tag } from "./Status";
import { Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const ASK_MS = 2000, READ_MS = 5000;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];
/** Date and minute, in UTC, so two people read the same time. */
export const stamp = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a step's end means, in words, and the chip that carries it. */
export const END: Record<string, [word: string, tone: Tone | undefined]> = {
  accepted: ["Live", "ok"], held: ["On hold, waiting for a yes", "warn"], failed: ["Failed", "bad"],
  "rolled back": ["Taken back", "f3"], refused: ["Refused", "bad"], "not reached": ["Not reached", undefined],
  "not there": ["Nothing to take back", undefined],
  "not passed": ["Did not pass, and its new build is not there", "bad"], // held, with the build before it back in place: nothing waits for a yes
};
/** What a step's place holds today, when that is not what the move left there. */
const SINCE: Record<string, [word: string, tone: Tone | undefined]> = { gone: ["not there any more", "f3"], held: ["on hold since", "warn"], unknown: ["not known since", "warn"], live: ["accepted since", "ok"] };
const endOf = (e: string): [string, Tone | undefined] => END[e] ?? [cap(e), undefined];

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
const STAND: Record<Standing, [string, Tone | undefined]> = { changed: ["Not all live", "warn"], waiting: ["Waiting", "warn"], moving: ["Moving", "ac"], "cut off": ["Cut off", "bad"], live: ["Live", "ok"], "taken back": ["Taken back", "f3"], stopped: ["Stopped", "warn"], "take-back stopped": ["Take-back stopped", "bad"] };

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

const ICON: Partial<Record<Tone, IconId>> = { ok: "check", warn: "needs", bad: "alert", ac: "running", f3: "dash" };
export const Chip = ({ word, tone }: { word: string; tone: Tone | undefined }) => <Tag icon={tone ? ICON[tone] ?? "dash" : "dash"} tone={tone}>{word}</Tag>;
/** The standing of one change, as the chip a table cell and a panel head both draw. */
export const StandChip = ({ p }: { p: ShipProgram }) => <Chip word={STAND[standingOf(p)][0]} tone={STAND[standingOf(p)][1]} />;

function Steps({ steps }: { steps: readonly StepEnd[] }) {
  return (
    <div role="list" className="lk-sect" aria-label="Steps of the change">
      {steps.map((x, i) => { const [w, tone] = endOf(x.end); return <div role="listitem" key={`${x.step}-${i}`} className="lk-line"><span className="lk-f3">{i + 1}</span><b className="lk-name lk-cut">{x.name}</b><Chip word={w} tone={tone} />{x.then ? <><span className="lk-f3">then</span><Chip word={endOf(x.then)[0]} tone={endOf(x.then)[1]} /></> : null}{x.since ? <Chip word={SINCE[x.since]?.[0] ?? x.since} tone={SINCE[x.since]?.[1]} /> : null}</div>; })}
    </div>
  );
}

/** The answer of one move, as the command gave it: each step's end and its own words, or the refusal and the command a terminal would run. */
export function Answer({ a, titles }: { a: ProgramAnswer; titles?: Record<string, string> }) {
  const me = useRef<HTMLDivElement>(null);
  useEffect(() => { me.current?.focus(); }, [a]); // the button that sent it was disabled while it worked, so the focus goes to what came of it
  if (a.ok && a.moving) return <div ref={me} tabIndex={-1}><Note tone="ok">It is moving now, one step after the other. This can take many minutes; it goes on when you leave this page.</Note></div>;
  const move: ProgramMove | null = a.move, rows = move ? [...move.moved, ...move.rolled_back] : [];
  return (
    <div ref={me} tabIndex={-1} className="lk-sect">
      <Note tone={a.ok ? "ok" : "bad"}>{a.ok ? (a.move.rehearsal ? "It went through. This was a rehearsal: nothing left this computer." : "It went through.") : a.error}</Note>
      {rows.length ? <div role="list" className="lk-sect">{rows.map((r, i) => <div role="listitem" key={`${r.step}-${i}`}><b className="lk-name">{titles?.[r.step] ?? r.step}</b>: {endOf(r.end === "held" && !move?.rolled_back.includes(r) && move?.waits !== r.step ? "not passed" : r.end)[0].toLowerCase()}{r.say.length ? `. ${r.say.slice(0, 2).map((t) => dot(cap(t))).join(" ")}` : ""}</div>)}</div> : null}
      {!a.ok && a.command ? <p className="lk-f2 lk-sm">In a terminal: <Say text={`\`${a.command}\``} /></p> : null}
    </div>
  );
}

/** The plan, the questions and the button of one move. The environment is chosen here; a take-back asks why, and production asks for its name. */
function MoveForm({ repo, c, kind, onDone, onClose }: { repo: string; c: Change; kind: "live" | "back"; onDone: () => void; onClose: () => void }) {
  const spots = placesFor(c, kind), [at, setAt] = useState<string>(placeKey(firstPlace(c, kind))), { target, environment: env } = spots.find((x) => placeKey(x) === at) ?? spots[0]!, [reason, setReason] = useState(""), [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false), [answer, setAnswer] = useState<ProgramAnswer | null>(null), [bad, setBad] = useState<string | null>(null);
  const moving = answer?.ok && answer.moving ? answer.id : null;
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
    <form className="lk-sect" aria-label={back ? "Take this change back" : "Put this change live"} onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h2>{back ? "Take this change back" : "Put this change live"}</h2>
      <p className="lk-f2">{back ? "Every step that is there goes back, and each one is checked before it does." : "Every step is checked before the first one moves, and one refusal refuses all. If one fails, those that moved are taken back."}</p>
      <div role="list" className="lk-sect">{steps.map((x, i) => <div role="listitem" key={`${x}-${i}`}><b className="lk-name">{nameOf(c.latest, x)}</b></div>)}</div>
      <details><summary>How it goes on from a hold</summary><p className="lk-f2 lk-sm">If a new build is put on hold, the steps before it stay until you accept it or take the change back.{back ? " The signed statement gives the order. It is normally the reverse of how the change went live." : ""}</p></details>
      {c.latest.twice && !back ? <Note>This change moves one repository in two steps, so only preview takes all of it at once. Past preview, move each step by itself, in this order, with <Say text="`loki deploy to`" /> in a terminal.</Note> : null}
      <Select label="Where" value={placeKey({ target, environment: env })} options={spots.map((x) => ({ value: placeKey(x), label: cap(placeKey(x)) }))} onChange={(v) => { setAt(v); setTyped(""); }} />
      {back ? <TextField label="Why it is taken back" type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" autoFocus error={dash ? "The reason must not start with a dash." : undefined} /> : null}
      {prod ? <TextField label={`Type production to ${back ? "take it back" : "put it live"}`} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
      <div className="lk-line">
        <Button type="submit" kind={back ? "harm" : "main"} busy={busy || moving !== null} disabled={!ready}>{moving !== null ? "Moving" : back ? `Take back in ${env}` : `Put live in ${env}`}</Button>
        <Button onClick={onClose}>{answer?.ok || moving !== null ? "Close" : "Cancel"}</Button>
      </div>
      {bad ? <Note tone="bad">{bad}</Note> : null}
      {answer ? <Answer a={answer} titles={c.latest.titles} /> : null}
    </form>
  );
}

/** What a change is called: its goal in words, else how many steps it has. */
export const changeName = (p: ShipProgram): string => (p.goal_words ? goalTitle(p.goal_words) : `A change in ${p.data.order.length} step${s(p.data.order.length)}`);
/** The buttons a person has for one change (the ones the server's can_decide lets), and the places it stands in. */
export function changeLabels(c: Change): { lead: "live" | "back" | null; other: "live" | "back" | null; label: (k: "live" | "back") => string } {
  return { ...leadOf(c), label: (k) => (k === "back" ? "Take back" : standingOf(c.latest) === "live" ? `Put live in ${firstPlace(c, "live").environment} too` : "Put live") };
}

/** One change, read in a panel: what it is, where it stands in each environment, how its newest move ended step by step, and the buttons. */
export function ChangeView({ repo, c, canDecide, onDone }: { repo: string; c: Change; canDecide: boolean; onDone: () => void }) {
  const [open, setOpen] = useState<"live" | "back" | null>(null), opener = useRef<HTMLDivElement>(null);
  const p = c.latest, d = p.data, steps = stepsOf(p), stopped = stoppedAt(p), { lead, other, label } = changeLabels(c), earlier = c.lines.slice(0, -1).reverse();
  const moving = standingOf(p) === "moving";
  useEffect(() => { // somebody's move, or this page's own after a reload: read the record again while it goes on
    if (!moving) return;
    const t = setInterval(onDone, READ_MS);
    return () => clearInterval(t);
  }, [moving, onDone]);
  const toggle = (k: "live" | "back"): void => setOpen(open === k ? null : k);
  const close = (): void => { setOpen(null); opener.current?.querySelector("button")?.focus(); };
  const kind = (k: "live" | "back"): "main" | "harm" | "quiet" => (k === "back" ? "harm" : k === lead ? "main" : "quiet");
  return (
    <div className="lk-pad" data-testid="change-view">
      <div className="lk-line"><StandChip p={p} /><span className="lk-f3 lk-sm" title={`Change ${c.program}`}>{p.environment} of {p.target}</span></div>
      <p className="lk-sect">
        {d.reverse ? "Taken back" : "Moved"}{p.by ? ` by ${p.by}` : ""}, <span title={p.at}>{ago(p.at)}</span>. {stopped ?? wentThrough(p, true)}
        {d.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}
      </p>
      {c.at.size > 1 ? <p className="lk-f2 lk-sm">{spotsOf(c).filter((x) => c.at.has(placeKey(x))).map((x) => `${cap(placeKey(x))}: ${STAND[standingOf(c.at.get(placeKey(x))!)][0].toLowerCase()}`).join(". ")}.</p> : null}
      <Steps steps={steps} />
      {p.trusted ? null : <Note>This line is not signed by this computer, so nothing relies on it.</Note>}
      {canDecide ? (
        <div className="lk-line" ref={opener}>
          {lead ? <Button kind={kind(lead)} active={open === lead} aria-expanded={open === lead} onClick={() => toggle(lead)}>{label(lead)}</Button> : null}
          {other ? <Button kind={kind(other)} aria-expanded={open === other} onClick={() => toggle(other)}>{label(other)}</Button> : null}
        </div>
      ) : <details><summary>Who decides this</summary><p className="lk-f2 lk-sm"><Say text={`The person who runs this Hub decides this: \`loki deploy program ${c.program} --target ${p.target} --environment ${p.environment}\``} /></p></details>}
      {canDecide && open ? <MoveForm key={open} repo={repo} c={c} kind={open} onDone={onDone} onClose={close} /> : null}
      {earlier.length ? (
        <details><summary>Earlier moves ({earlier.length})</summary>
          <div role="list" className="lk-sect">{earlier.map((e) => <div role="listitem" key={e.id}>{e.data.reverse ? "Taken back" : "Moved"} in {placeKey(e)}{e.by ? `, by ${e.by}` : ""}, {stamp(e.at)}: {stoppedAt({ ...e, now: undefined }) ?? wentThrough(e, false)}</div>)}</div>
        </details>
      ) : null}
    </div>
  );
}
