// What a run shows: its stage line (3.15), its log (3.16), its change (3.17) and its trace. TraceTimeline.tsx was deleted into this file.
// StageLine {steps?, onSelect?, attempt?}   steps: {name, state: "done"|"now"|"broke"|"idle", seconds?: number | null}[]; the default names are STEP_NAMES (Read the task, Plan, Build, Check, Hand over).
//   Engine names never show here. onSelect(i) jumps to that part of the log. attempt {n, of, items?: MenuItem[]} draws "Attempt 3 of 3" with a menu to open an earlier one, only when of is above 1.
// LogView {groups, running?, name?}   groups: {id, step, state, seconds?, lines: {text, time?, tone?: "bad"|"ok"|"warn"}[]}[]. Sticky head: search in the log, Follow (on while running, off when the person scrolls up),
//   Wrap, Copy, Download. Groups fold; a group that is running or failed starts open. Past 2000 lines only the lines on screen are drawn. The server already hides secrets.
// ChangeView {files, pr?, onOpenFile?, empty?}   files: {path, added, removed, mark?: "promise"|"risk", patch?: DiffLine[] | null}[]; patch undefined means loading, null means this Hub holds no patch.
//   pr.short is the word on a phone ("Pull request"). DiffLine: {n: number | string | null, sign: "+" | "-" | " ", text}. List sorts by size, risk or name. Unified by default, side by side from 1440 px by a switch; quiet stretches fold ("Show 20 more lines").
//   onOpenFile(i) is called when a file is opened or scrolled to, so a page loads it then. pr {href, label}: "Open the pull request". Copy patch copies the open file.
// PromiseList {items: {text, state: "proven"|"not"|"failed"|"unchecked"}[]}   the promises of a piece of work, the ones not proven first, each with its mark and word.
// TraceTimeline {source, run, tick?}, TraceView {t, runId}: the bars of a run's spans on one scale (agent, model call, outside act).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getRunTrace, type RunTrace } from "../api";
import { getEnvOfRun } from "../lib/envs";
import { safeHttpsHref } from "../lib/model";
import { Button, CopyButton, Dialog, IconButton, MenuButton, Segmented, vars, type MenuItem } from "./Controls";
import { Icon, type IconId, type Tone } from "./Icon";
import { usePhone } from "./Table";
import { Empty, ErrorNote, Loading, durText } from "./Status";

export const STEP_NAMES = ["Read the task", "Plan", "Build", "Check", "Hand over"] as const;
export type StepState = "done" | "now" | "broke" | "idle" | "skipped";
export interface Step { name: string; state: StepState; seconds?: number | null }
const STEP_ICON: Record<StepState, [IconId, Tone, boolean]> = { done: ["check", "f2", false], now: ["running", "ac", true], broke: ["x", "bad", false], idle: ["queued", "f3", false], skipped: ["dash", "f3", false] };

export function StageLine({ steps, onSelect, attempt }: { steps?: Step[]; onSelect?: (i: number) => void; attempt?: { n: number; of: number; items?: MenuItem[] } }) {
  const list: Step[] = steps ?? STEP_NAMES.map((name) => ({ name, state: "idle" as StepState }));
  const phone = usePhone(), road = useRef<HTMLDivElement>(null), now = list.findIndex((s) => s.state === "now");
  useEffect(() => { if (phone && now >= 0) road.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }); }, [phone, now]);
  return (
    <div data-testid="stage-line" ref={road}>
      <div className="lk-steps" role="group" aria-label="Steps">
        {list.map((s, i) => {
          const [icon, tone, spin] = STEP_ICON[s.state];
          return (
            <button key={s.name} type="button" className={s.state === "idle" || s.state === "skipped" ? "lk-tap" : `lk-tap is-${s.state}`} aria-current={s.state === "now" ? "step" : undefined} onClick={() => onSelect?.(i)}>
              <Icon id={icon} tone={tone} spin={spin} /><span>{s.name}</span>
              <span className="lk-took">{s.seconds ? `${durText(s.seconds)}${s.state === "now" ? " so far" : ""}` : s.state === "skipped" ? "Skipped" : "Not reached"}</span>
            </button>
          );
        })}
      </div>
      {attempt && attempt.of > 1 ? <p className="lk-sm lk-f2 lk-line">Attempt {attempt.n} of {attempt.of}{attempt.items?.length ? <MenuButton kind="plain" small label="Open an earlier one" items={attempt.items} /> : null}</p> : null}
    </div>
  );
}

export type PromiseState = "proven" | "not" | "failed" | "unchecked";
const PROMISE: Record<PromiseState, [IconId, Tone, string]> = { proven: ["check", "ok", "Proven"], not: ["half", "warn", "Not proven"], failed: ["x", "bad", "Failed"], unchecked: ["dash", "f3", ""] };
export function PromiseList({ items }: { items: { text: string; state: PromiseState }[] }) {
  const rank: Record<PromiseState, number> = { failed: 0, not: 1, unchecked: 2, proven: 3 };
  return (
    <ul className="lk-left" data-testid="promise-list">
      {[...items].sort((a, b) => rank[a.state] - rank[b.state]).map((p, i) => <li key={i}><Icon id={PROMISE[p.state][0]} tone={PROMISE[p.state][1]} /><span>{p.text}</span><span className="lk-f3 lk-sm">{PROMISE[p.state][2]}</span></li>)}
    </ul>
  );
}

/* ---------- log ---------- */
export interface LogLine { text: string; time?: string; tone?: "bad" | "ok" | "warn" }
export interface LogGroup { id: string; step: string; state: StepState; seconds?: number | null; lines: LogLine[] }
const LINE_H = 20, HEAD_H = 32, WINDOW_AFTER = 2000;
export function LogView({ groups, running = false, name = "Log" }: { groups: LogGroup[]; running?: boolean; name?: string }) {
  const [q, setQ] = useState(""), [wrap, setWrap] = useState(true), [follow, setFollow] = useState(running), [shut, setShut] = useState<Record<string, boolean>>({});
  const box = useRef<HTMLDivElement>(null), [view, setView] = useState({ top: 0, h: 600 });
  const open = (g: LogGroup): boolean => shut[g.id] === undefined ? g.state !== "done" || g === groups[groups.length - 1] : !shut[g.id];
  const lc = q.toLowerCase();
  const shown = useMemo(() => groups.filter((g) => g.state !== "idle" || g.lines.length).map((g) => ({ g, lines: lc ? g.lines.filter((l) => l.text.toLowerCase().includes(lc)) : g.lines })).filter((x) => !lc || x.lines.length), [groups, lc]);
  const total = shown.reduce((a, x) => a + x.lines.length, 0), big = total > WINDOW_AFTER;
  const all = (): string => shown.flatMap((x) => x.lines.map((l) => l.text)).join("\n");
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [follow, total]);
  const onScroll = (): void => {
    const el = box.current;
    if (!el) return;
    if (follow && el.scrollTop + el.clientHeight < el.scrollHeight - 40) setFollow(false);
    if (big) setView({ top: el.scrollTop, h: el.clientHeight });
  };
  let n = 0, y = 0;
  const parts: ReactNode[] = [];
  shown.forEach(({ g, lines }) => {
    const base = n, isOpen = open(g) || !!lc;
    parts.push(
      <button key={`h${g.id}`} type="button" className="lk-fold lk-tap" aria-expanded={isOpen} onClick={() => setShut({ ...shut, [g.id]: isOpen })}>
        <Icon id={isOpen ? "down" : "right"} /><span>{g.step}</span>{g.state === "broke" ? <Icon id="x" tone="bad" /> : null}<span className="lk-f3">{durText(g.seconds)}</span></button>,
    );
    y += HEAD_H;
    if (isOpen) {
      const from = big ? Math.max(0, Math.floor((view.top - y) / LINE_H) - 30) : 0, to = big ? Math.min(lines.length, Math.ceil((view.top + view.h - y) / LINE_H) + 30) : lines.length;
      if (big && from > 0) parts.push(<div key={`a${g.id}`} className="lk-spacer" style={vars({ "--h": `${from * LINE_H}px` })} />);
      for (let i = Math.max(0, from); i < to; i++) {
        const l = lines[i]!;
        parts.push(<div key={`${g.id}${i}`} className={`lk-log${wrap ? "" : " is-nowrap"}`}><span>{base + i + 1}</span><span>{l.time ?? ""}</span><span className={l.tone ? `lk-${l.tone}` : undefined}>{l.text}</span></div>);
      }
      if (big && to < lines.length) parts.push(<div key={`z${g.id}`} className="lk-spacer" style={vars({ "--h": `${(lines.length - to) * LINE_H}px` })} />);
      y += lines.length * LINE_H;
    }
    n += lines.length;
  });
  const download = (): void => {
    const url = URL.createObjectURL(new Blob([all()], { type: "text/plain" })), a = document.createElement("a");
    a.href = url; a.download = `${name.toLowerCase().replace(/\W+/g, "-")}.txt`; a.click(); URL.revokeObjectURL(url);
  };
  return (
    <div ref={box} className={`lk-code${big ? " lk-tall" : ""}`} tabIndex={0} role="region" aria-label={name} data-testid="log-view" onScroll={onScroll}>
      <header>
        <b className="lk-name">{name}</b>
        <span className="lk-local"><Icon id="search" /><input className="lk-in" type="search" enterKeyHint="search" placeholder="Search the log" aria-label="Search the log" value={q} onChange={(e) => setQ(e.target.value)} /></span>
        <span className="lk-grow" />
        {running ? <Button kind="plain" small icon="dn" active={follow} aria-label="Follow the newest line" onClick={() => setFollow(!follow)}>Follow</Button> : null}
        <Button kind="plain" small active={wrap} aria-label="Wrap long lines" onClick={() => setWrap(!wrap)}>Wrap</Button>
        <CopyButton text={all} label="Copy the log" small iconOnly />
        <IconButton label="Download the log" icon="get" small onClick={download} />
      </header>
      {parts}
      {shown.length === 0 ? <p className="lk-f3 lk-sm lk-pad">{q ? "No line matches." : "Nothing has been written yet."}</p> : null}
    </div>
  );
}

/* ---------- change ---------- */
export interface DiffLine { n: number | string | null; sign: "+" | "-" | " "; text: string }
export interface ChangeFile { path: string; added: number; removed: number; mark?: "promise" | "risk"; patch?: DiffLine[] | null }
type Chunk = { kind: "lines"; lines: DiffLine[] } | { kind: "fold"; lines: DiffLine[]; key: number };
const KEEP = 3, MORE = 20;
/** Unchanged stretches longer than the lines kept beside a change fold; "Show 20 more lines" opens the next 20 from the near end. shown holds how many of each stretch are open, by where the stretch starts. */
function fold(lines: DiffLine[], shown: Record<number, number>): Chunk[] {
  const out: Chunk[] = [], near = lines.map((_, i) => lines.slice(Math.max(0, i - KEEP), i + KEEP + 1).some((l) => l.sign !== " "));
  let i = 0;
  while (i < lines.length) {
    let j = i;
    while (j < lines.length && near[j] === near[i]) j++;
    const run = lines.slice(i, j);
    if (near[i] || run.length <= KEEP * 2) out.push({ kind: "lines", lines: run });
    else {
      const k = shown[i] ?? 0;
      if (k) out.push({ kind: "lines", lines: run.slice(0, k) });
      if (run.length > k) out.push({ kind: "fold", lines: run.slice(k), key: i });
    }
    i = j;
  }
  return out;
}
function Unified({ lines }: { lines: DiffLine[] }) {
  const [shown, setShown] = useState<Record<number, number>>({});
  return <>{fold(lines, shown).map((c, ci) => (c.kind === "fold"
    ? <button key={ci} type="button" className="lk-fold" onClick={() => setShown({ ...shown, [c.key]: (shown[c.key] ?? 0) + MORE })}><Icon id="down" />Show {Math.min(MORE, c.lines.length)} more lines<span className="lk-f3">{c.lines.length} hidden</span></button>
    : c.lines.map((l, i) => <div key={`${ci}-${i}`} className={`lk-dl${l.sign === "+" ? " is-add" : l.sign === "-" ? " is-del" : ""}`}><span>{l.n ?? ""}</span><span>{l.sign === " " ? "" : l.sign}</span><span>{l.text}</span></div>)))}</>;
}
function Side({ lines }: { lines: DiffLine[] }) {
  const rows: [DiffLine | null, DiffLine | null][] = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i]!.sign === " ") { rows.push([lines[i]!, lines[i]!]); i++; continue; }
    const del: DiffLine[] = [], add: DiffLine[] = [];
    while (i < lines.length && lines[i]!.sign === "-") del.push(lines[i++]!);
    while (i < lines.length && lines[i]!.sign === "+") add.push(lines[i++]!);
    for (let k = 0; k < Math.max(del.length, add.length); k++) rows.push([del[k] ?? null, add[k] ?? null]);
  }
  return <>{rows.map(([a, b], i) => (
    <div key={i} className="lk-dl lk-pair">
      <div className={`lk-dl${a?.sign === "-" ? " is-del" : ""}`}><span>{a?.n ?? ""}</span><span>{a?.sign === "-" ? "-" : ""}</span><span>{a?.text ?? ""}</span></div>
      <div className={`lk-dl${b?.sign === "+" ? " is-add" : ""}`}><span>{b?.n ?? ""}</span><span>{b?.sign === "+" ? "+" : ""}</span><span>{b?.text ?? ""}</span></div>
    </div>))}</>;
}
export function ChangeView({ files, pr, onOpenFile }: { files: ChangeFile[]; pr?: { href: string; label: string; short?: string }; onOpenFile?: (i: number) => void }) {
  const phone = usePhone();
  const [picking, setPicking] = useState(false);
  const [sort, setSort] = useState<"size" | "risk" | "name">("size"), [cur, setCur] = useState(0), [mode, setMode] = useState("unified");
  const order = useMemo(() => files.map((f, i) => ({ f, i })).sort((a, b) => sort === "name" ? a.f.path.localeCompare(b.f.path) : sort === "risk" ? (b.f.mark === "risk" ? 1 : 0) - (a.f.mark === "risk" ? 1 : 0) || (b.f.added + b.f.removed) - (a.f.added + a.f.removed) : (b.f.added + b.f.removed) - (a.f.added + a.f.removed)), [files, sort]);
  const f = files[Math.min(cur, files.length - 1)], add = files.reduce((a, x) => a + x.added, 0), del = files.reduce((a, x) => a + x.removed, 0);
  useEffect(() => { if (f) onOpenFile?.(Math.min(cur, files.length - 1)); }, [cur, files.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!f) return <Empty icon="file" title="No files changed">Nothing in this change touches a file.</Empty>;
  const patch = (): string => (f.patch ?? []).map((l) => `${l.sign}${l.text}`).join("\n");
  const list = (
    <>
      <MenuButton kind="plain" small label={`Sort by ${sort}`} items={(["size", "risk", "name"] as const).map((k) => ({ label: k[0]!.toUpperCase() + k.slice(1), checked: sort === k, onSelect: () => setSort(k) }))} />
      <ul className="lk-files">{order.map(({ f: x, i }) => (
        <li key={x.path}><button type="button" className="lk-tap" aria-current={i === cur ? "true" : undefined} onClick={() => { setCur(i); setPicking(false); }}>
          {x.mark ? <Icon id={x.mark === "risk" ? "alert" : "check"} tone={x.mark === "risk" ? "bad" : "ok"} /> : null}<span className={`${phone ? "lk-long" : "lk-cut"} lk-grow`}>{x.path}</span><span className="lk-ok">+{x.added}</span>{x.removed ? <span className="lk-bad">-{x.removed}</span> : null}</button></li>))}</ul>
    </>
  );
  return (
    <div data-testid="change-view">
      <div className="lk-line"><b className="lk-name">{files.length} file{files.length === 1 ? "" : "s"}</b><span className="lk-ok">+{add}</span><span className="lk-bad">-{del}</span><span className="lk-grow" />
        <span className="lk-wideonly"><Segmented label="Layout" value={mode} options={[{ value: "unified", label: "Unified" }, { value: "side", label: "Side by side" }]} onChange={setMode} /></span>
        {pr ? <Button icon="ext" href={pr.href} target="_blank" rel="noopener noreferrer">{phone && pr.short ? pr.short : pr.label}</Button> : null}<CopyButton text={patch} label="Copy the patch" iconOnly /></div>
      <div className="lk-diff">
        {phone ? (
          <Button onClick={() => setPicking(true)}><span className="lk-long">{f.path}</span> {order.findIndex((x) => x.f === f) + 1} of {files.length}</Button>
        ) : <div>{list}</div>}
        {phone && picking ? <Dialog title="Files" onClose={() => setPicking(false)}>{list}</Dialog> : null}
        <div className="lk-code" tabIndex={0} role="region" aria-label={f.path}>
          <header><span className="lk-long">{f.path}</span></header>
          {f.patch === undefined ? <Loading what="Reading the file" rows={4} /> : f.patch === null ? <p className="lk-f2 lk-pad">This Hub holds no patch for this file. The pull request has it.</p> : mode === "side" ? <Side lines={f.patch} /> : <Unified lines={f.patch} />}
        </div>
      </div>
    </div>
  );
}

/* ---------- trace ---------- */
type SpanView = RunTrace["spans"][number];
const laneClass = (k: SpanView["kind"]): string | undefined => (k === "model_call" ? "is-model" : k === "act" ? "is-act" : undefined);
const FIRST = 60; // a long run has hundreds of steps; the rest open on asking

/** Pure in its props. The bars sit on one shared scale: the earliest start to the latest end among the spans shown. */
export function TraceView({ t, runId }: { t: RunTrace; runId: string }) {
  const shown = t.spans.filter((s) => s.kind !== "run").sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Date.parse(b.end) - Date.parse(a.end));
  const [all, setAll] = useState(false);
  const rows = all ? shown : shown.slice(0, FIRST);
  const t0 = Math.min(...shown.map((s) => Date.parse(s.start))), t1 = Math.max(...shown.map((s) => Date.parse(s.end)));
  const span = Number.isFinite(t0) && t1 > t0 ? t1 - t0 : 1;
  const link = safeHttpsHref(t.link), sessions = shown.filter((s) => s.kind === "session");
  return (
    <div className="lk-trace" data-testid="trace">
      <p className="lk-sm lk-f3">{t.goal_id ? <>Goal <b>{t.goal_id}</b> / </> : null}Work <b>{t.work_id ?? "none"}</b> / run <b>{runId}</b> / session <b>{sessions.length === 0 ? "none recorded" : sessions[0]!.session ?? sessions[0]!.id}</b>{sessions.length > 1 ? ` and ${sessions.length - 1} more` : ""}</p>
      {shown.length === 0 ? <p className="lk-f2">This run recorded no steps yet.</p> : (
        <div role="group" aria-label="Timeline of the run: agents, model calls, checks and outside acts in order">
          {rows.map((s) => {
            const a = Date.parse(s.start), b = Date.parse(s.end);
            const left = Number.isFinite(a) ? Math.max(0, Math.min(100, ((a - t0) / span) * 100)) : 0;
            const wide = Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.min(100 - left, ((b - a) / span) * 100)) : 1;
            return (
              <div className="lk-sp" key={s.id} data-testid="trace-row">
                <span className="lk-cut">{s.name}{s.ok === false ? " (failed)" : s.ok === null ? " (not known yet)" : ""}</span>
                <span className="lk-lane"><i className={laneClass(s.kind)} style={vars({ "--l": left, "--w": wide })} /></span>
                <span className="lk-mono lk-f2">{durText((b - a) / 1000)}</span>
              </div>
            );
          })}
        </div>
      )}
      {rows.length < shown.length ? <Button kind="plain" small onClick={() => setAll(true)}>Show all {shown.length} steps</Button> : null}
      {t.missing.length > 0 ? <p className="lk-f2 lk-sm">{t.missing.join(" ")}</p> : null}
      {t.trace_id ? <p className="lk-sm lk-f3">Trace <span className="lk-mono">{t.trace_id}</span>.{" "}{link ? <a href={link} target="_blank" rel="noopener noreferrer">Open in your tracing tool</a> : "To open it in a tracing tool, set LOKI_TRACE_LINK to that tool's address for a trace id."}</p> : null}
    </div>
  );
}

/** tick: changes while the run is live, so the bars follow it; the last answer stays on screen while the next is read. */
export function TraceTimeline({ source, run, tick }: { source: string; run: string; tick?: unknown }) {
  const [t, setT] = useState<RunTrace | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getRunTrace(source, run).then((r) => { if (live) { setT(r); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [source, run, tick]);
  const [env, setEnv] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setEnv(null);
    getEnvOfRun(run).then((r) => { if (live) setEnv(r.say); }, () => undefined);
    return () => { live = false; };
  }, [run]);
  if (error) return <ErrorNote title="The trace could not be read" what={error} />;
  if (!t) return <Loading what="Reading the trace" rows={2} />;
  return <>{env ? <p className="lk-sm lk-f2">{env}</p> : null}<TraceView t={t} runId={run} /></>;
}
