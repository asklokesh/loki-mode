// How a change fits together, on the work page: the parts the run had a model name (its "judge" event of key "explain"), a remark on any one of them and the
// commands Loki ran. Also the parts of the review road that hold a person's words: a remark on lines, the thread under them and the verdict. A model's words, a
// line of a file and words from the code host are text only, never markup.
import { useRef, useState } from "react";
import type { RunEvent } from "../lib/detail";
import { safeHttpsHref } from "../lib/model";
import { dropRemark, keepRemark, sendRemarks, sendVerdict, type Remark, type Remarks, type Road } from "../lib/review";
import { useDraft } from "../lib/started";
import { Button, TextArea } from "./Controls";

export interface ExplainPart { says: string; at: string }
export interface Explanation { parts: ExplainPart[]; ran: { name: string; result: string }[] }

const SENT = "Loki goes on with this pull request with your remark.";
const wrap = { overflowWrap: "anywhere" } as const;

/** The rows of a list whose two named fields are both non-empty text; a row of another shape is dropped. */
function pairs<A extends string, B extends string>(v: unknown, a: A, b: B): Record<A | B, string>[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: unknown) => {
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : null, one = o?.[a], two = o?.[b];
    return typeof one === "string" && one.trim() && typeof two === "string" && two.trim() ? [{ [a]: one, [b]: two } as Record<A | B, string>] : [];
  });
}

/** The newest explanation in a run's events, or null when the run holds none. Pure. */
export function explainedOf(events: readonly RunEvent[]): Explanation | null {
  let e: RunEvent | null = null;
  for (const x of events) if (x.type === "judge" && x.data?.key === "explain" && Array.isArray(x.data.parts)) e = x;
  return e ? { parts: pairs(e.data.parts, "says", "at"), ran: pairs(e.data.ran, "name", "result") } : null;
}

/** The direction a remark sends: the quoted sentence, then the person's words. "" when there are no words. Pure. */
export function remarkNote(part: ExplainPart, words: string): string {
  const said = words.trim();
  return said ? `About ${part.at}: "${part.says}"\n${said}` : "";
}

/** Why a remark cannot go on with this pull request, or null when it can. A start on a change with nothing left open ends without a run, and one on an ended pull
 *  request is new work. Pure. */
export function noRemarkWhy(a: { refused: string | null; prState: string | null | undefined; rerun: boolean }): string | null {
  if (a.refused) return a.refused;
  if (a.prState === "merged" || a.prState === "closed") return `The pull request is ${a.prState}, so a remark cannot go on with it.`;
  return a.rerun ? null : "Loki would not go on with this change now, so a remark on a sentence here would be lost. Keep your remark on a line of the change below: it stays there until you send it.";
}

/** What the page says after a send: the refusal's or the queue's own words, else that Loki goes on. */
function answerOf(v: unknown): { text: string; sent: boolean } {
  const o = v && typeof v === "object" ? (v as { phase?: unknown; text?: unknown }) : null;
  const own = typeof o?.text === "string" && (o.phase === "refused" || o.phase === "exited" || o.phase === "queued") ? o.text : null;
  return own ? { text: own, sent: o?.phase === "queued" } : { text: SENT, sent: true };
}

function Part({ of, part, send, instead }: { of: string; part: ExplainPart; send: (note: string) => Promise<unknown>; instead: string | null }) {
  const [words, setWords] = useDraft(`explained.${JSON.stringify([of, part.at, part.says])}`);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const press = async (): Promise<void> => {
    const note = remarkNote(part, words);
    if (!note || instead || pending.current) return;
    pending.current = true;
    setBusy(true);
    setAnswer(null);
    try {
      const a = answerOf(await send(note));
      setAnswer(a.text);
      if (a.sent) setWords("");
    } catch (e) {
      setAnswer((e as Error).message || "The remark was not sent.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <li>
      <p className="lk-text" style={wrap}>{part.says}</p>
      <p className="lk-mono lk-sm" style={wrap}>{part.at}</p>
      <details>
        <summary className="lk-tap">Remark on <span className="lk-long">{part.at}</span></summary>
        {instead ? <p className="lk-f2 lk-sm">{instead}</p> : (
          <>
            <TextArea label="Your remark" value={words} onChange={(e) => setWords(e.target.value)} />
            <Button small busy={busy} disabled={!words.trim()} reason="Write your remark first." onClick={() => void press()}>Send the remark</Button>
          </>
        )}
        {answer ? <p className="lk-text" role="status">{answer}</p> : null}
      </details>
    </li>
  );
}

export function Explained({ of, events, send, instead }: { /** the run these parts are of: an unsent remark is kept under it */ of: string; events: readonly RunEvent[]; send: (note: string) => Promise<unknown>; instead: string | null }) {
  const x = explainedOf(events);
  const parts = x?.parts ?? [], ran = x?.ran ?? [];
  if (parts.length === 0 && ran.length === 0) return null;
  return (
    <section className="lk-sect">
      <h2>How this change fits together</h2>
      {parts.length > 0 ? (
        <>
          <p className="lk-f2 lk-sm">A model named these parts from the diff. Open the run’s proof to review its verification evidence.</p>
          <ul>{parts.map((p, i) => <Part key={`${i} ${p.at} ${p.says}`} of={of} part={p} send={send} instead={instead} />)}</ul>
        </>
      ) : null}
      {ran.length > 0 ? (
        <>
          <h3 className="lk-h2">Commands Loki ran</h3>
          <ul>{ran.map((c, i) => <li key={i} style={wrap}><span className="lk-mono">{c.name}</span>: {c.result}</li>)}</ul>
        </>
      ) : null}
    </section>
  );
}

const lineName = (from: number, to: number): string => (from === to ? `line ${from}` : `lines ${from} to ${to}`);
const Lines = ({ rows }: { rows: readonly string[] }) => (rows.length ? <div className="lk-mono lk-sm" style={{ ...wrap, whiteSpace: "pre-wrap" }}>{rows.join("\n")}</div> : null);
const PrLink = ({ url }: { url: string | null | undefined }) => {
  const to = safeHttpsHref(url);
  return to ? <a className="lk-tap" href={to} target="_blank" rel="noreferrer">Open the pull request</a> : null;
};

/** One press at a time, and what it answered or why it failed. */
function usePress(onDone: () => void): { busy: boolean; say: string | null; press: (act: () => Promise<string | null>) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [say, setSay] = useState<string | null>(null);
  const press = async (act: () => Promise<string | null>): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setSay(null);
    try {
      setSay(await act());
      onDone();
    } catch (e) {
      setSay((e as Error).message || "That was not sent.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, say, press };
}

export function RemarkBox({ workId, path, side, from, to, quote, hostId, head, onDone }: { workId: string; path: string; side: "+" | "-"; from: number; to: number; quote: string[]; hostId?: string; head?: string | null; onDone: () => void }) {
  // not keyed by from and to: choosing another line stretches the range, and the words already typed stay
  const [words, setWords] = useDraft(`line.${JSON.stringify([workId, path, side, hostId ?? null, head ?? null])}`);
  const { busy, say, press } = usePress(onDone);
  const keep = async (): Promise<string | null> => {
    await keepRemark(workId, { file: path, side, from, to, words: words.trim(), ...(hostId ? { host_id: hostId } : {}), ...(head ? { head } : {}) });
    setWords("");
    return null;
  };
  return (
    <div>
      <Lines rows={quote} />
      <TextArea label={`Your remark on ${lineName(from, to)}`} value={words} onChange={(e) => setWords(e.target.value)} />
      <Button small busy={busy} disabled={!words.trim() && !hostId} reason="Write your remark first." onClick={() => void press(keep)}>Keep the remark</Button>
      {say ? <p className="lk-text" role="status">{say}</p> : null}
    </div>
  );
}

export function RemarkThread({ workId, remark, onDone }: { workId: string; remark: Remark; onDone: () => void }) {
  const { busy, say, press } = usePress(onDone);
  const host = remark.origin === "host";
  // a remark of the code host that nobody has kept here carries the host's id
  const hostId = host && remark.id.startsWith("host:") ? remark.id.slice(5) : null;
  const fromLoki = remark.loki === true;
  const from = remark.line_from ?? remark.line_to ?? 0, to = remark.line_to ?? from;
  const again = async (id: string | undefined): Promise<string | null> => {
    await keepRemark(workId, { file: remark.path, side: remark.side, from, to, words: id ? "" : remark.words, ...(id ? { host_id: id } : {}) });
    return null;
  };
  const drop = async (): Promise<string | null> => {
    await dropRemark(workId, remark.id);
    return null;
  };
  return (
    <div style={wrap}>
      <Lines rows={remark.quote ?? []} />
      {host ? <p className="lk-sm">{remark.by} wrote on the code host:</p> : null}
      {remark.words ? <p className="lk-text" style={wrap}>{remark.words}</p> : null}
      {(remark.replies ?? []).map((r, i) => <p key={i} className="lk-text lk-sm" style={wrap}>{r.by}: {r.words}</p>)}
      {hostId ? (
        fromLoki ? null : <Button small busy={busy} onClick={() => void press(() => again(hostId))}>Have Loki answer this</Button>
      ) : remark.state === "kept" || remark.state === "moved" ? (
        <>
          <p className="lk-f2 lk-sm">{remark.state === "moved" ? "These lines are gone from the file. The remark is kept." : "Kept. Not sent yet."}</p>
          <Button small busy={busy} onClick={() => void press(drop)}>Remove</Button>
        </>
      ) : remark.state === "answered" && remark.answer ? (
        <>
          <p className="lk-sm">Loki answered in the attempt of {new Date(remark.answer.at).toLocaleString()}:</p>
          <p className="lk-text" style={wrap}>{remark.answer.say}</p>
          <Lines rows={remark.answer.lines ?? []} />
        </>
      ) : remark.run ? (
        <p className="lk-f2 lk-sm">Sent to Loki. The answer will stand here.</p>
      ) : (
        <>
          <p className="lk-f2 lk-sm">Sent, but the start was not confirmed. Keep the remark again to send it once more.</p>
          <Button small busy={busy} onClick={() => void press(() => again(remark.host_id ?? undefined))}>Keep the remark again</Button>
        </>
      )}
      {host ? <PrLink url={remark.url} /> : null}
      {say ? <p className="lk-text" role="status">{say}</p> : null}
    </div>
  );
}

export function ReviewEnd({ workId, road, remarks, onDone }: { workId: string; road: Road; remarks: Remarks; onDone: () => void }) {
  return <CurrentReviewEnd key={JSON.stringify([workId, remarks.verdict?.head])} workId={workId} road={road} remarks={remarks} onDone={onDone} />;
}

function CurrentReviewEnd({ workId, road, remarks, onDone }: { workId: string; road: Road; remarks: Remarks; onDone: () => void }) {
  const [words, setWords] = useDraft(`verdict.${JSON.stringify([workId, remarks.verdict?.head ?? null])}`);
  const { busy, say, press } = usePress(onDone);
  const v = remarks.verdict ?? { can: "This Hub did not say whether you can answer from here.", as: null, on: null, head: null, last: null, url: null };
  const n = remarks.kept, unread = road.read ? road.read.of - road.read.n : 0;
  const send = async (): Promise<string | null> => (await sendRemarks(workId)).text;
  const answer = (verdict: "approve" | "changes") => async (): Promise<string | null> => {
    if (!v.head || v.can !== true) return "Read the current pull request before sending a review.";
    const a = await sendVerdict(workId, { verdict, words, head: v.head });
    if (a.ok) setWords("");
    return a.say;
  };
  return (
    <div>
      {n > 0 ? (
        <>
          <p>You have {n} remark{n === 1 ? " that is" : "s that are"} not sent.</p>
          {remarks.can_send === true
            ? <Button busy={busy} onClick={() => void press(send)}>Send {n} remark{n === 1 ? "" : "s"} to Loki</Button>
            : <p className="lk-f2 lk-sm">{remarks.can_send}</p>}
        </>
      ) : null}
      {v.last ? <p className="lk-f2 lk-sm">Your answer of {new Date(v.last.at).toLocaleString()} was sent. Open the pull request to see it.</p> : null}
      {unread > 0 ? <p className="lk-f2 lk-sm">{unread} file{unread === 1 ? " is" : "s are"} not marked as read.</p> : null}
      {v.can === true && v.head ? (
        <>
          <p>You answer as {v.as} on {v.on}.</p>
          <TextArea label="Your words for the pull request" value={words} onChange={(e) => setWords(e.target.value)} />
          <Button busy={busy} onClick={() => void press(answer("approve"))}>Approve</Button>
          <Button busy={busy} onClick={() => void press(answer("changes"))}>Ask for changes</Button>
        </>
      ) : (
        <>
          <p className="lk-text">{v.can === true ? "The current pull request head is unknown. Read it again before sending a review." : v.can}</p>
          <PrLink url={v.url} />
        </>
      )}
      {say ? <p className="lk-text" role="status">{say}</p> : null}
    </div>
  );
}
