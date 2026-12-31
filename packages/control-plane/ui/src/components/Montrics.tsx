// Montrics: the one page of numbers. Are we delivering, why was work not delivered, what waits on us, is cost under control.
// The Hub counts (GET /v1/montrics, routes/montrics.ts). The page prints the recorded figures and formats the team's delivery rates as percentage points.
// A figure with rows opens the corresponding list beside the page (MontricsRows.tsx).
// The four filters live in the address (#montrics?period=30&org=&team=&repo=&by=&open=), so a view can be linked; period=week&week= steps week by week. Copy summary writes the dates out in full.
// Time is UTC and the page says so. Charts are in Chart.tsx. The Needs you count is the answer of GET /v1/needs, the same the badge and the Needs you page read.
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { downloadMontricsCsv, get, getRunners, sendJson, getInstallationDeployments, getMontrics, getMontricsSplit, getNeeds, HttpError, type DeliveryWindow, type TeamBaseline, type Figure, type HeldKind, type InstallationDeployments, type Runner, type MeasureId, type MontricsPage, type NeedsAnswer, type Period, type RunRef, type SplitRow, type WhoAmI } from "../api";
import { looksSay, tokensSay } from "../../../../../loki-ts/src/measures/stages";
import { lastDays } from "../../../../../loki-ts/src/measures/types";
import { ago } from "../lib/model";
import { actionFailure, outcomeUnknown } from "../lib/data";
import { getPools, type PoolsAnswer } from "../lib/teams";
import { decisionsCsvPath, figureSay, getStages, getTarget, improvedSay, removeTarget, ruleSay, scopeSay, setTarget, type CompareRead, type OutsideRead, type BuildPart, type Speed, type StagesAnswer, type TargetView } from "../lib/montrics";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { copyText, useLive, useTouch } from "../lib/touch";
import { Bars, Columns } from "./Chart";
import { useFrame } from "./Shell";
import { Button, Fold, MenuButton, Segmented, Tabs, TextField, vars } from "./Controls";
import { DriftLine } from "./DriftLine";
import { MontricsRows } from "./MontricsRows";
import { DataTable, FilterBar, type Column, type Summary } from "./Table";
import { Empty, ErrorNote, FactList, Loading, NotAllowed, Note, Time } from "./Status";

const DAY = 86_400_000, WEEK = 7 * DAY;
/** The Monday, 00:00 UTC, of the week a moment is in. */
const mondayOf = (t: number): number => { const d = Math.floor(t / DAY) * DAY; return d - ((new Date(d).getUTCDay() + 6) % 7) * DAY; };
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

export interface Asked { /** the Monday of the chosen week; absent is this week */ week?: string; /** the two Loki versions compared */ va?: string; vb?: string; period: string; from: string; to: string; org: string; team: string; repo: string; /** a long goal or a wide change: only its own work */ goal: string; by: string; open: string }
/** The filters out of the address; anything the page does not know is dropped. */
export function askedOf(q: Readonly<Record<string, string>> | undefined): Asked {
  const g = (k: string): string => q?.[k] ?? "";
  const period = ["week", "7", "30", "90", "dates"].includes(g("period")) ? g("period") : "30";
  const by = ["repo", "org", "team", "model", "person"].includes(g("by")) ? g("by") : "repo";
  const open = g("open").startsWith("/v1/montrics/rows?") ? g("open") : "";
  const version = (k: "va" | "vb"): Partial<Asked> => (/^[0-9A-Za-z.+-]{1,40}$/.test(g(k)) ? { [k]: g(k) } : {});
  return { period, from: g("from"), to: g("to"), org: g("org"), team: g("team"), repo: g("repo"), goal: /^[A-Za-z0-9._-]{1,128}$/.test(g("goal")) ? g("goal") : "", by, open, ...(period === "week" && Number.isFinite(mondayAt(g("week"))) ? { week: g("week") } : {}), ...version("va"), ...version("vb") };
}
const mondayAt = (date: string): number => (mondayOf(dateMs(date)) === dateMs(date) ? dateMs(date) : NaN);
/** The period as the Hub is asked for it: UTC, from inclusive and to exclusive. 7, 30 and 90 days end at the end of today, so the question does not change all day. */
const dateMs = (date: string): number => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
};
const validDates = (a: Pick<Asked, "from" | "to">): boolean => dateMs(a.from) <= dateMs(a.to);
export function periodOf(a: Pick<Asked, "period" | "from" | "to" | "week">, now = Date.now()): { from: string; to: string } {
  if (a.period === "week") {
    const at = mondayAt(a.week ?? ""), start = at <= mondayOf(now) ? at : mondayOf(now); // a bad or a later week is this week
    return { from: new Date(start).toISOString(), to: new Date(start + WEEK).toISOString() };
  }
  if (a.period === "dates" && validDates(a)) return { from: new Date(dateMs(a.from)).toISOString(), to: new Date(dateMs(a.to) + DAY).toISOString() };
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
export function printLine(p: Pick<MontricsPage, "period" | "scope" | "read_at" | "names">, soFar = false): string {
  const scope = [p.scope.org ? p.names?.orgs[p.scope.org] ?? p.scope.org : "", p.scope.team ? `team ${p.names?.teams[p.scope.team] ?? p.scope.team}` : "", p.scope.repo, p.scope.goal ? "one goal or wide change" : ""].filter(Boolean).join(", ");
  return `Metrics for ${p.period.from.slice(0, 10)} to ${day(Date.parse(p.period.to) - 1)}${soFar ? ", so far" : ""}${scope ? `, ${scope}` : ""}. Read ${(p.read_at.now ?? p.read_at.runs).slice(0, 16).replace("T", " ")} UTC.`;
}

/** A printed copy carries what is folded away: every closed block opens, and what comes back closes those again. */
export function openForPrint(root: ParentNode): () => void {
  const shut = [...root.querySelectorAll<HTMLDetailsElement>("details:not([open])")];
  for (const d of shut) d.open = true;
  return () => { for (const d of shut) d.open = false; };
}
function useOnPrint(open: () => () => void): void {
  useEffect(() => {
    let shut: (() => void) | null = null;
    const before = (): void => { shut ??= open(); }, after = (): void => { shut?.(); shut = null; };
    window.addEventListener("beforeprint", before); window.addEventListener("afterprint", after);
    return () => { window.removeEventListener("beforeprint", before); window.removeEventListener("afterprint", after); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

/** A share of fewer than 10 runs is said as its counts alone, never as a percent. */
export const labelShare = (v: { verified: number; label_n: number; label_rate: number }): string => `${v.verified} of ${v.label_n} VERIFIED${v.label_n < 10 ? "" : ` (${Math.round(v.label_rate * 100)}%)`}`;
/** The Hub refused the reader: what was shown before is not theirs to see any more. An organisation that left the company answers 404 org_not_found. */
export const refused = (e: { status: number; code?: string }): boolean => e.status === 401 || e.status === 403 || (e.status === 404 && e.code === "org_not_found");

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

/** The split's rows: people are listed by name, never by how much they did. */
export const splitRows = <T extends Pick<SplitRow, "key" | "name">>(rows: readonly T[], by: string): T[] => (by === "person" ? [...rows].sort((a, b) => (a.name ?? a.key).localeCompare(b.name ?? b.key)) : [...rows]);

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
    { key: "spent", label: "Spent", num: true, cell: (r) => link(floorSpend(r.spent)) },
  ];
  const sorted = splitRows(got?.rows ?? [], by), rows = all ? sorted : sorted.slice(0, TOP);
  const owner = oneOwner((got?.rows ?? []).map((r) => r.name ?? r.key));
  return (
    <section className="lk-sect" data-testid="montrics-split">
      <h2>Where does it go well, and where not?</h2>
      <Tabs label="Split by" tabs={tabs} current={by} inPage />
      {by === "model" ? <p className="lk-f2 lk-sm">Models did different work, so this is not a ranking of models.</p> : null}
      {by === "person" ? <p className="lk-f2 lk-sm">People did different work, so this is not a ranking of people.</p> : null}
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
    p.then(() => { setOpen(false); changed(); }, (e: unknown) => { setErr(actionFailure(e)); if (outcomeUnknown(e)) changed(); }).finally(() => setBusy(false));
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
  const [printing, setPrinting] = useState(false);
  useOnPrint(() => { flushSync(() => setPrinting(true)); return () => setPrinting(false); });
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
        {err ? <p className="lk-f2 lk-sm" role="status">Could not refresh: {err}. These figures are from the last read that worked.</p> : null}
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
          <Fold label="Parts of building" open={open || printing} onToggle={() => setOpen(!open)} count={parts.length} />
          {open || printing ? <>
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
  const o = page.outside as OutsideRead | undefined, c = page.compare as CompareRead | undefined;
  const [failed, setFailed] = useState("");
  if (!o || !c) return null;
  const d = o.definitions, x = o.decisions, scope = x?.scope, improved = improvedSay(c);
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
      {x ? <div className="lk-sm">
        <p>{d.wrong_approvals?.name ?? "Wrong approvals"}: {figureSay(x.wrong_approvals)}</p>
        <p>{d.wrong_holds_of_correct?.name ?? "Wrong holds"}: {figureSay(x.wrong_holds)}</p>
        <p className="lk-f2">Undecided: {x.undecided}</p>
        {scope ? <>
          <p className="lk-f3">{scopeSay(scope)}</p>
          <Button onClick={() => { setFailed(""); downloadMontricsCsv(decisionsCsvPath(scope), "decisions.csv").catch((e: Error) => setFailed(e.message)); }}>Export these figures</Button>
          {failed ? <p role="alert">{failed}</p> : null}
        </> : null}
      </div> : null}
      {c.versions.length > 1 ? <>
        <h3>Compare two versions</h3>
        {pick("va", "Earlier", c.a)}{pick("vb", "Later", c.b)}
        <p className="lk-sm">{c.flipped.length} of {c.both} pieces of work finished by both Loki {c.a} and Loki {c.b} read differently.</p>
        <ul className="lk-sm">{c.flipped.map((f) => <li key={f.a.run + f.b.run}>{f.title}: <RunLink r={f.a} text={`${c.a} ${said(f.a.label)}`} />, <RunLink r={f.b} text={`${c.b} ${said(f.b.label)}`} /></li>)}</ul>
        <p className="lk-f3 lk-sm">{d.flipped.rule}</p>
        {improved === null ? null : <>
          <p className="lk-sm">{improved}</p>
          {c.missing?.length ? <ul className="lk-sm">{c.missing.map((m) => <li key={m.run.run}>{m.title}: no finished run of {m.lacks === "a" ? c.a : c.b}, <RunLink r={m.run} text="the other run" /></li>)}</ul> : null}
          {c.shrunk?.length ? <ul className="lk-sm">{c.shrunk.map((f) => <li key={f.a.run + f.b.run}>{f.title}: <RunLink r={f.b} text={`${c.b}`} /> did not run {f.lost.join(", ")}</li>)}</ul> : null}
          {c.checks_unknown?.length ? <ul className="lk-sm">{c.checks_unknown.map((f) => <li key={f.a.run + f.b.run}>{f.title}: check list not recorded</li>)}</ul> : null}
          {c.rule ? <p className="lk-f3 lk-sm">{c.rule}</p> : null}
        </>}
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
  /** the address of the tries behind it; absent on an older server */
  rows?: string;
}

function AcceptedSpend({ cost }: { cost: AcceptedCost }) {
  const usd = (n: number) => '$' + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  if (!cost.accepted) return <p>No accepted changes in this period.</p>;
  return <details className="lk-sm">
    <summary className="lk-long">{cost.accepted} accepted {cost.accepted === 1 ? "change" : "changes"} across {cost.tries} {cost.tries === 1 ? "try" : "tries"}. {cost.per_accepted_usd === null ? "Full cost unavailable" : usd(cost.per_accepted_usd) + " per accepted change"}.</summary>
    <p>{cost.missing > 0 && cost.known_usd === 0 ? "No positive charge has been confirmed." :
      `Known charges ${usd(cost.known_usd)} across all recorded attempts, including failures and retries.`} The period applies to the merge date.</p>
    {cost.missing > 0 && <p>{cost.missing} missing {cost.missing === 1 ? "price or uncertain charge" : "prices or uncertain charges"}. The full cost remains unknown.</p>}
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
        <div style={{ overflowX: "auto" }} tabIndex={0} role="group" aria-label={`${cohort.repo} / ${target} / ${environment} table, scrolls sideways`}>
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
    <p>A deployment counts as one failure when a confirmed payment incident affects it. Recovery time stays unknown until all attributed incidents have verified recovery. Later repairs require a recorded pull request outcome. Missing records or unmatched windows leave the change unknown.</p>
  </details>;
}

/** What the Hub sends beside the page's figures when the company has sent numbers of its own (routes/montrics.ts). Absent for a reader held to some repositories. */
interface CompanyNumber { org: string | null; goal: string; goal_name: string | null; metric: string; source: string; value: number; unit: string; measured_at: string; received_at: string; loki: { delivered: Figure; spent: Figure } | null }
interface CompanyNumbers { rows: CompanyNumber[]; can: { remove: boolean } }

const numberKey = (n: CompanyNumber): string => JSON.stringify([n.org, n.goal, n.metric, n.source]);

/** The company's own numbers by goal, each with where it came from and how old it is, beside what Loki counted for that goal in the period. */
function ByGoal({ company, who, onOpen, changed }: { company: CompanyNumbers; who?: WhoAmI | null; onOpen: (rows: string) => void; changed: () => void }) {
  const [asked, setAsked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const remove = (n: CompanyNumber): void => {
    setBusy(true); setErr(null);
    sendJson("DELETE", "/v1/montrics/business", { ...(n.org ? { org: n.org } : {}), goal: n.goal, metric: n.metric, source: n.source })
      .then(() => { setAsked(null); changed(); }, (e: unknown) => { setErr(actionFailure(e)); if (outcomeUnknown(e)) changed(); }).finally(() => setBusy(false));
  };
  // the Hub removes a number only for its owner or the organisation it is kept for
  const removable = (n: CompanyNumber): boolean => !who || who.kind === "owner" || n.org === who.org;
  const counted = (f: Figure | undefined): React.ReactNode => !f ? "Goal not on this Hub" : <button type="button" className="lk-link lk-tap" aria-label={`${f.name}: ${f.text}. Show the rows`} onClick={() => onOpen(f.rows)}>{f.text}</button>;
  const cols: Column<CompanyNumber>[] = [
    { key: "goal", label: "Goal", cell: (n) => <a className="lk-tap" href={n.goal.startsWith("wc-") ? `#wide/${encodeURIComponent(n.goal)}` : href.goal(n.goal)} title={n.goal}>{n.goal_name ?? n.goal}</a> },
    { key: "number", label: "Your number", cell: (n) => `${n.metric}: ${n.value.toLocaleString("en-US", { maximumFractionDigits: 6 })}${n.unit ? ` ${n.unit}` : ""}` },
    { key: "source", label: "Source", cell: (n) => n.source },
    { key: "age", label: "Measured", cell: (n) => <span title={n.measured_at}>{n.measured_at.slice(0, 10)}, {ago(n.measured_at) || "just now"}</span> },
    { key: "delivered", label: "Delivered", num: true, cell: (n) => counted(n.loki?.delivered) },
    { key: "spent", label: "Spent", num: true, cell: (n) => counted(n.loki?.spent && floorSpend(n.loki.spent)) },
    ...(company.can.remove && company.rows.some(removable) ? [{ key: "remove", label: "Remove", cell: (n: CompanyNumber) => !removable(n) ? null : asked === numberKey(n)
      ? <><Button small busy={busy} onClick={() => remove(n)}>Confirm removal</Button> <Button small onClick={() => setAsked(null)}>Keep</Button></>
      : <Button small onClick={() => setAsked(numberKey(n))}>Remove</Button> }] : []),
  ];
  return (
    <section className="lk-sect" data-testid="montrics-company">
      <h2>What did it do for the business?</h2>
      {company.rows.length ? <>
        <p className="lk-f2 lk-sm">Your numbers are shown as your systems sent them; Loki does not count or check them. Each is the newest one measured, whatever period is chosen. An audit retention setting removes numbers sent longer ago than it keeps, so send them more often than that. Delivered and Spent are Loki's own counts for that goal under the filters above. A number beside a count does not show that one caused the other.</p>
        <DataTable label="Company numbers by goal" figures flush wrap columns={cols} rows={company.rows} rowId={numberKey} />
      </> : <p className="lk-f2 lk-sm">No company numbers for this choice.</p>}
      <details className="lk-sm">
        <summary className="lk-tap">How to send your numbers</summary>
        <p className="lk-long">An organisation admin's system sends PUT /v1/montrics/business to this Hub with a JSON body:</p>
        <pre className="lk-code lk-long">{'{ "source": "billing system", "numbers": [\n  { "goal": "<goal id>", "metric": "Sign-ups per week", "value": 412, "unit": "accounts", "measured_at": "2026-01-31T00:00:00Z" }\n] }'}</pre>
        <p>The goal id is the one in the address of that goal. Sending a newer measurement under the same goal, name and source replaces what is shown. Where an audit retention period is set, a number sent longer ago than that is removed.</p>
      </details>
      {err ? <Note tone="bad">{err}</Note> : null}
    </section>
  );
}

interface CapRow { scope: string; subject: string; usd: number; spent_usd: number | null; unpriced_runs: number | null; reached: boolean | null }
interface CapsAnswer { org?: string; month: string; caps: CapRow[] }
interface HubLimits { settings: { halted: boolean; reason: string | null; max_open: number | null }; org?: { max_open: number | null } }
type Read<T> = T | "failed" | null | undefined; // undefined: still reading; null: this reader may not see it
const readOf = <T,>(p: Promise<T>): Promise<Read<T>> => p.then((x) => x, (e: unknown) => (e instanceof HttpError && (e.status === 403 || e.status === 404) ? null : "failed"));
const money = (n: number): string => `$${n.toFixed(2)}`;
const spentOf = (usd: number, unpriced: number | null | undefined): string => `${unpriced ? "at least " : ""}${money(usd)}`;

/** Within cost and within capacity. Every number is the one its own screen shows (spending limits, team budgets, runners): the same reads, so there is one definition
 *  of each, and the Hub decides who may read them. */
function Limits({ who, org, team, orgs, names, readAt }: { who: WhoAmI | null; org: string; team: string; orgs: string[]; names?: Record<string, string>; readAt: string }) {
  const [caps, setCaps] = useState<Read<CapsAnswer>>();
  const [pools, setPools] = useState<Read<PoolsAnswer>>();
  const [runners, setRunners] = useState<Read<Runner[]>>();
  const [hub, setHub] = useState<Read<HubLimits>>();
  const admin = !who || who.kind === "owner" || (who.held_to == null && !!who.scopes?.includes("org:admin"));
  const owner = !who || who.kind === "owner";
  // team budgets and workers are read for the caller's own organisation only, so another organisation's page does not borrow them
  // whoami names the caller's organisation, the owner's too: the page's filter list holds only organisations with work, so its length cannot say this
  const own = !org || (who?.org ? who.org === org : owner && orgs.length < 2);
  const several = orgs.length > 1 || Object.keys(names ?? {}).length > 1 || (!!who?.org && [...orgs, org].some((o) => !!o && o !== who.org));
  // spending limits too, except that the Hub's owner may read a named organisation's: for anyone else ?org is not honoured
  const askCaps = admin && (owner || own);
  useEffect(() => {
    let live = true;
    setCaps(undefined); setPools(undefined); setRunners(undefined); setHub(undefined);
    const keep = <T,>(set: (v: Read<T>) => void) => (v: Read<T>): void => { if (live) set(v); };
    void readOf(askCaps ? get<CapsAnswer>(`/v1/org/caps${org ? `?org=${encodeURIComponent(org)}` : ""}`) : Promise.resolve(null as unknown as CapsAnswer)).then(keep(setCaps));
    void readOf(own ? getPools() : Promise.resolve(null as unknown as PoolsAnswer)).then(keep(setPools));
    void readOf(own ? getRunners().then((x) => x.runners) : Promise.resolve(null as unknown as Runner[])).then(keep(setRunners));
    void readOf(owner ? get<HubLimits>(`/v1/queue/settings${org ? `?org=${encodeURIComponent(org)}` : ""}`) : Promise.resolve(null as unknown as HubLimits)).then(keep(setHub));
    return () => { live = false; };
  }, [who, org, own, readAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const budgets = pools && pools !== "failed" ? pools.teams.filter((t) => t.pool_usd !== null && (!team || t.team === team)) : [];
  const live = runners && runners !== "failed" ? runners.filter((r) => r.kind === "queue" && r.state === "live") : [];
  const slotted = live.filter((r) => r.capacity !== null && r.holding !== null);
  const sum = (k: "capacity" | "holding"): number => slotted.reduce((n, r) => n + (r[k] ?? 0), 0);
  if (own && caps === null && pools === null && runners === null && hub === null) return null;
  const capRows = caps && caps !== "failed" ? caps.caps : [];
  const orgName = (id: string | undefined): string => (id ? names?.[id] ?? id : "your own organisation");
  // with several organisations on the Hub, the limits say whose they are
  const whose = orgName((caps && caps !== "failed" ? caps.org : undefined) ?? who?.org);
  return (
    <section className="lk-sect" aria-label="Within cost and capacity" data-testid="montrics-limits">
      <h2>Are we within cost?</h2>
      <p className="lk-f2 lk-sm">This calendar month (UTC), as the limits count it: the priced cost of runs that started in the month. The period and repository filters do not apply.</p>
      {caps === undefined || pools === undefined ? <Loading what="Reading the limits" rows={2} /> : <>
        {caps === "failed" || pools === "failed" ? <p className="lk-sm" role="status">Some limits could not be read.</p> : null}
        {several && (capRows.length || budgets.length) ? <p className="lk-f2 lk-sm">Limits shown for {whose}.</p> : null}
        {team && capRows.length ? <p className="lk-f2 lk-sm">Spending limits are for the whole organisation and are not split by team.</p> : null}
        {capRows.map((c) => <p key={`${c.scope}/${c.subject}`} className="lk-sm">
          <span className="lk-name">{c.subject === "*" ? `Each ${c.scope}` : c.subject}</span>{" "}
          {c.spent_usd === null ? `limit ${money(c.usd)} a month` : `${spentOf(c.spent_usd, c.unpriced_runs)} of ${money(c.usd)}`}
          {c.reached ? <b> (limit reached)</b> : null}
        </p>)}
        {budgets.map((t) => <p key={t.team} className="lk-sm"><span className="lk-name">Team {t.name}</span> {t.spent_usd === null ? "spend not measured" : spentOf(t.spent_usd, t.unpriced_runs)} of {money(t.pool_usd ?? 0)}
          {t.spent_usd !== null && t.spent_usd >= (t.pool_usd ?? 0) ? <b> (budget reached)</b> : null}</p>)}
        {!own ? <p className="lk-f2 lk-sm">{!owner && admin ? "Spending limits and team budgets" : "Team budgets"} are shown for your own organisation only.</p> : null}
        {!capRows.length && caps !== "failed" && (own ? !budgets.length && pools !== "failed" : owner && caps)
          ? <p className="lk-f2 lk-sm">{!own ? `No spending limit is set for ${whose}.`
            : `No spending limit${team ? ", and no budget for this team," : " or team budget"} that you can see is set${several ? ` for ${whose}` : ""}.`}</p> : null}
      </>}
      <h2>Are we within capacity?</h2>
      {runners === undefined ? <Loading what="Reading the workers" rows={1} /> : runners === "failed" ? <p className="lk-sm" role="status">The workers could not be read.</p>
        : runners === null ? <p className="lk-f2 lk-sm">Workers are shown for your own organisation only.</p> : <>
          <p className="lk-sm">{slotted.length ? `${sum("holding")} of ${sum("capacity")} worker slots in use on ${slotted.length} live ${plural(slotted.length, "queue runner", "queue runners")}.` : "No live queue runner reports its slots."}
            {live.length > slotted.length ? ` ${live.length - slotted.length} more live ${plural(live.length - slotted.length, "queue runner does", "queue runners do")} not report slots.` : ""} <a className="lk-tap" href="#runners">See the runners</a></p>
          <p className="lk-f2 lk-sm">Slots as the runners last reported them, now; no filter applies.</p>
        </>}
      {hub === "failed" ? <p className="lk-sm" role="status">The Hub's queue limit could not be read.</p> : hub ? <p className="lk-sm">
        {hub.settings.halted ? `The queue is halted${hub.settings.reason ? `: ${hub.settings.reason}` : ""}.` : hub.settings.max_open === null ? "No Hub-wide limit on open queue items is set." : `The Hub takes at most ${hub.settings.max_open} open queue items.`}
        {hub.settings.halted ? null : !org ? (orgs.length > 0 ? " Choose an organisation to see its own limit." : null)
          : !hub.org ? null : hub.org.max_open === null ? ` No limit of its own is set for ${orgName(org)}.` : ` ${orgName(org)} takes at most ${hub.org.max_open} open queue items.`}
      </p> : null}
    </section>
  );
}

/** A date input gives a value at each key of the year, so the two dates are held here and asked for when both are left, or on Enter. */
let refocus: { key: "from" | "to"; dates: string } | null = null; // the page draws "Reading the numbers" after Enter, so the new input takes focus back
function DatePair({ from, to, onFilter }: { from: string; to: string; onFilter: (k: string, v: string) => void }) {
  const [draft, setDraft] = useState({ from, to });
  const [was, setWas] = useState({ from, to });
  if (was.from !== from || was.to !== to) { setWas({ from, to }); setDraft({ from, to }); } // reset in place, so the focused input stays
  useEffect(() => { refocus = null; }, []);
  const ask = (enter?: "from" | "to"): void => {
    if (draft.from.startsWith("0") || draft.to.startsWith("0")) return; // a year still being typed (0002), as when the window loses focus
    if (draft.from === from && draft.to === to) return;
    const dates = `${draft.from} ${draft.to}`;
    if (enter) refocus = { key: enter, dates };
    onFilter("dates", dates);
  };
  const field = (key: "from" | "to", label: string) => <TextField label={label} type="date" data-pair="dates" value={draft[key]} autoFocus={refocus?.key === key && refocus.dates === `${from} ${to}`} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
    onBlur={(e) => { if ((e.relatedTarget as HTMLElement | null)?.dataset["pair"] !== "dates") ask(); }} onKeyDown={(e) => { if (e.key === "Enter") ask(key); }} />;
  return <>{field("from", "Start date (UTC)")}{field("to", "End date (UTC, inclusive)")}</>;
}

/** In the cost answer and the tables, a spend with sessions or records left out of it is a floor. With no total at all it stays as it is. */
const floorSpend = (f: Figure): Figure => (f.unmeasured && f.value !== null ? { ...f, text: f.text.startsWith("under ") ? `not known in full, the known part is ${f.text}` : `at least ${f.text}` } : f);

/** What the Hub says of the work that was asked for. Absent on a server that does not count it. */
export interface AccountNumbers { asked: Figure; stands: { stand: string; n: number; rows: string }[]; came_back: Figure }
/** Plain words, or words that open rows (a "#" address is a page of the Hub). */
export type Say = string | { text: string; rows: string };
export interface WeekRow { q: string; lead: Say; more: Say[]; changes: string[] }
export interface WeekAsked { cost?: AcceptedCost | null; needs: NeedsAnswer | null | undefined; filtered: boolean; /** the week is still going: no change is printed */ soFar: boolean; /** the target's line for the time, when one holds for this choice */ baseline?: string; now?: number }

/** The five answers for the chosen period, in the server's own words. A count that is null reads "Not measured", never 0. */
export function weekRows(page: MontricsPage, o: WeekAsked): WeekRow[] {
  const account = (page as MontricsPage & { account?: AccountNumbers }).account, a = page.activity;
  const six = (id: MeasureId): Figure | undefined => page.six.find((f) => f.id === id);
  const [delivered, kept, waiting, notDelivered, time, spent] = (["delivered", "kept", "waiting", "not_delivered", "time_to_delivered", "spent"] as const).map(six);
  const lead = (f: Figure | undefined): Say => (!f || f.value === null ? f ? { text: "Not measured", rows: f.rows } : "Not measured" : { text: f.text, rows: f.rows });
  // two figures in one row say which change is whose
  const changes = (...f: (Figure | undefined)[]): string[] => (o.soFar ? [] : f.filter((x) => x?.change).map((x, _, all) => (all.length > 1 ? `${x!.name}: ${x!.change}` : x!.change!)));
  const end = (t: string): string => (/[.!?]$/.test(t) ? `${t} ` : `${t}. `);

  const asked: WeekRow = account
    ? { q: "What was asked?", lead: lead(account.asked), more: [account.asked.note ? end(account.asked.note) : "", account.asked.unmeasured ? `Not counted: ${end(account.asked.unmeasured)}` : "", ...account.stands.flatMap((s, i): Say[] => [i ? ", " : "", { text: `${s.n} ${s.stand}`, rows: s.rows }])], changes: changes(account.asked) }
    : { q: "Worked on", lead: lead(a.sessions), more: [`Started on ${a.pieces} ${plural(a.pieces, "piece", "pieces")} of work.`], changes: changes(a.sessions) };

  const shipped: Say[] = [];
  if (kept) shipped.push(`${kept.name}: `, { text: kept.text, rows: kept.rows }, kept.note ? ` (${kept.note}). ` : ". ");
  if (time) {
    const say = time.value === null ? "Not measured" : time.n < 5 ? "Too few to say" : time.text;
    const sample = delivered && time.n < delivered.n ? `Timed ${time.n} of ${delivered.n} delivered pieces` : ofPieces(time.n);
    const moved = !o.soFar && time.value !== null && time.n >= 5 && time.n === delivered?.n ? o.baseline ?? time.change : null;
    shipped.push("Time to delivered: ", { text: say, rows: time.rows }, ` (${moved ? `${moved}; ` : ""}${sample}).`);
  }

  // a total with sessions left out of it is a floor: the note says how many, the definition's own sentence what money is not in it
  const floor = !!spent?.unmeasured && spent.value !== null;
  const cost: Say[] = !spent?.unmeasured ? [] : [...(floor && spent.note ? [end(spent.note[0]!.toUpperCase() + spent.note.slice(1))] : []), end(spent.unmeasured)];
  if (spent && delivered) {
    const per = o.cost === undefined ? "reading" : o.cost === null ? "could not be read" : o.cost.per_accepted_usd == null ? "not measured" : dollars(o.cost.per_accepted_usd);
    const sample = !o.cost ? "Counted by merge date" : o.cost.accepted ? `${o.cost.accepted} merged changes, all retained tries` : "No accepted changes";
    cost.push("Cost per accepted change ", { text: per, rows: o.cost?.rows ?? delivered.rows }, ` (${sample}). `);
  }
  cost.push(`Cost per such change: ${page.cost_per_kept}`);

  const first = page.causes[0];
  const failed: Say[] = first ? ["First cause: ", { text: `${first.cause} (${first.n})`, rows: first.rows }, ". "] : [];
  // a count over merges or pull requests not read in full says so beside it
  if (account) failed.push("Came back: ", lead(account.came_back), account.came_back.note ? ` (${account.came_back.note}).` : ".");
  else if (kept?.note) failed.push(end(kept.note));

  const oldest = page.waits.flatMap((w) => (w.oldest ? [w.oldest] : [])).sort()[0];
  const oldestOf = page.waits.some((w) => !w.oldest) ? "The oldest with a known start" : "The oldest";
  const decide: Say[] = oldest ? [`${oldestOf} began waiting ${ago(oldest, o.now)}. `] : page.waits.length ? ["How long the oldest has waited is not measured. "] : [];
  const need = o.needs?.count, harm = o.needs?.groups?.harm ?? 0;
  if (waiting) decide.push("Counted now, not over the period. ");
  decide.push(`${o.filtered ? "Needs you, whole Hub" : "Needs you"}: `, o.needs === undefined ? "reading" : need === undefined ? "could not be read" : { text: String(need), rows: href.home() }, harm > 0 ? ` (${harm} could cause harm).` : ".");

  return [
    asked,
    { q: "What shipped?", lead: lead(delivered), more: shipped, changes: changes(delivered, kept) },
    { q: "What did it cost?", lead: lead(spent && floorSpend(spent)), more: cost, changes: changes(spent) },
    { q: "What failed or came back?", lead: lead(notDelivered), more: failed, changes: changes(notDelivered, account?.came_back) },
    { q: "What needs a decision?", lead: lead(waiting), more: decide, changes: changes(waiting) },
  ];
}
const sayText = (s: Say): string => (typeof s === "string" ? s : s.text);
/** The five rows as text, for a paste: the server's words and no person's name. */
export const weekText = (rows: readonly WeekRow[]): string => rows.map((r) => `${r.q} ${sayText(r.lead)}. ${r.more.map(sayText).join("").trim()}${r.changes.length ? ` (${r.changes.join("; ")})` : ""}`).join("\n");
const filteredBy = (q: Record<string, string>): boolean => !!(q["org"] || q["team"] || q["repo"] || q["goal"]);
// the target and its baseline are of the whole organisation: a filtered figure, and one of several organisations, is not compared with them
const baselineOf = (id: Speed, page: MontricsPage, q: Record<string, string>, target: TargetView | "reading" | "failed" | null | undefined): string | undefined => {
  const known = typeof target === "object" ? target : null;
  return known?.set && known.speed === id && known.base.ms !== null && page.filters.orgs.length < 2 && !filteredBy(q) ? `Against ${known.base.text} before the target` : undefined;
};
/** The Hub's sentence for a week still going: the comparison is cut out, and the week is not called "the last 7 days". */
export const sayOfWeekSoFar = (say: string, change: string | null | undefined): string => (change ? say.replace(`, ${change}.`, ".") : say).replace("in the last 7 days", "in this week so far");
const inProgress = (asked: Asked, page: MontricsPage): boolean => asked.period === "week" && Date.parse(page.period.to) > Date.now();

export function MontricsView({ page, cost, needs, asked, q, here, onOpen, onFilter, said, share, csv, target, targetChanged, numbersChanged, who }: {
  /** who is reading: Remove is offered only where the Hub allows it */ who?: WhoAmI | null;
  page: MontricsPage; cost?: AcceptedCost | null; needs: NeedsAnswer | null | undefined; asked: Asked; q: Record<string, string>; here: Record<string, string>; onOpen: (rows: string) => void; onFilter: (k: string, v: string) => void;
  said: { t: string; bad: boolean } | null; share: () => void; csv: () => void; target?: TargetView | "reading" | "failed" | null; targetChanged?: () => void; numbersChanged?: () => void;
}) {
  const company = (page as MontricsPage & { company?: CompanyNumbers }).company;
  const byGoal = company ? <ByGoal company={company} who={who} onOpen={onOpen} changed={numbersChanged ?? (() => undefined)} /> : null;
  const known = typeof target === "object" ? target : null;
  const baseline = (id: Speed): string | undefined => baselineOf(id, page, q, target);
  const soFar = inProgress(asked, page), weekStart = asked.period === "week" ? Date.parse(periodOf(asked).from) : 0;
  const six = (id: MeasureId): Figure | undefined => page.six.find((f) => f.id === id);
  const [delivered, notDelivered, waiting] = (["delivered", "not_delivered", "waiting"] as const).map(six);
  const nothing = !!delivered && !!notDelivered && !!waiting && delivered.n === 0 && notDelivered.n === 0 && waiting.n === 0 && page.activity.sessions.n === 0 && needs?.count === 0;
  const rule = page.rule;
  const a = page.activity, d = page.deploys;
  const unclassified = d.coverage?.unclassified;
  const observedDate = (date: string) => <time dateTime={date}>{date.slice(0, 16).replace("T", " ")} UTC</time>;
  const rowsHref = (rows: string): string => withQuery("#montrics", { ...here, open: rows });
  const weekItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(0, 10), note: w.so_far ? "so far" : undefined, partial: w.so_far,
    segments: [
      { value: w.delivered, text: String(w.delivered), rows: rowsAt("delivered", q, w.from, w.to) },
      { value: w.not_delivered, text: String(w.not_delivered), rows: rowsAt("not_delivered", q, w.from, w.to) },
    ],
    beside: { value: w.kept, text: String(w.kept), rows: rowsAt("kept", q, w.from, w.to) },
  }));
  const costItems = page.weeks.map((w) => ({
    key: w.from, label: w.from.slice(0, 10), note: w.so_far ? "so far" : undefined, partial: w.so_far,
    segments: [{ value: w.spent_usd ?? 0, text: w.spent_usd === null ? "Not measured" : `$${w.spent_usd.toFixed(2)}`, rows: rowsAt("spent", q, w.from, w.to) }],
  }));
  const options = (values: string[], names: Record<string, string> = {}, now = ""): { value: string; label: string }[] => [...(now && !values.includes(now) ? [now] : []), ...values].map((v) => ({ value: v, label: names[v] ?? v }));
  const one = (key: "org" | "team" | "repo", label: string, values: string[], names?: Record<string, string>) => ({ key, label, options: options(values, names, asked[key]), value: asked[key] ? [asked[key]] : [], onChange: (v: string[]) => onFilter(key, v[0] ?? "") });
  const filters = [
    { key: "period", label: "Period", options: [...(asked.period === "7" ? [{ value: "7", label: "Last 7 days" }] : []), { value: "week", label: "Week" }, { value: "30", label: "Last 30 days" }, { value: "90", label: "Last 90 days" }, { value: "dates", label: "Two dates" }], value: asked.period === "30" ? [] : [asked.period], onChange: (v: string[]) => onFilter("period", v[0] ?? "30") },
    one("org", "Organisation", page.filters.orgs, page.names?.orgs), one("team", "Team", page.filters.teams, page.names?.teams), one("repo", "Repository", page.filters.repos),
  ];
  const rows = weekRows(page, { cost, needs, filtered: filteredBy(q), soFar, baseline: baseline("time_to_delivered") });
  // a row's first link is its number: data-testid "tile", as the tiles it took the place of
  const say = (v: Say, i = 0, testid?: string): React.ReactNode => (typeof v === "string" ? v : <a key={i} data-testid={testid} className="lk-link lk-tap" href={v.rows.startsWith("#") ? v.rows : rowsHref(v.rows)}>{v.text}</a>);
  return (
    <section className="lk-split" data-testid="montrics">
      <div className="lk-head" data-testid="page-head">
        <div className="lk-grow"><h1>Metrics</h1><p className="lk-facts">{printLine(page, soFar)}</p>{page.read_at.prs ? null : <p className="lk-f2 lk-sm">Pull request data is pending.</p>}</div>
        <div className="lk-acts"><Button icon="copy" onClick={share}>Copy summary</Button><Button icon="get" onClick={csv}>CSV</Button><MenuButton ariaLabel="More Metrics actions" icon="more" items={[{ label: "Print", onSelect: () => window.print() }]} /></div>
      </div>
      <div>
        {said ? <p className="lk-sm" role={said.bad ? "alert" : "status"}>{said.t}</p> : null}
        {page.read_at.now && page.read_at.runs !== page.read_at.now ? <p className="lk-f2 lk-sm">Newest run data {page.read_at.runs.slice(0, 16).replace("T", " ")} UTC.</p> : null}
        <FilterBar filters={filters} />
        {asked.goal ? <Note tone="ok">Only the work of {asked.goal.startsWith("wc-") ? <a href={`#wide/${encodeURIComponent(asked.goal)}`}>one change in every repository</a> : "one long goal"} ({asked.goal}). <Button onClick={() => onFilter("goal", "")}>Show all work</Button></Note> : null}
        {asked.period === "dates" ? (
          <div className="lk-bar lk-even">
            <DatePair from={asked.from || page.period.from.slice(0, 10)} to={asked.to || day(Date.parse(page.period.to) - 1)} onFilter={onFilter} />
          </div>
        ) : asked.period === "week" ? (
          <div className="lk-acts">
            <Button small onClick={() => onFilter("week", day(weekStart - WEEK))}>Earlier week</Button>
            <Button small disabled={weekStart >= mondayOf(Date.now())} onClick={() => onFilter("week", day(weekStart + WEEK))}>Later week</Button>
          </div>
        ) : null}
        {page.late.map((l) => <Note key={l.what}>{CAP(l.what)}: last read {ago(l.last) || l.last}.</Note>)}
        <p className="lk-say" aria-live="polite">{oneWait(soFar ? sayOfWeekSoFar(page.say, delivered?.change) : page.say, needs?.count, filteredBy(q))}</p>
        {rule && rule.lowered > 0 ? <p className="lk-f2 lk-sm" data-testid="rule-since">{ruleSay(rule)}</p> : null}
        {page.removed ? <p className="lk-f2 lk-sm">{page.removed}</p> : null}
        {nothing ? <><Empty title="No work activity in this period" action={<Button href="#work">See all work</Button>}>Choose a wider period or change the repository, team or organisation filter.</Empty>{company?.rows.length ? byGoal : null}</> : <>
          <section className="lk-sect" data-testid="montrics-week" aria-label="Five answers">
            <ul className="lk-left">{rows.map((r) => <li key={r.q}><div>
              <h2 className="lk-label">{r.q}</h2>
              <p className="lk-say">{say(r.lead, 0, "tile")}</p>
              <p className="lk-f2 lk-sm">{r.more.map((v, i) => say(v, i))}</p>
              {r.changes.length ? <p className="lk-xs lk-f3">{r.changes.join("; ")}</p> : null}
            </div></li>)}</ul>
          </section>
          {page.scorecard ? <section className="lk-sect" aria-label="Scorecard" data-testid="montrics-scorecard">
            <h2>Scorecard</h2>
            <FactList items={[...page.scorecard.map((g): [string, React.ReactNode] => [g.name, <><a className="lk-tap" href={rowsHref(g.rows)}>{g.text}</a>{g.note ? <span className="lk-f3 lk-sm"> {g.note}</span> : null}</>]),
              ["Cost per lasting outcome", page.cost_per_kept]]} />
          </section> : null}
          {byGoal}
          <section className="lk-sect">
            <h2>Are we delivering, week by week?</h2>
            <p className="lk-f2 lk-sm">The chart covers 13 weeks in the selected scope. The date filter applies to the other figures. A week starts on Monday, UTC. A piece of work counts in the week it was merged or given up.</p>
            <Columns aria="Delivered and not delivered by week." series={[{ name: "Delivered" }, { name: "Not delivered" }]} besideName="Kept: reviewed or checked, and stood" items={weekItems} onOpen={onOpen} />
          </section>
          <Stages key={JSON.stringify(q)} q={q} readAt={page.read_at.runs} />
          {target === "reading" ? <Loading what="Reading the target" rows={1} /> : target === "failed" ? <p className="lk-f2 lk-sm">The target could not be read.</p> : known ? <Target target={known} changed={targetChanged ?? (() => undefined)} /> : null}
          <Split q={q} by={asked.by} here={here} people={page.people_names} orgs={page.filters.orgs.length > 0} open={onOpen} />
        </>}
        <DriftLine check={page.check} />
      </div>
      {nothing ? null : (
        <aside className="lk-rail" aria-label="More answers">
          {page.scope.team && page.delivery_baseline !== undefined && <DeliveryBaseline report={page.delivery_baseline} />}
          <section className="lk-sect">
            <h2>Why was work not delivered?</h2>
            <p className="lk-f2 lk-sm">{!notDelivered ? "What was not delivered is not read." : notDelivered.n === 0 ? "Nothing failed in the period." : page.causes.length ? `${notDelivered.n} in the period, by cause.` : `${notDelivered.n} in the period. No cause was sent for them.`}</p>
            {page.causes.length ? <Bars aria="Causes" onOpen={onOpen} items={page.causes.slice(0, 5).map((c) => ({ key: c.cause, label: c.cause, note: c.whose === "not known" ? undefined : `to fix: ${c.whose}`, n: c.n, text: String(c.n), rows: c.rows }))} /> : null}
            {page.causes.length > 5 ? <p className="lk-f3 lk-sm">Top 5 of {page.causes.length} causes.</p> : null}
          </section>
          <section className="lk-sect">
            <h2>Is cost under control?</h2>
            {cost ? <AcceptedSpend cost={cost} /> : <p>{cost === null ? "Accepted change costs could not be read for this selection." : "Reading accepted change costs."}</p>}
            <p className="lk-f2 lk-sm">Spent by week, failed work included. Only what the models cost.</p>
            <Columns aria="Spend by week." series={[{ name: "Spent" }]} items={costItems} onOpen={onOpen} size="panel" />
          </section>
          <details className="lk-sect">
            <summary className="lk-tap">Releases, versions, time and activity</summary>
            {page.versions?.length ? <div data-testid="montrics-versions">{page.versions.map((v) => <p key={v.version ?? ""} className="lk-f2 lk-sm">{v.version ? `Loki ${v.version}` : "Loki version not recorded"}: {v.label_rate === null ? "no label rate (n 0)" : `${labelShare({ ...v, label_rate: v.label_rate })}${v.unchecked ? `, ${v.unchecked} more with a signature not checked here` : ""}`}, {v.median_s === null ? "seconds not measured (n 0)" : `median ${Math.round(v.median_s)} s (n ${v.seconds_n})`}.</p>)}</div> : null}
            <Outside page={page} onFilter={onFilter} />
            <p className="lk-f2 lk-sm">{d.coverage?.state === "unavailable" ? "Deployment counts are unconfirmed for this selection."
              : d.coverage ? `${d.coverage.signed} from signed deployment records${d.coverage.attributed_legacy ? `, ${d.coverage.attributed_legacy} attributed from legacy change records` : ""}${d.taken_back.n ? `, ${d.taken_back.n} taken back` : ""}${d.held.n ? `, ${d.held.n} held` : ""}.`
              : d.made.n ? <>{d.made.text} in the period, {d.taken_back.text} taken back{d.held.n ? `, ${d.held.text} held` : ""}.</> : "No deployments were recorded in the period."}</p>
            <p className="lk-f2 lk-sm">These counts describe deployment activity. Open the deployment record for incident and recovery evidence.</p>
            {unclassified?.reason === "change_unconfirmed" ? <p className="lk-f2 lk-sm"><strong>{unclassified.count.toLocaleString()} unclassified Change {unclassified.count === 1 ? "report" : "reports"}.</strong>{" "}
              {unclassified.first_at === unclassified.last_at ? <>Recorded {observedDate(unclassified.first_at)}.</> :
                <>Recorded from {observedDate(unclassified.first_at)} to {observedDate(unclassified.last_at)}.</>}{" "}
              Hub could not confirm their deployment scope or identity. They are excluded from deployment and recovery counts.</p> : null}
            {d.coverage?.reasons.length ? <p className="lk-f2 lk-sm">{[
              d.coverage.reasons.includes("repository_scope") && "Some records could not be assigned to an exact repository and organisation.",
              d.coverage.reasons.includes("journal_unconfirmed") && "Some signed deployment history could not be confirmed.",
              !unclassified && d.coverage.reasons.includes("change_unconfirmed") && "Some Change reports lack independently confirmed deployment scope or identity.",
            ].filter(Boolean).join(" ")}</p> : null}
            {page.delivery ? <div data-testid="delivery-figures">{[page.delivery.person_acts, page.delivery.opened_to_live].map((f) => <p key={f.id} className="lk-f2 lk-sm">{f.name}: <button type="button" className="lk-link lk-tap" aria-label={`${f.name}: ${f.value === null ? "not measured" : f.text}. Show the rows`} onClick={() => onOpen(f.rows)}>{f.value === null ? "not measured" : f.text}</button>{f.id === "opened_to_live" && baseline("opened_to_live") ? ` ${baseline("opened_to_live")}.` : null}</p>)}</div> : null}
            <p className="lk-f2 lk-sm">{page.time_buckets.some((b) => b.n > 0) ? `${page.time_buckets.map((b) => `${b.label}: ${b.n}`).join("; ")}.` :
              delivered?.n ? "Delivery times were not measured for this period." : "Nothing was delivered in the period."}</p>
            <p className="lk-f2 lk-sm">{a.sessions.text} started on {a.pieces} {a.pieces === 1 ? "piece" : "pieces"} of work in {a.repositories} {a.repositories === 1 ? "repository" : "repositories"}, asked for by {a.people} {a.people === 1 ? "person" : "people"}. {a.running.n ? `${a.running.text} running now.` : "Nothing is running."}</p>
          </details>
        </aside>
      )}
    </section>
  );
}

function InstallationHistory({ period, who }: { period: Period; who: WhoAmI }) {
  const [repo, setRepo] = useState("");
  const [answer, setAnswer] = useState<{ repo: string; viewer: WhoAmI; period: Period; read: InstallationDeployments | "held" | "reading" } | null>(null);
  const requested = useRef(0);
  useEffect(() => () => { requested.current++; }, []);
  const input = repo.trim();
  const lookup = answer?.repo === input && answer.viewer === who &&
    answer.period.from === period.from && answer.period.to === period.to ? answer.read : null;
  const valid = /^[a-z0-9][a-z0-9.-]{0,99}(?::[0-9]{1,5})?\/[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/.test(input);
  const read = () => {
    if (!valid || lookup === "reading") return;
    const run = ++requested.current;
    const show = (value: InstallationDeployments | "held" | "reading") => {
      if (requested.current === run) setAnswer({ repo: input, viewer: who, period, read: value });
    };
    show("reading");
    void getInstallationDeployments(input, period).then(value => {
      const c = value?.counts;
      const exact = value?.repo === input && value.period?.from === period.from && value.period?.to === period.to &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value.organization) && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value.team) &&
        (who.kind === "owner" || value.organization === who.org) &&
        ((value.state === "unavailable" && c === null) || (["recorded", "partial"].includes(value.state) && !!c &&
          [c.total, c.preview, c.staging, c.production].every(n => Number.isSafeInteger(n) && n >= 0) &&
          c.total === c.preview + c.staging + c.production));
      show(exact ? value : "held");
    }, () => show("held"));
  };
  const counts = lookup && typeof lookup === "object" ? lookup.counts : null;
  return <section className="lk-sect" aria-label="Enterprise deployment history">
    <h2>Enterprise deployment history</h2>
    <form onSubmit={event => { event.preventDefault(); read(); }}>
      <TextField label="Enterprise repository" placeholder="host/owner/name" value={repo}
        onChange={event => { requested.current++; setAnswer(null); setRepo(event.target.value); }} />
      <Button type="submit" disabled={!valid} busy={lookup === "reading"}>Read installation history</Button>
    </form>
    <div role="status">
      {lookup === "reading" ? <p>Confirming installation access and signed history.</p> : null}
      {lookup === "held" || (lookup && typeof lookup === "object" && !counts)
        ? <p>Signed history is unconfirmed for this selection. Ask the Hub owner to check the enrolled installation and retry.</p> : null}
      {counts && lookup && typeof lookup === "object" ? <p><span className="lk-long">{lookup.organization} / {lookup.team}.</span>{" "}
        {counts.total ? `${counts.total} signed deployment acceptances (${counts.preview} preview, ${counts.staging} staging, ${counts.production} production).`
        : "No matching signed deployment acceptances were recorded in this period."}
        {lookup.state === "partial" ? " Some records could not be corroborated." : ""}</p> : null}
    </div>
    <p className="lk-f2 lk-sm">This view counts signed acceptances for one installation. It does not measure current service health or later rollbacks.</p>
  </section>;
}

export function Montrics({ who }: { who: WhoAmI | null }) {
  const route = useRoute();
  const asked = askedOf(route.query), q = questionOf(asked), key = JSON.stringify(q);
  const invalidDates = asked.period === "dates" && !validDates(asked);
  useFrame({ title: "Metrics" }); // the page draws its own heading
  useOnPrint(() => openForPrint(document));
  const [answer, setAnswer] = useState<{ key: string; who: WhoAmI | null; page: MontricsPage } | null>(null);
  const [failure, setErr] = useState<{ key: string; who: WhoAmI | null; status: number; code?: string; message: string } | null>(null);
  const page = answer?.key === key && answer.who === who ? answer.page : null;
  const err = failure?.key === key && failure.who === who ? failure : null;
  const [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [costRead, setCostRead] = useState<{ key: string; viewer: WhoAmI | null; value: AcceptedCost | null }>();
  const cost = costRead?.key === key && costRead.viewer === who ? costRead.value : undefined;
  const [needsRead, setNeedsRead] = useState<{ viewer: WhoAmI | null; value: NeedsAnswer | null }>();
  const needs = needsRead?.viewer === who ? needsRead?.value : undefined;
  type CompanyReadiness = { repos: number; ready: number; not_yet: number; not_read: number; teams: number; incomplete_teams: number;
    static_manifest_observed?: number; static_manifest_unread?: number };
  const [companyScan, setCompanyScan] = useState<{ viewer: WhoAmI; value: CompanyReadiness | "unavailable" | null; at?: number }>();
  const readiness = companyScan?.viewer === who ? companyScan?.value : undefined;
  const [targetRead, setTargetRead] = useState<{ viewer: WhoAmI | null; value: TargetView | "failed" | null }>();
  const target = targetRead?.viewer === who ? targetRead!.value : "reading";
  const targetSeq = useRef(0);
  // a person held to some repositories, and an older Hub, have no target to read
  const readTarget = (): Promise<void> => {
    const n = ++targetSeq.current;
    const set = (value: TargetView | "failed" | null) => { if (n === targetSeq.current) setTargetRead({ viewer: who, value }); };
    return getTarget().then(set, (e: unknown) => set(e instanceof HttpError && (e.status === 403 || e.status === 404) ? null : "failed"));
  };
  // one read for the page and the badge's count; an answer to an older question is dropped
  const seq = useRef(0), mounted = useRef(false), touch = useTouch();
  const read = async (): Promise<void> => {
    const n = ++seq.current;
    if (invalidDates) return;
    await Promise.all([
      getMontrics(q).then((p) => { if (n === seq.current) { setAnswer({ key, who, page: p }); setErr(null); } }, (e: unknown) => { if (n === seq.current) { const failed = { key, who, status: e instanceof HttpError ? e.status : 0, code: e instanceof HttpError ? e.code : undefined, message: (e as Error).message }; if (refused(failed)) setAnswer(null); /* numbers the reader may no longer see never come back under a later failure */ setErr(failed); } throw e; }),
      get<AcceptedCost>(`/v1/montrics/accepted-cost?${new URLSearchParams(q)}`, { fresh: true }).then(
        (x) => { if (n === seq.current) setCostRead({ key, viewer: who, value: x }); },
        () => { if (n === seq.current) setCostRead({ key, viewer: who, value: null }); },
      ),
      readTarget(),
      getNeeds().then((x) => { if (n === seq.current) setNeedsRead({ viewer: who, value: x }); },
        () => { if (n === seq.current) setNeedsRead({ viewer: who, value: null }); }),
      ...(who?.company || who?.kind === "owner" ? [get<{ readiness?: CompanyReadiness | null }>("/v1/company").then(
        (x) => { if (n === seq.current) setCompanyScan({ viewer: who, value: x.readiness ?? null, at: Date.now() }); },
        (error: unknown) => { if (n === seq.current) setCompanyScan({ viewer: who,
          value: error instanceof HttpError && (error.status === 403 || error.status === 404) ? null : "unavailable" }); },
      )] : []),
    ]);
  };
  const reread = (): void => { read().catch(() => undefined); };
  useLive(read, 60_000);
  // useLive reads on arrival; this one reads when the filters change
  useEffect(() => { if (mounted.current) reread(); mounted.current = true; }, [key, who]); // eslint-disable-line react-hooks/exhaustive-deps
  const here = route.query ?? {};
  const set = useCallback((patch: Record<string, string | null>): void => setQuery({ ...here, ...patch }), [JSON.stringify(here)]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFilter = (k: string, v: string): void => {
    if (k === "dates") { const [from, to] = v.split(" "); set({ from: from || null, to: to || null, open: null }); return; }
    if (k === "period" && v === "dates") { const p = periodOf(asked); set({ period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1), open: null }); return; }
    set({ [k]: v === "30" && k === "period" ? null : v || null, ...(k === "period" && v !== "dates" ? { from: null, to: null, week: null } : {}), open: null, ...(k === "org" ? { team: null, repo: null } : k === "team" ? { repo: null } : {}) });
  };
  const summary = (link: string): string => {
    const soFar = inProgress(asked, page!);
    return [printLine(page!, soFar), weekText(weekRows(page!, { cost, needs, filtered: filteredBy(q), soFar, baseline: baselineOf("time_to_delivered", page!, q, target) })), link].join("\n");
  };
  const share = (): void => {
    // fixed dates, so the same link shows the same numbers tomorrow; a week still going is linked as a week, so the page it opens still says so far
    const p = periodOf(asked), dates = inProgress(asked, page!) ? { period: "week", week: p.from.slice(0, 10) } : { period: "dates", from: p.from.slice(0, 10), to: day(Date.parse(p.to) - 1) };
    const link = `${location.origin}${location.pathname}${withQuery("#montrics", { ...dates, org: asked.org, team: asked.team, repo: asked.repo, goal: asked.goal, by: asked.by === "repo" ? "" : asked.by, va: asked.va, vb: asked.vb })}`;
    // a phone offers its own share sheet; a sheet the person closes is no failure
    const text = summary(link);
    if (touch && typeof navigator.share === "function") { navigator.share({ title: "Metrics", text }).catch(() => undefined); return; }
    void copyText(text).then((ok) => setSaid({ t: ok ? "Summary copied. Its link holds the dates in full." : text, bad: false }));
  };
  const csv = (): void => { downloadMontricsCsv(`/v1/montrics.csv?${new URLSearchParams(Object.entries(q).filter(([, v]) => v))}`).catch((e: Error) => setSaid({ t: e.message, bad: true })); };
  if (invalidDates) return <section className="lk-pad lk-sect">
    <h1>Metrics</h1>
    <Note tone="warn">Enter a valid UTC date range. The start date must be on or before the end date.</Note>
    <DatePair from={asked.from} to={asked.to} onFilter={onFilter} />
    <Button onClick={() => onFilter("period", "30")}>Use last 30 days</Button>
  </section>;
  if (err && (!page || refused(err))) {
    return refused(err)
      ? <section className="lk-pad"><NotAllowed>You are not allowed to read these numbers. Ask an admin of this Hub for read access to runs.</NotAllowed></section>
      : <section className="lk-pad"><ErrorNote what={err.message} action={<Button onClick={reread}>Try again</Button>} /></section>;
  }
  if (!page) return <section className="lk-pad"><Loading what="Reading the numbers" rows={4} shape="tiles" /></section>;
  const open = asked.open ? withScope(asked.open, q) : "";
  return (
    <>
      <div className="lk-scroll" tabIndex={0} role="group" aria-label="Metrics">
        {err ? <ErrorNote title="Could not refresh Metrics" what={`Showing the last response for this selection. ${err.message}`} action={<Button onClick={reread}>Try again</Button>} /> : null}
        <MontricsView page={page} cost={cost} needs={needs} asked={asked} q={q} here={here} onOpen={(rows) => set({ open: rows })} onFilter={onFilter} said={said} share={share} csv={csv} target={target} targetChanged={() => void readTarget()} numbersChanged={reread} who={who} />
        <Limits who={who} org={asked.org} team={asked.team} orgs={page.filters.orgs} names={page.names?.orgs} readAt={page.read_at.runs} />
        {who && (who.kind === "owner" || who.kind === "user") && (who.kind === "owner" || who.held_to === null) ?
          <InstallationHistory key={key} who={who} period={page.period} /> : null}
        {(who?.company || who?.kind === "owner") && readiness === "unavailable" ?
          <ErrorNote title="Company scan readiness" what="Current company scan coverage could not be read."
            action={<Button small onClick={reread}>Refresh Metrics</Button>} /> : null}
        {(who?.company || who?.kind === "owner") && readiness && readiness !== "unavailable" ? (
          <section className="lk-sect" aria-label="Company scan readiness">
            <h2>Company scan readiness</h2>
            <p>Runnable readiness across {readiness.repos} registered repositories. {readiness.ready} ready, {readiness.not_yet} blocked, {readiness.not_read} unknown.</p>
            {typeof readiness.static_manifest_observed === "number" && readiness.static_manifest_observed > 0 &&
             typeof readiness.static_manifest_unread === "number" &&
             readiness.static_manifest_observed + readiness.static_manifest_unread === readiness.repos ?
              <p>Static manifest inspection completed for {readiness.static_manifest_observed} of {readiness.repos} repositories. {readiness.static_manifest_unread} have no static inspection. Static inspection leaves build and test results unchecked.</p> : null}
            <p>{readiness.incomplete_teams} of {readiness.teams} teams have incomplete scan coverage.</p>
            {companyScan?.at ? <p className="lk-f3 lk-sm">Read <Time at={companyScan.at} />.</p> : null}
          </section>
        ) : null}
      </div>
      {open ? <MontricsRows address={open} onClose={() => set({ open: null })} /> : null}
    </>
  );
}
