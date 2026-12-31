// #746: a BLOCKED run's question in plain words: the summary, one button per offered answer, Let Loki decide, a typed answer, and the full text under
// Details. Drawn with the shared parts (Button, TextArea, Tag). Own file so the dashboard lanes that edit api.ts, App.tsx and Shell.tsx do not touch it. Also the plain not-proven row (HoldLine).
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { getAnswers, HttpError, postAnswer, resumeRun, type PlainHold, type QuestionCard as Card, type RunAnswer, type RunAnswers } from "../api";
import { getIssueAnswer, type IssueAnswer } from "../lib/backlog";
import { useDraft } from "../lib/started";
import { pulse } from "../lib/pulse";
import { actionFailure } from "../lib/data";
import { useLive, useTouch } from "../lib/touch";
import { Button, TextArea } from "./Controls";
import { CommandSaid, Tag } from "./Status";

/** The first sentence of a line, cut at a word (never mid-word). Mirrors loki-ts/src/util/term_width.ts firstSentence for a server that sends no card. */
export function firstSentence(s: string, max = 200): string {
  const t = s.replace(/\s+/g, " ").trim();
  for (const m of t.matchAll(/[.?!](?=\s+[A-Z"'([]|\s*$)/g)) {
    const end = (m.index ?? 0) + 1;
    if (end > max) break;
    if (m[0] === "." && /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|Mr|Mrs|Ms|Dr|St|No)\.$/i.test(t.slice(0, end))) continue;
    return t.slice(0, end);
  }
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 3), sp = cut.lastIndexOf(" ");
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, "")}...`;
}
/** The card to show: the server's, else one built from an older server's blocked_question. */
export function cardOf(question: Card | null | undefined, blocked: string | null | undefined): Card | null {
  if (question) return question;
  if (!blocked) return null;
  return { summary: firstSentence(blocked), choices: [], details: blocked, source: "fallback", decidable: false };
}
/** Whether Details adds anything beyond the summary. */
export const hasMore = (c: Card): boolean => c.details.replace(/\s+/g, " ").trim() !== c.summary.replace(/\s+/g, " ").trim();

/** The status line after a send, keyed on what the resume route answered (never a success line without a parsed ok). */
export function sentLine(r: { ok: boolean; status: number }, runId: string, decide: boolean): { t: string; bad: boolean; /** the run did not start again: the words have to stay on screen */ stays?: boolean } {
  if (r.ok) return { t: decide ? "Loki is deciding. The run is starting again." : "Answer sent. The run is starting again.", bad: false };
  // 403 and 404: the resume was never tried on this computer, so a command to type would not help whoever reads this
  return { t: r.status === 404 || r.status === 403 ? "Answer saved. Open it at the computer that runs this Hub." : `Answer saved. To continue, run: loki answer ${runId}`, bad: r.status === 0 || r.status >= 500, stays: true };
}

const offered = (said: RunAnswers) => said.answers.filter((a) => a.state !== "set_aside");
/** Who has answered already. Two different answers wait for a person to choose one; the run goes on with that one only. */
export function Answers({ said, off, readOnly, onChoose }: { said: RunAnswers; off: boolean; readOnly?: boolean; onChoose: (a: RunAnswer) => void }) {
  const touch = useTouch();
  const shown = said.conflict ? offered(said) : said.answers;
  if (shown.length === 0) return null;
  const words = (a: RunAnswer): string => a.decide ? "Let Loki decide" : a.answer ?? "";
  return (
    <div role="status" data-testid="answers">
      <p className="lk-text">{said.conflict ? "Two people answered differently. The run waits until one of the answers is chosen." : shown.length === 1 ? "This question has an answer." : "This question has been answered."}</p>
      <ul className="lk-left">
        {shown.map((a) => (
          <li key={a.id}>
            <span><b>{a.yours ? "You" : a.by}</b>: {words(a)}{a.state === "chosen" ? <> <Tag>Chosen by {a.decided_by}</Tag></> : null}{a.state === "set_aside" ? <> <Tag>Not used</Tag></> : null}</span>
            {said.conflict && !readOnly ? <Button disabled={off} small={!touch} onClick={() => onChoose(a)} aria-label={`Use ${a.yours ? "your answer" : `the answer of ${a.by}`}: ${words(a)}`}>{a.yours ? "Use my answer" : "Use this answer"}</Button> : <span />}
          </li>
        ))}
      </ul>
    </div>
  );
}
const ASK_AGAIN_MS = 5000;

/** A short mark of a question's words, for a Hub that sends no revision. */
const markOf = (s: string): string => String([...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7));
/** What is sent and what is said once it is: a run's question goes to the run, and the run starts again (the route chat answers on too). */
type Send = (answer: string | { decide: true }) => Promise<{ t: string; bad: boolean; stays?: boolean }>;
const answerRun = async (source: string, run: string, answer: string | { decide: true } | { choose: number; candidates: number[] }, revision?: string): ReturnType<Send> => {
  const { queued, resumed, resume_error } = await postAnswer(source, run, answer, revision), decide = typeof answer !== "string" && "decide" in answer;
  if (queued === true) return { t: "Answer sent. The runner that has this work goes on with it.", bad: false };
  if (queued) throw new Error(`The answer was not taken: ${queued}`);
  if (resumed === true) return sentLine({ ok: true, status: 200 }, run, decide); // the Hub already let it go on
  if (resumed === false) return { t: `Answer saved. The run did not go on: ${(resume_error ?? "no reason was given").replace(/\.+$/, "")}. Open it at the computer that runs this Hub.`, bad: false, stays: true };
  return sentLine(await resumeRun(source, run), run, decide); // the answer file is stored; a second send would leave a new one behind after the run read this one
};
/** sendTo: where the answer goes when the question is not a run's own (a goal's, NeedsYou.tsx). onSent: it was taken. */
export function QuestionCard(props: Parameters<typeof ScopedQuestionCard>[0]) {
  return <ScopedQuestionCard key={JSON.stringify([props.source, props.run, props.card.revision ?? props.card.summary])} {...props} />;
}

function ScopedQuestionCard({ card, source, run, sendTo, onSent }: { card: Card; source: string; run: string; sendTo?: Send; onSent?: (said?: string) => void }) {
  const field = useId();
  // the typed words are kept per run, not per wording, so a question that changes under them does not throw them away
  const name = run ? `${source}/${run}` : card.summary;
  const [text, setDraftText, forgetText] = useDraft(`answer.${name}`);
  const [wroteFor, setWroteFor] = useDraft(`answered.${name}`);
  const asking = card.revision ?? markOf(card.summary);
  const changed = !!text && !!wroteFor && wroteFor !== asking;
  const setText = (t: string): void => { setDraftText(t); setWroteFor(t ? asking : ""); };
  const [own, setOwn] = useState(card.choices.length === 0);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean; reload?: boolean; conflict?: boolean } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const sending = useRef(false);
  const [said, setSaid] = useState<RunAnswers | null>(null);
  const [asked, setAsked] = useState(0);
  // Another person's answer changes nothing in the run's own events, so it is asked for while the question is on screen.
  // A goal's own question has no run whose answers could be listed.
  const ofRun = sendTo === undefined;
  const key = `${source}/${run}/${card.revision ?? ""}`, shown = useRef(key);
  shown.current = key;
  const readAnswers = useCallback((): Promise<void> => getAnswers(source, run).then((x) => { if (shown.current === key) setSaid(x); }), [source, run, key]);
  useEffect(() => { setSaid(null); }, [key]); // the answers of the run before are never offered for this one
  useLive(readAnswers, ASK_AGAIN_MS, ofRun, key);
  const [onIssue, setOnIssue] = useState<(IssueAnswer & { of: string }) | null>(null);
  // a run with no issue, or a Hub that keeps no issue answers, shows no line
  const readIssue = useCallback((): Promise<void> => getIssueAnswer(run).then((x) => { if (shown.current === key) setOnIssue({ ...x, of: key }); }).catch(() => undefined), [key, run]);
  useLive(readIssue, ASK_AGAIN_MS, ofRun, key);
  const issue = ofRun && onIssue?.of === key ? onIssue : null;
  const https = (u: string | null): string | undefined => (u?.startsWith("https://") ? u : undefined);
  useEffect(() => { if (ofRun && asked) void readAnswers().catch(() => undefined); }, [ofRun, readAnswers, asked]);
  useEffect(() => { setOwn(card.choices.length === 0); setSent(false); setBusy(false); setMsg(null); }, [key, card.choices.length]);
  useEffect(() => { if (msg) status.current?.focus(); }, [msg]);
  const send = async (answer: string | { decide: true } | { choose: number; candidates: number[] }): Promise<void> => {
    if (sending.current || card.can_answer === false || msg?.reload) return;
    sending.current = true;
    setBusy(true);
    try {
      const taken = sendTo && (typeof answer === "string" || "decide" in answer) ? await sendTo(answer) : await answerRun(source, run, answer, card.revision);
      forgetText();
      if (shown.current !== key) return;
      setSent(true);
      setMsg(taken);
      if (!taken.stays) { pulse(); onSent?.(taken.t); }
    } catch (e) {
      if (shown.current !== key) return;
      const code = e instanceof HttpError ? e.code : undefined;
      setMsg({ t: actionFailure(e), bad: true, reload: code === "question_changed" || code === "answers_changed", conflict: code === "answers_conflict" });
    } finally { sending.current = false; if (shown.current === key) { setBusy(false); setAsked((n) => n + 1); } }
  };
  const readOnly = card.can_answer === false;
  const off = busy || !!msg?.reload || (sent && !said?.conflict);
  const writing = !readOnly && !said?.conflict && !said?.answers.some((a) => a.state === "chosen" || a.state === "taken");
  const note = (msg?.conflict && (said?.conflict || said?.answers.some((a) => a.state === "chosen"))) || (said?.conflict && !msg?.bad) ? null : msg;
  return (
    <div className="lk-field" data-testid="question-card">
      <p className="lk-text">{card.summary}</p>
      {said ? <Answers said={said} off={off} readOnly={readOnly} onChoose={(a) => void send({ choose: a.id, candidates: offered(said).map((x) => x.id) })} /> : null}
      {readOnly ? <p className="lk-help">You can read this question here. Ask someone who can answer for this repository to continue.</p> : null}
      {issue?.answered ? (
        <p className="lk-help" role="status">Answered on the issue by {issue.answered.by}, {new Date(issue.answered.at).toLocaleString()}. {https(issue.answered.url) ? <a className="lk-tap" href={https(issue.answered.url)} target="_blank" rel="noreferrer">Read the comment</a> : null}</p>
      ) : https(issue?.issue_url ?? null) ? <p className="lk-help"><a className="lk-tap" href={https(issue?.issue_url ?? null)} target="_blank" rel="noreferrer">You can also answer on the issue</a></p> : null}
      {issue?.say ? <p className="lk-help">{issue.say}</p> : null}
      {writing && (card.choices.length > 0 || card.decidable) ? (
        <div className="lk-field">
          {card.choices.map((c, i) => <Button key={i} disabled={off} onClick={() => void send(c)}>{c}</Button>)}
          {card.decidable ? <Button disabled={off} onClick={() => void send({ decide: true })}>Let Loki decide</Button> : null}
        </div>
      ) : null}
      {writing && card.decidable ? <p className="lk-help">Loki picks the safest option from the issue and the project, and tells you what it chose.</p> : null}
      {!writing ? null : own || text ? (
        <>
          {changed ? <p className="lk-note" role="status">The question changed since you wrote this. Your words are kept here and were not sent. Read the question above before you send them.</p> : null}
          <TextArea label="Your answer" autoFocus={own && card.choices.length > 0} value={text} disabled={off} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two" />
          <div><Button kind="main" disabled={off || !text.trim()} onClick={() => void send(text.trim())}>Send the answer</Button></div>
        </>
      ) : <div><Button kind="plain" disabled={off} onClick={() => setOwn(true)}>Write your own answer</Button></div>}
      {hasMore(card) ? <details><summary>Question details</summary><pre className="lk-code">{card.details}</pre></details> : null}
      {note ? <p ref={status} tabIndex={-1} className={`lk-note${note.bad ? " lk-bad" : ""}`} role="status">{note.t}</p> : null}
      {note?.reload ? <Button onClick={() => location.reload()}>Reload question</Button> : note?.bad ? <CommandSaid of={note.t} /> : null}
    </div>
  );
}

const TAG = { yes: "Holds the label", no: "For your information", unknown: null } as const;
/** One not-proven line: the plain sentence, its tag, and the raw line under Details. */
export function HoldLine({ h, bare = false }: { h: PlainHold; bare?: boolean }) {
  const tag = bare ? null : TAG[h.holds]; // bare: the line sits in a group that already says whether it holds the label
  return (
    <div className="lk-line" data-testid="hold-line">
      <span className="lk-grow">{h.plain}{tag ? <> <Tag>{tag}</Tag></> : null}
        {h.raw.trim() !== h.plain.trim() ? <details><summary>Details</summary><pre className="lk-code">{h.raw}</pre></details> : null}
      </span>
      {bare ? null : <span className="lk-f3 lk-sm">Not proven</span>}
    </div>
  );
}
/** An acceptance reason: its first sentence, with the whole reason under Details. */
export function ReasonLine({ reason }: { reason: string }) {
  const s = firstSentence(reason);
  return <span className="lk-f2">{s}{s !== reason.replace(/\s+/g, " ").trim() ? <details><summary>Details</summary><pre className="lk-code">{reason}</pre></details> : null}</span>;
}
