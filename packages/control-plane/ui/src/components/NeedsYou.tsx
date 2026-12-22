// Needs you, the one page for everything that waits on a person (#needs). What waits is the server's answer (GET /v1/needs) and its total is the one count;
// nothing here is counted or worded by the browser. Each Need is a card: title, repository, the result in four lines (or the question, or the items to say
// yes to) and the buttons the server said exist for this viewer (need.actions), run through doAction. An answer goes where chat sends one.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { actOnGoal, doAction, getQuestionState, HttpError, postDecision, type Need, type NeedAction, type NeedsAnswer, type QuestionState, type RiskView } from "../api";
import { useAct, useNeeds } from "../lib/data";
import { ago, safeHttpsHref } from "../lib/model";
import { labelClass, labelText } from "../lib/pages";
import { questionOf, useRoute } from "../lib/router";
import { FourLines } from "./FourLines";
import { PausedPlaces } from "./PausedPlaces";
import { firstSentence, QuestionCard } from "./QuestionCard";
import { EmptyState, Loading, Said } from "./Shell";

/** The word on a card: a run's own label as every other page shows it, else what kind of matter it is. A pause, a deploy or a goal is not a result, so none of them takes a result's label. */
const wordOf = (n: Need): string => (n.kind === "question" ? "NEEDS ANSWER" : n.odd?.kind === "paused" ? "PAUSED" : n.goal ? "LONG GOAL" : n.jobs ? "RECURRING JOB" : n.lines ? labelText(n.lines.label) : n.kind === "approval" ? "TESTED" : n.run ? "NEEDS A LOOK" : "ON HOLD");
const BUSY_SAY = "Another run is working in this repository. This one starts when it ends.";
const BUSY_EVERY_S = 20, BUSY_FOR_MS = 30 * 60 * 1000; // the server's retry_after_s (20), for up to 30 minutes
const s = (n: number): string => (n === 1 ? "" : "s");
/** Items of a finished run that wait for a yes. The same yes as "approve 1" in chat; a no is given on the work's own page, where the edit can be read. */
function Items({ n, onDone }: { n: Need; onDone: () => void }) {
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const { busy, said: msg, act } = useAct();
  const left = n.items.filter((i) => !given.has(i.id));
  const yes = (items: Need["items"]): void => void act(async () => {
    for (const i of items) {
      await postDecision(n.run!.source_id, n.run!.run_id, i.id, "fair");
      setGiven((had) => new Set([...had, i.id]));
    }
    return left.length === items.length ? "Recorded. Everything that held it is approved." : "Recorded.";
  }).then((ok) => { if (ok && left.length === items.length) onDone(); });
  return (
    <>
      <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>
        {n.items.map((i) => (
          <li key={i.id} className="ln">
            <span className={`st ${given.has(i.id) ? "ok" : "idle"}`} />
            <span className="clip">{i.plain}{i.file && !i.plain.includes(i.file) ? <span className="why"> {i.file}</span> : null}</span>
            {given.has(i.id) ? <span className="ev" style={{ fontFamily: "var(--sans)" }}><span className="g">Approved</span></span> : <button type="button" className="btn" disabled={busy} aria-label={`Approve: ${i.plain}`} onClick={() => yes([i])}>Approve</button>}
          </li>
        ))}
      </ul>
      <div className="btns">
        {left.length > 1 ? <button type="button" className="btn pri" disabled={busy} onClick={() => yes(left)}>Approve all {left.length}</button> : null}
      </div>
      <Said said={msg} />
    </>
  );
}

/** A line Loki proposes to leave out of a goal: agreed or kept with the words the goal's record takes from anyone (loki-ts plan/ledger.ts lineChanges). */
function Drop({ n, onDone }: { n: Need; onDone: () => void }) {
  const { busy, said: msg, act } = useAct(onDone);
  const [sent, setSent] = useState(false);
  const goal = n.goal!;
  const tell = (text: string): void => void act(async () => {
    const r = await actOnGoal(goal.program_id, "steer", goal.repo, { text });
    setSent(true);
    return `Sent. ${r.applies ?? ""}`.trim();
  });
  return (
    <>
      <div className="btns">
        <button type="button" className="btn pri" disabled={busy || sent} onClick={() => tell(`keep ${goal.lines[0]}`)}>Keep the line</button>
        <button type="button" className="btn" disabled={busy || sent} onClick={() => tell(`accept drop ${goal.lines[0]}`)}>Leave it out</button>
      </div>
      <Said said={msg} />
    </>
  );
}

/** A button is drawn only for an action the server listed. One that needs words (ask) or a sentence first (confirm) opens its small form; one the viewer cannot do here
 *  shows the server's sentence in place of the button. */
export function ActionButtons({ actions, onDone }: { actions: readonly NeedAction[]; onDone: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [asked, setAsked] = useState<Record<string, string>>({});
  const { busy, said: msg, act } = useAct(onDone);
  // Start it again while another run works in the same repository: the Hub says so with start_busy; the card tries again by itself while it is on screen
  const [wait, setWait] = useState<{ a: NeedAction; since: number; n: number } | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const go = (a: NeedAction): void => void act(async () => {
    try { const r = await doAction(a, asked); setWait(null); return r; } catch (e) {
      if (a.id === "start_again" && e instanceof HttpError && e.code === "start_busy") { setGaveUp(false); setWait((w) => ({ a, since: w?.since ?? Date.now(), n: (w?.n ?? 0) + 1 })); throw new Error(BUSY_SAY); }
      setWait(null);
      throw e;
    }
  }).then((ok) => { if (ok) setOpen(null); });
  useEffect(() => {
    if (!wait) return;
    if (Date.now() - wait.since > BUSY_FOR_MS) { setWait(null); setGaveUp(true); return; }
    const t = setTimeout(() => go(wait.a), BUSY_EVERY_S * 1000);
    return () => clearTimeout(t);
  }, [wait]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = actions.find((a) => a.id === open) ?? null;
  const ready = (a: NeedAction): boolean => a.ask.every((f) => !f.required || (asked[f.name] ?? "").trim() !== "");
  return (
    <>
      <div className="btns">
        {actions.map((a, i) => {
          if (a.instead) return actions.findIndex((x) => x.instead === a.instead) === i ? <p key={a.id} className="note">{a.instead}</p> : null; // said once for all it stands for
          if (a.method === "LINK") {
            const ext = /^https?:/i.test(a.path), h = ext ? safeHttpsHref(a.path) : a.path;
            return h ? <a key={a.id} className={a.primary ? "btn pri" : "btn"} href={h} {...(ext ? { target: "_blank", rel: "noopener noreferrer" } : {})}>{a.label}</a> : null;
          }
          const form = a.ask.length > 0 || a.confirm;
          return <button key={a.id} type="button" className={a.primary ? "btn pri" : "btn"} disabled={busy} aria-expanded={form ? open === a.id : undefined} onClick={() => (form ? setOpen(open === a.id ? null : a.id) : go(a))}>{a.label}</button>;
        })}
      </div>
      {cur ? (
        <form className="blk" onSubmit={(e) => { e.preventDefault(); if (ready(cur)) go(cur); }}>
          {cur.confirm ? <p className="plain">{cur.confirm}</p> : null}
          {cur.ask.map((f) => (
            <label key={f.name} className="fld">{f.label}
              <input className="inp" type="text" value={asked[f.name] ?? ""} required={f.required} onChange={(e) => setAsked({ ...asked, [f.name]: e.target.value })} />
            </label>
          ))}
          <div className="btns"><button type="submit" className="btn pri" disabled={busy || !ready(cur)}>{cur.label}</button><button type="button" className="btn" onClick={() => setOpen(null)}>Cancel</button></div>
        </form>
      ) : null}
      {wait ? <p className="msg" role="status">{BUSY_SAY}</p> : gaveUp ? <p className="msg bad" role="status">Another run is still working in this repository. Press Start it again to try once more.</p> : <Said said={msg} />}
    </>
  );
}

/** Recurring jobs a card is about, each with its own buttons, and the old schedules that became none with why. */
function Jobs({ n, onDone }: { n: Need; onDone: () => void }) {
  const jobs = n.jobs ?? [], left = n.left_out ?? [], own = jobs.some((j) => j.actions.length > 0);
  return (
    <>
      <p className="plain">{n.why}</p>
      {own ? jobs.map((j) => (
        <section key={j.id} className="blk" aria-label={j.name}>
          <p className="plain" style={{ overflowWrap: "anywhere" }}><b>{j.name}</b>. {j.when[0]!.toUpperCase() + j.when.slice(1)}: {firstSentence(j.what, 200)}{n.repo ? null : <span className="why"> {j.repo.replace(/^github\.com\//, "")}</span>}</p>
          {j.note ? <p className="note">{j.note}</p> : null}
          <ActionButtons actions={jobs.length > 1 ? j.actions.map((a) => ({ ...a, primary: false })) : j.actions} onDone={onDone} />
        </section>
      )) : null}
      {left.length > 0 ? <><h3>Left out</h3><ul className="plainlist">{left.map((x, i) => <li key={`${x.repo} ${x.name} ${i}`}><b>{x.name}</b>: {x.why}.</li>)}</ul></> : null}
    </>
  );
}

/** What a need is waiting for: its question, its items, its four lines or its sentence, and the buttons the server listed. */
function Asks({ n, finish, again }: { n: Need; finish: () => void; /** reads the list again: one of several things on the card was done */ again: () => void }) {
  const goal = n.goal, actions = n.actions ?? [];
  // a goal's own question goes into the goal's record, as an answer in chat or `loki answer` does; its run is never started again by hand
  const sendTo = goal ? async (answer: string | { decide: true }) => {
    const body = goal.run_id ? { run_id: goal.run_id, ...(typeof answer === "string" ? { text: answer } : answer) } : { text: typeof answer === "string" ? answer : "You decide." };
    const r = await actOnGoal(goal.program_id, goal.run_id ? "answer" : "steer", goal.repo, body);
    return { t: `Answer sent. ${r.applies ?? ""}`.trim(), bad: false };
  } : undefined;
  return (
    <>
      {n.question && (n.run || goal) ? <div className="blk"><QuestionCard card={n.question} source={n.run?.source_id ?? ""} run={n.run?.run_id ?? goal?.run_id ?? ""} sendTo={sendTo} onSent={finish} /></div>
        : n.jobs ? <Jobs n={n} onDone={again} />
        : n.items.length > 0 && n.run ? <Items n={n} onDone={finish} />
        : n.lines && !n.odd && !n.app ? <FourLines lines={n.lines} chip={false} />
        : <p className="plain">{n.why}</p>}
      {n.app ? <p className="plain"><strong>{n.app.name}</strong> {n.app.folder ? <span className="why" style={{ overflowWrap: "anywhere" }}>{n.app.folder}</span> : null}</p> : null}
      {n.odd?.kind === "paused" && n.run ? <PausedPlaces source={n.run.source_id} run={n.run.run_id} places={n.odd.places} /> : null}
      {n.steps && n.steps.length > 0 ? <ol className="steps">{n.steps.map((t, i) => <li key={i}>{t}</li>)}</ol> : null}
      {goal && goal.lines.length > 0 ? <Drop n={n} onDone={finish} /> : null}
      {actions.length > 0 ? <ActionButtons actions={actions} onDone={finish} /> : null}
    </>
  );
}

const cardId = (source: string, run: string): string => `need-${source}-${run}`;
/** One need. A finished change that has a stored reading (n.risk) also says how closely to read it; its question, items and buttons stay as on any card. */
function Card({ n, stamp, onDone, under = false }: { n: Need; stamp: NeedsAnswer | null; onDone: () => void; /** it stands under a heading of the page, so its title is one level down */ under?: boolean }) {
  // a card whose action worked is taken out at once: it stays only as its Done line until the next read of the list (which starts now) replaces it
  const [doneAt, setDoneAt] = useState<NeedsAnswer | null | false>(false);
  const finish = (): void => { setDoneAt(stamp); onDone(); };
  const word = wordOf(n), actions = n.actions ?? [], r = n.risk ?? null, Title = under ? "h3" : "h2";
  const title = firstSentence(n.id.startsWith("deploy:") ? `Deploy: ${n.title}` : n.about ?? n.title, 160);
  const rec = n.odd?.record ? (n.odd.record === "edited" ? "Edited record" : "Not signed") : null;
  if (doneAt !== false && doneAt === stamp) {
    return (
      <article className="card" aria-label={title}>
        <Title><a className="lnk" href={n.link}>{title}</a></Title>
        <p className="msg" role="status">Done.</p>
      </article>
    );
  }
  // still listed after the button worked: the run takes a moment to move (a paused run goes on at its next step), so the card says that it was pressed
  const pressed = doneAt !== false;
  return (
    <article className="card" id={n.run ? cardId(n.run.source_id, n.run.run_id) : undefined} tabIndex={-1} aria-label={title}>
      <div className="ihead"><span className="chips">{r ? <span className={tierClass(r.tier)}>{TIER_WORD[r.tier]}</span> : null}<span className={labelClass(word)}>{word}</span>{rec ? <span className={labelClass(rec)}>{rec}</span> : null}</span><span className="sub">{[n.repo?.replace(/^github\.com\//, ""), n.at ? ago(n.at) : null].filter(Boolean).join(" \u00b7 ")}</span></div>
      <Title style={{ marginTop: 12 }}><a className="lnk" href={n.link}>{title}</a></Title>
      {r ? <Reading r={r} onDone={onDone} /> : null}
      <Asks n={n} finish={finish} again={onDone} />
      {pressed ? <p className="msg" role="status">{n.jobs ? "Done." : actions.some((a) => a.id === "seen") ? "Done. If this card stays, something still waits on you. Mark as seen takes it away." : "Done. This card goes when the run has moved on."}</p> : null}
    </article>
  );
}

// ---- Changes to look at: finished changes that have a stored reading, by how closely Loki thinks each should be read. Drawn from NeedsAnswer.changes as the server sent
// them; the group never offers approve or merge, and what a person says about a wrong reading is recorded without changing it. ----
const TIER_WORD: Record<RiskView["tier"], string> = { high: "HIGH RISK", medium: "MEDIUM RISK", low: "LOW RISK" };
/** The chip's class by tier, through the one chip rule: the colour of FAILED, NOT PROVEN, or none. */
const tierClass = (t: RiskView["tier"]): string => labelClass(t === "high" ? "FAILED" : t === "medium" ? "NOT PROVEN" : "");
/** The record of a kind of change, in one sentence: how often people said Loki read it wrongly. */
export const recordSay = (r: RiskView["record"]): string => (r.calls === 0 ? "Nobody has said Loki read a change of this kind wrongly." : `People said Loki read ${r.calls} change${s(r.calls)} of this kind wrongly.`);
export const NOTHING_LEFT_OUT = "Nothing was left out.";
const SAID_WORD: Record<NonNullable<RiskView["mine"]>, string> = { too_high: "You said Loki read this too high.", too_low: "You said Loki read this too low." };

/** Loki read the risk wrong: too high or too low and an optional why, sent to the server's own route. For a viewer who may not, the server's sentence stands in place of the button. */
function WrongCall({ a, mine, onDone }: { a: NeedAction; mine: RiskView["mine"]; onDone: () => void }) {
  const [open, setOpen] = useState(false), [said, setSaid] = useState<"too_high" | "too_low" | "">(""), [note, setNote] = useState("");
  const { busy, said: msg, act } = useAct(onDone);
  if (a.instead) return <p className="note">{a.instead}</p>;
  return (
    <div>
      {mine ? <p className="note">{SAID_WORD[mine]}</p> : null}
      <div className="btns"><button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{a.label}</button></div>
      {open ? (
        <form className="blk" onSubmit={(e) => { e.preventDefault(); if (said) void act(() => doAction(a, { said, ...(note.trim() ? { note: note.trim() } : {}) })).then((ok) => { if (ok) setOpen(false); }); }}>
          <label className="fld">Too high or too low
            <select className="inp" value={said} required onChange={(e) => setSaid(e.target.value as "too_high" | "too_low" | "")}><option value="">Choose one</option><option value="too_high">Too high</option><option value="too_low">Too low</option></select>
          </label>
          <label className="fld">Why (optional)<input className="inp" type="text" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoComplete="off" /></label>
          <div className="btns"><button type="submit" className="btn pri" disabled={busy || !said}>Send</button><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button></div>
        </form>
      ) : null}
      <Said said={msg} />
    </div>
  );
}

/** How closely to read one change: why, where to look first, what was not looked at, the record of its kind, and, under Details, the button that says Loki read it wrong. */
function Reading({ r, onDone }: { r: RiskView; onDone: () => void }) {
  return (
    <div className="blk">
      <p className="plain">{r.reading === "routine" ? "Loki read this as a routine change." : "Loki thinks this change is worth reading closely."}</p>
      {r.reasons.length > 0 ? <ul className="plainlist">{r.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul> : null}
      {r.look.length > 0 ? (
        <>
          <h4>Look here first</h4>
          <ul className="plainlist">{r.look.slice(0, 3).map((l, i) => { const at = `${l.path}${l.line ? `:${l.line}` : ""}`, h = safeHttpsHref(l.href); return <li key={i}>{h ? <a className="lnk mono" href={h} target="_blank" rel="noopener noreferrer">{at}</a> : <span className="mono">{at}</span>} {l.why}</li>; })}</ul>
        </>
      ) : null}
      <h4>Not looked at</h4>
      {r.not_checked.length > 0 ? <ul className="plainlist">{r.not_checked.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p className="plain">{NOTHING_LEFT_OUT}</p>}
      <details><summary>Details</summary><p className="plain">{recordSay(r.record)}</p><WrongCall a={r.wrong_call} mine={r.mine} onDone={onDone} /></details>
    </div>
  );
}
/** One change: the reading, then whatever its need asks of the person. */
export function Change({ n, stamp = null, onDone }: { n: Need; stamp?: NeedsAnswer | null; onDone: () => void }) { return <Card n={n} stamp={stamp} onDone={onDone} under />; }

/** The group under what waits on a person. Routine ones are folded under one line. Pure in its props. */
export function Changes({ changes, stamp = null, onDone }: { changes: readonly Need[]; stamp?: NeedsAnswer | null; onDone: () => void }) {
  const [routineOpen, setRoutineOpen] = useState(false);
  // a run that did not pass, or that asks something, is never folded away, whatever the reading says
  const folds = (n: Need): boolean => n.risk!.reading === "routine" && n.kind !== "question" && !(n.lines && ["FAILED", "NOT PROVEN"].includes(labelText(n.lines.label)));
  const shown = changes.filter((n) => n.risk), look = shown.filter((n) => !folds(n)), routine = shown.filter(folds);
  if (shown.length === 0) return null;
  return (
    <section aria-labelledby="changes-h">
      <h2 id="changes-h">Changes to look at</h2>
      <p className="plain">Finished changes, the ones to read closely first. The reading is Loki's own opinion: it approves and merges nothing.</p>
      {look.map((n) => <Change key={`change ${n.id}`} n={n} stamp={stamp} onDone={onDone} />)}
      {routine.length > 0 ? (
        <>
          <p className="note"><button type="button" className="attempts" style={{ margin: 0 }} aria-expanded={routineOpen} onClick={() => setRoutineOpen(!routineOpen)}>{routine.length} routine change{s(routine.length)}</button></p>
          {routineOpen ? routine.map((n) => <Change key={`routine ${n.id}`} n={n} stamp={stamp} onDone={onDone} />) : null}
        </>
      ) : null}
    </section>
  );
}

export interface NeedsViewProps { a: NeedsAnswer | null; error: string | null; loading: boolean; onRetry: () => void; onDone: () => void; onMore?: () => void; /** what an old address to a question says now: answered or gone */ told?: QuestionState | null; /** drawn above the page: the line of a start that was just made */ top?: ReactNode }
/** The page, pure in its props. The count is a.total, the server's. */
export function NeedsView({ a, error, loading, onRetry, onDone, onMore, told = null, top = null }: NeedsViewProps) {
  const [oddOpen, setOddOpen] = useState(false);
  const odd = a?.odd ?? [];
  let body: React.ReactNode;
  if (!a) body = error ? <div className="err" role="alert">{error} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading what waits on you" />;
  else if (!a.can.answer) body = <EmptyState say={`${a.others} thing${s(a.others)} wait${a.others === 1 ? "s" : ""} on other people.`} next={<a className="btn" href="#work">See the work</a>} />;
  else if (a.items.length === 0 && (a.changes ?? []).length > 0) body = null;
  else if (a.items.length === 0 && told && told.state !== "waiting") body = <EmptyState say={told.say} next={<a className="btn" href="#work">See the work</a>} />;
  else if (a.items.length === 0) body = <EmptyState say="Nothing is waiting on you." next={a.can.start === false ? <a className="btn" href="#work">See the work</a> : <a className="btn pri" href="#settings/start">Start something</a>} />;
  else body = [...a.items.filter((n) => n.kind === "question"), ...a.items.filter((n) => n.kind !== "question")].map((n) => <Card key={`${n.id} ${n.goal?.repo ?? ""}`} n={n} stamp={a} onDone={onDone} />);
  return (
    <section className="page"><div className="dwrap narrow">
      {top}
      {a?.can.answer && a.total > 0 ? <p className="lede">{a.total} thing{s(a.total)} wait{a.total === 1 ? "s" : ""} on you.</p> : null}
      {odd.length > 0 ? (
        <>
          <p className="note"><button type="button" className="attempts" style={{ margin: 0 }} aria-expanded={oddOpen} onClick={() => setOddOpen(!oddOpen)}>Something odd: {odd.length}</button></p>
          {oddOpen ? odd.map((n) => <Card key={`odd ${n.id}`} n={n} stamp={a} onDone={onDone} />) : null}
        </>
      ) : null}
      {told && told.state !== "waiting" && a && (a.items.length > 0 || (a.changes ?? []).length > 0) ? <p className="note info" role="status">{told.say}</p> : null}
      {a && error ? <div className="err" role="alert">Could not refresh: {error} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : null}
      {body}
      {a?.next_cursor && onMore ? <button type="button" className="more" disabled={loading} onClick={onMore}>{loading ? "Loading" : "Show more"}</button> : null}
      {a?.can.answer ? <Changes changes={a.changes ?? []} stamp={a} onDone={onDone} /> : null}
    </div></section>
  );
}

/** Loads the queue, and again whenever a run changes or a button was pressed anywhere (tick). A card whose action worked shows only Done until that read replaces it, and the read starts at once. */
export function NeedsYou({ tick, top = null }: { tick: string; top?: ReactNode }) {
  const { a, error, loading, retry, more } = useNeeds(tick);
  const q = questionOf(useRoute()), key = q ? `${q.source}/${q.run}` : "", [told, setTold] = useState<QuestionState | null>(null);
  useEffect(() => {
    setTold(null);
    if (!q) return;
    let live = true;
    getQuestionState(q.source, q.run).then((x) => { if (live) setTold(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // the card an address names is brought into view once, when it is first on the page
  const there = !!q && !!a, seen = useRef("");
  useEffect(() => {
    const el = q && seen.current !== key ? document.getElementById(cardId(q.source, q.run)) : null;
    if (!el) return;
    seen.current = key;
    el.scrollIntoView({ block: "start" });
    el.focus({ preventScroll: true });
  }, [key, there, a]); // eslint-disable-line react-hooks/exhaustive-deps
  return <NeedsView a={a} error={error} loading={loading} onRetry={retry} onDone={retry} onMore={more} told={told} top={top} />;
}
