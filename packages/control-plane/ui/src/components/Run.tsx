// What a run shows: its stage line (3.15), its log (3.16), its change (3.17) and its trace. TraceTimeline.tsx was deleted into this file.
// StageLine {steps?, onSelect?, attempt?}   steps: {name, state: "done"|"now"|"broke"|"idle", seconds?: number | null}[]; the default names are STEP_NAMES (Read the task, Plan, Build, Check, Hand over).
//   Engine names never show here. onSelect(i) jumps to that part of the log. attempt {n, of, items?: MenuItem[]} draws "Attempt 3 of 3" with a menu to open an earlier one, only when of is above 1.
// LogView {groups, running?, name?}   groups: {id, step, state, seconds?, lines: {text, time?, tone?: "bad"|"ok"|"warn"}[]}[]. Sticky head: search in the log, Follow (on while running, off when the person scrolls up),
//   Wrap, Copy, Download. Groups fold; a group that is running or failed starts open. Past 2000 lines only the lines on screen are drawn. The server already hides secrets.
// ChangeView {workId, pr?}   the one road of a change: it reads the road itself (lib/review.ts) and shows the files in reading order, each opening in place, its lines read page by page.
//   A file has a Read mark, generated and moved files fold, a tap on a line number opens a remark (a second tap makes a range), and ReviewEnd stands at the end.
//   pr.short is the word on a phone ("Pull request"). Unified by default, side by side from 1440 px by a switch; quiet stretches fold ("Show 20 more lines").
// PromiseList {items: {text, state: "proven"|"not"|"failed"|"unchecked"}[]}   the promises of a piece of work, the ones not proven first, each with its mark and word.
// RunMarks {source, run, tick?}: why Loki was held, and a person's right or wrong on it and on each reviewer note. The same marks as `loki improve mark`; no mark moves a label.
// TraceTimeline {source, run, tick?}, TraceView {t, runId}: the bars of a run's spans on one scale (agent, model call, outside act).
import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getRunTrace, getRunWhy, HttpError, postRunMark, type RunTrace, type RunWhy } from "../api";
import { useStops } from "../lib/data";
import { getEnvOfRun } from "../lib/envs";
import { safeHttpsHref } from "../lib/model";
import { getRemarks, getRoad, getRoadPatch, markRead, patchLines, type DiffLine, type Remark, type Remarks, type Road, type RoadFile, type RoadFold } from "../lib/review";
import { Button, Checkbox, CopyButton, IconButton, MenuButton, Segmented, Switch, vars, type MenuItem } from "./Controls";
import { RemarkBox, RemarkThread, ReviewEnd } from "./Explained";
import { Icon } from "./Icon";
import { usePhone } from "./Table";
import { Empty, ErrorNote, LineBar, Loading, durText, type LineState } from "./Status";

export const STEP_NAMES = ["Read the task", "Plan", "Build", "Check", "Hand over"] as const;
export type StepState = "done" | "now" | "broke" | "idle" | "skipped";
export interface Step { name: string; state: StepState; seconds?: number | null }

export function StageLine({ steps, onSelect, attempt }: { steps?: Step[]; onSelect?: (i: number) => void; attempt?: { n: number; of: number; items?: MenuItem[] } }) {
  const list: Step[] = steps ?? STEP_NAMES.map((name) => ({ name, state: "idle" as StepState }));
  const phone = usePhone(), road = useRef<HTMLDivElement>(null), now = list.findIndex((s) => s.state === "now");
  useEffect(() => { if (phone && now >= 0) road.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }); }, [phone, now]);
  return (
    <div data-testid="stage-line" ref={road}>
      <div className="lk-steps" role="group" aria-label="Steps">
        {list.map((s, i) => {
          return (
            <button key={s.name} type="button" className={s.state === "idle" || s.state === "skipped" ? "lk-tap" : `lk-tap is-${s.state}`} aria-current={s.state === "now" ? "step" : undefined} onClick={() => onSelect?.(i)}>
              <span>{s.name}</span>
              <span className="lk-took">{s.state === "broke" ? "Failed" : s.state === "now" && !s.seconds ? "Working" : ""}{s.state === "broke" && s.seconds ? ", " : ""}{s.seconds ? `${durText(s.seconds)}${s.state === "now" ? " so far" : ""}` : s.state === "skipped" ? "Skipped" : ""}</span>
            </button>
          );
        })}
      </div>
      {attempt && attempt.of > 1 ? <p className="lk-sm lk-f2 lk-line">Attempt {attempt.n} of {attempt.of}{attempt.items?.length ? <MenuButton kind="plain" small label="Open an earlier one" items={attempt.items} /> : null}</p> : null}
    </div>
  );
}

export type PromiseState = LineState;
const PROMISE: Record<PromiseState, string> = { proven: "Proven", not: "Not proven", failed: "Failed", unchecked: "" };
export function PromiseList({ items }: { items: { text: string; state: PromiseState }[] }) {
  const rank: Record<PromiseState, number> = { failed: 0, not: 1, unchecked: 2, proven: 3 };
  return (
    <ul className="lk-left" data-testid="promise-list">
      {[...items].sort((a, b) => rank[a.state] - rank[b.state]).map((p, i) => <li key={i}><LineBar state={p.state} /><span>{p.text}</span><span className="lk-f3 lk-sm">{PROMISE[p.state]}</span></li>)}
    </ul>
  );
}

const DIFF_LAYOUT = "loki-control-diff-layout";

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
        <Icon id={isOpen ? "down" : "right"} /><span>{g.step}</span>{g.state === "broke" ? <span>Failed</span> : null}<span className="lk-f3">{durText(g.seconds)}</span></button>,
    );
    y += HEAD_H;
    if (isOpen) {
      const from = big ? Math.max(0, Math.floor((view.top - y) / LINE_H) - 30) : 0, to = big ? Math.min(lines.length, Math.ceil((view.top + view.h - y) / LINE_H) + 30) : lines.length;
      if (big && from > 0) parts.push(<div key={`a${g.id}`} className="lk-spacer" style={vars({ "--h": `${from * LINE_H}px` })} />);
      for (let i = Math.max(0, from); i < to; i++) {
        const l = lines[i]!;
        parts.push(<div key={`${g.id}${i}`} className={`lk-log${wrap ? "" : " is-nowrap"}`}><span>{base + i + 1}</span><span>{l.time ?? ""}</span><span className={l.tone === "bad" ? "lk-name" : undefined}>{l.text}</span></div>);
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
        {running ? <Button kind="plain" small icon="dn" active={follow} aria-pressed={follow} aria-label="Follow the newest line" onClick={() => setFollow(!follow)}>Follow</Button> : null}
        <Button kind="plain" small active={wrap} aria-pressed={wrap} aria-label="Wrap long lines" onClick={() => setWrap(!wrap)}>Wrap</Button>
        <CopyButton text={all} label="Copy the log" small iconOnly />
        <IconButton label="Download the log" icon="get" small onClick={download} />
      </header>
      {parts}
      {shown.length === 0 ? <p className="lk-f3 lk-sm lk-pad">{q ? "No line matches." : "Nothing has been written yet."}</p> : null}
    </div>
  );
}

/* ---------- change ---------- */
type Chunk = { kind: "lines"; lines: DiffLine[] } | { kind: "fold"; lines: DiffLine[]; key: number };
const KEEP = 3, MORE = 20;
/** Unchanged stretches longer than the lines kept beside a change fold; "Show 20 more lines" opens the next 20 from the near end. shown holds how many of each stretch are open, by where the stretch starts. A line keep() names never folds. */
function fold(lines: DiffLine[], shown: Record<number, number>, keep?: (l: DiffLine) => boolean): Chunk[] {
  const out: Chunk[] = [], near = lines.map((_, i) => lines.slice(Math.max(0, i - KEEP), i + KEEP + 1).some((l) => l.sign !== " " || !!keep?.(l)));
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
interface LineHooks { onLine?: (l: DiffLine) => void; under?: (l: DiffLine) => ReactNode }
function LineNo({ l, onLine }: { l: DiffLine | null; onLine?: (l: DiffLine) => void }) {
  if (l && onLine && typeof l.n === "number") return <button type="button" className="lk-tap" aria-label={"Remark on line " + l.n} onClick={() => onLine(l)}>{l.n}</button>;
  return <span>{l?.n ?? ""}</span>;
}
function Unified({ lines, onLine, under, keep }: { lines: DiffLine[]; keep?: (l: DiffLine) => boolean } & LineHooks) {
  const [shown, setShown] = useState<Record<number, number>>({});
  return <>{fold(lines, shown, keep).map((c, ci) => (c.kind === "fold"
    ? <button key={ci} type="button" className="lk-fold" onClick={() => setShown({ ...shown, [c.key]: (shown[c.key] ?? 0) + MORE })}><Icon id="down" />Show {Math.min(MORE, c.lines.length)} more lines<span className="lk-f3">{c.lines.length} hidden</span></button>
    : c.lines.map((l, i) => <Fragment key={`${ci}-${i}`}><div className={`lk-dl${l.sign === "+" ? " is-add" : l.sign === "-" ? " is-del" : ""}`}><LineNo l={l} onLine={onLine} /><span>{l.sign === " " ? "" : l.sign}</span><span>{l.text}</span></div>{under?.(l)}</Fragment>)))}</>;
}
function Side({ lines, onLine, under }: { lines: DiffLine[] } & LineHooks) {
  const rows: [DiffLine | null, DiffLine | null][] = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i]!.sign === " ") { rows.push([lines[i]!, lines[i]!]); i++; continue; }
    const del: DiffLine[] = [], add: DiffLine[] = [];
    while (i < lines.length && lines[i]!.sign === "-") del.push(lines[i++]!);
    while (i < lines.length && lines[i]!.sign === "+") add.push(lines[i++]!);
    for (let k = 0; k < Math.max(del.length, add.length); k++) rows.push([del[k] ?? null, add[k] ?? null]);
  }
  return <>{rows.map(([a, b], i) => (
    <Fragment key={i}>
      <div className="lk-dl lk-sides">
        <div className={`lk-dl${a?.sign === "-" ? " is-del" : ""}`}><LineNo l={a} onLine={onLine} /><span>{a?.sign === "-" ? "-" : ""}</span><span>{a?.text ?? ""}</span></div>
        <div className={`lk-dl${b?.sign === "+" ? " is-add" : ""}`}><LineNo l={b} onLine={onLine} /><span>{b?.sign === "+" ? "+" : ""}</span><span>{b?.text ?? ""}</span></div>
      </div>
      {a && a !== b ? under?.(a) : null}
      {b ? under?.(b) : null}
    </Fragment>))}</>;
}

/** patchLines leaves a removed line without a number; a remark on it needs the number it had before, counted from the head of its hunk. */
function numbered(raw: readonly string[]): DiffLine[] {
  let old = 0;
  const heads = raw.filter((l) => l.startsWith("@@"));
  let h = 0;
  return patchLines(raw).map((l) => {
    if (l.n === null && l.sign === " ") {
      old = Number(/-(\d+)/.exec(heads[h++] ?? "")?.[1] ?? old);
      return l;
    }
    if (l.sign === "+") return l;
    const n = old++;
    return l.sign === "-" ? { ...l, n } : l;
  });
}
const sideOf = (l: DiffLine): "+" | "-" => (l.sign === "-" ? "-" : "+");
const sentence = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const counted = (n: number | null | undefined, mark: "+" | "-"): ReactNode => (typeof n === "number" ? <span className="lk-mono">{mark}{n}</span> : <span className="lk-f3">{mark} not measured</span>);

interface Opened { id: number; lines: string[]; more: number; next: number; page: number; loaded: boolean; busy: boolean; say: string | null }
type Pick = { path: string; side: "+" | "-"; from: number; to: number };

interface ChangeViewProps { workId: string | null; expectedHead?: string; mayReview?: boolean; pr?: { href: string; label: string; short?: string } }

export function ChangeView(props: ChangeViewProps) {
  return <ChangeRead key={JSON.stringify([props.workId, props.expectedHead])} {...props} />;
}

function ChangeRead({ workId, expectedHead, mayReview = false, pr }: ChangeViewProps) {
  const phone = usePhone();
  const [road, setRoad] = useState<Road | null>(null);
  const [remarks, setRemarks] = useState<Remarks | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [remarksErr, setRemarksErr] = useState<string | null>(null);
  const [loadingRoad, setLoadingRoad] = useState(true);
  const [loadingRemarks, setLoadingRemarks] = useState(true);
  // One element for the open remark box: moving it keeps the typed words when the range widens or the layout changes.
  const [boxHost] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const boxSlot = (el: HTMLDivElement | null): void => { if (el && boxHost && boxHost.parentNode !== el) el.appendChild(boxHost); };
  const [open, setOpen] = useState<Record<string, Opened>>({});
  const [mode, setLayout] = useState(() => { try { return localStorage.getItem(DIFF_LAYOUT) === "side" ? "side" : "unified"; } catch { return "unified"; } });
  const setMode = (v: string): void => { setLayout(v); try { localStorage.setItem(DIFF_LAYOUT, v); } catch { /* storage blocked: kept until the page closes */ } };
  const [onlySince, setOnlySince] = useState(false);
  const [showFold, setShowFold] = useState<Record<"generated" | "moved", boolean>>({ generated: false, moved: false });
  const [pick, setPick] = useState<Pick | null>(null);
  const [rowErr, setRowErr] = useState<Record<string, string>>({});
  const seq = useRef(0);
  const opened = useRef(0);
  const head = useRef<string | null>(null);

  const reload = (): void => {
    if (!workId) return;
    const mine = ++seq.current;
    setLoadingRoad(true);
    // The old remarks stay while they are read again, so a box with typed words is not taken away.
    setLoadingRemarks(true);
    // The remarks wait on the code host, so the files do not wait on them.
    getRemarks(workId).then((m) => {
      if (seq.current !== mine) return;
      setRemarks(m);
      setRemarksErr(null);
    }, (e: unknown) => {
      if (seq.current === mine) setRemarksErr(sentence(e));
    }).finally(() => { if (seq.current === mine) setLoadingRemarks(false); });
    getRoad(workId).then((r) => {
      if (seq.current !== mine) return;
      // Lines read at an older head are not the lines of this one.
      if (head.current !== r.head) {
        setOpen({});
        setPick(null);
        setRowErr({});
      }
      head.current = r.head;
      setRoad(r);
      setErr(null);
    }).catch((e: unknown) => {
      if (seq.current !== mine) return;
      setErr(sentence(e));
      if (e instanceof HttpError && [401, 403, 404].includes(e.status)) setRoad(null);
    }).finally(() => { if (seq.current === mine) setLoadingRoad(false); });
  };
  useEffect(() => {
    reload();
    return () => { seq.current++; };
  }, [workId]); // eslint-disable-line react-hooks/exhaustive-deps

  const link = pr ? <Button icon="ext" href={pr.href} target="_blank" rel="noopener noreferrer">{phone && pr.short ? pr.short : pr.label}</Button> : null;
  if (!workId) return <div data-testid="change-view"><p className="lk-f2">The change of this work is not on this Hub.</p>{link}</div>;
  const retry = <><Button small onClick={reload}>Try again</Button>{link}</>;
  if (!road) return <div data-testid="change-view">{err ? <ErrorNote what={err} action={retry} /> : <Loading what="Reading the change" rows={4} />}</div>;
  if (expectedHead && road.head !== expectedHead) return <div data-testid="change-view"><ErrorNote what="The current diff uses a different revision. Open the latest attempt or review the pull request." action={retry} /></div>;
  const canReview = mayReview && !!expectedHead && !!road.head && !err && !loadingRoad;
  const canRemark = canReview && !remarksErr && remarks?.can_remark === true;
  // What may hold typed words stays on the page during a read, and is off until the read allows it again.
  const holdsWords = mayReview && !!expectedHead && !!road.head;
  const boxShown = holdsWords && remarks?.can_remark === true;
  const boxLines = pick && boxShown && open[pick.path] ? numbered(open[pick.path]!.lines) : [];
  if (!road.files.length) return <div data-testid="change-view">{road.say ? <p className="lk-f2">{road.say}</p> : <Empty title="No files changed">Nothing in this change touches a file.</Empty>}{link}</div>;

  const folds: RoadFold[] = road.folds ?? [];
  const since = road.since ?? null;
  const only = onlySince && !!since;

  /** One page of a file. id ties an answer to the opening that asked for it, so an answer for a closed file is dropped. */
  const read = (path: string, id: number, from: number, sinceOnly: boolean): void => {
    const put = (change: (o: Opened) => Opened): void => setOpen((all) => (all[path]?.id === id ? { ...all, [path]: change(all[path]!) } : all));
    put((o) => ({ ...o, busy: true, say: null }));
    getRoadPatch(workId, path, from, sinceOnly).then((x) => {
      const pin = x as typeof x & { work_id?: string; head?: string | null };
      if (pin.work_id !== road.work_id || pin.head !== road.head) {
        put((o) => ({ ...o, lines: [], more: 0, loaded: true, busy: false, say: "This patch could not be matched to the displayed revision." }));
        setPick(null);
        return;
      }
      put((o) => {
      const delta = sinceOnly ? x.since?.lines : undefined;
      if (delta) return { ...o, lines: delta, more: 0, loaded: true, busy: false, say: x.say };
      if (!x.patch) return { ...o, loaded: true, busy: false, say: x.say ?? "This Hub holds no patch for this file. The pull request has it." };
      return { ...o, lines: [...o.lines, ...x.patch.lines], more: x.patch.more ?? 0, next: (x.patch.from ?? from) + x.patch.lines.length, page: x.patch.lines.length, loaded: true, busy: false, say: x.say };
      });
    }).catch((e: unknown) => put((o) => ({ ...o, busy: false, say: sentence(e), more: e instanceof HttpError && e.code === "not_allowed" ? 0 : o.more })));
  };
  const toggle = (f: RoadFile): void => {
    if (open[f.path]) {
      setOpen(({ [f.path]: _gone, ...rest }) => rest);
      if (pick?.path === f.path) setPick(null);
      return;
    }
    const id = ++opened.current;
    setOpen((all) => ({ ...all, [f.path]: { id, lines: [], more: 0, next: 0, page: 0, loaded: false, busy: true, say: null } }));
    read(f.path, id, 0, only && f.read === "changed");
  };

  /** The marks move at once; a refusal puts the named files back and stands under its row. */
  const mark = (key: string, body: { read: boolean } & ({ file: string } | { all: "generated" | "moved" }), paths: string[]): void => {
    if (!canReview || road.can_mark !== true) return;
    const before = new Map(road.files.filter((f) => paths.includes(f.path)).map((f) => [f.path, f]));
    const merge = (next: (f: RoadFile) => RoadFile): void => setRoad((r) => {
      if (!r || r.work_id !== road.work_id || r.head !== road.head) return r;
      const files = r.files.map(next);
      return { ...r, files, read: r.read && { ...r.read, n: files.filter((f) => f.read === "read").length } };
    });
    setRowErr(({ [key]: _gone, ...rest }) => rest);
    merge((f) => (before.has(f.path) ? { ...f, read: body.read ? "read" : "unread" } : f));
    markRead(workId, { ...body, head: road.head }).then((a) => {
      const got = new Map(a.files.map((f) => [f.path, f]));
      merge((f) => {
        const g = got.get(f.path);
        return g ? { ...f, read: g.read, read_at: g.read_at } : f;
      });
    }).catch((e: unknown) => {
      merge((f) => before.get(f.path) ?? f);
      if (head.current === road.head) setRowErr((all) => ({ ...all, [key]: sentence(e) }));
      if (e instanceof HttpError && e.code === "head_moved") reload();
    });
  };

  const thread = (m: Remark): ReactNode => canRemark ? <RemarkThread key={m.id} workId={workId} remark={m} onDone={reload} />
    : <p key={m.id} className="lk-long">{m.by}: {m.words}</p>;

  const row = (f: RoadFile): ReactNode => {
    const o = open[f.path];
    const lines = o ? numbered(o.lines) : [];
    const mine = (remarks?.rows ?? []).filter((m) => m.path === f.path);
    const onLineOf = (l: DiffLine): Remark[] => mine.filter((m) => typeof l.n === "number" && m.state !== "moved" && m.side === sideOf(l) && m.line_to === l.n);
    const drawn = new Set(lines.flatMap((l) => onLineOf(l).map((m) => m.id)));
    const onLine = canRemark ? (l: DiffLine): void => {
      const n = l.n as number;
      const side = sideOf(l);
      setPick((p) => (p && p.path === f.path && p.side === side ? { ...p, from: Math.min(p.from, n), to: Math.max(p.to, n) } : { path: f.path, side, from: n, to: n }));
    } : undefined;
    const under = (l: DiffLine): ReactNode => {
      const here = onLineOf(l);
      const box = !!pick && pick.path === f.path && pick.side === sideOf(l) && pick.to === l.n;
      if (!here.length && !box) return null;
      return <div>{here.map(thread)}{box && boxShown ? <div ref={boxSlot} /> : null}</div>;
    };
    const copy = (): string => lines.map((l) => `${l.sign}${l.text}`).join("\n");
    return (
      <li key={f.path}>
        {/* lk-files styles every button inside it, so it wraps the row button alone. */}
        <div className="lk-files">
          <button type="button" className="lk-line lk-tap" aria-expanded={!!o} onClick={() => toggle(f)}>
            <Icon id={o ? "down" : "right"} /><span className="lk-long lk-grow">{f.path}</span>{counted(f.added, "+")}{counted(f.removed, "-")}
          </button>
        </div>
        <div className="lk-line lk-under" role="group" aria-label={f.path}>
          <span className="lk-sm lk-f2 lk-long lk-grow">{[f.why, f.promise].filter(Boolean).join(". ")}</span>
          {f.read === "changed" ? <span className="lk-sm">Changed since you read it</span> : null}
          {road.can_mark !== undefined ? <Checkbox label="Read" checked={f.read === "read"} disabled={!canReview || road.can_mark !== true} onChange={(v) => mark(f.path, { file: f.path, read: v }, [f.path])} /> : null}
        </div>
        {rowErr[f.path] ? <p className="lk-sm lk-name" role="alert">{rowErr[f.path]}</p> : null}
        {mine.filter((m) => !drawn.has(m.id)).map(thread)}
        {o ? (
          <div className="lk-code" tabIndex={0} role="region" aria-label={f.path}>
            <header><span className="lk-long lk-grow">{f.path}</span>{lines.length ? <CopyButton text={copy} label="Copy the patch" iconOnly /> : null}</header>
            {!o.loaded && o.busy ? <Loading what="Reading the file" rows={4} /> : mode === "side" ? <Side lines={lines} onLine={onLine} under={under} /> : <Unified lines={lines} onLine={onLine} under={under} keep={(l) => onLineOf(l).length > 0} />}
            {o.say ? <p className="lk-f2 lk-pad" role="status">{o.say}</p> : null}
            {!o.loaded && !o.busy ? <><Button small onClick={() => read(f.path, o.id, o.next, only && f.read === "changed")}>Try again</Button>{link}</> : null}
            {o.loaded && o.more > 0 ? <Button small busy={o.busy} onClick={() => read(f.path, o.id, o.next, false)}>Show the next {Math.min(o.more, o.page)} lines</Button> : null}
          </div>
        ) : null}
      </li>
    );
  };

  const folded = (f: RoadFile): boolean => folds.some((x) => x.kind === f.kind);
  const changed = road.files.filter((f) => f.read === "changed");
  return (
    <div data-testid="change-view">
      {err ? <ErrorNote what={err} action={retry} /> : null}
      <div className="lk-line"><b className="lk-name">{road.files.length} file{road.files.length === 1 ? "" : "s"}</b>{counted(road.added, "+")}{counted(road.removed, "-")}<span className="lk-grow" />
        <span className="lk-wideonly"><Segmented label="Layout" value={mode} options={[{ value: "unified", label: "Unified" }, { value: "side", label: "Side by side" }]} onChange={setMode} /></span></div>
      {road.read ? <p className="lk-sm">{road.read.n} of {road.read.of} files read</p> : null}
      {typeof road.can_mark === "string" ? <p className="lk-sm lk-f2">{road.can_mark}</p> : null}
      {road.say ? <p className="lk-sm lk-f2">{road.say}</p> : null}
      {since ? <div className="lk-line"><span className="lk-sm">{since.say}</span><Switch label="Only what changed since I read" checked={onlySince} onChange={(v) => { setOnlySince(v); setOpen({}); setPick(null); }} /><span className="lk-sm">Only what changed since I read</span></div> : null}
      {only && !changed.length ? <p className="lk-f2">Nothing changed in the files you read.</p> : null}
      <ul>
        {(only ? changed : road.files.filter((f) => !folded(f))).map(row)}
        {only ? null : folds.map((x) => (
          <Fragment key={x.kind}>
            <li>
              <p className="lk-sm">{x.say}</p>
              <div className="lk-line">
                <Button small aria-expanded={showFold[x.kind]} aria-label={`${showFold[x.kind] ? "Hide these files" : "Show these files"}: ${x.say}`} onClick={() => setShowFold((s) => ({ ...s, [x.kind]: !s[x.kind] }))}>{showFold[x.kind] ? "Hide these files" : "Show these files"}</Button>
                {road.can_mark !== undefined ? <Button small aria-label={`Mark all as read: ${x.say}`} disabled={!canReview || road.can_mark !== true} onClick={() => mark(x.kind, { all: x.kind, read: true }, road.files.filter((f) => f.kind === x.kind).map((f) => f.path))}>Mark all as read</Button> : null}
              </div>
              {rowErr[x.kind] ? <p className="lk-sm lk-name" role="alert">{rowErr[x.kind]}</p> : null}
            </li>
            {showFold[x.kind] ? road.files.filter((f) => f.kind === x.kind).map(row) : null}
          </Fragment>))}
      </ul>
      {remarks?.host?.say && remarks.host.say !== remarks.verdict?.can ? <p className="lk-sm lk-f2">{remarks.host.say}</p> : null}
      {remarksErr ? <ErrorNote what={remarksErr} action={<Button small onClick={reload}>Try again</Button>} /> : !remarks ? <Loading what="Reading the remarks" rows={2} /> : null}
      {holdsWords && remarks && remarks.verdict.head === road.head ? <fieldset className="lk-aside" disabled={!canReview || !!remarksErr || loadingRemarks}><ReviewEnd workId={workId} road={road} remarks={remarks} onDone={reload} /></fieldset> : null}
      {pick && boxShown && boxHost && boxLines.length ? createPortal(
        <fieldset className="lk-aside" disabled={!canRemark || loadingRemarks}>
          <RemarkBox workId={workId} path={pick.path} side={pick.side} from={pick.from} to={pick.to} head={road.head} onDone={() => { setPick(null); reload(); }}
            quote={boxLines.filter((x) => sideOf(x) === pick.side && typeof x.n === "number" && x.n >= pick.from && x.n <= pick.to).map((x) => x.text)} />
        </fieldset>, boxHost, JSON.stringify([pick.path, pick.side])) : null}
    </div>
  );
}

/* ---------- trace ---------- */
type SpanView = RunTrace["spans"][number];
const laneClass = (k: SpanView["kind"]): string | undefined => (k === "model_call" ? "is-model" : k === "act" ? "is-act" : undefined);
const FIRST = 60; // a long run has hundreds of steps; the rest open on asking

// loaded on asking, so the run page does not pull in the runners page
const StopDialog = lazy(() => import("./Runners").then((m) => ({ default: m.StopEverything })));

/** Pure in its props. The bars sit on one shared scale: the earliest start to the latest end among the spans shown. */
export function TraceView({ t, runId, mayStop = false }: { t: RunTrace; runId: string; mayStop?: boolean }) {
  const [stopping, setStopping] = useState(false);
  const shown = t.spans.filter((s) => s.kind !== "run").sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Date.parse(b.end) - Date.parse(a.end));
  const [all, setAll] = useState(false);
  const rows = all ? shown : shown.slice(0, FIRST);
  const t0 = Math.min(...shown.map((s) => Date.parse(s.start))), t1 = Math.max(...shown.map((s) => Date.parse(s.end)));
  const span = Number.isFinite(t0) && t1 > t0 ? t1 - t0 : 1;
  const link = safeHttpsHref(t.link), sessions = shown.filter((s) => s.kind === "session");
  const recording = t.recording, tools = shown.filter((s) => s.kind === "tool").length;
  return (
    <div className="lk-trace" data-testid="trace">
      <p className="lk-sm lk-f3">{t.goal_id ? <>Goal <b>{t.goal_id}</b> / </> : null}Work <b>{t.work_id ?? "none"}</b> / run <b>{runId}</b> / session <b>{sessions.length === 0 ? "none recorded" : sessions[0]!.session ?? sessions[0]!.id}</b>{sessions.length > 1 ? ` and ${sessions.length - 1} more` : ""}</p>
      {recording ? (
        <p className="lk-sm lk-f2">
          <b>Recording</b>{" "}
          {recording.sequence === "gap" ? "The event sequence has gaps. Steps may be missing. " : recording.sequence === "unknown" ? "No events available. " : ""}
          {!recording.ended ? "No run end recorded. " : ""}
          {recording.tool_source === "none" ? "No tool record available." : <>
            {recording.tool_source === "outside_log" ? "Outside log" : "Session summaries only (up to five longest calls per session)"}
            {`. Tool calls in trace: ${tools}.`}{recording.tools_reported !== null && recording.tools_reported !== tools ? ` Sessions reported ${recording.tools_reported}.` : ""}
            {tools > 0 ? " Tool exits were not recorded." : ""}
          </>}
        </p>
      ) : null}
      {t.goal_id && mayStop ? <Button kind="harm" small onClick={() => setStopping(true)}>Stop this goal</Button> : null}
      {t.goal_id && stopping ? <Suspense fallback={null}><StopDialog scope={{ kind: "goal", target: t.goal_id, name: t.goal_id }} onClose={() => setStopping(false)} /></Suspense> : null}
      {shown.length === 0 ? <p className="lk-f2">This run recorded no steps yet.</p> : (
        <div role="group" aria-label="Timeline of the run: agents, model calls, checks and outside acts in order">
          {rows.map((s) => {
            const a = Date.parse(s.start), b = Date.parse(s.end);
            const left = Number.isFinite(a) ? Math.max(0, Math.min(100, ((a - t0) / span) * 100)) : 0;
            const wide = Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.min(100 - left, ((b - a) / span) * 100)) : 1;
            return (
              <div className="lk-sp" key={s.id} data-testid="trace-row">
                <span className="lk-cut">{s.name}{s.ok === false ? " (failed)" : s.ok === null ? " (outcome unknown)" : ""}</span>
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
interface TraceTimelineProps { source: string; run: string; tick?: unknown; allowStop?: boolean }
export function TraceTimeline({ source, run, tick, allowStop }: TraceTimelineProps) {
  // Preserve the last response across refreshes, never across runs or repositories.
  return <RunTimeline key={JSON.stringify([source, run])} source={source} run={run} tick={tick} allowStop={allowStop} />;
}

function RunTimeline({ source, run, tick, allowStop = true }: TraceTimelineProps) {
  const [t, setT] = useState<RunTrace | null>(null), [error, setError] = useState<string | null>(null), [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    getRunTrace(source, run).then((r) => { if (live) { setT(r); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [source, run, tick, retry]);
  const [env, setEnv] = useState<string | null>(null);
  const { mayStop } = useStops(tick, allowStop);
  useEffect(() => {
    let live = true;
    setEnv(null);
    getEnvOfRun(run).then((r) => { if (live) setEnv(r.say); }, () => undefined);
    return () => { live = false; };
  }, [run]);
  if (error) return <ErrorNote title="The trace could not be read" what={error} action={<Button small onClick={() => setRetry(n => n + 1)}>Try again</Button>} />;
  if (!t) return <Loading what="Reading the trace" rows={2} />;
  return <>{env ? <p className="lk-sm lk-f2">{env}</p> : null}<TraceView t={t} runId={run} mayStop={allowStop && mayStop} /></>;
}

/* ---------- marks ---------- */
export function MarksView({ why, busy, onMark }: { why: RunWhy; busy: boolean; onMark: (item: "blame" | number, mark: "right" | "wrong") => void }) {
  if (!why.local) return <p className="lk-f2 lk-sm">{why.say}</p>;
  if (!why.blame && !why.findings.length) return <p className="lk-f2 lk-sm">There is nothing to mark: nothing held this run, and the reviewer left no note.</p>;
  const press = (item: "blame" | number, now: "right" | "wrong" | null, about: string): ReactNode => why.can_mark ? (
    <div className="lk-line">
      {(["right", "wrong"] as const).map((m) => <Button key={m} small active={now === m} aria-pressed={now === m} disabled={busy} aria-label={`${m === "right" ? "Right" : "Wrong"}: ${about}`} onClick={() => onMark(item, m)}>{m === "right" ? "Right" : "Wrong"}</Button>)}
      {now ? <span className="lk-f2 lk-sm">Marked {now}</span> : null}
    </div>) : now ? <p className="lk-f2 lk-sm">Marked {now}</p> : null;
  const a = why.agreement;
  return (
    <div data-testid="run-marks">
      {why.blame ? <><p>{why.blame.say}</p>{press("blame", why.blame.mark, "why it was held")}</> : null}
      {why.findings.map((f) => <Fragment key={f.n}><p className="lk-sm">Reviewer note {f.n}: {f.say}</p>{press(f.n, f.mark, `reviewer note ${f.n}`)}</Fragment>)}
      <p className="lk-f3 lk-sm">Marked right in this repository: {a.blame.right} of {a.blame.n} reasons, {a.findings.right} of {a.findings.n} reviewer notes. A mark never changes a label.</p>
    </div>
  );
}
interface RunMarksProps { source: string; run: string; tick?: unknown }
export function RunMarks(props: RunMarksProps) {
  return <RunMarksRead key={JSON.stringify([props.source, props.run])} {...props} />;
}

function RunMarksRead({ source, run, tick }: RunMarksProps) {
  const [why, setWhy] = useState<RunWhy | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    getRunWhy(source, run).then((w) => { if (live) { setWhy(w); setError(null); } }, (e: unknown) => {
      if (!live) return;
      setWhy(null);
      setError(e instanceof HttpError && e.status === 404 ? null : sentence(e));
    });
    return () => { live = false; };
  }, [source, run, tick, retry]);
  const onMark = (item: "blame" | number, mark: "right" | "wrong"): void => {
    if (!why?.local || !why.can_mark || busy || error) return;
    setBusy(true); setError(null);
    postRunMark(source, run, item, mark).then(setWhy, (e: unknown) => { setWhy(null); setError(sentence(e)); }).finally(() => setBusy(false));
  };
  return <>{why ? <MarksView why={why} busy={busy} onMark={onMark} /> : null}{error ? <ErrorNote what={error} action={<Button small onClick={() => setRetry(n => n + 1)}>Try again</Button>} /> : null}</>;
}
