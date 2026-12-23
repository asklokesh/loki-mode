// The product book of one repository: paragraphs with their sources and dates, Edit on each, the proposed edits with Start and Drop, Make again.
// New file: no component owns the book. Built from the shared parts only (Status, Controls); no style of its own.
import { useCallback, useEffect, useState } from "react";
import { previewContract } from "../api";
import { decideEdit, editSection, getBook, makeBook, type BookAnswer } from "../lib/book";
import { Button, TextArea } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function Book({ repo }: { repo: string }) {
  const [book, setBook] = useState<BookAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [asked, setAsked] = useState<{ id: string; cost: string } | null>(null);

  useEffect(() => {
    let live = true;
    setBook(null); setErr(null); setSaid(null); setEditing(null); setAsked(null);
    getBook(repo).then((b) => { if (live) setBook(b); }, (e: unknown) => { if (live) setErr(why(e)); });
    return () => { live = false; };
  }, [repo]);

  const run = useCallback(async (f: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await f(); } catch (e) { setErr(why(e)); } finally { setBusy(false); }
  }, []);
  const took = (b: BookAnswer): void => { setBook(b); setSaid(b.say); };

  const ask = (id: string): Promise<void> => run(async () => {
    const b = await decideEdit(id, "start");
    let cost = "The expected cost is not known here.";
    try {
      const e = (await previewContract(b.brief ?? "", repo.split("/").pop())).estimate;
      if (e) cost = `Expected cost: ${e.usd_low.toFixed(2)} to ${e.usd_high.toFixed(2)} USD.`;
    } catch (e) { cost = `The expected cost could not be read: ${why(e)}`; }
    setAsked({ id, cost });
  });

  if (!book) return err ? <ErrorNote what={err} /> : <Loading what="Reading the book" />;
  return (
    <section aria-label="Product book">
      <h2>What this product does</h2>
      {err ? <Note tone="bad">{err}</Note> : null}
      <p className="lk-f2" role="status">{said ?? book.say}</p>
      {book.can.make ? <Button busy={busy} onClick={() => void run(async () => took(await makeBook(repo)))}>{book.sections.length ? "Make again" : "Make the book"}</Button> : null}
      {book.sections.length === 0 ? <Empty title="No book yet">The book is made from the wiki, the confirmed journeys and the knowledge facts of this repository.</Empty> : null}
      {book.sections.map((s, i) => (
        <article key={s.id}>
          {book.sections[i - 1]?.title === s.title ? null : <h3>{s.title}</h3>}
          {editing?.id === s.id ? (
            <>
              <TextArea label="Paragraph" rows={6} maxLength={4000} value={editing.text} onChange={(e) => setEditing({ id: s.id, text: e.target.value })} />
              <Button kind="main" busy={busy} disabled={!editing.text.trim() || editing.text === s.text} onClick={() => void run(async () => { took(await editSection(repo, s.id, editing.text)); setEditing(null); })}>Propose this edit</Button>
              <Button onClick={() => setEditing(null)}>Cancel</Button>
            </>
          ) : (
            <p>{s.text}</p>
          )}
          <details>
            <summary>From {s.sources.length} {s.sources.length === 1 ? "source" : "sources"}, <Time at={s.made_at} /></summary>
            <ul>{s.sources.map((x) => <li key={`${x.path}:${x.symbol}`}>{x.path} ({x.symbol})</li>)}</ul>
          </details>
          {book.can.edit && editing?.id !== s.id ? <Button small onClick={() => setEditing({ id: s.id, text: s.text })}>Edit</Button> : null}
        </article>
      ))}
      {book.edits.length ? <h3>Proposed edits</h3> : null}
      {book.edits.map((e) => (
        <article key={e.id}>
          <p>{e.text}</p>
          <p className="lk-f2">{e.state}, {e.by}, <Time at={e.at} />{e.work ? `, work ${e.work}` : ""}</p>
          {e.state !== "proposed" ? null : asked?.id === e.id ? (
            <>
              <p>{asked.cost}</p>
              <Button kind="main" busy={busy} onClick={() => void run(async () => { took(await decideEdit(e.id, "start", true)); setAsked(null); })}>Start it</Button>
              <Button onClick={() => setAsked(null)}>Not now</Button>
            </>
          ) : (
            <>
              {book.can.start ? <Button small busy={busy} onClick={() => void ask(e.id)}>Start</Button> : null}
              {book.can.edit ? <Button small busy={busy} onClick={() => void run(async () => took(await decideEdit(e.id, "drop")))}>Drop</Button> : null}
            </>
          )}
        </article>
      ))}
    </section>
  );
}
