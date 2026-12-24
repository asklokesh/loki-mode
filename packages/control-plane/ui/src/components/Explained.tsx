// How a change fits together, on the work page: the sentences the run had a model write (its "judge" event of key "explain"), a remark on any one of them, the
// commands Loki ran and the reading order. New file: PreviewPoint.tsx belongs to another release and WorkDetail.tsx to the joining agent. A model's words are
// text only, never markup.
import { useState } from "react";
import type { RunEvent } from "../lib/detail";
import type { ReadingOrder } from "../lib/model";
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
  return a.rerun ? null : "Loki would not go on with this change now, so a remark here would be lost. Write it on the pull request: Loki reads the comments there when it next starts on this work.";
}

/** What the page says after a send: the refusal's or the queue's own words, else that Loki goes on. */
function answerOf(v: unknown): { text: string; sent: boolean } {
  const o = v && typeof v === "object" ? (v as { phase?: unknown; text?: unknown }) : null;
  const own = typeof o?.text === "string" && (o.phase === "refused" || o.phase === "exited" || o.phase === "queued") ? o.text : null;
  return own ? { text: own, sent: o?.phase === "queued" } : { text: SENT, sent: true };
}

function Part({ part, send, instead }: { part: ExplainPart; send: (note: string) => Promise<unknown>; instead: string | null }) {
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const press = async (): Promise<void> => {
    const note = remarkNote(part, words);
    if (!note || busy) return;
    setBusy(true);
    setAnswer(null);
    try {
      const a = answerOf(await send(note));
      setAnswer(a.text);
      if (a.sent) setWords("");
    } catch (e) {
      setAnswer((e as Error).message || "The remark was not sent.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <li>
      <p className="lk-text" style={wrap}>{part.says}</p>
      <p className="lk-mono lk-sm" style={wrap}>{part.at}</p>
      <details>
        <summary className="lk-tap">Remark on this part</summary>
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

export function Explained({ events, order, send, instead }: { events: readonly RunEvent[]; order: ReadingOrder | null; send: (note: string) => Promise<unknown>; instead: string | null }) {
  const x = explainedOf(events);
  const parts = x?.parts ?? [], ran = x?.ran ?? [], rows = order?.rows ?? [];
  if (parts.length === 0 && ran.length === 0 && rows.length === 0) return null;
  // With nothing explained the block is the reading order alone, under its own heading.
  const explained = parts.length > 0 || ran.length > 0;
  return (
    <section className="lk-sect">
      <h2>{explained ? "How this change fits together" : "Read in this order"}</h2>
      {parts.length > 0 ? (
        <>
          <p className="lk-f2 lk-sm">A model wrote these sentences from the diff and from the checks Loki ran. They are not part of the proof.</p>
          <ul>{parts.map((p, i) => <Part key={`${i} ${p.at} ${p.says}`} part={p} send={send} instead={instead} />)}</ul>
        </>
      ) : null}
      {ran.length > 0 ? (
        <>
          <h3 className="lk-h2">Commands Loki ran</h3>
          <ul>{ran.map((c, i) => <li key={i} style={wrap}><span className="lk-mono">{c.name}</span>: {c.result}</li>)}</ul>
        </>
      ) : null}
      {rows.length > 0 ? (
        <>
          {explained ? <h3 className="lk-h2">Read in this order</h3> : null}
          <ol>{rows.map((f) => <li key={f.path} style={wrap}><span className="lk-mono">{f.path}</span> <span className="lk-f2 lk-sm">{f.added.toLocaleString("en-US")} added, {f.deleted.toLocaleString("en-US")} deleted: {f.why}</span></li>)}</ol>
          {order && order.more > 0 ? <p className="lk-f2 lk-sm">and {order.more.toLocaleString("en-US")} more</p> : null}
        </>
      ) : null}
    </section>
  );
}
