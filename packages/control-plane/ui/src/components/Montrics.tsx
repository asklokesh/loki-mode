// Montrics: the one page of numbers. Are we delivering, why was work not delivered, what waits on us, is cost under control.
// The Hub counts (GET /v1/montrics, routes/montrics.ts). The page prints the recorded figures and formats the team's delivery rates as percentage points.
// A figure with rows opens the corresponding list beside the page (MontricsRows.tsx).
// The four filters live in the address (#montrics?period=30&org=&team=&repo=&by=&open=), so a view can be linked; Share writes the dates out in full.
// Time is UTC and the page says so. Charts are in Chart.tsx. The Needs you tile and its bars are the answer of GET /v1/needs (count and groups), the same the badge and the Needs you page read.
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadMontricsCsv, get, getMontrics, getMontricsSplit, getNeeds, GROUP_WORDS, HttpError, NEED_GROUPS, type DeliveryWindow, type TeamBaseline, type Figure, type HeldKind, type MeasureId, type MontricsPage, type NeedsAnswer, type RunRef, type SplitRow, type WhoAmI } from "../api";
import { looksSay, tokensSay } from "../../../../../loki-ts/src/measures/stages";
import { lastDays } from "../../../../../loki-ts/src/measures/types";
import { ago } from "../lib/model";
import { getStages, getTarget, removeTarget, ruleSay, setTarget, type BuildPart, type Speed, type StagesAnswer, type TargetView } from "../lib/montrics";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { copyText, useLive, useTouch } from "../lib/touch";
import { Bars, Columns, Tile, Tiles } from "./Chart";
import { useFrame } from "./Shell";
import { Button, Fold, MenuButton, Segmented, Tabs, TextField, vars } from "./Controls";
import { DriftLine } from "./DriftLine";
import { MontricsRows } from "./MontricsRows";
import { DataTable, FilterBar, type Column, type Summary } from "./Table";
import { Empty, ErrorNote, Loading, NotAllowed, Note } from "./Status";

const DAY = 86_400_000;
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

export interface Asked { /** the two Loki versions compared */ va?: string; vb?: string; period: string; from: string; to: string; org: string; team: string; repo: string; /** a long goal or a wide change: only its own work */ goal: string; by: string; open: string }
/** The filters out of the address; anything the page does not know is dropped. */
export function askedOf(q: Readonly<Record<string, string>> | undefined): Asked {
  const g = (k: string): string => q?.[k] ?? "";
  const period = ["7", "30", "90", "dates"].includes(g("period")) ? g("period") : "30";
  const by = ["repo", "org", "team", "model", "person"].includes(g("by")) ? g("by") : "repo";
  const open = g("open").startsWith("/v1/montrics/rows?") ? g("open") : "";
  const version = (k: "va" | "vb"): Partial<Asked> => (/^[0-9A-Za-z.+-]{1,40}$/.test(g(k)) ? { [k]: g(k) } : {});
  return { period, from: g("from"), to: g("to"), org: g("org"), team: g("team"), repo: g("repo"), goal: /^[A-Za-z0-9._-]{1,128}$/.test(g("goal")) ? g("goal") : "", by, open, ...version("va"), ...version("vb") };
}
/** The period as the Hub is asked for it: UTC, from inclusive and to exclusive. 7, 30 and 90 days end at the end of today, so the question does not change all day. */
export function periodOf(a: Pick<Asked, "period" | "from" | "to">, now = Date.now()): { from: string; to: string } {
  if (a.period === "dates" && /^\d{4}-\d{2}-\d{2}$/.test(a.from) && /^\d{4}-\d{2}-\d{2}$/.test(a.to)) return { from: `${a.from}T00:00:00.000Z`, to: new Date(Date.parse(`${a.to}T00:00:00.000Z`) + DAY).toISOString() };
  return lastDays(Number(a.period) || 30, now);
}
const scopeOf = (a: Asked): Record<string, string> => ({ org: a.org, team: a.team, repo: a.repo, goal: a.goal });
/** The question the Hub is asked: the period, the three filters and the one goal or wide change, when the address names one. */
export const questionOf = (a: Asked, now = Date.now()): Record<string, string> => ({ ...periodOf(a, now), ...scopeOf(a), ...(a.va ? { va: a.va } : {}), ...(a.vb ? { vb: a.vb } : {}) });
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

/** How many pieces of work a figure is made of. */
const ofPieces = (n: number): string => `from ${n} ${plural(n, "piece", "pieces")} of work`;
const CAP = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
const BYS: readonly [string, string][] = [["repo", "Repository"], ["team", "Team"], ["model", "Model"]];
const TOP = 20;

/** The owner every repository name with one shares, or null. */
export const oneOwner = (names: readonly string[]): string | null => {
  const owners = new Set(names.filter((n) => n.includes("/")).map((n) => n.slice(0, n.lastIndexOf("/"))));
  return owners.size === 1 ? [...owners][0]! : null;
};
/** A repository name in a narrow column, never cut: without the shared owner, else the owner over the name. */
export const splitName = (name: string, owner: string | null): React.ReactNode => {
  const at = name.lastIndexOf("/");
  if (at < 0) return name;
  const short = name.slice(at + 1);
  return <span title={name}>{owner === name.slice(0, at) ? short : <>{name.slice(0, at + 1)}<br />{short}</>}</span>;
};

function Split({ q, by, here, people, orgs, open }: { orgs: boolean; q: Record<string, string>; by: string; here: Record<string, string>; people: boolean; open: (rows: string) => void }) {
  const [got, setGot] = useState<{ by: string; rows: SplitRow[]; note: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const key = JSON.stringify([q, by]);
  useEffect(() => {
    let live = true; setErr(null); setGot(null); setAll(false);
    getMontricsSplit(q, by).then((x) => { if (live) setGot(x); }, (e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const offered: (readonly [string, string])[] = [...BYS.slice(0, 1), ...(orgs || by === "org" ? [["org", "Organisation"] as const] : []), ...BYS.slice(1), ...(people ? [["person", "People"] as const] : [])];
  const tabs = offered.map(([id, label]) => ({ id, label, href: withQuery("#montrics", { ...here, by: id === "repo" ? null : id }) }));
  const head = tabs.find((t) => t.id === by)?.label ?? "Repository";
  const link = (f: Figure, text = f.text): React.ReactNode => <button type="button" className="lk-link lk-tap" title={text === f.text ? undefined : f.text} aria-label={`${f.name}: ${f.text}. Show the rows`} onClick={() => open(f.rows)}>{text}</button>;
  // under 10 settled changes the server answers a sentence: the cell keeps its count, the title and the label the whole sentence
  const short = (t: string): string => (/^Not enough yet/.test(t) ? /\d+ of \d+/.exec(t)?.[0] ?? "None yet" : t);
  const cols: Column<SplitRow>[] = [
    { key: "name", label: head, cell: (r) => splitName(r.name ?? r.key, by === "repo" ? owner : null) },
    { key: "delivered", label: "Delivered", num: true, cell: (r) => link(r.delivered) },
    { key: "kept", label: "Kept: reviewed or checked, and stood", num: true, cell: (r) => link(r.kept, short(r.kept.text)) },
    { key: "per", label: "Per delivered piece", num: true, cell: (r) => r.per_delivered },
    { key: "time", label: "Time to delivered", num: true, cell: (r) => r.time },
    { key: "waiting", label: "Waiting now", num: true, cell: (r) => link(r.waiting) },
    { key: "not", label: "Not delivered", num: true, cell: (r) => link(r.not_delivered) },
    { key: "spent", label: "Spent", num: true, cell: (r) => link(r.spent) },
  ];
  const rows = got ? (all ? got.rows : got.rows.slice(0, TOP)) : [];
  const owner = oneOwner((got?.rows ?? []).map((r) => r.name ?? r.key));
  return (
    <section className="lk-sect" data-testid="montrics-split">
      <h2>Where does it go well, and where not?</h2>
      <Tabs label="Split by" tabs={tabs} current={by} inPage />
      {by === "model" ? <p className="lk-f2 lk-sm">Models did different work, so this is not a ranking of models.</p> : null}
      {/* eight columns do not fit a narrow page: figures scrolls them inside the table's own box, the name pinned, so none is dropped and the page never scrolls sideways */}
      <DataTable label="Split of the numbers" figures flush wrap columns={cols} rows={rows} rowId={(r) => r.key} loading={!got && !err} error={err ?? undefined}
        empty={<Empty title="Nothing to split in this period." />} />
      {got && got.rows.length > TOP ? <p><Button small onClick={() => setAll(!all)}>{all ? `Show the top ${TOP}` : `Show all ${got.rows.length}`}</Button></p> : null}
      {got?.note ? <p className="lk-f3 lk-sm">{got.note}</p> : null}
    </section>
  );
}

const SPEEDS: { value: Speed; label: string }[] = [{ value: "time_to_delivered", label: "Time to delivered" }, { value: "opened_to_live", label: "Opened to live" }];
const UNITS = [{ value: "hours", label: "Hours" }, { value: "days", label: "Days" }];

/** The one target: its verdict as the Hub wrote it, and for a person who may, setting and removing it. */
function Target({ target, changed }: { target: TargetView; changed: () => void }) {
  const [open, setOpen] = useState(false);
  const [speed, setSpeed] = useState<Speed>(target.speed);
  const [n, setN] = useState("");
  const [unit, setUnit] = useState("hours");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const goal = Number(n) * (unit === "days" ? DAY : DAY / 24);
  const act = (p: Promise<unknown>): void => {
    setBusy(true); setErr(null);
    p.then(() => { setOpen(false); changed(); }, (e: Error) => setErr(e.message)).finally(() => setBusy(false));
  };
  return (
    <section className="lk-sect" data-testid="montrics-target">
      <h2>Are we getting faster?</h2>
      <p>{target.say}</p>
      {target.set ? <p className="lk-f2 lk-sm">Target: {SPEEDS.find((x) => x.value === target.speed)?.label}, {target.goal_text}.</p> : null}
      {target.can.set ? <>
        <Fold label={target.set ? "Change the target" : "Set a target"} open={open} onToggle={() => setOpen(!open)} />
        {open ? (
          <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); if (goal > 0) act(setTarget(speed, Math.round(goal))); }}>
            <Segmented label="Figure" value={speed} options={SPEEDS} onChange={(v) => setSpeed(v as Speed)} />
            <TextField label="At most" type="number" inputMode="decimal" min="0" step="any" width="s" value={n} onChange={(e) => setN(e.target.value)} />
            <Segmented label="Unit" value={unit} options={UNITS} onChange={setUnit} />
            <p><Button type="submit" kind="main" busy={busy} disabled={!(goal > 0)}>Set target</Button></p>
          </form>
        ) : null}
        {target.set ? <p><Button busy={busy} onClick={() => act(removeTarget())}>Remove the target</Button></p> : null}
      </> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </section>
  );
}

const measured = <T,>(v: T | null | undefined, text: (v: T) => string): string => (v === null || v === undefined ? "not measured" : text(v));
const dollars = (usd: number | null | undefined): string => measured(usd, (n) => `$${n.toFixed(2)}`);
const PART_COLUMNS: Column<BuildPart>[] = [
  { key: "name", label: "Part of building", cell: (p) => p.name },
  { key: "usd", label: "Dollars", num: true, cell: (p) => measured(p.usd, (n) => n.toFixed(2)) },
  { key: "minutes", label: "Minutes", num: true, cell: (p) => measured(p.minutes, String) },
  { key: "sessions", label: "Sessions", num: true, cell: (p) => p.sessions },
  { key: "share", label: "Share", num: true, cell: (p) => measured(p.share_pct, (n) => `${n}%`) },
];
/** On a phone a part is a row with its figures under its name, in the order of the columns. */
const partRow = (p: BuildPart): Summary => ({
  title: p.name,
  facts: [
    p.usd === null || p.usd === undefined ? "dollars not measured" : dollars(p.usd),
    p.minutes === null || p.minutes === undefined ? "minutes not measured" : `${p.minutes} ${plural(p.minutes, "minute", "minutes")}`,
    `${p.sessions} ${plural(p.sessions, "session", "sessions")}`,
    p.share_pct === null || p.share_pct === undefined ? "share not measured" : `${p.share_pct}% share`,
  ].join(" · "),
});

/** Where the time and the dollars of a delivered piece go: one bar per part of the road, as the Hub counted it. */
function Stages({ q, readAt }: { q: Record<string, string>; readAt: string }) {
  const [got, setGot] = useState<StagesAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const key = JSON.stringify(q);
  useEffect(() => { setGot(null); }, [key]);
  useEffect(() => {
    let live = true;
    getStages(q).then((x) => { if (live) { setGot(x); setErr(null); } }, (e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [key, readAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const parts = got?.rows.find((r) => r.parts?.length)?.parts;
  return (
    <section className="lk-sect" data-testid="montrics-stages">
      <h2>Where does the time go?</h2>
      {err && !got ? <p className="lk-f2 lk-sm">This could not be read: {err}</p> : !got ? <Loading what="Reading where the time goes" rows={3} /> : <>
        <p>{got.say}</p>
        <div className="lk-hbars">
          {got.rows.map((r) => (
            <div key={r.key}>
              <p className="lk-sm"><span className="lk-name">{r.name}</span> <span className="lk-f2">{r.n === 0 ? "not measured" : r.text}{r.usd == null ? null : `, ${dollars(r.usd)}`}{r.n === 0 || r.share_pct === null ? null : `, ${r.share_pct < 1 ? "under 1" : r.share_pct} percent of the time`}</span>{r.longest ? <b> (longest)</b> : null}</p>
              <span className="lk-track" aria-hidden="true"><span className="lk-fill" style={vars({ "--w": r.n === 0 ? 0 : r.share_pct ?? 0 })} /></span>
              {r.note ? <p className="lk-f3 lk-sm">{r.note}</p> : null}
              {r.longest && r.do ? <p className="lk-sm">{r.do.href ? <a className="lk-tap" href={r.do.href}>{r.do.say}</a> : r.do.say}</p> : null}
            </div>
          ))}
        </div>
        <p>{got.money_say}</p>
        {got.rounds_say ? <p>{got.rounds_say}</p> : null}
        {got.looks ? <p>{looksSay(got.looks)}</p> : null}
        {parts?.map((p) => (p.note ? <p key={p.key}>{p.note}</p> : null))}
        {parts?.length ? <>
          <Fold label="Parts of building" open={open} onToggle={() => setOpen(!open)} count={parts.length} />
          {open ? <>
            <DataTable label="Parts of building" columns={PART_COLUMNS} rows={parts} rowId={(p) => p.key} flush wrap summary={partRow} />
            <ul className="lk-sm lk-f2">
              {parts.map((p) => {
                const say = tokensSay(p);
                return say ? <li key={p.key}>{say}</li> : null;
              })}
            </ul>
          </> : null}
        </> : null}
      </>}
    </section>
  );
}

const versionName = (v: string | null): string => (v ? `Loki ${v}` : "Loki version not recorded");
const runHref = (r: { source: string; run: string }): string => `#run/${encodeURIComponent(r.source)}/${encodeURIComponent(r.run)}`;
const RunLink = ({ r, text }: { r: RunRef; text?: string }): React.ReactElement => <a className="lk-tap" href={runHref(r)}>{text ?? r.title}</a>;
/** A count that opens the runs it counted. */
function Counted({ text, runs }: { text: string; runs: RunRef[] }) {
  const [open, setOpen] = useState(false);
  if (!runs.length) return <div>{text}</div>;
  return <div><button type="button" className="lk-link lk-tap" aria-expanded={open} onClick={() => setOpen(!open)}>{text}</button>{open ? <ul>{runs.map((r) => <li key={`${r.source}/${r.run}`}><RunLink r={r} /></li>)}</ul> : null}</div>;
}
const kindSay = (k: HeldKind["kind"]): string => CAP(k.replace(/[_-]+/g, " "));
/** What the outside said of Loki's holds and of its Verified, by Loki version; then two versions over the same work. */
export function Outside({ page, onFilter }: { page: MontricsPage; onFilter: (k: string, v: string) => void }) {
  const o = page.outside, c = page.compare;
  if (!o || !c) return null;
  const d = o.definitions;
  const pick = (key: "va" | "vb", label: string, value: string | null) => <div className="lk-line"><span>{label}</span><Segmented label={`${label} version`} value={value ?? ""} options={c.versions.slice(0, 4).map((v) => ({ value: v, label: v }))} onChange={(v) => onFilter(key, v)} /></div>;
  const said = (label: string): string => CAP(label.replace(/_/g, " ").toLowerCase());
  return (
    <div data-testid="montrics-outside">
      <h3>Was Loki right to hold it?</h3>
      {o.holds.length === 0 ? <p className="lk-f2 lk-sm">No held change merged in this period has a known outcome yet.</p> : o.holds.map((h) => (
        <div key={`${h.version}/${h.kind}`} className="lk-sm">
          <p><span className="lk-name">{kindSay(h.kind)}</span> <span className="lk-f2">{versionName(h.version)}</span></p>
          <Counted text={`${h.against} of ${h.judged} spoken against`} runs={h.against_runs} />
          <Counted text={`${h.agreed} of ${h.judged} agreed with`} runs={h.agreed_runs} />
        </div>))}
      {o.verified_taken_back.map((v) => <div key={v.version ?? ""} className="lk-sm"><Counted text={`${versionName(v.version)}: ${v.n} of ${v.of} Verified changes taken back or repaired`} runs={v.runs} /></div>)}
      <p className="lk-f3 lk-sm">{d.wrong_holds.name}: {d.wrong_holds.rule} {d.right_holds.name}: {d.right_holds.rule}</p>
      {c.versions.length > 1 ? <>
        <h3>Compare two versions</h3>
        {pick("va", "Earlier", c.a)}{pick("vb", "Later", c.b)}
        <p className="lk-sm">{c.flipped.length} of {c.both} pieces of work finished by both Loki {c.a} and Loki {c.b} read differently.</p>
        <ul className="lk-sm">{c.flipped.map((f) => <li key={f.a.run + f.b.run}>{f.title}: <RunLink r={f.a} text={`${c.a} ${said(f.a.label)}`} />, <RunLink r={f.b} text={`${c.b} ${said(f.b.label)}`} /></li>)}</ul>
        <p className="lk-f3 lk-sm">{d.flipped.rule}</p>
      </> : null}
    </div>
  );
}

/** The page. Everything it shows is the Hub's answer; loading, empty, error and not allowed are drawn with the shared parts. */
/** The page says one number of what waits on people: the Needs you count its tile and the badge show. Under a filter the sentence's own number is of that choice, and says so. */
export function oneWait(say: string, need: number | undefined, filtered: boolean): string {
  if (need === undefined) return say;
  return say.replace(/(?:\d+ waits? on people|Nothing waits on people)/, (all) => filtered ? `${all} in this choice` : need === 0 ? "Nothing waits on people" : `${need} ${need === 1 ? "waits" : "wait"} on people`);
}
interface AcceptedCost {
  accepted: number;
  tries: number;
  known_usd: number;
  missing: number;
  per_accepted_usd: number | null;
  stages: { stage: string; known_usd: number; missing: number }[];
}

function AcceptedSpend({ cost }: { cost: AcceptedCost }) {
  const usd = (n: number) => '$' + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  if (!cost.accepted) return <p>No accepted changes in this period.</p>;
  return <details className="lk-sm">
    <summary>{cost.accepted} accepted {cost.accepted === 1 ? "change" : "changes"} across {cost.tries} {cost.tries === 1 ? "try" : "tries"}. {cost.per_accepted_usd === null ? "Total incomplete" : usd(cost.per_accepted_usd) + " per accepted change"}.</summary>
    <p>Known charges {usd(cost.known_usd)} across all attempts, including failures and retries. The period applies to the merge date.</p>
    {cost.missing > 0 && <p>Missing prices or uncertain charges ({cost.missing})</p>}
    <ul>{cost.stages.map((s) => <li key={s.stage}>{s.stage} {s.missing && !s.known_usd ? "Unpriced" : usd(s.known_usd)}{s.missing > 0 && ` (${s.missing} unknown)`}</li>)}</ul>
  </details>;
}

function DeliveryBaseline({ report }: { report: TeamBaseline | null }) {
  if (!report) return <p>Team comparison unavailable. Select a single team and a period with an earlier matching window.</p>;
  const time = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(".000Z", " UTC");
  const minutes = (m: DeliveryWindow["delivery_minutes"]) =>
    `${m.value === null ? "Unknown" : m.value.toFixed(1) + " min"} (${m.of} measured, ${m.missing} missing)`;
  const rate = (r: DeliveryWindow["failures"]) =>
    `${r.value === null ? "Unknown" : r.n + " of " + r.of} (${r.missing} missing)`;
  const { missing } = report;
  return <details className="lk-sect">
    <summary className="lk-tap">Team delivery baseline</summary>
    <p>Current repository assignments for {report.team} in {report.org}. Each window includes its start and excludes its end.</p>
    <p>Baseline {time(report.from)} to {time(report.split)}. Current {time(report.split)} to {time(report.until)}.</p>
    {report.partial && <p>Incomplete coverage. {missing.links} deployments lack a confirmed run link, {missing.risk} lack a risk tier and {missing.history} histories are unavailable. Removed records can also limit coverage.</p>}
    {!report.comparisons.length && <p>No matching recorded deployments.</p>}
    {report.comparisons.map(({ cohort, target, environment, baseline, current, delta }) => (
      <section key={JSON.stringify([cohort.repo, target, environment, cohort.risk])}>
        <h3>{cohort.repo} / {target} / {environment} / {cohort.risk} risk</h3>
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead><tr><th scope="col">Measure</th><th scope="col">Baseline</th><th scope="col">Current</th><th scope="col">Change</th></tr></thead>
            <tbody>
              <tr><th scope="row">Deployments</th><td>{baseline.deployments}</td><td>{current.deployments}</td><td /></tr>
              {(["delivery_minutes", "failures", "recovery_minutes", "rework"] as const).map(key => {
                const duration = key === "delivery_minutes" || key === "recovery_minutes";
                const describe = (w: DeliveryWindow) => key === "delivery_minutes" || key === "recovery_minutes" ? minutes(w[key]) : rate(w[key]);
                const value = delta?.[key];
                const label = { delivery_minutes: "Median run to deployment", failures: "Failures", recovery_minutes: "Median verified recovery", rework: "Later repairs" }[key];
                return <tr key={key}><th scope="row">{label}</th><td>{describe(baseline)}</td><td>{describe(current)}</td>
                  <td>{value == null ? "Unknown" : duration ? value.toFixed(1) + " min" : (value * 100).toFixed(1) + " pp"}</td></tr>;
              })}
            </tbody>
          </table>
        </div>
      </section>
    ))}
    <p>Recovery counts confirmed payment incident restorations among failures. Later repairs require a recorded pull request outcome. Missing records or unmatched windows leave the change unknown.</p>
  </details>;
}

export function MontricsView({ page, cost, needs, asked, q, here, onOpen, onFilter, said, share, csv, target, targetChanged }: {
  page: MontricsPage; cost?: AcceptedCost | null; needs: NeedsAnswer | null | undefined; asked: Asked; q: Record<string, string>; here: Record<string, string>; onOpen: (rows: string) => void; onFilter: (k: string, v: string) => void;
  said: { t: string; bad: boolean } | null; share: () => void; csv: () => void; target?: TargetView | "reading" | "failed" | null; targetChanged?: () => void;
}) {
  // the target and its baseline are of the whole organisation: a filtered figure, and one of several organisations, is not compared with them
  const known = typeof target === "object" ? target : null;
  const baseline = (id: Speed): string | undefined => (known?.set && known.speed === id && known.base.ms !== null && page.filters.orgs.length < 2 && !q["org"] && !q["team"] && !q["repo"] && !q["goal"] ? `Against ${known.base.text} before the target` : undefined);
  const six = (id: MeasureId): Figure | undefined => page.six.find((f) => f.id === id);
  const [delivered, kept, , notDelivered, time, spent] = (["delivered", "kept", "waiting", "not_delivered", "time_to_delivered", "spent"] as const).map(six);
  const waiting = six("waiting");
  const nothing = !!delivered && !!notDelivered && !!waiting && delivered.n === 0 && notDelivered.n === 0 && waiting.n === 0 && page.activity.sessions.n === 0 && (needs?.count ?? 0) === 0;
  const rule = page.rule;
  const a = page.activity, d = page.deploys;
  const rowsHref = (rows: string): string => withQuery("#montrics", { ...here, open: rows });
  const weekItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(5, 10), note: w.so_far ? "so far" : undefined, partial: w.so_far,
    segments: [
      { value: w.delivered, text: String(w.delivered), rows: rowsAt("delivered", q, w.from, w.to) },
      { value: w.not_delivered, text: String(w.not_delivered), rows: rowsAt("not_delivered", q, w.from, w.to) },
    ],
    beside: { value: w.kept, text: String(w.kept), rows: rowsAt("kept", q, w.from, w.to) },
  }));
  const costItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(5, 10), note: w.so_far ? "so far" : undefined, partial: w.so_far,
    segments: [{ value: w.spent_usd ?? 0, text: w.spent_usd === null ? "Not measured" : `$${w.spent_usd.toFixed(2)}`, rows: rowsAt("spent", q, w.from, w.to) }],
  }));
  const options = (values: string[], names: Record<string, string> = {}, now = ""): { value: string; label: string }[] => [...(now && !values.includes(now) ? [now] : []), ...values].map((v) => ({ value: v, label: names[v] ?? v }));
  const one = (key: "org" | "team" | "repo", label: string, values: string[], names?: Record<string, string>) => ({ key, label, options: options(values, names, asked[key]), value: asked[key] ? [asked[key]] : [], onChange: (v: string[]) => onFilter(key, v[0] ?? "") });
  const filters = [
    { key: "period", label: "Period", options: [{ value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }, { value: "90", label: "Last 90 days" }, { value: "dates", label: "Two dates" }], value: asked.period === "30" ? [] : [asked.period], onChange: (v: string[]) => onFilter("period", v[0] ?? "30") },
    one("org", "Organisation", page.filters.orgs, page.names?.orgs), one("team", "Team", page.filters.teams, page.names?.teams), one("repo", "Repository", page.filters.repos),
  ];
  const groups = needs?.groups, needCount = needs?.count;
  const needBars = groups ? NEED_GROUPS.filter((g) => groups[g] > 0).map((g) => ({ key: g, label: GROUP_WORDS[g], n: groups[g], text: String(groups[g]), rows: href.home() })) : [];
  const few = (f: Figure | undefined): boolean => !!f && f.value !== null && f.n < 5;
  const go = (rows: string): void => { if (rows.startsWith("#")) location.hash = rows; else onOpen(rows); };
  const readLine = `Read ${ago(page.read_at.runs) || "just now"}${page.read_at.prs ? "" : ", pull requests not read yet"}. A week starts on Monday, UTC.`;
  return (
    <section className="lk-split" data-testid="montrics">
      <div className="lk-head" data-testid="page-head">
        <div className="lk-grow"><h1>Montrics</h1><p className="lk-f2 lk-sm">Montrics is Loki's page of measures: what was delivered, what it cost and what waits on a person.</p><p className="lk-facts">{readLine}</p></div>
        <div className="lk-acts"><Button icon="copy" onClick={share}>Share link</Button><Button icon="get" onClick={csv}>CSV</Button><MenuButton ariaLabel="More" icon="more" items={[{ label: "Print", onSelect: () => window.print() }]} /></div>
      </div>
      <div>
        {said ? <p className="lk-sm" role={said.bad ? "alert" : "status"}>{said.t}</p> : null}
        <p className="lk-sr">{printLine(page)}</p>
        <FilterBar filters={filters} />
        {asked.goal ? <Note tone="ok">Only the work of {asked.goal.startsWith("wc-") ? <a href={`#wide/${encodeURIComponent(asked.goal)}`}>one change in every repository</a> : "one long goal"} ({asked.goal}). <Button onClick={() => onFilter("goal", "")}>Show all work</Button></Note> : null}
        {asked.period === "dates" ? (
          <div className="lk-bar lk-even">
            <TextField label="From" type="date" value={asked.from || page.period.from.slice(0, 10)} onChange={(e) => onFilter("from", e.target.value)} />
            <TextField label="To" type="date" value={asked.to || day(Date.parse(page.period.to) - 1)} onChange={(e) => onFilter("to", e.target.value)} />
          </div>
        ) : null}
        {page.late.map((l) => <Note key={l.what}>{CAP(l.what)}: last read {ago(l.last) || l.last}.</Note>)}
        <p className="lk-say" aria-live="polite">{oneWait(page.say, needs?.count, !!(q["org"] || q["team"] || q["repo"]))}</p>
        {rule && rule.lowered > 0 ? <p className="lk-f2 lk-sm" data-testid="rule-since">{ruleSay(rule)}</p> : null}
        {page.removed ? <p className="lk-f2 lk-sm">{page.removed}</p> : null}
        {nothing ? <Empty title={`Nothing was delivered in the last ${page.days} days.`} action={<Button href="#work">See all work</Button>}>Hand in a piece of work from Work and it shows here.</Empty> : <>
          <Tiles>
            {delivered ? <Tile label="Delivered" value={delivered.text} href={rowsHref(delivered.rows)} change={delivered.change ?? undefined} /> : null}
            {kept ? <Tile label={kept.name} state="said" value={kept.text} href={rowsHref(kept.rows)} change={kept.change ?? undefined} sample={[kept.note, `Cost per such change: ${page.cost_per_kept}`].filter(Boolean).join(" · ")} /> : null}
            {needs === undefined ? <Tile label="Needs you" state="loading" /> : needs === null || needCount === undefined ? <Tile label="Needs you" state="error" /> : <Tile label={q["org"] || q["team"] || q["repo"] ? "Needs you, whole Hub" : "Needs you"} value={needCount} href={href.home()} sample={groups && groups.harm > 0 ? `${groups.harm} could cause harm` : undefined} />}
            {time ? <Tile label="Time to delivered" value={time.text} state={few(time) ? "few" : time.value === null ? "missing" : "value"} href={rowsHref(time.rows)} change={baseline("time_to_delivered") ?? time.change ?? undefined} sample={ofPieces(time.n)} /> : null}
            {spent && delivered ? <Tile label="Cost per delivered piece" value={page.cost_per_delivered} state={few(delivered) ? "few" : spent.value === null ? "missing" : "value"} href={rowsHref(spent.rows)} sample={spent.note || ofPieces(delivered.n)} /> : null}
          </Tiles>
          <section className="lk-sect">
            <h2>Are we delivering, week by week?</h2>
            <p className="lk-f2 lk-sm">The last 13 weeks, whatever period is chosen above. A piece of work counts in the week it was merged or given up.</p>
            <Columns aria="Delivered and not delivered by week." series={[{ name: "Delivered" }, { name: "Not delivered" }]} besideName="Kept: reviewed or checked, and stood" items={weekItems} onOpen={onOpen} />
          </section>
          <Stages q={q} readAt={page.read_at.runs} />
          {target === "reading" ? <Loading what="Reading the target" rows={1} /> : target === "failed" ? <p className="lk-f2 lk-sm">The target could not be read.</p> : known ? <Target target={known} changed={targetChanged ?? (() => undefined)} /> : null}
          <Split q={q} by={asked.by} here={here} people={page.people_names} orgs={page.filters.orgs.length > 0} open={onOpen} />
        </>}
        <DriftLine check={page.check} />
      </div>
      {nothing ? null : (
        <aside className="lk-rail" aria-label="More answers">
          {page.scope.team && page.delivery_baseline !== undefined && <DeliveryBaseline report={page.delivery_baseline} />}
          <section className="lk-sect">
            <h2>What needs a person?</h2>
            {needs === undefined ? <Loading what="Reading what waits" rows={2} /> : needBars.length ? <Bars aria="Waiting on you" onOpen={go} items={needBars} /> : <p className="lk-f2 lk-sm">{needs ? "Nothing is waiting on a person." : "This could not be read."}</p>}
          </section>
          <section className="lk-sect">
            <h2>Why was work not delivered?</h2>
            <p className="lk-f2 lk-sm">{page.causes.length ? `${notDelivered?.n ?? 0} in the period, by cause.` : "Nothing failed in the period."}</p>
            {page.causes.length ? <Bars aria="Causes" onOpen={onOpen} items={page.causes.slice(0, 5).map((c) => ({ key: c.cause, label: c.cause, note: c.whose === "not known" ? undefined : `to fix: ${c.whose}`, n: c.n, text: String(c.n), rows: c.rows }))} /> : null}
          </section>
          <section className="lk-sect">
            <h2>Is cost under control?</h2>
            {cost && <AcceptedSpend cost={cost} />}
            <p className="lk-f2 lk-sm">Spent by week, failed work included. Only what the models cost.</p>
            <Columns aria="Spend by week." series={[{ name: "Spent" }]} items={costItems} onOpen={onOpen} size="panel" />
          </section>
          <details className="lk-sect">
            <summary className="lk-tap">Releases, versions, time and activity</summary>
            {page.versions?.length ? <div data-testid="montrics-versions">{page.versions.map((v) => <p key={v.version ?? ""} className="lk-f2 lk-sm">{v.version ? `Loki ${v.version}` : "Loki version not recorded"}: {v.label_rate === null ? "no label rate (n 0)" : `${v.verified} of ${v.label_n} VERIFIED (${Math.round(v.label_rate * 100)}%)${v.unchecked ? `, ${v.unchecked} more with a signature not checked here` : ""}`}, {v.median_s === null ? "seconds not measured (n 0)" : `median ${Math.round(v.median_s)} s (n ${v.seconds_n})`}.</p>)}</div> : null}
            <Outside page={page} onFilter={onFilter} />
            <p className="lk-f2 lk-sm">{d.made.n ? <>{d.made.text} in the period, {d.taken_back.text} taken back{d.held.n ? `, ${d.held.text} held` : ""}.</> : "Nothing was put live in the period."}</p>
            {page.delivery ? <div data-testid="delivery-figures">{[page.delivery.person_acts, page.delivery.opened_to_live].map((f) => <p key={f.id} className="lk-f2 lk-sm">{f.name}: <button type="button" className="lk-link lk-tap" aria-label={`${f.name}: ${f.value === null ? "not measured" : f.text}. Show the rows`} onClick={() => onOpen(f.rows)}>{f.value === null ? "not measured" : f.text}</button>{f.id === "opened_to_live" && baseline("opened_to_live") ? ` ${baseline("opened_to_live")}.` : null}</p>)}</div> : null}
            <p className="lk-f2 lk-sm">{page.time_buckets.some((b) => b.n > 0) ? `${page.time_buckets.map((b) => `${b.label}: ${b.n}`).join("; ")}.` : "Nothing was delivered in the period."}</p>
            <p className="lk-f2 lk-sm">{a.sessions.text} started on {a.pieces} {a.pieces === 1 ? "piece" : "pieces"} of work in {a.repositories} {a.repositories === 1 ? "repository" : "repositories"}, asked for by {a.people} {a.people === 1 ? "person" : "people"}. {a.running.n ? `${a.running.text} running now.` : "Nothing is running."}</p>
          </details>
        </aside>
      )}
    </section>
  );
}

export function Montrics({ who }: { who: WhoAmI | null }) {
  const route = useRoute();
  const asked = askedOf(route.query), q = questionOf(asked), key = JSON.stringify(q);
  useFrame({ title: "Montrics" }); // the page draws its own heading
  const [page, setPage] = useState<MontricsPage | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [cost, setCost] = useState<{ key: string; value: AcceptedCost } | null>(null);
  const [needs, setNeeds] = useState<NeedsAnswer | null | undefined>(undefined);
  const [target, setTargetView] = useState<TargetView | "reading" | "failed" | null>("reading");
  // a person held to some repositories, and an older Hub, have no target to read
  const readTarget = (): Promise<void> => getTarget().then(setTargetView, (e: unknown) => setTargetView(e instanceof HttpError && (e.status === 403 || e.status === 404) ? null : "failed"));
  // one read for the page and the badge's count; an answer to an older question is dropped
  const seq = useRef(0), mounted = useRef(false), touch = useTouch();
  const read = async (): Promise<void> => {
    const n = ++seq.current;
    await Promise.all([
      getMontrics(q).then((p) => { if (n === seq.current) { setPage(p); setErr(null); } }, (e: unknown) => { if (n === seq.current) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); throw e; }),
      get<AcceptedCost>(`/v1/montrics/accepted-cost?${new URLSearchParams(q)}`).then(
        (x) => { if (n === seq.current) setCost({ key, value: x }); },
        () => { if (n === seq.current) setCost(null); },
      ),
      readTarget(),
      getNeeds().then((x) => { if (n === seq.current) setNeeds(x); }, () => { if (n === seq.current) setNeeds(null); }),
    ]);
  };
  const reread = (): void => { read().catch(() => undefined); };
  useLive(read, 60_000);
  // useLive reads on arrival; this one reads when the filters change
  useEffect(() => { if (mounted.current) reread(); mounted.current = true; }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const here = route.query ?? {};
  const set = useCallback((patch: Record<string, string | null>): void => setQuery({ ...here, ...patch }), [JSON.stringify(here)]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFilter = (k: string, v: string): void => {
    if (k === "period" && v === "dates") { const p = periodOf(asked); set({ period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1), open: null }); return; }
    set({ [k]: v === "30" && k === "period" ? null : v || null, ...(k === "period" && v !== "dates" ? { from: null, to: null } : {}), open: null, ...(k === "org" ? { team: null, repo: null } : k === "team" ? { repo: null } : {}) });
  };
  const share = (): void => {
    // fixed dates, so the same link shows the same numbers tomorrow
    const p = periodOf(asked), link = `${location.origin}${location.pathname}${withQuery("#montrics", { period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1), org: asked.org, team: asked.team, repo: asked.repo, goal: asked.goal, by: asked.by === "repo" ? "" : asked.by })}`;
    // a phone offers its own share sheet; a sheet the person closes is no failure
    if (touch && typeof navigator.share === "function") { navigator.share({ title: "Montrics", url: link }).catch(() => undefined); return; }
    void copyText(link).then((ok) => setSaid({ t: ok ? "Link copied. It holds the dates in full." : link, bad: false }));
  };
  const csv = (): void => { downloadMontricsCsv(`/v1/montrics.csv?${new URLSearchParams(Object.entries(q).filter(([, v]) => v))}`).catch((e: Error) => setSaid({ t: e.message, bad: true })); };
  void who;
  if (err && !page) {
    return err.status === 401 || err.status === 403
      ? <section className="lk-pad"><NotAllowed>You are not allowed to read these numbers. Ask an admin of this Hub for read access to runs.</NotAllowed></section>
      : <section className="lk-pad"><ErrorNote what={err.message} action={<Button onClick={reread}>Try again</Button>} /></section>;
  }
  if (!page) return <section className="lk-pad"><Loading what="Reading the numbers" rows={4} shape="tiles" /></section>;
  const open = asked.open ? withScope(asked.open, q) : "";
  return (
    <>
      <div className="lk-scroll" tabIndex={0} aria-label="Montrics"><MontricsView page={page} cost={cost?.key === key ? cost.value : null} needs={needs} asked={asked} q={q} here={here} onOpen={(rows) => set({ open: rows })} onFilter={onFilter} said={said} share={share} csv={csv} target={target} targetChanged={() => void readTarget()} /></div>
      {open ? <MontricsRows address={open} onClose={() => set({ open: null })} /> : null}
    </>
  );
}
