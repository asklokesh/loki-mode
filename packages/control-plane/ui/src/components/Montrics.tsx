// Montrics: the one page of numbers. Are we delivering, why was work not delivered, what waits on us, is cost under control.
// The Hub counts (GET /v1/montrics, routes/montrics.ts) and this page prints what it was sent: Figure.text, Figure.note and Figure.change as they came, with no
// arithmetic of its own. Every number is a button that sets ?open to the address of the rows it counted; the list opens beside the page (MontricsRows.tsx).
// The four filters live in the address (#montrics?period=30&org=&team=&repo=&by=&open=), so a view can be linked; Share writes the dates out in full.
// Time is UTC and the page says so. Charts are in Chart.tsx.
import { useCallback, useEffect, useState } from "react";
import { downloadMontricsCsv, getMontrics, getMontricsSplit, HttpError, type Figure, type MeasureId, type MontricsPage, type SplitRow, type WhoAmI } from "../api";
import { lastDays } from "../../../../../loki-ts/src/measures/types";
import { ago } from "../lib/model";
import { setQuery, useRoute, withQuery } from "../lib/router";
import { Bars, Columns } from "./Chart";
import { DriftLine } from "./DriftLine";
import { MontricsRows } from "./MontricsRows";
import { EmptyState, Loading, Say } from "./Shell";

const DAY = 86_400_000;
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
/** A figure's text when it is a bare number: the noun is added; any other text (already a sentence) is printed as sent. */
const withNoun = (text: string, one: string, many: string): string => (/^\d+$/.test(text) ? `${text} ${plural(Number(text), one, many)}` : text);

export interface Asked { period: string; from: string; to: string; org: string; team: string; repo: string; /** a long goal or a wide change: only its own work */ goal: string; by: string; open: string }
/** The filters out of the address; anything the page does not know is dropped. */
export function askedOf(q: Readonly<Record<string, string>> | undefined): Asked {
  const g = (k: string): string => q?.[k] ?? "";
  const period = ["7", "30", "90", "dates"].includes(g("period")) ? g("period") : "30";
  const by = ["repo", "team", "model", "person"].includes(g("by")) ? g("by") : "repo";
  const open = g("open").startsWith("/v1/montrics/rows?") ? g("open") : "";
  return { period, from: g("from"), to: g("to"), org: g("org"), team: g("team"), repo: g("repo"), goal: /^[A-Za-z0-9._-]{1,128}$/.test(g("goal")) ? g("goal") : "", by, open };
}
/** The period as the Hub is asked for it: UTC, from inclusive and to exclusive. 7, 30 and 90 days end at the end of today, so the question does not change all day. */
export function periodOf(a: Pick<Asked, "period" | "from" | "to">, now = Date.now()): { from: string; to: string } {
  if (a.period === "dates" && /^\d{4}-\d{2}-\d{2}$/.test(a.from) && /^\d{4}-\d{2}-\d{2}$/.test(a.to)) return { from: `${a.from}T00:00:00.000Z`, to: new Date(Date.parse(`${a.to}T00:00:00.000Z`) + DAY).toISOString() };
  return lastDays(Number(a.period) || 30, now);
}
const scopeOf = (a: Asked): Record<string, string> => ({ org: a.org, team: a.team, repo: a.repo, goal: a.goal });
/** The question the Hub is asked: the period, the three filters and the one goal or wide change, when the address names one. */
export const questionOf = (a: Asked, now = Date.now()): Record<string, string> => ({ ...periodOf(a, now), ...scopeOf(a) });
/** A rows address for the page's own scope and a given period: the address a week's column opens. */
export function rowsAt(measure: MeasureId, q: Record<string, string>, from: string, to: string): string {
  const sp = new URLSearchParams({ measure }); sp.set("from", from); sp.set("to", to);
  for (const k of ["org", "team", "repo", "goal"]) if (q[k]) sp.set(k, q[k]!);
  return `/v1/montrics/rows?${sp.toString()}`;
}
/** An address that names no period (an older link) gets the page's own period and filters. */
export function withScope(address: string, q: Record<string, string>): string {
  if (!address) return "";
  const at = address.indexOf("?"), sp = new URLSearchParams(address.slice(at + 1));
  if (!sp.has("from")) sp.set("from", q["from"]!);
  if (!sp.has("to")) sp.set("to", q["to"]!);
  for (const k of ["org", "team", "repo", "goal"]) if (q[k] && !sp.has(k)) sp.set(k, q[k]!);
  return `${address.slice(0, at)}?${sp.toString()}`;
}
/** What the page was asked for, in words, for the line a printed copy carries. */
export function printLine(p: Pick<MontricsPage, "period" | "scope" | "read_at" | "names">): string {
  const scope = [p.scope.org ? p.names?.orgs[p.scope.org] ?? p.scope.org : "", p.scope.team ? `team ${p.names?.teams[p.scope.team] ?? p.scope.team}` : "", p.scope.repo].filter(Boolean).join(", ");
  return `Montrics for ${p.period.from.slice(0, 10)} to ${day(Date.parse(p.period.to) - 1)}${scope ? `, ${scope}` : ""}. Read ${p.read_at.runs.slice(0, 16).replace("T", " ")} UTC.`;
}

function Count({ f, text, onOpen, className }: { f: Pick<Figure, "rows" | "name">; text: string; onOpen: (rows: string) => void; className?: string }) {
  return <button type="button" className={className ?? "lnk"} onClick={() => onOpen(f.rows)} aria-label={`${f.name}: ${text}. Show the rows`}>{text}</button>;
}
function Tile({ f, name, value, onOpen }: { f: Figure; name?: string; value?: string; onOpen: (rows: string) => void }) {
  const v = value ?? f.text;
  return (
    <button type="button" className="num" onClick={() => onOpen(f.rows)} aria-label={`${name ?? f.name}: ${v}. Show the rows`}>
      <span className="k">{name ?? f.name}</span>
      <span className={f.value === null && value === undefined ? "v nm" : "v"}>{v}</span>
      {f.change ? <span className="s">{f.change}</span> : null}
      {f.note ? <span className="s">{f.note}</span> : null}
    </button>
  );
}

const CAP = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
const WAIT_WORD: Record<string, string> = { answer: "An answer", review: "A review", decide: "A decision", start_again: "Starting again", next_step: "A next step", check: "A check", paused: "Paused", held: "Held for a person", unknown: "Loki cannot tell", look: "A look at a new app" };
/** How long the oldest has waited, from the ISO time the Hub sent; a text that is no time is printed as sent. */
const oldestText = (o: string | null): string => (!o ? "" : Number.isFinite(Date.parse(o)) ? `oldest ${ago(o).replace(/ ago$/, "")}` : o);

const BYS: readonly [string, string][] = [["repo", "Repository"], ["team", "Team"], ["model", "Model"]];

function Split({ q, by, setBy, people, open }: { q: Record<string, string>; by: string; setBy: (b: string) => void; people: boolean; open: (rows: string) => void }) {
  const [got, setGot] = useState<{ by: string; rows: SplitRow[]; note: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const key = JSON.stringify([q, by]);
  useEffect(() => {
    let live = true; setErr(null);
    getMontricsSplit(q, by).then((x) => { if (live) setGot(x); }, (e: Error) => { if (live) { setGot(null); setErr(e.message); } });
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const tabs = people ? [...BYS, ["person", "People"] as [string, string]] : BYS;
  const head = tabs.find(([k]) => k === by)?.[1] ?? "Repository";
  return (
    <div className="card wide">
      <h2>Where does it go well, and where not?</h2>
      <p className="sub">Most not delivered and waiting first.{by === "model" ? " Models did different work, so this is not a ranking of models." : ""}{by === "person" ? " People are counted, never ranked." : ""}</p>
      <div className="tabs" role="group" aria-label="Split by">
        {tabs.map(([k, label]) => <button key={k} type="button" aria-pressed={by === k} onClick={() => setBy(k)}>{label}</button>)}
      </div>
      {err ? <p className="err" role="alert">{err}</p> : !got ? <Loading what="Splitting the numbers" rows={2} /> : got.rows.length === 0 ? <p className="sub">Nothing to split in this period.</p> : (
        <div className="tw"><table>
          <thead><tr><th>{head}</th><th className="num">Delivered</th><th className="num">Not delivered</th><th className="num">Waiting now</th><th className="num">Spent</th><th className="num">Per delivered piece</th><th className="num">Time to delivered</th></tr></thead>
          <tbody>{got.rows.map((r) => (
            <tr key={r.key} title={r.name && r.name !== r.key ? r.key : undefined}>
              <td>{r.name ?? r.key}</td>
              <td className="num"><Count f={r.delivered} text={r.delivered.text} onOpen={open} /></td>
              <td className="num"><Count f={r.not_delivered} text={r.not_delivered.text} onOpen={open} /></td>
              <td className="num"><Count f={r.waiting} text={r.waiting.text} onOpen={open} /></td>
              <td className="num"><Count f={r.spent} text={r.spent.text} onOpen={open} /></td>
              <td className="num">{r.per_delivered}</td>
              <td className="num">{r.time}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {got?.note ? <p className="sub">{got.note}</p> : null}
    </div>
  );
}

/** The page. Everything it shows is the Hub's answer; the states are the same four every page has. */
export function MontricsView({ page, asked, q, onOpen, onBy, onFilter, said, share, csv }: {
  page: MontricsPage; asked: Asked; q: Record<string, string>; onOpen: (rows: string) => void; onBy: (b: string) => void; onFilter: (k: string, v: string) => void;
  said: { t: string; bad: boolean } | null; share: () => void; csv: () => void;
}) {
  const six = (id: MeasureId): Figure | undefined => page.six.find((f) => f.id === id);
  const [delivered, standing, waiting, notDelivered, time, spent] = (["delivered", "standing_known", "waiting", "not_delivered", "time_to_delivered", "spent"] as const).map(six);
  const nothing = !!delivered && !!notDelivered && !!waiting && delivered.n === 0 && notDelivered.n === 0 && waiting.n === 0 && page.activity.sessions.n === 0;
  const a = page.activity, d = page.deploys;
  const weekItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(5, 10), note: w.so_far ? "so far" : undefined,
    segments: [
      { value: w.delivered, text: String(w.delivered), rows: rowsAt("delivered", q, w.from, w.to) },
      { value: w.not_delivered, text: String(w.not_delivered), rows: rowsAt("not_delivered", q, w.from, w.to) },
    ],
  }));
  const costItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(5, 10), note: w.so_far ? "so far" : undefined,
    segments: [{ value: w.spent_usd ?? 0, text: w.spent_usd === null ? "Not measured" : `$${w.spent_usd.toFixed(2)}`, rows: rowsAt("spent", q, w.from, w.to) }],
  }));
  const picks = (label: string, key: "org" | "team" | "repo", values: string[], names: Record<string, string> = {}) => (
    <label>{label} <select value={asked[key]} onChange={(e) => onFilter(key, e.target.value)} aria-label={`Filter by ${label.toLowerCase()}`}>
      <option value="">All</option>{asked[key] && !values.includes(asked[key]) ? <option value={asked[key]}>{names[asked[key]] ?? asked[key]}</option> : null}{values.map((v) => <option key={v} value={v}>{names[v] ?? v}</option>)}
    </select></label>
  );
  return (
    <section className="page mon"><div className="dwrap">
      <div className="top">
        <div className="fresh">
          Runs read {ago(page.read_at.runs) || "just now"}. {page.read_at.prs ? `Pull requests read ${ago(page.read_at.prs) || "just now"}.` : "Pull requests not read yet."}{" "}
          {page.late.map((l) => <span key={l.what} className="late">{l.what}: last read {ago(l.last) || l.last}. </span>)}
          All times are UTC.
        </div>
        <div className="btns">
          <button type="button" className="btn" onClick={share}>Share link</button>
          <button type="button" className="btn" onClick={csv}>CSV</button>
          <button type="button" className="btn" onClick={() => window.print()}>Print</button>
        </div>
      </div>
      {said ? <p className={`msg${said.bad ? " bad" : ""}`} role="status">{said.t}</p> : null}
      <p className="printonly">{printLine(page)}</p>
      {asked.goal ? <p className="lede">Only the work of {asked.goal.startsWith("wc-") ? <a href={`#wide/${encodeURIComponent(asked.goal)}`}>one change in every repository</a> : "one long goal"} ({asked.goal}). <button type="button" className="lnk" onClick={() => onFilter("goal", "")}>Show all work</button></p> : null}
      <div className="filter" role="group" aria-label="Filters">
        <label>Period <select value={asked.period} onChange={(e) => onFilter("period", e.target.value)} aria-label="Period">
          <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="dates">Two dates</option>
        </select></label>
        {asked.period === "dates" ? <>
          <label>From <input type="date" value={asked.from || page.period.from.slice(0, 10)} onChange={(e) => onFilter("from", e.target.value)} aria-label="From date" /></label>
          <label>To <input type="date" value={asked.to || day(Date.parse(page.period.to) - 1)} onChange={(e) => onFilter("to", e.target.value)} aria-label="To date" /></label>
        </> : null}
        {picks("Organisation", "org", page.filters.orgs, page.names?.orgs)}{picks("Team", "team", page.filters.teams, page.names?.teams)}{picks("Repository", "repo", page.filters.repos)}
      </div>
      <p className="say" aria-live="polite">{page.say}</p>
      {page.removed ? <p className="sub">{page.removed}</p> : null}
      {nothing ? <EmptyState say="Nothing delivered yet." next={<p className="sub"><Say text="The first step: run `loki start ./prd.md`, or press Start, to hand in a piece of work." /></p>} /> : <>
        <section className="six" aria-label="The six numbers">
          {delivered ? <Tile f={delivered} onOpen={onOpen} /> : null}
          {standing ? <Tile f={standing} name="Still standing" onOpen={onOpen} /> : null}
          {waiting ? <Tile f={waiting} name="Waiting on people" onOpen={onOpen} /> : null}
          {notDelivered ? <Tile f={notDelivered} onOpen={onOpen} /> : null}
          {time ? <Tile f={time} name="Time to delivered" onOpen={onOpen} /> : null}
          {spent ? <Tile f={spent} name="Cost per delivered piece" value={page.cost_per_delivered} onOpen={onOpen} /> : null}
        </section>
        <p className="act">
          Activity: <Count f={a.sessions} text={withNoun(a.sessions.text, "session", "sessions")} onOpen={onOpen} className="lnk" /> started on {a.pieces} {plural(a.pieces, "piece", "pieces")} of work,{" "}
          <Count f={a.running} text={a.running.text.includes("running") ? a.running.text : `${withNoun(a.running.text, "session", "sessions")} running now`} onOpen={onOpen} className="lnk" />
          {a.lost.n > 0 ? <>, <Count f={a.lost} text={a.lost.text} onOpen={onOpen} className="lnk" /></> : null}{a.not_now?.n ? <>, <Count f={a.not_now} text={`${withNoun(a.not_now.text, "piece", "pieces")} Loki comes back to by itself`} onOpen={onOpen} className="lnk" /></> : null}, in {a.repositories} {plural(a.repositories, "repository", "repositories")}, asked for by {a.people} {plural(a.people, "person", "people")}. People are counted, never ranked.
        </p>
        <section className="graphs">
          <div className="card wide">
            <h2>Are we delivering, week by week?</h2>
            <p className="sub">Pieces of work by the week they were merged or given up, the last 13 weeks, UTC weeks from Monday. The filters apply; the period does not.</p>
            <Columns id="weeks" aria="Delivered and not delivered by week." series={[{ name: "Delivered", hatch: "solid" }, { name: "Not delivered", hatch: "dots" }]} items={weekItems} onOpen={onOpen} />
          </div>
          <div className="card">
            <h2>Why was work not delivered?</h2>
            <p className="sub">{page.causes.length ? `${notDelivered?.n ?? 0} ${plural(notDelivered?.n ?? 0, "piece", "pieces")} in the period, by cause. Not known is always shown.` : "Nothing failed in the period."}</p>
            {page.causes.length ? <Bars aria="Causes" onOpen={onOpen} items={page.causes.slice(0, 5).map((c) => ({ key: c.cause, label: c.cause, note: c.whose === "not known" ? undefined : `to fix: ${c.whose}`, n: c.n, text: String(c.n), rows: c.rows }))} /> : null}
            {page.causes.length && (notDelivered?.n ?? 0) < 10 ? <p className="sub">Fewer than 10, so no shares are shown.</p> : null}
          </div>
          <div className="card">
            <h2>What is waiting on us?</h2>
            <p className="sub">{page.waits.length ? "Work that stands still until a person acts, now." : waiting?.note.includes("held") ? `No work is waiting on a person. ${waiting.note}.` : "Nothing is waiting on a person."}</p>
            {page.waits.length ? <Bars aria="Waiting on" onOpen={onOpen} items={page.waits.map((w) => ({ key: w.on, label: WAIT_WORD[w.on] ?? CAP(w.on), note: oldestText(w.oldest), n: w.n, text: String(w.n), rows: w.rows }))} /> : null}
          </div>
          <div className="card">
            <h2>Is cost under control?</h2>
            <p className="sub">Spent by week, failed work included. Cost is what the models cost; people's review time and machines are not in it.</p>
            <Columns id="cost" aria="Spend by week." series={[{ name: "Spent", hatch: "solid" }]} items={costItems} onOpen={onOpen} />
          </div>
          <div className="card">
            <h2>Deploys, time and what is running now</h2>
            <p className="sub">Three smaller answers.</p>
            <div className="tw"><table>
              <thead><tr><th>Question</th><th>Answer</th></tr></thead>
              <tbody>
                <tr><td>Did deploys hold?</td><td>{d.made.n ? <><Count f={d.made} text={withNoun(d.made.text, "deploy", "deploys")} onOpen={onOpen} /> in the period, <Count f={d.taken_back} text={d.taken_back.text.includes("back") ? d.taken_back.text : `${d.taken_back.text} taken back`} onOpen={onOpen} />{d.held.n ? <>, <Count f={d.held} text={d.held.text.includes("held") ? d.held.text : `${d.held.text} held`} onOpen={onOpen} /></> : null}{d.made.n < 10 ? ". Fewer than 10, so no rate is shown." : "."}</> : "No real deploy was recorded in the period. Rehearsals are not counted."}</td></tr>
                <tr><td>How long does delivered work take?</td><td>{page.time_buckets.some((b) => b.n > 0) ? `${page.time_buckets.map((b) => `${b.label}: ${b.n}`).join("; ")}.` : "Nothing was delivered in the period."}</td></tr>
                <tr><td>What is running right now?</td><td>{a.running.n ? <><Count f={a.running} text={withNoun(a.running.text, "session", "sessions")} onOpen={onOpen} />{a.running.note ? `. ${a.running.note}` : ""}.</> : "Nothing is running."}</td></tr>
              </tbody>
            </table></div>
          </div>
          <Split q={q} by={asked.by} setBy={onBy} people={page.people_names} open={onOpen} />
        </section>
      </>}
      <p className="foot">Every number here is counted from the same stored events that <span className="cmd">loki metrics</span>, the API and the CSV read. Cost is what the models cost.</p>
      <DriftLine check={page.check} />
    </div></section>
  );
}

export function Montrics({ who }: { who: WhoAmI | null }) {
  const route = useRoute();
  const asked = askedOf(route.query), q = questionOf(asked), key = JSON.stringify(q);
  const [page, setPage] = useState<MontricsPage | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    getMontrics(q).then((p) => { if (live) { setPage(p); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [key, again]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setInterval(() => setAgain((n) => n + 1), 60_000); return () => clearInterval(t); }, []);
  const here = route.query ?? {};
  const set = useCallback((patch: Record<string, string | null>): void => setQuery({ ...here, ...patch }), [JSON.stringify(here)]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFilter = (k: string, v: string): void => {
    if (k === "period" && v === "dates") { const p = periodOf(asked); set({ period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1), open: null }); return; }
    set({ [k]: v === "30" && k === "period" ? null : v || null, ...(k === "period" && v !== "dates" ? { from: null, to: null } : {}), open: null, ...(k === "org" ? { team: null, repo: null } : k === "team" ? { repo: null } : {}) });
  };
  const share = (): void => {
    // fixed dates, so the same link shows the same numbers tomorrow
    const p = periodOf(asked), link = `${location.origin}${location.pathname}${withQuery("#montrics", { period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1), org: asked.org, team: asked.team, repo: asked.repo, goal: asked.goal, by: asked.by === "repo" ? "" : asked.by })}`;
    (navigator.clipboard?.writeText(link) ?? Promise.reject(new Error("no clipboard"))).then(() => setSaid({ t: "Link copied. It holds the dates in full.", bad: false }), () => setSaid({ t: link, bad: false }));
  };
  const csv = (): void => { downloadMontricsCsv(`/v1/montrics.csv?${new URLSearchParams(Object.entries(q).filter(([, v]) => v))}`).catch((e: Error) => setSaid({ t: e.message, bad: true })); };
  void who;
  if (err && !page) {
    return (
      <section className="page"><div className="dwrap">
        {err.status === 401 || err.status === 403
          ? <EmptyState say="You are not allowed to read these numbers. Ask an admin of this Hub for read access to runs." />
          : <><div className="err" role="alert">{err.message}</div><div className="btns"><button className="btn" onClick={() => setAgain((n) => n + 1)}>Try again</button></div></>}
      </div></section>
    );
  }
  if (!page) return <section className="page"><div className="dwrap"><Loading what="Reading the numbers" rows={4} /></div></section>;
  const open = asked.open ? withScope(asked.open, q) : "";
  return (
    <>
      <MontricsView page={page} asked={asked} q={q} onOpen={(rows) => set({ open: rows })} onBy={(b) => set({ by: b === "repo" ? null : b })} onFilter={onFilter} said={said} share={share} csv={csv} />
      {open ? <MontricsRows address={open} onClose={() => set({ open: null })} /> : null}
    </>
  );
}
