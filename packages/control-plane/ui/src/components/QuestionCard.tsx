// #746: a BLOCKED run's question in plain words: the summary, one button per offered answer, Let Loki decide, a typed answer, and the full text under
// Details. Drawn in the Hub's lead card style (verdict line, plain sentence, pill buttons). Own file so the dashboard lanes that edit api.ts, App.tsx and Shell.tsx do not touch it. Also the plain not-proven row (HoldLine).
import { useEffect, useId, useRef, useState } from "react";
import { postAnswer, resumeRun, type PlainHold, type QuestionCard as Card } from "../api";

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
export function sentLine(r: { ok: boolean; status: number }, runId: string, decide: boolean): { t: string; bad: boolean } {
  if (r.ok) return { t: decide ? "Loki is deciding. The run is starting again." : "Answer sent. The run is starting again.", bad: false };
  return { t: `Answer saved. To continue, run: loki answer ${runId}`, bad: r.status === 0 || r.status >= 500 };
}

/** What is sent and what is said once it is: a run's question goes to the run, and the run starts again (the route chat answers on too). */
type Send = (answer: string | { decide: true }) => Promise<{ t: string; bad: boolean }>;
const answerRun = (source: string, run: string): Send => async (answer) => {
  const { queued } = await postAnswer(source, run, answer);
  if (queued === true) return { t: "Answer sent. The runner that has this work goes on with it.", bad: false };
  if (queued) throw new Error(`The answer was not taken: ${queued}`);
  return sentLine(await resumeRun(source, run), run, typeof answer !== "string"); // the answer file is stored; a second send would leave a new one behind after the run read this one
};
/** sendTo: where the answer goes when the question is not a run's own (a goal's, NeedsYou.tsx). onSent: it was taken. */
export function QuestionCard({ card, source, run, sendTo, onSent }: { card: Card; source: string; run: string; sendTo?: Send; onSent?: () => void }) {
  const field = useId();
  const [text, setText] = useState("");
  const [own, setOwn] = useState(card.choices.length === 0);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => { setText(""); setOwn(card.choices.length === 0); setSent(false); setMsg(null); }, [source, run, card.choices.length]);
  useEffect(() => { if (msg) status.current?.focus(); }, [msg]);
  const send = async (answer: string | { decide: true }): Promise<void> => {
    setBusy(true);
    try {
      const said = await (sendTo ?? answerRun(source, run))(answer);
      setSent(true);
      setMsg(said);
      onSent?.();
    } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); }
  };
  const off = busy || sent;
  return (
    <div className="qcard">
      <div className="verdict">Loki needs a decision</div>
      <p className="plain qsum">{card.summary}</p>
      {card.choices.length > 0 || card.decidable ? (
        <div className="btns qchoices">
          {card.choices.map((c, i) => <button key={i} className="btn qbtn" disabled={off} onClick={() => void send(c)}>{c}</button>)}
          {card.decidable ? <button className="btn pri qbtn qdecide" disabled={off} onClick={() => void send({ decide: true })}>Let Loki decide</button> : null}
        </div>
      ) : null}
      {card.decidable ? <p className="qhelp">Loki picks the safest option from the issue and the project, and tells you what it chose.</p> : null}
      {own ? (
        <>
          <label className="f" htmlFor={field}>Your answer</label>
          <textarea id={field} className="inp" value={text} disabled={off} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two" />
          <div className="btns"><button className="btn pri" disabled={off || !text.trim()} onClick={() => void send(text.trim())}>Send the answer</button></div>
        </>
      ) : <button className="linkish" disabled={off} onClick={() => setOwn(true)}>Write your own answer</button>}
      {hasMore(card) ? <details className="qdetails"><summary>Details</summary><div className="raw">{card.details}</div></details> : null}
      {msg ? <p ref={status} tabIndex={-1} className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
  );
}

const TAG = { yes: "Holds the label", no: "For your information", unknown: null } as const;
/** One not-proven line: the plain sentence, its tag, and the raw line under Details. */
export function HoldLine({ h, bare = false }: { h: PlainHold; bare?: boolean }) {
  const tag = bare ? null : TAG[h.holds]; // bare: the line sits in a group that already says whether it holds the label
  return (
    <div className="ln">
      <span className="st idle" />
      <span>{h.plain}{tag ? <span className={`qtag${h.holds === "yes" ? " hold" : ""}`}>{tag}</span> : null}
        {h.raw.trim() !== h.plain.trim() ? <details className="qdetails"><summary>Details</summary><div className="raw">{h.raw}</div></details> : null}
      </span>
      {bare ? <span /> : <span className="ev">NOT PROVEN</span>}
    </div>
  );
}
/** An acceptance reason: its first sentence, with the whole reason under Details. */
export function ReasonLine({ reason }: { reason: string }) {
  const s = firstSentence(reason);
  return <span className="why">{s}{s !== reason.replace(/\s+/g, " ").trim() ? <details className="qdetails"><summary>Details</summary><div className="raw">{reason}</div></details> : null}</span>;
}
