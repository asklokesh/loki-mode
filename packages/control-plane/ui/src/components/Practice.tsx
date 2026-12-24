// Practice on past work, on a repository's About tab: what the last job said, one row per past change, a start in two presses with the price
// in sight, and Stop. Nothing but the second press starts anything. Titles and reasons are outside text, drawn as text only.
import { useCallback, useEffect, useState } from "react";
import { get, HttpError, sendJson } from "../api";
import { Button, TextField } from "./Controls";
import { Loading } from "./Status";
import { DataTable, type Column } from "./Table";
import { Section } from "./WorkDetail";

/** The fields read here of GET /v1/repo/practice (server/routes/practice.ts). A Hub of another version may leave one out. */
interface Row { number: number; title: string; result: "built" | "not_built" | "no_judge" | "blocked"; reason: string; usd: number | null; seconds: number }
interface Price { usd: [number, number] | null; minutes: [number, number] | null; basis: string }
export interface PracticeAnswer { summary: { asked: number; running: boolean; rows?: Row[] } | null; price?: Price; can_start: boolean; why_not: string | null; lines?: string[] }

const RESULT: Record<Row["result"], string> = { built: "Built", not_built: "Not built", no_judge: "No test to judge by", blocked: "Could not run" };
const money = (usd: [number, number]): string => `about $${usd[0].toFixed(2)} to $${usd[1].toFixed(2)}`;
const took = (s: number): string => (s < 60 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);
const said = (e: unknown): string => (e instanceof HttpError && e.status === 403 && !e.code ? "You may not see practice here." : e instanceof Error ? e.message : String(e));

const COLUMNS: Column<Row>[] = [
  { key: "change", label: "Change", cell: (r) => `#${r.number} ${r.title}` },
  { key: "result", label: "Result", cell: (r) => <span>{RESULT[r.result] ?? r.result}<br /><span className="lk-f2">{r.reason}</span></span> },
  { key: "cost", label: "Cost", w: 110, num: true, cell: (r) => (typeof r.usd === "number" ? `$${r.usd.toFixed(2)}` : "not measured") },
  { key: "time", label: "Time", w: 90, num: true, cell: (r) => took(r.seconds) },
];

function priceSentence(p: Price, n: number): string {
  if (!p.usd) return `The price of ${n} is not measured on this repository yet.`;
  const time = p.minutes ? ` and ${Math.round(p.minutes[0])} to ${Math.round(p.minutes[1])} minutes` : "";
  return `About $${p.usd[0].toFixed(2)} to $${p.usd[1].toFixed(2)}${time} for ${n} past changes. ${p.basis ?? ""}`;
}

export function Practice({ repo }: { repo: string }) {
  const [answer, setAnswer] = useState<PracticeAnswer | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<{ n: number; price: Price } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const path = `/v1/repo/practice?repo=${encodeURIComponent(repo)}`;
  const n = /^\s*\d+\s*$/.test(text) && Number(text) >= 1 ? Number(text) : null;

  const read = useCallback(async (): Promise<void> => {
    try {
      setAnswer(await get<PracticeAnswer>(path));
    } catch (e) { setError(said(e)); }
  }, [path]);
  useEffect(() => { void read(); }, [read]);
  // the price of the number in the field, read again when the number changes or after a press
  const [asks, setAsks] = useState(0);
  useEffect(() => {
    setQuote(null);
    if (!open || n === null) return;
    let on = true;
    get<PracticeAnswer>(`${path}&n=${n}`).then((a) => { if (on && a.price) setQuote({ n, price: a.price }); }, (e) => { if (on) setError(said(e)); });
    return () => { on = false; };
  }, [open, n, path, asks]);

  const press = async (to: string, body: object, after: () => void): Promise<void> => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await sendJson("POST", to, body);
      after();
    } catch (e) {
      setError(said(e));
      setAsks((v) => v + 1);
    }
    await read();
    setBusy(false);
  };

  const summary = answer?.summary ?? null;
  const price = quote && quote.n === n ? quote.price : null;
  return (
    <Section title="Practice on past work">
      {!answer && !error ? <Loading what="Reading what Loki practised here" rows={1} /> : null}
      {!answer && error ? <p className="lk-line"><Button onClick={() => { setError(""); void read(); }}>Try again</Button></p> : null}
      {answer && !summary ? <p className="lk-text">Loki has not practised on this repository. It builds past reviewed changes from the issue text alone and counts how many pass the tests those changes added.</p> : null}
      {answer?.lines?.map((l) => <p className="lk-text" key={l}>{l}</p>)}
      {summary?.rows?.length ? <DataTable label="Past changes" columns={COLUMNS} rows={summary.rows} rowId={(r) => String(r.number)} wrap /> : null}
      {summary?.running ? (
        <p className="lk-line">
          <Button busy={busy} onClick={() => void press("/v1/repo/practice/stop", { repo }, () => {})}>Stop</Button>
          <Button onClick={() => void read()}>Look again</Button>
        </p>
      ) : answer && !open ? <p className="lk-line"><Button onClick={() => setOpen(true)}>Practise on past changes</Button></p> : null}
      {answer && !summary?.running && open ? (
        <>
          <TextField label="How many past changes" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} error={text && n === null ? "Write a whole number, 1 or more." : undefined} />
          {price && n !== null ? <p className="lk-text">{priceSentence(price, n)}</p> : null}
          {answer.why_not ? <p className="lk-text">{answer.why_not}</p> : null}
          <p className="lk-line">
            <Button kind="main" busy={busy} disabled={!price || !answer.can_start}
              onClick={() => { if (price && n !== null) void press("/v1/repo/practice", { repo, n, price_seen: price.usd }, () => { setOpen(false); setNote("Started. The first result shows here when one change is done."); }); }}>
              {!price ? "Start" : price.usd ? `Start, ${money(price.usd)}` : "Start, price not measured"}
            </Button>
          </p>
        </>
      ) : null}
      {note ? <p className="lk-text" role="status">{note}</p> : null}
      {note && !summary?.running ? <p className="lk-line"><Button onClick={() => void read()}>Look again</Button></p> : null}
      {error ? <p className="lk-text" role="alert">{error}</p> : null}
    </Section>
  );
}
