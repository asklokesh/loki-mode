// Practice on past work, on a repository's About tab: what the last job said, one row per past change, a start in two presses with the price
// in sight, and Stop. Nothing but the second press starts anything. Titles and reasons are outside text, drawn as text only.
import { amountText } from "../lib/model";
import { useCallback, useEffect, useRef, useState } from "react";
import { get, HttpError, probeWhoami, sendJson, type WhoAmI } from "../api";
import { useLive } from "../lib/touch";
import { Button, Checkbox, TextField } from "./Controls";
import { Loading } from "./Status";
import { DataTable, type Column } from "./Table";
import { Section } from "./WorkDetail";

/** The fields read here of GET /v1/repo/practice (server/routes/practice.ts). A Hub of another version may leave one out. */
interface Row { number: number; title: string; result: "built" | "not_built" | "no_judge" | "blocked"; reason: string; /** the result in words, as the terminal prints it */ said?: string; usd: number | null; seconds: number; reviewed?: boolean }
interface Price { usd: [number, number] | null; minutes: [number, number] | null }
export interface PracticeAnswer { summary: { asked: number; running: boolean; rows?: Row[] } | null; /** the press is being acted on; no job yet */ starting?: boolean; /** why the last press started nothing */ start_failed?: string | null; price?: Price; /** the price in one line, as the terminal prints it */ price_text?: string; can_start: boolean; why_not: string | null; lines?: string[] }

const money = (usd: [number, number]): string => `about ${amountText(usd[0])} to ${amountText(usd[1])}`;
const took = (s: number): string => (!Number.isFinite(s) || s < 0 ? "Not measured" : s < 60 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);
const said = (e: unknown): string => (e instanceof HttpError && e.status === 403 && !e.code ? "You may not see practice here." : e instanceof Error ? e.message : String(e));

const COLUMNS: Column<Row>[] = [
  { key: "change", label: "Change", cell: (r) => `#${r.number} ${r.title}` },
  { key: "result", label: "Result", cell: (r) => <span>{r.said ?? r.result}<br /><span className="lk-f2">{r.reason}{r.reviewed === false ? " Nobody but its author reviewed it." : ""}</span></span> },
  { key: "cost", label: "Cost", w: 110, num: true, cell: (r) => (typeof r.usd === "number" && Number.isFinite(r.usd) && r.usd >= 0 ? amountText(r.usd) : "Not measured") },
  { key: "time", label: "Time", w: 90, num: true, cell: (r) => took(r.seconds) },
];

export function Practice({ repo }: { repo: string }) {
  return <CurrentPractice key={repo} repo={repo} />;
}

function CurrentPractice({ repo }: { repo: string }) {
  const [answer, setAnswer] = useState<PracticeAnswer | null>(null);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [canStop, setCanStop] = useState(false);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<{ n: number; price: Price; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [unreviewed, setUnreviewed] = useState(false);
  const readSequence = useRef(0), pending = useRef(false);
  const path = `/v1/repo/practice?repo=${encodeURIComponent(repo)}`;
  const n = /^\s*\d+\s*$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) >= 1 ? Number(text) : null;

  const read = useCallback(async (): Promise<void> => {
    const sequence = ++readSequence.current;
    try {
      const result = await get<PracticeAnswer>(path);
      if (sequence === readSequence.current) { setAnswer(result); setReadError(""); }
    } catch (e) {
      if (sequence === readSequence.current) { setAnswer(null); setReadError(said(e)); }
    }
  }, [path]);
  useEffect(() => { void read(); }, [read]);
  useEffect(() => {
    let live = true;
    probeWhoami().then(({ status, body }) => {
      const who = body as WhoAmI | null;
      if (live) setCanStop(status === 200 && (who?.kind === "owner" ||
        (who?.kind === "user" && who.scopes?.includes("work:start") && ["owner", "admin", "operator"].includes(who.role ?? ""))) === true);
    }).catch(() => { if (live) setCanStop(false); });
    return () => { live = false; };
  }, []);
  // the price of the number in the field, read again when the number changes or after a press
  const [asks, setAsks] = useState(0);
  useEffect(() => {
    setQuote(null);
    if (!open || n === null) return;
    let on = true;
    get<PracticeAnswer>(`${path}&n=${n}`).then((a) => { if (on && a.price) setQuote({ n, price: a.price, text: a.price_text ?? "" }); }, (e) => { if (on) setError(said(e)); });
    return () => { on = false; };
  }, [open, n, path, asks]);

  const press = async (to: string, body: object, after: () => void): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    readSequence.current++;
    setBusy(true);
    setError("");
    try {
      await sendJson("POST", to, body);
      after();
    } catch (e) {
      setError(said(e));
      setAsks((v) => v + 1);
    }
    await read();
    pending.current = false;
    setBusy(false);
  };

  // a press is answered when the job stands or the command gave its reason: read until then
  const starting = answer?.starting === true;
  useLive(read, 1500, starting, path);

  const summary = answer?.summary ?? null;
  const price = quote && quote.n === n ? quote.price : null;
  return (
    <Section title="Practice on past work">
      {!answer && !readError ? <Loading what="Reading what Loki practised here" rows={1} /> : null}
      {readError ? <p className="lk-line" role="alert">{readError} <Button onClick={() => { setReadError(""); void read(); }}>Try again</Button></p> : null}
      {answer && !summary ? <p className="lk-text">Loki has not practised on this repository. It builds past changes that somebody other than their author reviewed, from the issue text alone, and counts how many pass the tests those changes added.</p> : null}
      {answer?.lines?.map((l) => <p className="lk-text" key={l}>{l}</p>)}
      {summary?.rows?.length ? <DataTable label="Past changes" columns={COLUMNS} rows={summary.rows} rowId={(r) => String(r.number)} wrap /> : null}
      {starting ? <p className="lk-text" role="status">Starting. Loki is reading the merged changes and who reviewed them.</p> : null}
      {answer?.start_failed ? <p className="lk-text" role="alert">{answer.start_failed}</p> : null}
      {starting ? null : summary?.running ? (
        <p className="lk-line">
          {canStop ? <Button busy={busy} onClick={() => void press("/v1/repo/practice/stop", { repo }, () => {})}>Stop</Button> : null}
          <Button onClick={() => void read()}>Look again</Button>
        </p>
      ) : answer && !open ? (answer.can_start
        ? <p className="lk-line"><Button onClick={() => setOpen(true)}>{summary ? "Practise again" : "Practise on past changes"}</Button></p>
        : <p className="lk-text">{answer.why_not ?? "Practice cannot be started from this view."}</p>) : null}
      {answer && !starting && !summary?.running && open ? (
        <>
          <TextField label="How many past changes" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} error={text && n === null ? "Write a whole number, 1 or more." : undefined} />
          <Checkbox label="Fill up with changes nobody but their author reviewed, counted apart" checked={unreviewed} onChange={setUnreviewed} />
          {price && quote?.text ? <p className="lk-text">{quote.text}</p> : null}
          {answer.why_not ? <p className="lk-text">{answer.why_not}</p> : null}
          <p className="lk-line">
            <Button busy={busy} disabled={!price || !answer.can_start} reason={answer.why_not ?? "Enter the number and wait for the estimate"}
              onClick={() => { if (price && n !== null) void press("/v1/repo/practice", { repo, n, price_seen: price.usd, unreviewed }, () => setOpen(false)); }}>
              {!price ? "Start" : price.usd ? `Start, ${money(price.usd)}` : "Start, price not known"}
            </Button>
          </p>
        </>
      ) : null}
      {error ? <p className="lk-text" role="alert">{error}</p> : null}
    </Section>
  );
}
