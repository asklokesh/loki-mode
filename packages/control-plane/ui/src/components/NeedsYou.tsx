// What waits on a person, the first list of Home. It is the server's answer (GET /v1/needs): its order, its six groups, its count and its buttons. Nothing here is counted,
// ordered or worded by the browser. A row's button opens it in the side panel (the question card with its answers, or the result, what to do now, the promises, how
// closely to read a change, and the buttons the server said exist for this viewer, run through doAction).
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { actOnGoal, deploymentReview, doAction, sendJson, HttpError, markSeen, NEED_GROUPS, GROUP_WORDS, postDecision, undoSeen, type Need, type NeedAction, type NeedGroup, type NeedsAnswer, type QuestionState, type RiskView } from "../api";
import { DeploymentReview } from "./AppDoor";
import { actionFailure, useAct } from "../lib/data";
import { pulse } from "../lib/pulse";
import { safeHttpsHref, resultSay, sigUnchecked } from "../lib/model";
import { labelText } from "../lib/pages";
import { href, questionOf, setQuery, useRoute, withQuery } from "../lib/router";
import { ListGroup, ListRow, ListRows, type Group } from "./Table";
import { Field, Button, Dialog, MenuButton, SidePanel, Chip, TextArea, TextField, toast, Select } from "./Controls";
import { useTouch } from "../lib/touch";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { Bar, FactList, LineBar, markLabel, metWords, Note, Person, Quiet, StillReading, Tag, Time, proofWord } from "./Status";
import { PromiseList } from "./Run";
import { PausedPlaces } from "./PausedPlaces";
import { firstSentence, QuestionCard } from "./QuestionCard";
import { useFrame } from "./Shell";
import { byName } from "../lib/wide";
import { Proposals } from "./Proposals";
import { NewHost } from "./StandIns";

const BUSY_SAY = "Another run is working in this repository. This one starts when it ends.";
const BUSY_EVERY_S = 20, BUSY_FOR_MS = 30 * 60 * 1000; // the server's retry_after_s (20), for up to 30 minutes
const s = (n: number): string => (n === 1 ? "" : "s");
const bare = (t: string): string => t.toLowerCase().replace(/^(a|the) /, "").replace(/[.\s]+$/, "");
const keyOf = (n: Need): string => `${n.id} ${n.goal?.repo ?? ""}`.trim();
const repoName = (r: string | null): string => (r ?? "").replace(/^github\.com\//, "");
const Said = ({ said }: { said: { t: string; bad: boolean } | null }) => (said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null);

/** A small form that closes gives the focus back to the button that opened it, which stays on the page. */
const backToOpener = (e?: React.MouseEvent): void => e?.currentTarget?.closest("form")?.parentElement?.querySelector<HTMLElement>("[aria-expanded=true]")?.focus();

/** Items of a finished run that wait for a yes. The same yes as "approve 1" in chat; a no is given on the work's own page, where the edit can be read. */
function Items({ n, onDone }: { n: Need; onDone: (say?: string) => void }) {
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const { busy, said: msg, act } = useAct();
  const left = n.items.filter((i) => !given.has(i.id)), touch = useTouch();
  const approve = (i: Need["items"][number]) => (given.has(i.id) ? <span className="lk-f3 lk-sm">Approved</span> : <Button small={!touch} disabled={busy} aria-label={`Approve: ${i.plain}`} onClick={() => yes([i])}>Approve</Button>);
  const yes = (items: Need["items"]): void => void act(async () => {
    for (const i of items) {
      await postDecision(n.run!.source_id, n.run!.run_id, i.id, "fair", undefined, i.receipt_sha256);
      setGiven((had) => new Set([...had, i.id]));
    }
    return left.length === items.length ? "Recorded. Everything that held it is approved." : "Recorded.";
  }).then((ok) => { if (ok && left.length === items.length) onDone("Recorded. Everything that held it is approved."); });
  return (
    <div className="lk-field" data-testid="items">
      <ul className="lk-left">
        {n.items.map((i) => (
          <li key={i.id}>
            <LineBar state={given.has(i.id) ? "proven" : "not"} />
            <div>{i.plain}{i.file && !i.plain.includes(i.file) ? <span className="lk-f3 lk-sm lk-long"> {i.file}</span> : null}{touch ? <div className="lk-line">{approve(i)}</div> : null}</div>
            {touch ? <span /> : approve(i)}
          </li>
        ))}
      </ul>
      {left.length > 1 ? <div><Button disabled={busy} onClick={() => yes(left)}>Approve all {left.length}</Button></div> : null}
      <Said said={msg} />
    </div>
  );
}

/** A line Loki proposes to leave out of a goal: agreed or kept with the words the goal's record takes from anyone (loki-ts plan/ledger.ts lineChanges). */
function Drop({ n, onDone }: { n: Need; onDone: (say?: string) => void }) {
  const { busy, said: msg, act } = useAct();
  const [sent, setSent] = useState(false);
  const goal = n.goal!;
  let told = "";
  const tell = (text: string): void => void act(async () => {
    const r = await actOnGoal(goal.program_id, "steer", goal.repo, { text });
    setSent(true);
    return (told = `Sent. ${r.applies ?? ""}`.trim());
  }).then((ok) => { if (ok) onDone(told); });
  return (
    <div className="lk-field">
      <div className="lk-line">
        <Button disabled={busy || sent} onClick={() => tell(`keep ${goal.lines[0]}`)}>Keep the line</Button>
        <Button disabled={busy || sent} onClick={() => tell(`accept drop ${goal.lines[0]}`)}>Leave it out</Button>
      </div>
      <Said said={msg} />
    </div>
  );
}

/** Older Hub responses lack the receipt and destination. They cannot support a merge confirmation. */
function mergeOffer(a: NeedAction) {
  const { repo, change, head, receipt, target, target_sha } = a.body ?? {};
  if (a.id !== "merge_one" || a.instead || !a.confirm || typeof repo !== "string" || !repo || typeof change !== "string" || !change ||
      typeof head !== "string" || !/^[a-f0-9]{40}$/.test(head) || typeof receipt !== "string" || !/^[a-f0-9]{64}$/.test(receipt) ||
      typeof target !== "string" || !target || typeof target_sha !== "string" || !/^[a-f0-9]{40}$/.test(target_sha)) return null;
  return { repo, change, head, receipt, target, target_sha };
}

// A refresh that changes the reviewed commits or receipt closes the form until the person opens the new offer.
const formKey = (a: NeedAction): string => a.id === "merge_one" ? JSON.stringify(mergeOffer(a)) : a.id;

/** A button is drawn only for an action the server listed. One that needs words (ask) or a sentence first (confirm) opens its small form; one the viewer cannot do here
 *  shows the server's sentence in place of the button. main: the server's first action is the one filled button of the screen. */
/** A permission taken back after the request: putting it back cannot help, so the next step is to ask again. kind: what the server says allows it. */
function askAgain(kind: unknown, link: string | undefined): ReactNode {
  if (kind === "switch") return <Button kind="main" href={withQuery(href.settings("hub"), { part: "repair" })}>Open the automatic repair setting</Button>;
  if (kind === "repair") return link ? <Button kind="main" href={link}>Open the change to ask for the repair</Button> : null;
  return kind === "work" ? <Button kind="main" onClick={() => dispatchEvent(new Event("loki-new-work"))}>Ask for it again</Button> : null;
}

export function ActionButtons({ actions, onDone, main = false, need }: { actions: readonly NeedAction[]; onDone: (say?: string) => void; main?: boolean; need?: Pick<Need, "id" | "repo"> & Partial<Pick<Need, "why" | "link">> }) {
  const [refused, setRefused] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [asked, setAsked] = useState<Record<string, string>>({});
  const { busy, said: msg, act } = useAct();
  // a yes to merge leaves the panel open: it says the Hub's answer and offers to take it back, so this act does not finish the card
  const merge = useAct();
  const [armed, setArmed] = useState<NeedAction | null>(null);
  // Start it again while another run works in the same repository: the Hub says so with start_busy; the panel tries again by itself while it is on screen
  const [wait, setWait] = useState<{ a: NeedAction; since: number; n: number } | null>(null);
  const [gaveUp, setGaveUp] = useState(false), [withdrawn, setWithdrawn] = useState(false);
  const offered = useRef(actions);
  offered.current = actions;
  const merges = (a: NeedAction): boolean => a.id === "merge_one";
  const takeBack = (a: NeedAction): void => void merge.act(() => doAction({ ...a, path: "/v1/ship/delivery/unmerge", body: { repo: a.body?.repo, change: a.body?.change } }, {})).then((ok) => { if (ok) setArmed(null); });
  const confirmMerge = (a: NeedAction): void => {
    const offer = mergeOffer(a);
    if (!offer || open !== formKey(a)) return;
    const { repo, change, head, receipt } = offer;
    void merge.act(() => doAction({ ...a, body: { repo, change, head, receipt } }, {})).then((ok) => { if (ok) { setArmed(a); setOpen(null); } });
  };
  let told = "";
  const go = (a: NeedAction): void => merges(a) ? confirmMerge(a) : void act(async () => {
    setWithdrawn(false);
    try { const r = await doAction(a, asked); setWait(null); told = r; return r; } catch (e) {
      if (e instanceof HttpError && e.code === "request_again") setRefused(e.message);
      if (a.id === "start_again" && e instanceof HttpError && e.code === "start_busy") { setGaveUp(false); setWait((w) => ({ a, since: w?.since ?? Date.now(), n: (w?.n ?? 0) + 1 })); throw new Error(BUSY_SAY); }
      setWait(null);
      throw e;
    }
  }).then((ok) => { if (ok) { setOpen(null); onDone(told); } });
  useEffect(() => {
    if (!wait) return;
    if (Date.now() - wait.since > BUSY_FOR_MS) { setWait(null); setGaveUp(true); return; }
    const t = setTimeout(() => {
      // the press is repeated only while the Hub still offers that same action; a refresh that withdrew or changed it ends the wait
      const still = offered.current.find((x) => x.id === wait.a.id && x.path === wait.a.path && !x.instead && JSON.stringify(x.body) === JSON.stringify(wait.a.body));
      if (still) go(still); else { setWait(null); setWithdrawn(true); }
    }, BUSY_EVERY_S * 1000);
    return () => clearTimeout(t);
  }, [wait]); // eslint-disable-line react-hooks/exhaustive-deps
  const reviews = actions.map(a => a.instead ? undefined : deploymentReview(a));
  const first = reviews.findIndex(r => r !== undefined);
  const review = reviews[first];
  const agreed = review && reviews.every(r => r === undefined || (r && r.repo === review.repo && r.target === review.target &&
    r.environment === review.environment && r.expected_deploy === review.expected_deploy && r.gitops === review.gitops)) &&
    (!need || (need.repo === review.repo && need.id === `deploy:${review.repo}:${review.target}:${review.environment}`));
  const cur = actions.find((a, i) => reviews[i] === undefined && formKey(a) === open && !a.instead) ?? null;
  const ready = (a: NeedAction): boolean => (a.id !== "put_batch_live" || asked["confirm"] === "production") && a.ask.every((f) => !f.required || (asked[f.name] ?? "").trim() !== "");
  const why = refused ?? need?.why ?? "", again = askAgain(refused !== null ? "work" : actions.find((a) => a.id === "ask_again" && !a.instead)?.body?.["kind"], need?.link);
  return (
    <div className="lk-field" data-testid="actions">
      {again ? <><p>{why}</p><div className="lk-door">{again}</div></> : null}
      <div className="lk-door">
        {actions.map((a, i) => {
          if ((a.id === "ask_again" && !a.instead) || (again && a.id === "put_back")) return null;
          if (a.instead) return actions.findIndex((x) => x.instead === a.instead) === i ? <Note key={a.id}>{a.instead}</Note> : null; // said once for all it stands for
          if (reviews[i] !== undefined) return i === first ? <DeploymentReview key={a.id} review={agreed ? review : null} /> : null;
          if (merges(a) && !mergeOffer(a)) return null;
          if (a.id === "put_batch_live" && cur === a) return null; // only the confirmed submit can approve this batch
          const kind = main && a.primary ? "main" : "quiet";
          if (a.method === "LINK") {
            const ext = /^https?:/i.test(a.path), h = ext ? safeHttpsHref(a.path) : a.path;
            return h ? <Button key={a.id} kind={kind} href={h} {...(ext ? { target: "_blank", rel: "noopener noreferrer" } : {})}>{a.label}</Button> : null;
          }
          const form = a.ask.length > 0 || a.confirm;
          return <Button key={a.id} kind={kind} busy={busy && cur !== a && !form} disabled={busy || merge.busy || (!!armed && merges(a))} aria-expanded={form ? cur === a : undefined} onClick={() => {
            if (!form) return go(a);
            setAsked({});
            setOpen(cur === a ? null : formKey(a));
          }}>{a.label}</Button>;
        })}
      </div>
      {cur ? (
        <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (!busy && !merge.busy && ready(cur)) go(cur); }}>
          {cur.confirm ? <p className="lk-text">{cur.confirm}</p> : null}
          {cur.ask.map((f) => <TextField key={f.name} label={f.label} kind={f.name === "confirm" ? "code" : "text"} value={asked[f.name] ?? ""} required={f.required} onChange={(e) => setAsked({ ...asked, [f.name]: e.target.value })} />)}
          <div className="lk-line"><Button kind="main" type="submit" disabled={busy || merge.busy || !ready(cur)}>{cur.label}</Button><Button kind="plain" onClick={(e) => { backToOpener(e); setOpen(null); }}>Cancel</Button></div>
        </form>
      ) : null}
      <Said said={merge.said} />
      {armed && !actions.some((a) => a.id === "unmerge_one") ? <div className="lk-line"><Button kind="quiet" busy={merge.busy} onClick={() => takeBack(armed)}>Take it back</Button></div> : null}
      {wait ? <Note>{BUSY_SAY}</Note> : withdrawn ? <Note>The Hub no longer offers that action. Check the item.</Note> : gaveUp ? <Note tone="bad">Another run is still working in this repository. Press Start it again to try once more.</Note> : <Said said={msg} />}
    </div>
  );
}

/** Recurring jobs a need is about, each with its own buttons, and the old schedules that became none with why. */
function Jobs({ n, onDone }: { n: Need; onDone: () => void }) {
  const jobs = n.jobs ?? [], left = n.left_out ?? [], own = jobs.some((j) => j.actions.length > 0);
  return (
    <>
      {own ? jobs.map((j) => (
        <section key={j.id} className="lk-field" aria-label={j.name}>
          <p className="lk-text"><b>{j.name}</b>. {j.when[0]!.toUpperCase() + j.when.slice(1)}: {firstSentence(j.what, 200)}{n.repo ? null : <span className="lk-f3"> {repoName(j.repo)}</span>}</p>
          {j.note ? <Note>{j.note}</Note> : null}
          <ActionButtons actions={jobs.length > 1 ? j.actions.map((a) => ({ ...a, primary: false })) : j.actions} onDone={onDone} />
        </section>
      )) : null}
      {left.length > 0 ? <section className="lk-field"><h3 className="lk-label">Left out</h3><ul className="lk-left">{left.map((x, i) => <li key={`${x.repo} ${x.name} ${i}`}><span><b>{x.name}</b>: {x.why}.</span><span /></li>)}</ul></section> : null}
    </>
  );
}

// ---- How closely to read a finished change: drawn from the server's reading; it never approves or merges, and what a person says about a wrong reading is recorded without changing it. ----
/** The record of a kind of change, in one sentence: how often people said Loki read it wrongly. */
export const recordSay = (r: RiskView["record"]): string => (r.calls === 0 ? "Nobody has said Loki read a change of this kind wrongly." : `People said Loki read ${r.calls} change${s(r.calls)} of this kind wrongly.`);
/** The server's `ran` and `alone_say` of a need (server risk_reading.ts ranOf). Both are absent on an older Hub. Names, commands and reasons are a run's text. */
type RanResult = "passed" | "failed" | "flaky" | "not_run";
interface Ran {
  known: boolean; counts: Record<RanResult, number>; rows: { name: string; cmd: string | null; cwd: string | null; result: RanResult; seconds: number | null; why: string | null }[];
  cut: number; host: { red: string[]; running: string[] } | null;
}
type WithRan = Need & { ran?: Ran | null; alone_say?: string | null };
const RAN_WORD: Record<RanResult, string> = { passed: "passed", failed: "failed", flaky: "flaky", not_run: "not run" };
const hostSay = (h: Ran["host"]): string => (h === null ? "Code host checks: not read." : !h.red.length && !h.running.length ? "Code host checks: none red or still running." : [h.red.length ? `Code host checks red: ${h.red.join(", ")}.` : "", h.running.length ? `Code host checks still running: ${h.running.join(", ")}.` : ""].filter(Boolean).join(" "));

/** Which checks ran and which did not: a sentence of counts, what did not pass, the passed ones folded, and one line for the code host. */
function WasRun({ ran }: { ran: Ran }) {
  const c = ran.counts, other = ran.rows.filter((r) => r.result !== "passed"), passed = ran.rows.filter((r) => r.result === "passed");
  return (
    <section className="lk-field" data-testid="was-run">
      <h3 className="lk-label">What was run</h3>
      {ran.known ? <p>{c.failed} failed, {c.not_run} not run, {c.flaky} flaky, {c.passed} passed.{ran.cut > 0 ? ` ${ran.cut} of them are not listed.` : ""}</p> : <p>The record does not say which checks ran.</p>}
      {other.length > 0 ? (
        <ul className="lk-left">{other.map((r, i) => (
          <li key={i}>
            <div className="lk-long"><b>{r.name}</b>: {RAN_WORD[r.result]}{r.cmd ? <pre className="lk-code">{r.cmd}</pre> : null}{r.cwd ? <p className="lk-f3 lk-sm">in {r.cwd}</p> : null}{r.why ? <p className="lk-sm">{r.why}</p> : null}</div>
            <span />
          </li>
        ))}</ul>
      ) : null}
      {passed.length > 0 ? <details><summary>Passed checks</summary><ul className="lk-left">{passed.map((r, i) => <li key={i}><span className="lk-long">{r.name}{r.seconds !== null ? `, ${r.seconds} s` : ""}</span><span /></li>)}</ul></details> : null}
      {ran.host?.red.length ? <Note tone="bad">{hostSay(ran.host)}</Note> : <p className="lk-f2">{hostSay(ran.host)}</p>}
    </section>
  );
}
const SAID_WORD: Record<NonNullable<RiskView["mine"]>, string> = { too_high: "You said Loki read this too high.", too_low: "You said Loki read this too low." };
const TIER_WORD: Record<RiskView["tier"], string> = { high: "High risk", medium: "Medium risk", low: "Low risk" };

/** Loki read the risk wrong: too high or too low and an optional why, sent to the server's own route. For a viewer who may not, the server's sentence stands in place of the button. */
function WrongCall({ a, mine, onDone }: { a: NeedAction; mine: RiskView["mine"]; onDone: () => void }) {
  const [open, setOpen] = useState(false), [said, setSaid] = useState<"too_high" | "too_low" | "">(""), [note, setNote] = useState("");
  const { busy, said: msg, act } = useAct(onDone);
  if (a.instead) return <Note>{a.instead}</Note>;
  return (
    <div className="lk-field">
      {mine ? <p className="lk-f2">{SAID_WORD[mine]}</p> : null}
      <div><Button aria-expanded={open} onClick={() => setOpen(!open)}>{a.label}</Button></div>
      {open ? (
        <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (said) void act(() => doAction(a, { said, ...(note.trim() ? { note: note.trim() } : {}) })).then((ok) => { if (ok) setOpen(false); }); }}>
          <Field label="Too high or too low">{(f) => <Select id={f.id} label="Too high or too low" value={said || null} placeholder="Choose one" options={[{ value: "too_high", label: "Too high" }, { value: "too_low", label: "Too low" }]} onChange={(v) => setSaid(v as "too_high" | "too_low")} />}</Field>
          <TextField label="Why (optional)" kind="text" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoComplete="off" />
          <div className="lk-line"><Button kind="main" type="submit" disabled={busy || !said}>Send</Button><Button kind="plain" onClick={(e) => { backToOpener(e); setOpen(false); }}>Cancel</Button></div>
        </form>
      ) : null}
      <Said said={msg} />
      {mine === "too_high" ? <p className="lk-f2">Kept. Loki does not lower a level from a call.</p> : null}
    </div>
  );
}

/** How closely to read one change: why, where to look first, what was not looked at, the record of its kind, and, under Details, the button that says Loki read it wrong. */
function Reading({ r, onDone }: { r: RiskView; onDone: () => void }) {
  return (
    <section className="lk-field" data-testid="reading">
      <h3 className="lk-label">How closely to read it</h3>
      <p>{r.reading === "routine" ? "Loki read this as a routine change." : "Loki thinks this change is worth reading closely."}</p>
      {r.reasons.length > 0 ? <ul className="lk-left">{r.reasons.map((x, i) => <li key={i}><span>{x}</span><span /></li>)}</ul> : null}
      {r.look.length > 0 ? (
        <>
          <h3 className="lk-label">Look here first</h3>
          <ul className="lk-left">{r.look.slice(0, 3).map((l, i) => { const at = `${l.path}${l.line ? `:${l.line}` : ""}`, h = safeHttpsHref(l.href); return <li key={i}><span>{h ? <a href={h} target="_blank" rel="noopener noreferrer">{at}</a> : at} {l.why}</span><span /></li>; })}</ul>
        </>
      ) : null}
      {r.not_checked.length > 0 ? <><h3 className="lk-label">Not looked at</h3><ul className="lk-left">{r.not_checked.map((x, i) => <li key={i}><span>{x}</span><span /></li>)}</ul></> : null}
      <details><summary>Details</summary><div className="lk-field"><p>{recordSay(r.record)}</p><WrongCall a={r.wrong_call} mine={r.mine} onDone={onDone} />{r.protect ? <p className="lk-text">{r.protect.text}</p> : null}</div></details>
    </section>
  );
}

// ---- The rows ----
/** The group an older server leaves out: what the need is, the way the server's own order reads it. */
const groupOf = (n: Need): NeedGroup => n.group ?? (n.odd ? "harm" : n.kind === "question" ? "questions" : n.kind === "hold" ? "yes" : "review");
const titleOf = (n: Need): string => firstSentence(n.id.startsWith("deploy:") ? `Deploy: ${n.title}` : n.about ?? n.title, 160);
const seenRows = (n: Need) => {
  const members = n.members?.length ? n.members : [{ id: n.id, run_id: n.run?.run_id, source_id: n.run?.source_id }];
  const attempts = members.flatMap(({ id, run_id, source_id }) => run_id && source_id ? [{ id, run_id, source_id }] : []);
  return attempts.length === members.length ? attempts : [];
};
const canSee = (n: Need): boolean => n.kind !== "question" && n.items.length === 0 && (groupOf(n) === "stopped" || groupOf(n) === "old") && !!n.actions?.some((a) => a.id === "seen");
/** Group by the recovery the server actually offers. A folded cause stays one row. */
function stoppedStep(n: Need): string {
  if (n.stand_in) return "Review runner access";
  if (n.id.startsWith("provider-review:")) return "Confirm provider outcome";
  if (n.id.startsWith("delivery:")) return "Review delivery";
  if (n.jobs?.length || n.id.startsWith("job:")) return "Review recurring work";
  const actions = n.actions ?? [];
  if (actions.some((a) => a.id === "ask_again")) return "Ask for it again";
  if (actions.some((a) => a.id === "put_back")) return "Review queued retry";
  if (actions.some((a) => a.id === "start_again" && a.ask.some((field) => field.name === "budget"))) return "Review cost limit";
  if (actions.some((a) => a.id === "start_again" && a.ask.some((field) => field.name === "stronger"))) return "Review model choice";
  if (actions.some((a) => a.id === "start_again" || a.id === "continue" || a.id === "go_on")) return "Review restart";
  return "Inspect stopped work";
}
const firstLabel = (n: Need): string => n.id.startsWith("deploy:") ? "Review deployment" : n.actions?.find((a) => !a.instead)?.label ?? (n.kind === "question" ? "Answer" : "Open");

/** The label and the count of a card, as the list of work shows them (server proof). A record that was changed reads from the run's own lines. */
function proofFor(n: Need): { label: NonNullable<ReturnType<typeof proofWord>>; proven?: number; total?: number; more: string } | null {
  if (!n.lines) return null;
  const p = n.lines.label === "TAMPERED" ? undefined : n.proof;
  const label = proofWord(p ? p.label : labelText(n.lines.label)), count = p ?? n.promises;
  return label ? { label, ...(count?.total ? { proven: count.proven, total: count.total } : {}), more: metWords(label, count?.proven ?? 0, count?.total ?? 0, n.proof?.missing) || (sigUnchecked(p) ? "signature not checked here" : "") } : null;
}
const sealFor = (n: Need) => { const p = proofFor(n); return <Mark state="waiting" label={markLabel(p?.label)} proven={p?.proven} total={p?.total} say={p ? undefined : GROUP_WORDS[groupOf(n)]} />; };
/** Several starts in one row have no one label. */
const wordFor = (n: Need) => { const p = (n.repeats ?? 1) > 1 ? null : proofFor(n); return p ? <LabelWord label={p.label} proven={p.proven} total={p.total} /> : null; };

/** The server's sentence on a card Loki takes itself. */
const factsOf = (n: Need): string => [repoName(n.repo), n.id.startsWith("merge-queue:") ? n.owner : null, (n.by_itself ?? n.short ?? firstSentence(n.why, 60)).replace(/^stopped, /, "")].filter(Boolean).join(" \u00b7 "); // its group or its title says that it stopped

/** Who asked for it, or who owns it, when that is not the person looking. */
function whoOf(n: Need, me: string | null): string | null {
  const other = (who: string | null | undefined): string | null => (who && byName(who).toLowerCase() !== (me ?? "").toLowerCase() && who.toLowerCase() !== (me ?? "").toLowerCase() ? byName(who) : null);
  const asked = other(n.asked_by), owner = other(n.owner);
  if (asked) return `asked by ${asked}`;
  return owner && !n.id.startsWith("merge-queue:") ? `owner ${owner}` : null; // a merge queue names its owner among the facts already
}

/** What a need is waiting for, drawn in the side panel: its question, its result and what to do now, its items, its promises, its reading and the buttons the server listed. */
function Panel({ n, finish, again, onClose }: { n: Need; finish: (say?: string) => void; /** reads the list again: one of several things in the panel was done */ again: () => void; onClose: () => void }) {
  // words from the pull request (routes/needs.ts withWritten): drawn as text only
  const g = groupOf(n), more = proofFor(n)?.more, goal = n.goal, actions = (n.actions ?? []).filter((a) => a.id !== "seen" || !n.stand_in?.actions.some((x) => x.id === "no_host")) /* No is that press here */, l = n.lines ?? null;
  // a goal's own question goes into the goal's record, as an answer in chat or `loki answer` does; its run is never started again by hand
  const sendTo = goal ? async (answer: string | { decide: true }) => {
    const body = goal.run_id ? { run_id: goal.run_id, ...(typeof answer === "string" ? { text: answer } : answer) } : { text: typeof answer === "string" ? answer : "You decide." };
    const r = await actOnGoal(goal.program_id, goal.run_id ? "answer" : "steer", goal.repo, body);
    return { t: `Answer sent. ${r.applies ?? ""}`.trim(), bad: false };
  } : undefined;
  const asked = n.question && (n.run || goal);
  // A spec conflict already shows the question and its choices. Keep any other open promises.
  const promises = (l?.left_items ?? []).filter((i) => !asked || bare(i.what) !== bare("one question for you: " + n.question!.summary));
  const result = l ? resultSay(l) : n.why;
  // a queued item is held for its own reason, which the run's result does not say
  const heldWhy = l && n.why && actions.some((a) => a.id === "put_back") && bare(n.why) !== bare(result) ? n.why : null;
  const rec = n.odd?.record ? (n.odd.record === "edited" ? "Edited record" : "Not signed") : null;
  const batch = actions.find((a) => a.id === "put_batch_live");
  // a button below that opens the same page has words; the icon in the head is then left out
  const opens = actions.some((a) => a.method === "LINK" && !a.instead && a.path === n.link);
  return (
    <SidePanel held title={GROUP_WORDS[g]} full={opens ? undefined : n.link} onClose={onClose}>
      <div>
        <h3 className="lk-say lk-long">{titleOf(n)}</h3>
        {n.by_itself ? <p className="lk-sm lk-long">{n.by_itself}</p> : null}
        <p className="lk-facts">{sealFor(n)}{wordFor(n)}{more ? <span>{more}</span> : null}{n.risk ? <span>{n.risk.tier === "high" ? <b>{TIER_WORD.high}</b> : TIER_WORD[n.risk.tier]}</span> : null}{rec ? <b>{rec}</b> : null}{n.repo ? <span>{repoName(n.repo)}</span> : null}{n.at ? <Time at={n.at} /> : null}</p>
      </div>
      {asked ? <section className="lk-field"><h3 className="lk-label">{goal ? "Question for this goal" : "Question for this run"}</h3><QuestionCard card={n.question!} source={n.run?.source_id ?? ""} run={n.run?.run_id ?? goal?.run_id ?? ""} sendTo={sendTo} onSent={finish} /></section> : (
        <>
          {!result || bare(result) === bare(titleOf(n)) ? null : <section className="lk-field"><h3 className="lk-label">Result</h3><p>{result}</p></section>}
          {l?.next ? <section className="lk-field"><h3 className="lk-label">What to do now</h3><p>{l.next}</p></section> : null}
        </>
      )}
      {heldWhy ? <section className="lk-field"><h3 className="lk-label">Why it is held</h3><p>{heldWhy}</p></section> : null}
      {n.stand_in ? <NewHost ask={n.stand_in} onDone={again} /> : null}
      {n.jobs ? <Jobs n={n} onDone={again} /> : null}
      {n.items.length > 0 && n.run ? <section className="lk-field"><h3 className="lk-label">Waiting for your yes</h3><Items n={n} onDone={finish} /></section> : null}
      {promises.length > 0 ? <section className="lk-field"><h3 className="lk-label">Promises</h3><PromiseList items={promises.map((i) => ({ text: i.what, state: "not" as const }))} /></section> : null}
      {(n as WithRan).alone_say ? <section className="lk-field"><h3 className="lk-label">Why it waits for you</h3><p>{(n as WithRan).alone_say}</p></section> : null}
      {(n as WithRan).ran ? <WasRun ran={(n as WithRan).ran!} /> : null}
      {n.risk ? <Reading r={n.risk} onDone={again} /> : null}
      {n.app ? <p><b>{n.app.name}</b> {n.app.folder ? <span className="lk-f3">{n.app.folder}</span> : null}</p> : null}
      {n.odd?.kind === "paused" && n.run ? <PausedPlaces source={n.run.source_id} run={n.run.run_id} places={n.odd.places} /> : null}
      {n.steps && n.steps.length > 0 ? <ol className="lk-left">{n.steps.map((t, i) => <li key={i}><span className="lk-f3">{i + 1}</span><span>{t}</span><span /></li>)}</ol> : null}
      {n.members && n.members.length > 1 ? <section className="lk-field"><h3 className="lk-label">The {n.members.length} that stand here</h3><ul className="lk-left">{n.members.map((m) => <li key={m.id}><span>{firstSentence(m.title, 120)}</span>{m.at ? <Time at={m.at} /> : <span />}</li>)}</ul></section> : null}
      {goal && goal.lines.length > 0 ? <Drop n={n} onDone={finish} /> : null}
      {n.wrote ? <section className="lk-field"><h3 className="lk-label">{n.wrote.say}</h3><p className="lk-text">{n.wrote.text}</p></section> : null}
      {actions.length > 0 ? <ActionButtons key={String(batch?.instead ?? batch?.body?.digest ?? "")} actions={actions} onDone={finish} need={n} main /> : null}
      {!actions.length && n.id.startsWith("deploy:") && n.link.startsWith("#live?") &&
        new URLSearchParams(n.link.slice(6)).has("expected_deploy") ? <Button href={n.link}>Review deployment in Live</Button> : null}
      {l?.left_raw ? <details><summary>{asked ? "What blocked the run" : "Details"}</summary><pre className="lk-code">{l.left_raw}</pre></details> : null}
      <FactList items={[["Repository", repoName(n.repo)], ["Owner", n.owner && (n.id.startsWith("merge-queue:") || n.owner !== n.asked_by) ? <Person key="owner" name={byName(n.owner)} /> : null], ["Asked by", n.asked_by ? <Person key="p" name={byName(n.asked_by)} /> : null], ["Updated", n.at ? <Time key="u" at={n.at} /> : null], ["Changes", n.id.startsWith("delivery:") && n.repo ? <a key="ch" href={n.link}>See which</a> : null], ["Pull request", n.pr_url && safeHttpsHref(n.pr_url) ? <a key="pr" href={safeHttpsHref(n.pr_url)!} target="_blank" rel="noopener noreferrer">Open</a> : null]]} />
    </SidePanel>
  );
}

/** Alike changes that wait for a yes: the server grouped them (routes/needs.ts alike). */
type Alike = Need & { alike?: { key: string; label: string; size: number } };

/** One yes for the whole group, after every title was listed. The titles sent are the ones shown: the server leaves out a change that has another one now. */
function AcceptGroup({ rows, onDone }: { rows: Alike[]; onDone: () => void }) {
  const [list, setList] = useState<Alike[] | null>(null), touch = useTouch();
  const { busy, said: msg, act } = useAct(onDone);
  const yes = (): void => void act(async () => (await sendJson<{ say: string }>("POST", "/v1/needs/accept-group", { ids: list!.map((n) => n.id), shown: list!.map((n) => n.title), seen: list!.map((n) => JSON.stringify([n.run?.source_id, n.run?.run_id, n.items.map((i) => [i.id, i.receipt_sha256 ?? ""]).sort()])), yes: true })).say).then((ok) => { if (ok) setList(null); });
  return (
    <>
      <Button small={!touch} onClick={() => setList(rows)}>Accept these {rows.length}</Button>
      {msg && !list ? <span className="lk-f3 lk-sm">{msg.t}</span> : null}
      {list ? (
        <Dialog title={`Accept these ${list.length}`} onClose={() => setList(null)} foot={<><Button onClick={() => setList(null)}>Cancel</Button><Button kind="main" full busy={busy} disabled={busy} onClick={yes}>Accept these {list.length}</Button></>}>
          <ul className="lk-left">
            {list.map((n) => (
              <li key={n.id}>
                <div><span className="lk-long">{n.title}</span><div className="lk-f3 lk-sm">{n.items.map((i) => i.plain).join(" ")}</div></div>
                <span />
              </li>
            ))}
          </ul>
          <Said said={msg} />
        </Dialog>
      ) : null}
    </>
  );
}

type MergeCard = { key: string; title: string } & NonNullable<ReturnType<typeof mergeOffer>>;
const mergeCards = (rows: readonly Need[]): MergeCard[] => rows.flatMap((n) => {
  const a = n.actions?.find((x) => x.id === "merge_one" && !x.instead);
  const offer = a && mergeOffer(a);
  return offer ? [{ key: `${offer.repo} ${offer.change}`, title: titleOf(n), ...offer }] : [];
});
type ManyAnswer = { say: string; merged: string[]; left: { change: string; code: string; say: string }[] };

/** One yes for every ready change that was listed, each for its own commit; one call per repository. It stays mounted so the answers outlive the next read of the queue. */
function MergeGroup({ cards, onDone }: { cards: MergeCard[]; onDone: () => void }) {
  const [list, setList] = useState<MergeCard[] | null>(null), [busy, setBusy] = useState(false), touch = useTouch();
  const [said, setSaid] = useState<{ repo: string; t: string; bad: boolean }[]>([]);
  const [left, setLeft] = useState<Record<string, string>>({});
  const open = (): void => { setSaid([]); setLeft({}); setList(cards); };
  const yes = async (): Promise<void> => {
    setBusy(true);
    for (const repo of new Set(list!.map((c) => c.repo))) {
      const items = list!.filter((c) => c.repo === repo).map(({ change, head, receipt }) => ({ change, head, receipt }));
      try {
        const r = await sendJson<ManyAnswer>("POST", "/v1/ship/delivery/merge-many", { repo, items, yes: true });
        setSaid((had) => [...had, { repo, t: r.say, bad: r.left.length > 0 }]);
        setLeft((had) => ({ ...had, ...Object.fromEntries(r.left.map((x) => [`${repo} ${x.change}`, x.say])) }));
      } catch (e) {
        const none = e instanceof HttpError && Array.isArray(e.body?.["left"]) ? (e.body["left"] as ManyAnswer["left"]) : [];
        setSaid((had) => [...had, { repo, t: actionFailure(e), bad: true }]);
        setLeft((had) => ({ ...had, ...Object.fromEntries(none.map((x) => [`${repo} ${x.change}`, x.say])) }));
      }
    }
    setBusy(false);
    pulse();
    onDone();
  };
  if (!list && cards.length < 2) return null;
  const asked = said.length > 0;
  return (
    <div className="lk-pad">
      {cards.length > 1 ? <Button small={!touch} onClick={open}>Merge these {cards.length} when the rules pass</Button> : null}
      {list ? (
        <Dialog title={`Merge these ${list.length} when the rules pass`} onClose={() => { if (!busy) setList(null); }} foot={asked && !busy ? <Button onClick={() => setList(null)}>Close</Button> : <><Button disabled={busy} onClick={() => setList(null)}>Cancel</Button><Button kind="main" full busy={busy} disabled={busy} onClick={() => void yes()}>Merge these {list.length} when the rules pass</Button></>}>
          <p className="lk-text">Each change merges when its branch rules pass. A branch with no rules merges at once. You can take each one back until it merges.</p>
          <ul className="lk-left">
            {list.map((c) => (
              <li key={c.key}>
                <div><span className="lk-long">{c.title}</span><div className="lk-f3 lk-sm lk-long">{repoName(c.repo)} at {c.head.slice(0, 12)} into {c.target} at {c.target_sha.slice(0, 12)}</div>{left[c.key] ? <div className="lk-sm lk-long">{left[c.key]}</div> : null}</div>
                <span />
              </li>
            ))}
          </ul>
          {said.map((x) => <Note key={x.repo} tone={x.bad ? "bad" : "ok"}>{repoName(x.repo)}: {x.t}</Note>)}
        </Dialog>
      ) : null}
    </div>
  );
}

export interface NeedsViewProps { denied?: boolean; /** when the answer shown was read, said when a refresh fails */ readAt?: number | null; a: NeedsAnswer | null; error: string | null; loading: boolean; onRetry: () => void; onDone: () => void; onMore?: () => void; /** what an old address to a question says now: answered or gone */ told?: QuestionState | null; /** drawn in the list's head: the age of a kept answer */ top?: ReactNode; /** the person's own name, for the Mine chip; null: the chip is not drawn */ me?: string | null; /** rows from this browser's memory: they open their page and carry no button */ stale?: boolean }

/** The first list of Home, pure in its props. The count is a.count, else a.total: the server's. */
export function NeedsView({ readAt = null, denied = false, a, error, loading, onRetry, onDone, onMore, told = null, top = null, me = null, stale: cached = false }: NeedsViewProps) {
  const stale = cached || !!error;
  const route = useRoute(), q = route.query ?? {}, openKey = q["open"] ?? null, person = q["person"] ?? null, repo = q["repo"] ?? null, kind = q["kind"] ?? null;
  // in the address, so Back and a reload keep the group as it was left
  const oldOpen = q["old"] === "1";
  /** what the last thing done in the panel came to: the row often leaves the list, and its words with it */
  const [done, setDone] = useState<{ key: string; say: string; link: string; scope: string } | null>(null);
  const scope = JSON.stringify([repo, person, kind]);
  const rows: Need[] = a ? (a.queue ?? [...a.items, ...(a.changes ?? []).filter((c) => !a.items.some((i) => i.id === c.id)), ...(a.odd ?? []).filter((c) => !a.items.some((i) => i.id === c.id))]) : [];
  const byKey = new Map(rows.map((n) => [keyOf(n), n]));
  const asked = questionOf(route), named = asked ? rows.find((n) => n.run?.source_id === asked.source && n.run?.run_id === asked.run) : undefined;
  const open = stale ? null : byKey.get(openKey ?? "") ?? named ?? null;
  useFrame({ ownMain: !!open });
  // every other part of the address stays: the tab and the filters are where the person was
  const shut = (): void => setQuery({ ...q, open: null, run: null });
  const touch = useTouch();
  const look = (n: Need): void => setQuery({ ...q, open: keyOf(n) });
  const shown = rows.filter((n) => !kind || groupOf(n) === kind);
  const counts = a?.groups;
  const seen = (ids: ReturnType<typeof seenRows>): void => {
    if (ids.length === 0) return;
    markSeen(ids).then((r) => {
      const n = r.marked.length;
      toast({ text: n > 0 ? `Marked ${n} as seen.${r.skipped.length ? ` ${r.skipped.length} could not be marked: ${r.skipped[0]!.why}` : ""}` : `Nothing was marked: ${r.skipped[0]?.why ?? "none of them could be"}.`, error: n === 0, ...(n > 0 ? { undo: () => void undoSeen(r.marked, r.at).then(({ back }) => { if (back.length < n) toast({ text: "Some marks changed. Review the current list.", error: true }); pulse(); onDone(); }, (e: Error) => toast({ text: e.message, error: true })) } : {}) });
      pulse(); onDone();
    }, (e: Error) => toast({ text: actionFailure(e), error: true }));
  };
  // alike changes stand under one head of their own; a row there still opens and is decided alone
  const alike = new Map<string, Alike[]>();
  for (const n of shown as Alike[]) if (n.alike) alike.set(n.alike.key, [...(alike.get(n.alike.key) ?? []), n]);
  for (const [k, v] of alike) if (v.length < 2) alike.delete(k);
  const together = new Set<Need>([...alike.values()].flat());
  const heads: Group<Need>[] = [...alike].map(([k, v]) => ({ id: `alike:${k}`, label: v.length === v[0]!.alike!.size ? v[0]!.alike!.label : `${v.length} of ${v[0]!.alike!.label}`, count: v.length, rows: v, ...(stale ? {} : { action: <AcceptGroup rows={v} onDone={onDone} /> }) }));
  const groups: Group<Need>[] = NEED_GROUPS.map((g) => {
    const mine = shown.filter((n) => groupOf(n) === g && !together.has(n));
    const loaded = mine.reduce((sum, n) => sum + (n.repeats ?? 1), 0);
    const moved = [...together].filter((n) => groupOf(n) === g).reduce((sum, n) => sum + (n.repeats ?? 1), 0);
    const count = counts && (!kind || kind === g) ? Math.max(0, counts[g] - moved) : loaded;
    const clear = mine.filter(canSee).flatMap(seenRows);
    return {
      id: g, label: GROUP_WORDS[g], count, rows: g === "old" && !oldOpen ? [] : mine,
      ...(g === "old" && !stale ? { fold: { open: oldOpen, onToggle: () => setQuery({ ...q, old: oldOpen ? null : "1" }) } } : {}),
      ...(!stale && clear.length > 1 && (g === "stopped" || oldOpen) ? { action: <Button small={!touch} kind="plain" onClick={() => seen(clear)}>Mark {clear.length} as seen</Button> } : {}),
    };
  }).filter((g) => g.count > 0 || g.rows.length > 0);
  groups.unshift(...heads);
  const row = (n: Need) => {
    const facts = [factsOf(n), whoOf(n, me), groupOf(n) === "stopped" && (n.repeats ?? 1) < 2 ? firstSentence(n.lines?.next ?? "", 100) : null, n.goal ? "Long goal" : null].filter(Boolean).join(" \u00b7 ");
    const right = <>{wordFor(n)}<Time at={n.at} ago={false} />{stale ? null : <Button small={!touch} onClick={() => look(n)} aria-label={`${groupOf(n) === "stopped" ? "Review" : firstLabel(n)}: ${titleOf(n)}`}>{groupOf(n) === "stopped" ? "Review" : firstLabel(n)}</Button>}</>;
    return <ListRow key={keyOf(n)} href={stale ? n.link : undefined} mark={sealFor(n)} title={titleOf(n)} facts={facts} right={right} />;
  };
  const stoppedRows = new Map<string, Need[]>();
  for (const n of groups.find((g) => g.id === "stopped")?.rows ?? []) {
    const step = stoppedStep(n);
    stoppedRows.set(step, [...(stoppedRows.get(step) ?? []), n]);
  }
  const list = !!a && (rows.length > 0 || (a.count ?? a.total) > 0), filtered = !!(person || repo || kind);
  // a viewer who may not answer is given the count of other people's items: none of them is theirs
  const theirs = a?.can?.answer !== false;
  const recorded = done && done.scope === scope && !stale && !byKey.has(done.key) ? done : null;
  const elsewhere = a && a.can?.answer === false && a.others > 0 ? ` ${a.others} thing${s(a.others)} wait${a.others === 1 ? "s" : ""} on other people.` : "";
  const gone = told && told.state !== "waiting" ? told.say : null;
  return (
    <>
      <section className="lk-list" aria-label="Needs you">
        {!a || list || filtered ? (
          <div className="lk-list-head">
            <h2>Needs you{list && theirs ? <> <span className="lk-f3">{a.count ?? a.total}</span></> : null}</h2>
            {top}
            {me && !stale ? <Chip label="Mine" on={!!person} onClick={() => setQuery({ ...q, person: person ? null : me, open: null, run: null })} /> : null}
            {(repo || kind) && !stale ? <Button small kind="plain" onClick={() => setQuery({ ...q, repo: null, kind: null, open: null, run: null })}>Clear filters</Button> : null}
          </div>
        ) : null}
        {error ? <Quiet action={<Button small kind="plain" onClick={onRetry}>Try again</Button>}>{denied ? `This sign-in may not read these decisions. Ask an admin of your organisation for access. The Hub said: ${error}` : a ? `Could not refresh: ${error}` : `Decisions could not be read: ${error}`}{a && readAt !== null ? <> Showing the list read <Time at={readAt} />.</> : null}</Quiet> : null}
        {!a && !error ? <><Bar w="l" /><Bar w="l" /><Bar w="l" /><StillReading what="the work list" on /></> : null}
        {gone ? <p className="lk-f2">{gone}</p> : null}
        {recorded ? <Quiet action={<>{recorded.link.startsWith("#") ? <Button small kind="plain" href={recorded.link}>Open the work</Button> : null}<Button small kind="plain" onClick={() => { setDone(null); shut(); }}>Close</Button></>}>{recorded.say} It no longer waits in this list.</Quiet> : null}
        {openKey && stale && a ? <p className="lk-f2" role="status">The item you had open is shown again once the list can be read.</p> : null}
        {openKey && a && !stale && !byKey.has(openKey) && !named && recorded?.key !== openKey ? <Quiet action={<Button small kind="plain" href={href.view("all")}>Look in All work</Button>}>The item you had open is no longer in this list. It may be resolved.</Quiet> : null}
        {a && shown.length === 0 ? <p className="lk-f2" role="status">{a.next_cursor && (kind ? !counts || counts[kind as NeedGroup] > 0 : list) ? "No matching decisions are loaded yet. Show more to keep looking." : stale ? "No decisions in the last available list." : filtered && theirs ? "No decisions match these filters." : `Nothing needs you.${elsewhere}`}</p> : null}
        {a && !stale ? <MergeGroup cards={mergeCards(shown)} onDone={onDone} /> : null}
        {groups.length > 0 ? <ListRows label="Needs you">{groups.map((g) => <Fragment key={g.id}>
          <ListGroup label={g.label} count={g.count} action={g.action} fold={g.fold} />
          {g.id === "stopped" ? <div data-stopped-groups="">
            {[...stoppedRows].map(([step, items]) => <section key={step} aria-label={step}><h3 className="lk-sm lk-f2">{step}</h3>{items.map(row)}</section>)}
          </div> : g.rows.map(row)}
        </Fragment>)}</ListRows> : null}
        {list && !stale && a.next_cursor && onMore ? <div className="lk-pad"><Button disabled={loading} busy={loading} onClick={onMore}>Show more</Button></div> : null}
      </section>
      <Proposals />
      {open ? <Panel key={keyOf(open)} n={open} finish={(say) => { if (say) setDone({ key: keyOf(open), say, link: open.link, scope }); onDone(); }} again={onDone} onClose={shut} /> : null}
    </>
  );
}
