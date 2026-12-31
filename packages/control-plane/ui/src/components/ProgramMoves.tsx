// A change that spans several repositories, on Deploys: one card with the order its steps went in, where it stopped, and the one button that puts it live or takes it back.
// New file: Deploys.tsx draws one repository's places, and a change across repositories belongs to no single place. It reads `programs` of GET /v1/ship/history (the signed
// record of the home repository, loki-ts/src/ship/program_deploy.ts) and sends POST /v1/ship/program, which runs `loki deploy program` as the terminal does.
// The plan comes first: the order and the rules are shown before anything moves, a take-back asks for its reason, and production asks for its name. The move runs on
// its own, so the page asks again until it ended. What a card says of today is what the places hold today, not what the move left there.
import { ROLLBACK_LIMITS } from "../../../../../loki-ts/src/cli/registry";
import { useEffect, useRef, useState } from "react";
import { askMove, authToken, base, getCustomerReview, type CustomerReview, HttpError, moveProgram, type ProgramAnswer, type ProgramMove, type ProgramRow, type RecordedProbe, type SchemaWrite, type ShipEnvironment, type ShipProgram } from "../api";
import { ago, dot, goalTitle } from "../lib/model";
import { actionFailure } from "../lib/data";
import { href, withQuery } from "../lib/router";
import { useLive } from "../lib/touch";
import { Field, Button, Select, TextField, vars } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { Note } from "./Status";
import { Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const ASK_MS = 2000, READ_MS = 5000;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];
/** Date and minute, in UTC, so two people read the same time. */
export const stamp = (iso: string): string => {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC` : "Unknown time";
};

/** What a step's end means, in words, and how heavy the word is. */
export const END: Record<string, [word: string, weight?: Weight]> = {
  accepted: ["Live"], held: ["On hold, waiting for a yes", "look"], failed: ["Failed", "look"],
  "rolled back": ["Taken back", "quiet"], refused: ["Refused", "look"], "may be there": ["Not accepted, its new build may be there", "look"], "not reached": ["Not reached", "quiet"], unconfirmed: ["Unconfirmed", "look"],
  "not there": ["Nothing to take back", "quiet"],
  "not passed": ["Did not pass, and its new build is not there", "look"], // held, with the build before it back in place: nothing waits for a yes
};
/** What a step's place holds today, when that is not what the move left there. */
const SINCE: Record<string, [word: string, weight?: Weight]> = { gone: ["not there any more", "quiet"], held: ["on hold since", "look"], unknown: ["not known since", "look"], live: ["accepted since"] };
const endOf = (e: string, rehearsal = false): [string, Weight?] => {
  if (rehearsal && e === "accepted") return ["Simulated", "quiet"];
  if (rehearsal && e === "rolled back") return ["Simulated rollback", "quiet"];
  if (rehearsal && e === "held") return ["Simulation held", "look"];
  if (rehearsal && e === "not passed") return ["Simulation failed", "look"];
  return END[e] ?? [cap(e)];
};

export interface StepEnd { step: string; /** the step in words */ name: string; end: string; /** a step that was live and then taken back */ then: string | null; /** its place holds something else today (SINCE) */ since: string | null }
/** A step in words. "." is the home repository, and names nothing on a page. */
const nameOf = (p: ShipProgram, step: string): string => p.titles?.[step] ?? step;
/** How each step of one recorded move ended, in the order the move gave. An interrupted record may be missing a result even after a provider write. */
export function stepsOf(p: ShipProgram): StepEnd[] {
  const d = p.data, row = (rows: readonly ProgramRow[], step: string): ProgramRow | undefined => rows.find((r) => r.step === step);
  const missing = d.end === "started" ? "unconfirmed" : "not reached";
  return d.order.map((step) => {
    // a failed step the move waits on: the record says its new build is, or may be, there
    const mayBe = (end: string): string => (end === "failed" && d.waits === step ? "may be there" : end);
    if (d.reverse) return { step, name: nameOf(p, step), end: mayBe(row(d.rolled_back, step)?.end ?? missing), then: null, since: null };
    const ended = row(d.moved, step)?.end ?? missing, fwd = ended === "held" && d.waits !== step ? "not passed" : mayBe(ended), back = row(d.rolled_back, step)?.end ?? null;
    const then = fwd === "accepted" && back ? back : null, now = d.rehearsal ? undefined : p.now?.[step], left = fwd === "accepted" ? "live" : fwd === "held" ? "held" : null;
    return { step, name: nameOf(p, step), end: fwd, then, since: then === null && left !== null && now !== undefined && now !== left ? now : null };
  });
}
/** Where a move stopped, in a sentence, or null when it went through. */
export function stoppedAt(p: ShipProgram): string | null {
  if (!p.trusted) return "The result could not be verified.";
  if (p.data.ok) return null;
  const steps = stepsOf(p), at = steps.findIndex((x) => (p.data.reverse ? x.end !== "rolled back" && x.end !== "not there" : x.end !== "accepted"));
  const automatic = !p.data.reverse && p.data.rolled_back.length > 0;
  const reversed = steps.filter(s => (p.data.reverse ? s.end : s.then) === "rolled back").length;
  const total = steps.length, units = total === 1 ? "step" : "steps";
  const count = automatic ? `${reversed} ${reversed === 1 ? "step" : "steps"}` : `${reversed} of ${total} ${units}`;
  if (p.data.rehearsal) {
    const state = p.data.end === "started" && p.running ? "is running" : "stopped";
    const recovery = p.data.reverse || automatic ? ` ${count} reversed in simulation.` : "";
    return `The rehearsal ${state}${at < 0 ? "" : ` at step ${at + 1} of ${total}, ${steps[at]!.name}`}.${recovery} It does not confirm a deployment.`;
  }
  if (p.data.end === "started") {
    const action = automatic ? "Automatic rollback" : p.data.reverse ? "Rollback" : "Deployment";
    const progress = automatic || p.data.reverse ? `${count} rolled back`
      : `${steps.filter(s => s.end === "accepted").length} of ${total} ${units} accepted`;
    if (p.running) return `${action} in progress. ${progress}.`;
    const service = !automatic && at >= 0 ? `${steps[at]!.name} and ` : "";
    return `${action} interrupted. ${progress}. Check ${service}the current state of each service before retrying.`;
  }
  if (at < 0) return "It did not go through.";
  const x = steps[at]!, where = `step ${at + 1} of ${steps.length}, ${x.name}`;
  if (p.data.reverse) {
    const undone = steps.slice(0, at).filter((s) => s.end === "rolled back").map((s) => s.name);
    return `The take-back stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}.${undone.length ? ` Rolled back ${undone.join(", ")}.` : ""}${steps.length > at + 1 ? " Later steps were not checked. Review each build before retrying." : ""}`;
  }
  const before = at === 0 ? "" : at === 1 ? "The step before it stays, because that build may need it. " : `The ${at} steps before it stay, because that build may need them. `;
  if (p.data.waits === x.step) {
    if (x.since === "live") return `${cap(x.name)}, ${where.split(",")[0]}, was accepted since. Put the change live again to go on with the rest.`;
    if (x.since === "gone") return `It waited at ${where}. That build is no longer there. Review the other builds before retrying.`;
    if (x.since === "unknown") return `It waited at ${where}. Its current status is unknown. Check the build before retrying.`;
    return `It waits at ${where}: ${x.end === "held" ? "its new build is there, on hold" : "nobody knows whether its new build is there"}. ${before}${x.end === "held" ? "Accept that build on its own card, then put the change live again to go on with the rest, or take the change back." : "Look at it, then put the change live again, or take the change back."}`;
  }
  const back = steps.filter((y) => y.then === "rolled back").length, stuck = steps.filter((y) => y.then && y.then !== "rolled back");
  return `It stopped at ${where}: ${endOf(x.end)[0].toLowerCase()}. ${back ? `The ${back === 1 ? "step" : `${back} steps`} before it ${back === 1 ? "was" : "were"} taken back. ` : ""}${stuck.length ? `${stuck.map((y) => y.name).join(", ")} could not be taken back. Check the current builds.` : ""}`.trim();
}

const hasCurrentSteps = (p: ShipProgram): boolean => !!p.now && p.data.order.length > 0 && p.data.order.every((step) => p.now?.[step] !== undefined);

export type Standing = "unknown" | "rehearsal" | "live" | "changed" | "waiting" | "moving" | "cut off" | "taken back" | "stopped" | "take-back stopped";
/** What the newest line, and what its places hold today, say about one place. */
export const standingOf = (p: ShipProgram): Standing => {
  if (!p.trusted) return "unknown";
  if (p.data.rehearsal && p.data.ok) return "rehearsal";
  if (p.data.end === "started") return p.running ? "moving" : "cut off";
  if (p.data.reverse) return p.data.ok ? "taken back" : "take-back stopped";
  if (!p.data.ok) return p.data.waits ? "waiting" : "stopped";
  return stepsOf(p).some((x) => x.since) ? "changed" : "live";
};
/** What a move that went through says: what was so then, and what is so today only when the places were looked at. */
export function wentThrough(p: ShipProgram, today: boolean): string {
  if (!p.trusted) return "The result could not be verified.";
  if (p.data.rehearsal) return p.data.reverse
    ? "The rollback rehearsal finished on this computer. It does not confirm a deployment."
    : "The rehearsal finished on this computer. It does not confirm a deployment.";
  if (p.data.reverse) return `Each eligible build was restored. ${ROLLBACK_LIMITS}`;
  const off = stepsOf(p).filter((x) => x.since);
  if (!today) return "Every step was accepted when the move ended.";
  if (!hasCurrentSteps(p)) return "Every step was accepted when the move ended. Current evidence is missing for one or more steps.";
  return off.length ? `Every step was live when it ended. Today ${off.map((x) => `${x.name} is ${SINCE[x.since!]?.[0] ?? x.since}`).join(", ")}.` : "Every step is live.";
}
const STAND: Record<Standing, [string, Weight?]> = { unknown: ["Unknown", "look"], rehearsal: ["Rehearsal", "quiet"], changed: ["Not all live", "look"], waiting: ["Waiting", "look"], moving: ["Moving"], "cut off": ["Interrupted", "look"], live: ["Live"], "taken back": ["Taken back", "quiet"], stopped: ["Stopped", "look"], "take-back stopped": ["Take-back stopped", "look"] };

export interface Change { program: string; lines: ShipProgram[]; latest: ShipProgram; /** the newest move of each place, by placeKey */ at: Map<string, ShipProgram> }
interface Spot { target: string; environment: ShipEnvironment }
const placeKey = (x: Spot): string => `${x.environment} of ${x.target}`;
/** The lines of one repository's record, one change for each program, the newest change first. */
export function changesOf(lines: readonly ShipProgram[]): Change[] {
  const by = new Map<string, ShipProgram[]>();
  for (const l of [...lines].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) by.set(l.data.program, [...(by.get(l.data.program) ?? []), l]);
  return [...by.entries()].map(([program, ls]) => {
    const at = new Map<string, ShipProgram>();
    for (const l of ls) at.set(placeKey(l), l);
    return { program, lines: ls, latest: ls[ls.length - 1]!, at };
  }).sort((a, b) => Date.parse(b.latest.at) - Date.parse(a.latest.at));
}
/** The change, or a part of it, is there. */
const holds = (p: ShipProgram): boolean => { const st = standingOf(p); return !p.data.rehearsal && st !== "unknown" && st !== "rehearsal" && st !== "moving" && st !== "taken back" && (st !== "stopped" || stepsOf(p).some((x) => x.end === "accepted" && x.then !== "rolled back")); };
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
  if (!c.latest.trusted || c.latest.data.rehearsal || standingOf(c.latest) === "moving") return { lead: null, other: null };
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

/** The standing of one change, as the word a table cell and a panel head both write. */
export function moveResult(p: ShipProgram, history = false): [string, Weight?] {
  if (!p.trusted) return ["Unverified record", "look"];
  const d = p.data;
  if (d.rehearsal) {
    if (d.end === "started") return p.running ? ["Rehearsing"] : ["Rehearsal cut off", "look"];
    if (!d.ok) return [d.waits ? "Rehearsal held" : "Rehearsal stopped", "look"];
    // Flag later problems in the work list without rewriting the installation result.
    const check = !history && recordedSample(p);
    if (check && check.state !== "healthy") return [check.state === "held" ? "Rehearsal check held" : "Rehearsal issue", "look"];
    return [d.reverse ? "Rollback rehearsal" : "Rehearsal", "quiet"];
  }
  if (history && d.ok) return d.reverse ? ["Rolled back", "quiet"] : ["Completed"];
  if (d.ok && !d.reverse && !hasCurrentSteps(p)) return ["Current evidence pending", "look"];
  return STAND[standingOf(p)];
}
export function StandWord({ p }: { p: ShipProgram }) {
  const [word, weight] = moveResult(p);
  return <StateWord word={word} weight={weight} />;
}

function Steps({ steps, rehearsal, history }: { steps: readonly StepEnd[]; rehearsal: boolean; history?: boolean }) {
  return (
    <div role="list" className="lk-sect" aria-label="Steps of the change">
      {steps.map((x, i) => { const [w, weight] = history && !rehearsal && x.end === "accepted" ? ["Accepted"] as const : endOf(x.end, rehearsal); return <div role="listitem" key={`${x.step}-${i}`} className="lk-line"><span className="lk-f3">{i + 1}</span><b className="lk-name lk-long">{x.name}</b><StateWord word={w} weight={weight} />{x.then ? <><span className="lk-f3">then</span><StateWord word={endOf(x.then, rehearsal)[0]} weight={endOf(x.then, rehearsal)[1]} /></> : null}{x.since ? <StateWord word={SINCE[x.since]?.[0] ?? x.since} weight={SINCE[x.since]?.[1]} /> : null}</div>; })}
    </div>
  );
}

/** A schema write with no recorded result. It is closed from a terminal only, so there is no button here. */
export function SchemaWrites({ rows }: { rows: readonly SchemaWrite[] | undefined }) {
  return <>{(rows ?? []).map((w) => <section key={w.intent} className="lk-field" aria-label="Unrecorded schema write">
    <Note tone="warn">Held. A {w.direction} schema write started on {stamp(w.started_at)} and recorded no result. The database may be unchanged, partly changed or complete. No migration runs while this is held; only a reviewed close as unchanged lets a later deployment run it again.</Note>
    {w.migrations.length ? <p className="lk-long">Migrations: {w.migrations.join(", ")}</p> : null}
    <p className="lk-long">Snapshot <code>{w.snapshot}</code></p>
    <p>Run this from the checkout. It changes nothing and prints the command that closes the hold.</p>
    <pre className="lk-code">{w.command}</pre>
  </section>)}</>;
}

/** History describes this one signed event. No current-state labels or actions from a newer move belong here. */
export function RecordedMove({ p, repo }: { p: ShipProgram; repo?: string }) {
  if (!p.trusted) return <Note tone="warn">This record could not be verified. Its steps and results are unavailable.</Note>;
  const d = p.data, then = { ...p, now: undefined }, steps = stepsOf(then), [word, weight] = moveResult(then, true);
  const summary = d.rehearsal || d.ok ? stoppedAt(then) ?? wentThrough(then, false)
    : d.end === "started" ? (p.running ? "This move was still running when checked." : "No final result was recorded.")
    : d.waits ? `The move stopped at ${nameOf(p, d.waits)}. Review the current build in Now.`
    : `The ${d.reverse ? "rollback" : "move"} stopped. Check the result for each step.`;
  return <div className="lk-pad" data-testid="recorded-move">
    <p className="lk-line"><StateWord word={word} weight={weight} />{cap(p.environment)} of {p.target}</p>
    <p className="lk-f2 lk-sm">{stamp(p.at)}{p.by ? ` by ${p.by}` : ""}</p>
    <p className="lk-sect">{summary}</p>
    <Steps steps={steps} rehearsal={d.rehearsal} history />
    {d.rehearsal && p.phase_health?.length ? <ServiceChecks checks={p.phase_health} /> : null}
    {p.effects_required ? <Note>This record covers service checks. {repo ? <a href={withQuery(href.hub("deploys"), { repo, open: `change:${d.program}` })}>Open the current change</a> : "Check Now"} to look for newer customer evidence.</Note> : null}
    <p className="lk-sm lk-f2">These results describe the recorded steps. Check Now for the current state.</p>
    <details className="lk-sect lk-long"><summary className="lk-tap">Signed record</summary>
      <p>Move <code>{p.id}</code></p>
      <p>Goal <code>{d.program}</code></p>
      {d.composite_sha256 ? <p>Program statement <code>{d.composite_sha256}</code></p> : null}
      {d.release_sha256 ? <p>Merged release <code>{d.release_sha256}</code></p> : null}
    </details>
  </div>;
}

/** The answer of one move, as the command gave it: each step's end and its own words, or the refusal and the command a terminal would run. */
export function Answer({ a, titles }: { a: ProgramAnswer; titles?: Record<string, string> }) {
  const me = useRef<HTMLDivElement>(null);
  useEffect(() => { me.current?.focus(); }, [a]); // the button that sent it was disabled while it worked, so the focus goes to what came of it
  if (a.ok && a.moving) return <div ref={me} tabIndex={-1}><Note tone="ok">It is moving now, one step after the other. This can take many minutes; it goes on when you leave this page.</Note></div>;
  const move: ProgramMove | null = a.move, rows = move ? [...move.moved, ...move.rolled_back] : [];
  return (
    <div ref={me} tabIndex={-1} className="lk-sect">
      <Note tone={a.ok ? "ok" : "bad"}>{a.ok ? (a.move.rehearsal ? "The rehearsal passed. It does not confirm a deployment." : a.move.rolled_back.length && !a.move.moved.length ? `Rollback complete. ${ROLLBACK_LIMITS}` : "It went through.") : a.error}</Note>
      {rows.length ? <div role="list" className="lk-sect">{rows.map((r, i) => <div role="listitem" key={`${r.step}-${i}`}><b className="lk-name">{titles?.[r.step] ?? r.step}</b>: {endOf(r.end === "held" && !move?.rolled_back.includes(r) && move?.waits !== r.step ? "not passed" : r.end, move?.rehearsal)[0].toLowerCase()}{r.say.length ? `. ${r.say.slice(0, 2).map((t) => dot(cap(t))).join(" ")}` : ""}</div>)}</div> : null}
      {!a.ok && a.command ? <p className="lk-f2 lk-sm">Run this command: <Say text={`\`${a.command}\``} /></p> : null}
    </div>
  );
}

/** The plan, the questions and the button of one move. The environment is chosen here; a take-back asks why, and production asks for its name. */
type Kept = { open?: "live" | "back" | null; at?: string; reason?: string; answer?: ProgramAnswer | null; bad?: string | null };
/** Every answer and every return to the tab reads Live again, which draws this afresh: the open form, its words and the Hub's answer are kept. Memory only, per sign-in and Hub. */
// kept across a re-read only: going anywhere else drops them, as before
globalThis.addEventListener?.("hashchange", () => drafts.clear());
const drafts = new Map<string, Kept>();
const draftKey = (repo: string, c: Change): string => JSON.stringify([base(), authToken(), repo, c.program, c.latest.data.composite_sha256 ?? c.latest.id]);
const keep = (key: string, value: Kept): void => { drafts.set(key, { ...drafts.get(key), ...value }); };
/** Sends the Hub has not answered, and the form to tell when it does. Going elsewhere does not end a send, so these are not cleared with the drafts. */
const onTheWay = new Set<string>(), hearing = new Map<string, () => void>();

function MoveForm({ repo, c, kind, onDone, onClose }: { repo: string; c: Change; kind: "live" | "back"; onDone: () => void; onClose: () => void }) {
  const draft = draftKey(repo, c), [kept] = useState((): Kept => drafts.get(draft) ?? {});
  const spots = placesFor(c, kind), [at, setAt] = useState<string>(kept.at ?? placeKey(firstPlace(c, kind))), { target, environment: env } = spots.find((x) => placeKey(x) === at) ?? spots[0]!, [reason, setReason] = useState(kept.reason ?? ""), [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(() => onTheWay.has(draft)), [answer, setAnswer] = useState<ProgramAnswer | null>(kept.answer ?? null), [bad, setBad] = useState<string | null>(kept.bad ?? null);
  useEffect(() => { keep(draft, { at, reason }); }, [draft, at, reason]);
  useEffect(() => { // the send may have been made by a form that is gone: draw what the Hub said to it
    const hear = (): void => {
      const d = drafts.get(draft);
      setBusy(onTheWay.has(draft)); setAnswer(d?.answer ?? null); setBad(d?.bad ?? null);
      if (d?.answer?.ok && !d.answer.moving) { setReason(""); setTyped(""); }
    };
    hearing.set(draft, hear);
    return () => { if (hearing.get(draft) === hear) hearing.delete(draft); };
  }, [draft]);
  const moving = answer?.ok && answer.moving ? answer.id : null;
  const back = kind === "back", prod = env === "production", why = reason.trim();
  const reviewed = back ? c.at.get(placeKey({ target, environment: env })) ?? c.latest : c.latest;
  const proof = reviewed.data.composite_sha256;
  const dash = why.startsWith("-"), ready = reviewed.trusted && !reviewed.data.rehearsal && (!proof || /^[0-9a-f]{64}$/.test(proof)) && !busy && !answer?.ok && (!back || (why.length > 0 && why.length <= 300 && !dash)) && (!prod || typed === "production");
  useEffect(() => { // the move runs on its own: ask until it ended
    if (moving === null) return;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => void askMove(moving).then((a) => { if (!live) return; if (a.ok && a.moving) timer = setTimeout(ask, ASK_MS); else { keep(draft, { answer: a, ...(a.ok ? { reason: "" } : {}) }); setAnswer(a); onDone(); if (a.ok) { setReason(""); setTyped(""); } } })
      .catch((e: unknown) => { if (!live) return; if (e instanceof HttpError && e.status === 404) { keep(draft, { answer: null, bad: e.message }); setAnswer(null); setBad(e.message); onDone(); } else timer = setTimeout(ask, ASK_MS); }); // the Hub did not answer for a moment: the move goes on
    timer = setTimeout(ask, ASK_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [moving]);
  const forward = reviewed.data.reverse ? [...reviewed.data.order].reverse() : reviewed.data.order, steps = back ? [...forward].reverse() : forward;
  const send = (): void => {
    if (!ready || onTheWay.has(draft)) return;
    setBusy(true); setBad(null); setAnswer(null);
    // a form drawn while it is on its way opens busy, so it cannot be sent again
    onTheWay.add(draft);
    keep(draft, { open: kind, at, reason, answer: null, bad: null });
    moveProgram({ repo, program: c.program, composite_sha256: proof, target, environment: env, ...(back ? { rollback: true as const, reason: why } : {}), ...(prod ? { confirm: "production" } : {}) })
      .then((a) => { keep(draft, { open: kind, at, answer: a, reason: a.ok && !a.moving ? "" : reason }); onDone(); })
      .catch((e: unknown) => { keep(draft, { open: kind, at, bad: actionFailure(e), reason }); })
      .finally(() => { onTheWay.delete(draft); hearing.get(draft)?.(); });
  };
  return (
    <form className="lk-sect" aria-label={back ? "Take this change back" : "Put this change live"} onSubmit={(e) => { e.preventDefault(); send(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h2>{back ? "Take this change back" : "Put this change live"}</h2>
      <p className="lk-f2">{back ? `Loki checks each step in reverse order. It tries to restore the earlier build and reverse any migrations it applied. A failed check can stop the rollback at that step. ${ROLLBACK_LIMITS}` : "Loki checks the steps before moving the first one. A failure can leave earlier builds in place. Review the result for each step."}</p>
      {proof ? <p className="lk-f2 lk-sm">Signed workspace statement <code title={proof}>{proof.slice(0, 12)}</code></p> : null}
      <div role="list" className="lk-sect">{steps.map((x, i) => <div role="listitem" key={`${x}-${i}`}><b className="lk-name">{nameOf(reviewed, x)}</b></div>)}</div>
      <details><summary>How it goes on from a hold</summary><p className="lk-f2 lk-sm">If a new build is put on hold, the steps before it stay until you accept it or take the change back.{back ? " The signed statement gives the order. It is normally the reverse of how the change went live." : ""}</p></details>
      {c.latest.twice && !back ? <Note>This change moves one repository in two steps, so only preview takes all of it at once. Past preview, move each step by itself, in this order, with <Say text="`loki deploy to`" /> in a terminal.</Note> : null}
      <Field label="Where">{(f) => <Select id={f.id} label="Where" value={placeKey({ target, environment: env })} options={spots.map((x) => ({ value: placeKey(x), label: cap(placeKey(x)) }))} onChange={(v) => { setAt(v); setTyped(""); }} />}</Field>
      {back ? <TextField label="Why it is taken back" type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" autoFocus error={dash ? "The reason must not start with a dash." : undefined} /> : null}
      {prod ? <TextField label={`Type production to ${back ? "take back" : "put it live"}`} kind="code" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
      <div className="lk-line">
        <Button type="submit" kind={back ? "harm" : "main"} busy={busy || moving !== null} disabled={!ready}>{moving !== null ? "Moving" : back ? `Take back in ${env}` : `Put live in ${env}`}</Button>
        <Button onClick={onClose}>{answer?.ok || moving !== null ? "Close" : "Cancel"}</Button>
      </div>
      {bad ? <Note tone="bad">{bad}</Note> : null}
      {answer ? <Answer a={answer} titles={reviewed.titles} /> : null}
    </form>
  );
}

/** What a change is called: its goal in words, else how many steps it has. */
export const changeName = (p: ShipProgram): string => (p.goal_words ? goalTitle(p.goal_words) : `A change in ${p.data.order.length} step${s(p.data.order.length)}`);
/** The buttons a person has for one change (the ones the server's can_decide lets), and the places it stands in. */
export function changeLabels(c: Change): { lead: "live" | "back" | null; other: "live" | "back" | null; label: (k: "live" | "back") => string } {
  return { ...leadOf(c), label: (k) => (k === "back" ? "Take back" : standingOf(c.latest) === "live" ? `Put live in ${firstPlace(c, "live").environment} too` : "Put live") };
}

type OutcomeView = CustomerReview | "reading" | "unknown" | "expired";
type CountedOutcome = Exclude<CustomerReview, { state: "waiting" }>;

function validTotals(state: CountedOutcome["state"], totals: CountedOutcome["totals"], paired: boolean) {
  if (!totals || (state !== "outstanding" && state !== "observed_clear")) return false;
  const { expected, settled, pending, failed, duplicate, unknown } = totals;
  return [expected, settled, pending, failed, duplicate, unknown].every(n => Number.isSafeInteger(n) && n >= 0) &&
    (!paired || expected > 0) && expected === settled + pending + failed + duplicate + unknown &&
    (state === "observed_clear") === (expected === settled);
}

/** The reports can both be genuine and still disagree with the expected results. */
function validReview(r: CustomerReview) {
  if (!r || typeof r.plan_passed !== "boolean" || !Number.isFinite(Date.parse(r.checked_at)) ||
      (r.matched_operations !== undefined && r.matched_operations !== true) ||
      (r.intake_pinned !== undefined && (r.intake_pinned !== true || !r.matched_operations)) ||
      (r.outcome_pinned !== undefined && (r.outcome_pinned !== true || !r.intake_pinned)) ||
      r.reports_verified !== (r.outcome_pinned && r.state !== "waiting" ? true : undefined)) return false;
  if (r.state === "waiting") return !r.plan_passed && !("totals" in r);
  const observed = Date.parse(r.observed_at), checked = Date.parse(r.checked_at), expires = Date.parse(r.expires_at);
  return observed <= checked && checked < expires && expires - observed <= 3600_000 &&
    validTotals(r.state, r.totals, !!r.matched_operations) && (!r.plan_passed || r.state === "observed_clear");
}

/** An owner can read the most recent application report. A refresh replaces the
 * previous result immediately. The signed history never gains a live status. */
function CustomerOutcomes({ repo, p, owner }: { repo: string; p: ShipProgram; owner: boolean }) {
  const [request, refresh] = useState(0);
  const [view, set] = useState<OutcomeView>("reading");
  useEffect(() => {
    if (!owner) return;
    let closed = false, timer: ReturnType<typeof setTimeout> | undefined;
    const start = performance.now();
    let expires: number | undefined;
    const stale = () => { if (expires !== undefined && Date.now() >= expires) set("expired"); };
    document.addEventListener("visibilitychange", stale);
    window.addEventListener("pageshow", stale);
    getCustomerReview(repo, p).then(r => {
      if (closed) return;
      if (r.move !== p.id || r.environment !== p.environment) throw new Error();
      if (r.state !== "waiting") {
        const left = Date.parse(r.expires_at) - Math.max(Date.now(), Date.parse(r.checked_at) + performance.now() - start);
        if (!Number.isFinite(left) || left > 3600_000) throw new Error();
        if (left <= 0) { set("expired"); return; }
        expires = Date.parse(r.expires_at);
        timer = setTimeout(() => set("expired"), left);
      }
      set(r);
    }).catch(() => { if (!closed) set("unknown"); });
    return () => {
      closed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", stale);
      window.removeEventListener("pageshow", stale);
    };
  }, [repo, p.id, p.target, p.environment, owner, request]);
  if (!owner) return <Note>The local owner can refresh the application report to check current customer outcomes.</Note>;
  const program = p.data.program, digest = p.data.composite_sha256;
  const reviewCommand = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(program) && /^[a-z0-9][a-z0-9-]{0,39}$/.test(p.target) &&
    (p.environment === "preview" || p.environment === "staging") && digest && /^[a-f0-9]{64}$/.test(digest)
    ? `loki deploy program ${program} --plan --target ${p.target} --environment ${p.environment} --sha256 ${digest} --require-workspace-digest --json`
    : undefined;
  return <CustomerOutcomeResult result={view} reviewCommand={reviewCommand} onRefresh={() => { set("reading"); refresh(n => n + 1); }} />;
}

export function CustomerOutcomeResult({ result, onRefresh, reviewCommand }: { result: OutcomeView; onRefresh: () => void; reviewCommand?: string }) {
  const view = typeof result === "object" && !validReview(result) ? "unknown" : result;
  const paired = typeof view === "object" && view.matched_operations === true;
  const pinned = paired && view.outcome_pinned;
  const comparison = pinned
    ? "The operator fixed the expected results and signer identities before rollout. Different signing keys can belong to the same organization."
    : paired && view.intake_pinned
    ? "Loki compares the sender and receiver reports with the list of expected operation IDs fixed before rollout."
    : "Loki compares operation IDs in the sender and receiver reports.";
  const report = typeof view === "object" && view.state !== "waiting" ? view : null;
  const n = report?.totals;
  const planHeld = report?.state === "observed_clear" && !report.plan_passed;
  const reports = pinned ? "signed sender and receiver reports" : paired ? "sender and receiver reports" : "application report";
  const title = view === "reading" ? "Checking the application report" : view === "expired" ? "The report expired" :
    view === "unknown" ? "Outcome unconfirmed" : !n ? (paired ? "Waiting for current sender and receiver reports" : "Waiting for a current report") :
    report?.state === "outstanding" ? `${n.expected - n.settled} unresolved` :
    !report?.plan_passed ? "Local plan still on hold" : pinned ? "Expected results matched" : paired ? "Operation IDs matched" : !n.expected ? "No activity reported" : "Reported settled";
  return <section className="lk-sect" aria-label="Customer outcomes">
    <h3>Customer outcomes</h3>
    <div role="status" aria-atomic="true" className="lk-field">
      <div className="lk-line"><StateWord word={title} weight={view === "reading" || report?.plan_passed ? "quiet" : "look"} /></div>
      {n && report ? <>
        {report.reports_verified ? <p>Sender and receiver signatures verified. {report.state === "observed_clear"
          ? "Both reports match the expected results." : "A wrong result counts as a failure."}</p> : null}
        <div className="lk-hbars">
          <span>{n.settled} of {n.expected} settled in {report.environment}</span>
          {n.expected > 0 ? <span className="lk-track" aria-hidden="true"><span className="lk-fill" style={vars({ "--w": 100 * n.settled / n.expected })} /></span> : null}
        </div>
        {n.expected > n.settled ? <p>{n.pending} pending, {n.failed} failed, {n.duplicate} duplicate, {n.unknown} unknown.</p> : null}
        <p className="lk-sm lk-f2">{paired ? "Earlier report" : "Application report"} from {stamp(report.observed_at)}. {report.plan_passed ? "No deployment authorized." : "The local plan is on hold."}</p>
      </> : null}
      {view === "unknown" ? <p>Check again to reread the local evidence. If it remains unconfirmed, verify that this move is still the latest rehearsal for its target and environment.</p> : null}
      {view === "expired" ? <p>Check again for newer evidence. If the report is still expired, verify that the local operator has newer reports for this rehearsal.</p> : null}
      {typeof view === "object" && view.state === "waiting" ? <p>Verify that the local operator has the current {reports} for this rehearsal, then check again.</p> : null}
      {report?.state === "outstanding" ? <p>Reconcile the operations counted above against the {reports}{paired && view.intake_pinned ? " and the expected operation list" : ""} before retrying any request.</p> : null}
      {planHeld ? <p>Review the refusal reasons in the read-only local program plan before retrying the move.</p> : null}
    </div>
    <Button busy={view === "reading"} onClick={onRefresh}>Check again</Button>
    {planHeld && reviewCommand ? <details className="lk-sect">
      <summary className="lk-tap">Read the local plan</summary>
      <p>From the goal's repository on the computer that runs this Hub, run this command and read the <code>refused</code> entries.</p>
      <pre className="lk-code lk-long">{reviewCommand}</pre>
    </details> : null}
    <p className="lk-f2 lk-sm">{pinned ? comparison : paired ? `${comparison} The local operator controls both reports.` : "Reads the local report only."} No requests are retried.</p>
  </section>;
}

function ServiceChecks({ checks, later = false }: { checks: RecordedProbe[]; later?: boolean }) {
  const failed = checks.filter(x => x.status === "FAILED_HEALTH").length;
  const examples = checks.filter(x => x.customer), issues = examples.some(x => x.customer?.status !== "passed");
  return <details className="lk-sect" open={failed > 0 || issues}>
    <summary>{later ? "Monitoring responses" : "Service checks"} ({checks.length} recorded{failed ? `, ${failed} failed` : ""}){examples.length ? issues ? " · Review customer examples" : " · Includes customer examples" : ""}</summary>
    <div role="list" className="lk-sect" aria-label={later ? "Monitoring responses" : "Recorded service checks"}>
      {checks.map((x, i) => <div key={i} role="listitem" className="lk-each">
        <div className="lk-line">
          <span className="lk-grow lk-long"><b className="lk-name">{x.service.replace(/^local\//, "")}</b> in {x.environment === "production" ? "production rehearsal" : x.environment}</span>
          {x.status === "FAILED_HEALTH" ? <StateWord word="Failed" weight="look" /> : <StateWord word={x.customer ? "Service health passed" : "Passed"} weight="quiet" />}
        </div>
        <p className="lk-f2 lk-sm">{x.http === null ? "No response" : `HTTP ${x.http}`} · {x.attempts} attempt{s(x.attempts)} · <time dateTime={x.at}>{stamp(x.at)}</time></p>
        {x.customer ? <div className="lk-line">
          <StateWord word={x.customer.status === "passed" ? "Customer examples passed" : x.customer.status === "failed" ? "Customer examples failed" : "Customer examples unconfirmed"} weight={x.customer.status === "passed" ? "quiet" : "look"} />
          <span className="lk-f2 lk-sm">{x.customer.reads} read{s(x.customer.reads)}</span>
        </div> : null}
      </div>)}
    </div>
    <p className="lk-f2 lk-sm">{examples.length ? "Customer examples compare the service responses with the expected results during this rehearsal." : "These responses reflect service health at the time of the check."}</p>
  </details>;
}

function recordedSample(p: ShipProgram) {
  const check = p.monitoring;
  if (!check || !p.data.ok || p.data.reverse || p.data.end || !Array.isArray(check.checks)) return;
  const o = check.outcome;
  if (p.effects_required || o !== undefined) {
    if (!p.effects_required || !o || check.auto_rollback !== false) return;
    if (o.state === "waiting") {
      if (check.state !== "held" || "totals" in o || "reports_verified" in o) return;
    } else if (o.reports_verified !== true || !validTotals(o.state, o.totals, true) ||
      !(Date.parse(p.at) <= Date.parse(o.observed_at) && Date.parse(o.observed_at) <= Date.parse(check.at))) return;
  }
  const httpFailed = check.checks.some(c => c.status === "FAILED_HEALTH");
  const examplesFailed = check.checks.some(c => c.customer?.status === "failed");
  if (check.state !== "held" && check.checks.some(c => c.customer?.status === "unknown")) return;
  const unsettled = o?.state === "outstanding";
  if (check.state !== "held" && (!check.checks.length || check.state !== (httpFailed || examplesFailed || unsettled ? "degraded" : "healthy"))) return;
  const label = check.state === "held" ? "Check held" : examplesFailed ? "Customer examples failed" : httpFailed ? (unsettled ? "Service failure and unresolved outcomes" : "Service failure")
    : unsettled ? "Unresolved outcomes" : "Checks passed";
  return { ...check, label };
}

function RecordedHealth({ p }: { p: ShipProgram }) {
  if (!p.trusted || !p.data.rehearsal) return null;
  const check = recordedSample(p), outcome = check?.outcome;
  return <>
    {p.phase_health?.length ? <ServiceChecks checks={p.phase_health} /> : null}
    {check ? <section className="lk-sect" aria-label="Latest monitoring sample">
      <h3>Latest monitoring sample</h3>
      <div className="lk-line">
        <StateWord word={check.label} weight={check.state === "healthy" ? "quiet" : "look"} />
        <span>{cap(p.environment)} · Sample {check.sample} of {check.samples} requested</span>
      </div>
      <p className="lk-f2 lk-sm">Observed <time dateTime={check.at}>{stamp(check.at)}</time>.</p>
      {outcome?.state === "waiting" ? <p>Signed customer reports were unconfirmed at this check.</p> : outcome ? <>
        <p>At this check, {outcome.totals.settled} of {outcome.totals.expected} customer operations settled, {outcome.totals.failed} failed.</p>
        <p className="lk-sm lk-f2">Both report signatures were verified. Earlier report from <time dateTime={outcome.observed_at}>{stamp(outcome.observed_at)}</time>.</p>
      </> : null}
      {check.checks.length ? <ServiceChecks checks={check.checks} later /> : <p>No service responses were recorded.</p>}
      <p className="lk-f2 lk-sm">{check.auto_rollback
        ? "Automatic rollback was allowed. Check the rollback record to confirm recovery."
        : "Automatic rollback was off for this sample."}</p>
    </section> : null}
  </>;
}

/** One change, read in a panel: what it is, where it stands in each environment, how its newest move ended step by step, and the buttons. */
export function ChangeView({ repo, c, canDecide, onDone }: { repo: string; c: Change; canDecide: boolean; onDone: () => void }) {
  const draft = draftKey(repo, c);
  const [open, setOpen] = useState<"live" | "back" | null>(() => drafts.get(draft)?.open ?? null), opener = useRef<HTMLDivElement>(null);
  const p = c.latest, d = p.data, steps = stepsOf(p), stopped = stoppedAt(p), { lead, other, label } = changeLabels(c), earlier = c.lines.slice(0, -1).reverse();
  const moving = standingOf(p) === "moving";
  // somebody's move, or this page's own after a reload: read the record again while it goes on
  useLive(onDone, READ_MS, moving);
  const toggle = (k: "live" | "back"): void => { const next = open === k ? null : k; drafts.set(draft, { open: next }); setOpen(next); };
  const close = (): void => { drafts.delete(draft); setOpen(null); opener.current?.querySelector("button")?.focus(); };
  const kind = (k: "live" | "back"): "main" | "harm" | "quiet" => (k === "back" ? "harm" : k === lead ? "main" : "quiet");
  return (
    <div className="lk-pad" data-testid="change-view">
      <div className="lk-line"><StandWord p={p} /><span className="lk-f3 lk-sm" title={`Change ${c.program}`}>{p.environment} of {p.target}</span></div>
      <div className="lk-sect">
        <p className="lk-f2 lk-sm">{d.rehearsal ? "Rehearsal" : d.reverse ? "Rollback" : "Move"}{p.by ? ` by ${p.by}` : ""}, <span title={p.at}>{ago(p.at)}</span></p>
        <p>{stopped ?? wentThrough(p, true)}</p>
      </div>
      {c.at.size > 1 ? <p className="lk-f2 lk-sm">{spotsOf(c).filter((x) => c.at.has(placeKey(x))).map((x) => `${cap(placeKey(x))}: ${moveResult(c.at.get(placeKey(x))!)[0].toLowerCase()}`).join(". ")}.</p> : null}
      {p.trusted ? <>
        <Steps steps={steps} rehearsal={d.rehearsal} />
        <details><summary className="lk-tap">Change record identity</summary>
          <p className="lk-f2 lk-sm lk-long">Repository <a className="lk-link" href={href.repo(repo)}>{repo}</a>. Change <code>{c.program}</code>. Record <code>{p.id}</code>. Recorded <time dateTime={p.at}>{stamp(p.at)}</time>.</p>
        </details>
      </> : null}
      <RecordedHealth p={p} />
      {p.trusted && p.effects_required && d.rehearsal && d.end !== "started" ?
        <CustomerOutcomes key={JSON.stringify([repo, p.target, p.environment, p.id, p.at, canDecide])} p={p} repo={repo} owner={canDecide} /> : null}
      {p.trusted ? null : <Note>This line is not signed by this computer, so nothing relies on it.</Note>}
      {!p.trusted || d.rehearsal ? null : canDecide ? (
        <div className="lk-line" ref={opener}>
          {lead ? <Button kind={kind(lead)} active={open === lead} aria-expanded={open === lead} onClick={() => toggle(lead)}>{label(lead)}</Button> : null}
          {other ? <Button kind={kind(other)} aria-expanded={open === other} onClick={() => toggle(other)}>{label(other)}</Button> : null}
        </div>
      ) : <details><summary>Who decides this</summary><p className="lk-f2 lk-sm"><Say text={`The person who runs this Hub decides this: \`loki deploy program ${c.program} --target ${p.target} --environment ${p.environment}\``} /></p></details>}
      {p.trusted && !d.rehearsal && canDecide && open ? <MoveForm key={`${open}:${p.data.composite_sha256 ?? p.id}`} repo={repo} c={c} kind={open} onDone={onDone} onClose={close} /> : null}
      {earlier.length ? (
        <details><summary>Earlier moves ({earlier.length})</summary>
          <div role="list" className="lk-sect">{earlier.map((e) => <div role="listitem" key={e.id}>{e.data.rehearsal ? moveResult(e)[0] : e.data.reverse ? "Rollback" : "Move"} in {placeKey(e)}{e.by ? `, by ${e.by}` : ""}, {stamp(e.at)}: {stoppedAt({ ...e, now: undefined }) ?? wentThrough(e, false)}<RecordedHealth p={e} /></div>)}</div>
        </details>
      ) : null}
    </div>
  );
}
