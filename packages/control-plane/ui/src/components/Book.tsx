// The book of one repository: what it takes and the press that writes it, the progress, a reading view, one Edit mode, and the proposed edits with Start and Drop.
// New file: no component owns the book.
import { byName } from "../lib/wide";
import { useCallback, useEffect, useState } from "react";
import { sendJson } from "../api";
import { getExpected } from "../lib/expected";
import { bookHtml, chaptersOf, decideEdit, editSection, getBook, planBook, sourcesOf, takeOverBook, writeBook, type BookAnswer, type BookChapter, type BookPlan } from "../lib/book";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { Button, CopyButton, Field, Select, TextArea } from "./Controls";
import { ErrorNote, Loading, Money, Note, Time } from "./Status";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const POLL_MS = 3000;

type Language = "english" | "documents";
type Part = { only?: "older"; language?: "documents" };
type Answer = BookAnswer & { older?: { key: string; title: string; changed?: string[] }[]; language?: Language };
/** Starts nothing: the plan of this part alone. */
const planPart = (repo: string, part: Part): Promise<Answer> => sendJson<Answer>("POST", "/v1/book/make", { repo, ...part });
/** Spends money: only the press on the main button of a plan calls it. */
const writePart = (repo: string, part: Part): Promise<Answer> => sendJson<Answer>("POST", "/v1/book/make", { repo, ...part, yes: true });
const changedSay = (changed: string[] = []): string => (changed.length ? `: ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ` and ${changed.length - 3} more` : ""} changed.` : ". Loki cannot tell which files changed since it was written.");

export function Book({ repo }: { repo: string }) {
  const [book, setBook] = useState<Answer | null>(null);
  const [lang, setLang] = useState<Language>("english");
  const [planFor, setPlanFor] = useState<"all" | "older" | "take_over">("all");
  const [err, setErr] = useState<string | null>(null);
  const [pollErr, setPollErr] = useState<string | null>(null);
  const [plan, setPlan] = useState<BookPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [asked, setAsked] = useState<{ id: string; cost: string } | null>(null);
  const reading = useRoute().query?.["read"];
  const loaded = book !== null;

  useEffect(() => {
    let live = true;
    setBook(null); setErr(null); setPollErr(null); setPlan(null); setEditMode(false); setDrafts({}); setAsked(null); setLang("english"); setPlanFor("all");
    getBook(repo).then((b: Answer) => { if (live) { setBook(b); setLang(b.language ?? "english"); } }, (e: unknown) => { if (live) setErr(why(e)); });
    return () => { live = false; };
  }, [repo]);

  // While a write runs the page only reads, one call at a time. A failed read keeps the last book and asks again.
  useEffect(() => {
    if (book?.job?.state !== "running") return;
    let live = true;
    const timer = setTimeout(() => {
      getBook(repo).then(
        (b) => { if (live) { setPollErr(null); setBook(b); } },
        (e: unknown) => { if (live) { setPollErr(why(e)); setBook((was) => (was ? { ...was } : was)); } },
      );
    }, POLL_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [book, repo]);

  useEffect(() => {
    if (reading && loaded) document.getElementById(`book-${reading}`)?.scrollIntoView();
  }, [reading, loaded]);

  const run = useCallback(async (f: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await f(); } catch (e) { setErr(why(e)); } finally { setBusy(false); }
  }, []);
  const took = (b: BookAnswer): void => setBook(b);

  // null: the whole book in English, which the calls of lib/book say
  const partOf = (which: "all" | "older" | "take_over" = planFor): Part | null => (which === "all" && lang === "english" ? null : { ...(which === "older" ? { only: "older" as const } : {}), ...(lang === "documents" ? { language: "documents" as const } : {}) });
  const seeWhatItTakes = (which: "all" | "older"): Promise<void> => run(async () => {
    setPlanFor(which);
    const part = partOf(which);
    const b = part ? await planPart(repo, part) : await planBook(repo);
    setBook(b); setPlan(b.plan ?? null);
  });
  // A refusal (another tab is writing, an open stop) is shown, and the book is read again so the page says where it stands.
  const pressed = (write: () => Promise<BookAnswer>): Promise<void> => run(async () => {
    try { took(await write()); setPlan(null); } catch (e) { await getBook(repo).then(took, () => undefined); throw e; }
  });
  const writeTheBook = (): Promise<void> => pressed(() => (partOf() ? writePart(repo, partOf()!) : writeBook(repo)));
  const seeTakeOver = (): Promise<void> => run(async () => {
    const b = await takeOverBook(repo, false);
    setPlanFor("take_over");
    setBook(b);
    setPlan(b.plan ?? null);
  });
  const takeOver = (): Promise<void> => pressed(() => takeOverBook(repo, true));
  const goOnWriting = (): Promise<void> => pressed(() => writeBook(repo, true));

  const ask = (id: string): Promise<void> => run(async () => {
    const b = await decideEdit(id, "start");
    const cost = await getExpected(repo, b.brief ?? "").then((r) => r.say, why);
    setAsked({ id, cost });
  });

  if (!book) return err ? <ErrorNote what={err} /> : <Loading what="Reading the book" />;
  const chapters = chaptersOf(book);
  const job = book.job ?? null;
  const writing = job?.state === "running";
  const halted = job?.state === "stopped" || job?.state === "failed";
  const elsewhere = job?.state === "writing_elsewhere";
  // a plan is good only for the write it was made for
  const planned = (planFor === "take_over") === elsewhere ? plan : null;
  const problem = err ?? pollErr;
  const older = book.older ?? [];
  if (reading && chapters.length) return <Reading book={book} chapters={chapters} at={reading} repo={repo} problem={problem} />;

  const edit = (id: string, was: string): void => void run(async () => {
    took(await editSection(repo, id, drafts[id] ?? was));
    setDrafts(({ [id]: _sent, ...rest }) => rest);
  });
  return (
    <section className="lk-sect" aria-label="Product book">
      <h2>The book of {repo.split("/").pop()}</h2>
      {problem ? <Note tone="bad">{problem}</Note> : null}
      {!chapters.length && !writing && !halted && !elsewhere ? <p>The book explains this product in plain words: what it is, who uses it, what each kind of user can do, how its main flows go and the words it uses. How it is built comes last and is short. Loki reads the code and documents of this repository and a model writes the chapters. Every paragraph names what it was written from.</p> : null}
      {writing ? <p role="status">{job.chapter ? `Writing chapter ${job.step} of ${job.of}: ${job.chapter}.` : job.say} You can close this page; nothing is lost.</p> : null}
      {halted || elsewhere ? <p role="status">{job.say}</p> : null}
      {chapters.length && !writing && !halted && !elsewhere ? <p className="lk-f2" role="status">{book.say}</p> : null}
      {writing || elsewhere ? null : older.map((o) => <p key={o.key} className="lk-f2 lk-long">{o.title} is older than the code{changedSay(o.changed)}</p>)}
      {job && !writing && !elsewhere ? <p className="lk-f2">Cost of the last write: <Money usd={job.usd} missing="cost not measured" /></p> : null}
      {planned && !writing ? <p role="status">{planned.say}</p> : !chapters.length && !job && book.say ? <p className="lk-f2" role="status">{book.say}</p> : null}
      {book.can.make ? <Field label="Language of the book">{(f) => <Select id={f.id} label="Language of the book" value={lang} disabled={writing || elsewhere} onChange={(v) => { setLang(v as Language); setPlan(null); }} options={[{ value: "english", label: "English" }, { value: "documents", label: "The language of the documents" }]} />}</Field> : null}
      <div className="lk-book-acts">
        {chapters.length ? <Button kind="main" onClick={() => setQuery({ read: "1" })}>Read the book</Button> : null}
        {halted && job.go_on && book.can.make ? <Button busy={busy} onClick={() => void goOnWriting()}>Go on</Button> : null}
        {elsewhere && book.can.make ? (
          <>
            <Button kind={planned ? "main" : undefined} busy={busy} onClick={() => void (planned ? takeOver() : seeTakeOver())}>Take over the writing</Button>
            {planned ? <Button onClick={() => setPlan(null)}>Not now</Button> : null}
          </>
        ) : null}
        {!book.can.make || writing || elsewhere || (halted && job.go_on) ? null : planned ? (
          <>
            <Button kind="main" busy={busy} onClick={() => void writeTheBook()}>{planFor === "older" ? "Write these chapters" : "Write the book"}</Button>
            <Button onClick={() => setPlan(null)}>Not now</Button>
          </>
        ) : (
          <>
            <Button busy={busy} onClick={() => void seeWhatItTakes("all")}>{chapters.length ? "Write it again" : "See what it takes"}</Button>
            {older.length ? <Button busy={busy} onClick={() => void seeWhatItTakes("older")}>Write the older chapters</Button> : null}
          </>
        )}
        {book.can.edit && chapters.length ? <Button onClick={() => { setEditMode(!editMode); setDrafts({}); }}>{editMode ? "Done editing" : "Edit"}</Button> : null}
      </div>
      {editMode && book.can.edit ? chapters.map((c) => (
        <div key={c.key}>
          <h3>{c.title}</h3>
          {c.sections.map((s) => (
            <article key={s.id}>
              <TextArea label="Paragraph" rows={6} maxLength={4000} value={drafts[s.id] ?? s.text} onChange={(e) => setDrafts({ ...drafts, [s.id]: e.target.value })} />
              <Button busy={busy} disabled={!(drafts[s.id] ?? "").trim() || drafts[s.id] === s.text} onClick={() => edit(s.id, s.text)}>Propose this edit</Button>
            </article>
          ))}
        </div>
      )) : null}
      {book.edits.length ? <h3>Proposed edits</h3> : null}
      {book.edits.map((e) => (
        <article key={e.id}>
          <p>{e.text}</p>
          <p className="lk-f2">{e.state}, {byName(e.by)}, <Time at={e.at} />{e.work ? ", work started" : ""}</p>
          {e.state !== "proposed" ? null : asked?.id === e.id ? (
            <>
              <p>{asked.cost}</p>
              <Button kind="main" busy={busy} onClick={() => void run(async () => { took(await decideEdit(e.id, "start", true)); setAsked(null); })}>Start it</Button>
              <Button onClick={() => setAsked(null)}>Not now</Button>
            </>
          ) : (
            <>
              {book.can.start ? <Button small className="lk-tap" busy={busy} onClick={() => void ask(e.id)}>Start</Button> : null}
              {book.can.edit ? <Button small className="lk-tap" busy={busy} onClick={() => void run(async () => took(await decideEdit(e.id, "drop")))}>Drop</Button> : null}
            </>
          )}
        </article>
      ))}
    </section>
  );
}

/** The chapter at the top of the window, for a link to it; "1" is the start of the book. */
const inView = (chapters: BookChapter[]): string => [...chapters].reverse().find((c) => (document.getElementById(`book-${c.key}`)?.getBoundingClientRect().top ?? Infinity) <= 160)?.key ?? "1";

function saveFile(book: BookAnswer, repo: string): void {
  const url = URL.createObjectURL(new Blob([bookHtml(book)], { type: "text/html" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${repo.split("/").filter(Boolean).pop() ?? "repository"}-book.html`;
  a.click();
  URL.revokeObjectURL(url);
}

function Chapter({ chapter }: { chapter: BookChapter }) {
  return (
    <>
      {chapter.sections.map((s) => <p key={s.id}>{s.text}</p>)}
      <details className="lk-book-src">
        <summary className="lk-tap">Sources</summary>
        <ul>{sourcesOf(chapter).map((x) => <li key={x} className="lk-long">{x}</li>)}</ul>
      </details>
    </>
  );
}

function Reading({ book, chapters, at, repo, problem }: { book: BookAnswer; chapters: BookChapter[]; at: string; repo: string; problem: string | null }) {
  return (
    <section className="lk-book" aria-label="Product book">
      <div className="lk-book-acts">
        <Button onClick={() => setQuery({ read: null })}>Back to the book page</Button>
        <Button onClick={() => window.print()}>Print</Button>
        <Button onClick={() => saveFile(book, repo)}>Save as one file</Button>
        <CopyButton label="Copy link" text={() => `${location.origin}${location.pathname}${withQuery(location.hash, { read: inView(chapters) })}`} />
      </div>
      {problem ? <Note tone="bad">{problem}</Note> : null}
      <h2>The book of {repo.split("/").pop()}</h2>
      {book.made_at ? <p className="lk-f2">Written <Time at={book.made_at} /></p> : null}
      <nav className="lk-book-toc" aria-label="Contents">
        <h3>Contents</h3>
        <ol>{chapters.map((c) => <li key={c.key}><a className="lk-tap" href={withQuery(href.repo(repo, "book"), { read: c.key })}>{c.title}</a></li>)}</ol>
      </nav>
      {chapters.map((c) => c.key === "builders" ? (
        <details key={c.key} open={at === c.key || undefined}>
          <summary className="lk-tap"><h2 id={`book-${c.key}`}>{c.title}</h2></summary>
          <Chapter chapter={c} />
        </details>
      ) : (
        <div key={c.key}>
          <h2 id={`book-${c.key}`}>{c.title}</h2>
          <Chapter chapter={c} />
        </div>
      ))}
    </section>
  );
}
