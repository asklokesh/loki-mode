// Needs you as one page (#needs/answer, #959): every question, approval and hold that waits on the person signed in, each with its answer on it, so the
// whole queue is cleared in one place. Messages in team chat and on tickets link here. New file: the list (WorkList.tsx) shows pieces of work of any
// kind and opens them one at a time. What is waiting is the server's answer (GET /v1/needs); an answer goes where chat sends one.
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { actOnGoal, getNeeds, postDecision, resumeRun, stopRun, type Need, type NeedKind, type NeedsAnswer } from "../api";
import { useAct } from "../lib/data";
import { ago, safeHttpsHref } from "../lib/model";
import { labelClass } from "../lib/pages";
import { href } from "../lib/router";
import { firstSentence, QuestionCard } from "./QuestionCard";
import { EmptyState, Loading, Said } from "./Shell";

const GROUPS: { kind: NeedKind; title: string; word: string; cls: string }[] = [
  { kind: "question", title: "Questions", word: "QUESTION", cls: labelClass("BLOCKED") },
  { kind: "approval", title: "Approvals", word: "APPROVAL", cls: labelClass("TESTED") },
  { kind: "hold", title: "On hold", word: "ON HOLD", cls: labelClass("NOT_PROVEN") },
];
const s = (n: number): string => (n === 1 ? "" : "s");
/** Items of a finished run that wait for a yes. The same yes as "approve 1" in chat; a no is given on the work's own page, where the edit can be read. */
function Items({ n, onDone }: { n: Need; onDone: () => void }) {
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const { busy, said: msg, act } = useAct(onDone);
  const left = n.items.filter((i) => !given.has(i.id));
  const yes = (items: Need["items"]): void => void act(async () => {
    for (const i of items) {
      await postDecision(n.run!.source_id, n.run!.run_id, i.id, "fair");
      setGiven((had) => new Set([...had, i.id]));
    }
    return left.length === items.length ? "Recorded. Everything that held it is approved." : "Recorded.";
  });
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
        <a className="btn" href={`${n.link}/open`}>Read the edits first</a>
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

/** The hold Loki itself puts on a run when the watch pauses it (needs.ts): the reason is on the card, Go on and Stop use the calls the run page already has. */
export const isWatchPause = (n: Need): boolean => n.kind === "hold" && n.title === "Loki paused this run" && n.run !== null;
function Paused({ n, onDone }: { n: Need; onDone: () => void }) {
  const { busy, said: msg, act } = useAct(onDone);
  const run = n.run!;
  const goOn = (): void => void act(async () => {
    const r = await resumeRun(run.source_id, run.run_id);
    if (!r.ok) throw new Error(r.error ?? "The run could not be continued. Try again, or open its page.");
    return "Going on. The run continues from where it paused.";
  });
  const stop = (): void => void act(async () => { await stopRun(run.source_id, run.run_id); return "Stopped."; });
  return (
    <>
      <div className="btns">
        <button type="button" className="btn pri" disabled={busy} onClick={goOn}>Go on</button>
        <button type="button" className="btn" disabled={busy} onClick={stop}>Stop</button>
      </div>
      <Said said={msg} />
    </>
  );
}

function Card({ n, onDone }: { n: Need; onDone: () => void }) {
  const g = GROUPS.find((x) => x.kind === n.kind)!;
  const pr = n.kind === "approval" && n.items.length === 0 ? safeHttpsHref(n.pr_url) : null;
  const goal = n.goal;
  // a goal's own question goes into the goal's record, as an answer in chat or `loki answer` does; its run is never started again by hand
  const sendTo = goal ? async (answer: string | { decide: true }) => {
    const body = goal.run_id ? { run_id: goal.run_id, ...(typeof answer === "string" ? { text: answer } : answer) } : { text: typeof answer === "string" ? answer : "You decide." };
    const r = await actOnGoal(goal.program_id, goal.run_id ? "answer" : "steer", goal.repo, body);
    return { t: `Answer sent. ${r.applies ?? ""}`.trim(), bad: false };
  } : undefined;
  return (
    <article className="card" aria-label={firstSentence(n.title, 120)}>
      <div className="ihead"><span className={g.cls}>{g.word}</span><span className="sub">{[n.repo, n.at ? ago(n.at) : null].filter(Boolean).join(" · ")}</span></div>
      <h3 style={{ marginTop: 12 }}><a className="lnk" href={n.link}>{firstSentence(n.title, 160)}</a></h3>
      <p className="plain">{n.why}</p>
      {n.question && (n.run || goal) ? <div className="blk"><QuestionCard card={n.question} source={n.run?.source_id ?? ""} run={n.run?.run_id ?? goal?.run_id ?? ""} sendTo={sendTo} onSent={onDone} /></div> : null}
      {n.items.length > 0 && n.run ? <Items n={n} onDone={onDone} /> : null}
      {goal && goal.lines.length > 0 ? <Drop n={n} onDone={onDone} /> : null}
      {pr ? <div className="btns"><a className="btn pri" href={pr} target="_blank" rel="noopener noreferrer">Review it on GitHub</a><a className="btn" href={n.link}>What was proven</a></div> : null}
      {n.kind === "approval" && !pr && n.items.length === 0 && !goal ? <div className="btns"><a className="btn pri" href={n.link}>Open its page</a></div> : null}
      {isWatchPause(n) ? <Paused n={n} onDone={onDone} /> : null}
      {n.kind === "hold" ? <div className="btns"><a className="btn" href={n.link}>{isWatchPause(n) ? "See what it reached" : "See what holds it"}</a></div> : null}
    </article>
  );
}

export interface NeedsViewProps { a: NeedsAnswer | null; error: string | null; loading: boolean; onRetry: () => void; onDone: () => void; onMore?: () => void }
/** The page, pure in its props. */
export function NeedsView({ a, error, loading, onRetry, onDone, onMore }: NeedsViewProps) {
  const all = <a className="btn" href={href.view("all")}>See all work</a>;
  let body: React.ReactNode;
  if (!a) body = error ? <div className="err" role="alert">{error} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading what waits on you" />;
  else if (!a.can.answer) body = <EmptyState say={a.others ? `Your role reads work and does not answer for it. ${a.others} thing${s(a.others)} wait${a.others === 1 ? "s" : ""} for people who may.` : "Your role reads work and does not answer for it. Nothing waits for anyone now."} next={all} />;
  else if (a.items.length === 0) body = <EmptyState say="Nothing is waiting on you." next={all} />;
  else body = GROUPS.map((g) => {
    const mine = a.items.filter((n) => n.kind === g.kind);
    if (mine.length === 0) return null;
    return <Fragment key={g.kind}><h2>{g.title} <span className="sub">{mine.length}</span></h2>{mine.map((n) => <Card key={`${n.id} ${n.goal?.repo ?? ""}`} n={n} onDone={onDone} />)}</Fragment>;
  });
  return (
    <section className="page"><div className="dwrap narrow">
      {a?.can.answer && a.items.length > 0 ? <p className="lede">{a.items.length} thing{s(a.items.length)} wait{a.items.length === 1 ? "s" : ""} on you{a.next_cursor ? ", and more below" : ""}. An answer here reaches the run the same way as one given in chat.</p> : null}
      {a && error ? <div className="err" role="alert">Could not refresh: {error} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : null}
      {body}
      {a?.next_cursor && onMore ? <button type="button" className="more" disabled={loading} onClick={onMore}>{loading ? "Loading" : "Show more"}</button> : null}
    </div></section>
  );
}

/** Loads the queue, and again whenever a run changes. A card that was answered stays with what was said until the server no longer lists it. */
export function NeedsYou({ tick }: { tick: unknown }) {
  const [a, setA] = useState<NeedsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [again, setAgain] = useState(0);
  const turn = useRef(0);
  useEffect(() => {
    const my = ++turn.current;
    setLoading(true);
    getNeeds().then((x) => {
      if (my !== turn.current) return;
      setA(x);
      setError(null);
    }).catch((e: Error) => { if (my === turn.current) setError(e.message); }).finally(() => { if (my === turn.current) setLoading(false); });
  }, [tick, again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  // what was said stays readable for a moment before the card goes
  const done = useCallback((): void => { setTimeout(retry, 4000); }, [retry]);
  const more = (): void => {
    const my = turn.current;
    setLoading(true);
    getNeeds(a?.next_cursor ?? null).then((x) => {
      if (my !== turn.current) return;
      setA((had) => (had ? { ...x, items: [...had.items, ...x.items.filter((i) => !had.items.some((o) => o.id === i.id))] } : x));
    }).catch((e: Error) => setError(e.message)).finally(() => setLoading(false));
  };
  return <NeedsView a={a} error={error} loading={loading} onRetry={retry} onDone={done} onMore={more} />;
}
