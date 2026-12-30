// The one table (plan 3.4), the list row for a phone and a panel (3.5), the filter bar with saved views (3.8) and the bulk bar.
// DataTable<R> {label, columns, rows, rowId, sort?, onSort?, hrefOf?, onPeek?, onOpen?, openId?, select?, groups?, loading?, error?, empty?, flush?, wrap?, summary?}
//   columns: {key, label, w?, from?: 1280|1400|1920, num?, sortable?, cell(r, ctx)}. from is the window width a column shows from; while a panel stands beside the list (panel, else openId set; 1280 to 1919 px) the columns with a from are dropped.
//   The server sorts: sort {key, dir: "asc"|"desc"} only marks the head (aria-sort); onSort(key) asks the page to ask the server. No head is drawn as a button without onSort.
//   cell's ctx: {selected, slot(icon)}: slot puts the checkbox in the place of the row's icon on hover, focus, once anything is chosen and on touch, for a row that can be chosen (select.canSelect).
//   select: {ids: Set<string>, onChange(ids), canSelect?(r), column?: boolean}: column true draws a first checkbox column with select all.
//   groups: [{id, label, note?, count, rows, fold?: {open, onToggle}, action?}]: grouped rows under a head row; rows is then ignored.
//   hrefOf(r): the row's own address (its first link is used by Enter); onPeek(r): o opens it in the panel; openId marks the row that is open there.
//   A click on a row calls onPeek, else onOpen, else follows the row's first link.
//   loading: 8 skeleton rows after 200 ms; error and empty are the Status parts drawn in place of the body. Rows are fixed height; past 200 rows only the rows on screen are drawn.
//   onNeedMore(): called when the last rows come into view, so a page can ask the server for the next 100 by cursor.
//   summary(r): {mark?, icon?, title, facts, right?, href?} the same row as a two-line list row; used under 620 px instead of the table.
//   The naming column (the first with no w, else the first) keeps a readable width: when the table's own box is too narrow the other columns give way (squeeze), and past that the table scrolls inside its box.
//   Keys: j and k move (also with no row focused, unless a field, menu or dialog is in use: they step into the first table), Enter opens, x selects, Shift x selects a range, o opens in the panel. Arrow keys only scroll.
// Under 620 px a row that select can choose keeps a box beside it, so choosing in bulk works on a phone.
// ListRows / ListRow {href?, onClick?, mark?, icon?, title, facts?, right?, current?}: one line (lk-row1); mark is the seal of a piece of work (Mark), icon what kind of thing it is, and a row may have neither; facts is the muted part, right the label and age or one button.
// FilterBar {lead?, filters, search?, right?, compact?}: in the one-button form (compact, or a phone) lead and right are drawn in its sheet, under the filters; filters: {key, label, options: {value, label}[], value: string[], onChange(values), total?}[] (total above the options says "Showing 200 of 340"); search: {value, onChange, placeholder?}.
// ViewMenu {label, views: {id, label, href, current?}[], onSave?, onCopy?}: the saved views menu. BulkBar {count, children, onClear, note?}: replaces the toolbar while rows are selected.
// ColumnsMenu {columns: {key, label, on}[], onToggle(key)}. usePhone(): true under 620 px.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, isValidElement, type ReactNode } from "react";
import { Button, Dialog, Fold, MenuButton, Select, vars, type MenuItem, useMedia } from "./Controls";
import { MEDIA } from "../lib/touch";
import { Icon, type IconId, type Tone } from "./Icon";
import { Count } from "./Status";

export const usePhone = (): boolean => useMedia(MEDIA.phone);

function useWidth(): number {
  const [w, setW] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => { const f = (): void => setW(window.innerWidth); window.addEventListener("resize", f); f(); return () => window.removeEventListener("resize", f); }, []);
  return w;
}

export interface CellCtx { selected: boolean; slot: (icon: ReactNode) => ReactNode }
export interface Column<R> { key: string; label: string; w?: number; from?: 1280 | 1400 | 1920; num?: boolean; sortable?: boolean; cell: (r: R, ctx: CellCtx) => ReactNode }
export interface Group<R> { id: string; label: string; note?: string; count: number; rows: R[]; fold?: { open: boolean; onToggle: () => void }; action?: ReactNode }
export interface Summary { mark?: ReactNode; icon?: IconId; tone?: Tone; spin?: boolean; title: string; facts: string; right?: ReactNode; href?: string }
export interface Selection<R> { ids: Set<string>; onChange: (ids: Set<string>) => void; canSelect?: (r: R) => boolean; column?: boolean }
const WINDOW_AFTER = 200, OVER = 20;
/** NAME_MIN: the least width of the naming column; SHARE: the same for it and each other column with no w, when it has such neighbours; TIGHTEST: how far the other columns may shrink. */
const NAME_MIN = 220, SHARE = 160, TIGHTEST = 0.6, PICK = 52;
/** The column widths for a box of `room` px, or null while the columns' own widths leave the naming column enough. min: the table's width once it no longer fits.
 *  The first column (a state or a name) and a column with no label (buttons) keep their width. */
function squeeze<R>(cols: Column<R>[], room: number, pick: boolean): { w: (number | undefined)[]; min?: number } | null {
  const free = cols.filter((c) => !c.w).length, name = Math.max(0, cols.findIndex((c) => !c.w));
  const own = cols.map((c, i) => c.w ?? (i === name && free === 1 ? NAME_MIN : SHARE)), least = Math.min(NAME_MIN, own[name] ?? 0);
  const gives = cols.map((c, i) => i !== name && i !== 0 && c.label !== "");
  const sum = (ws: number[]): number => ws.reduce((a, b) => a + b, pick ? PICK : 0);
  if (!room || sum(own) <= room) return null;
  const soft = own.reduce((a, w, i) => a + (gives[i] ? w : 0), 0), firm = sum(own.map((w, i) => (i === name ? least : gives[i] ? 0 : w)));
  const k = soft ? Math.min(1, Math.max(TIGHTEST, (room - firm) / soft)) : 1;
  const ws = own.map((w, i) => (i === name ? least : gives[i] ? Math.floor(w * k) : w)), min = sum(ws);
  return min > room ? { w: ws, min } : { w: ws.map((w, i) => (i === name ? undefined : w)) }; // the naming column takes what is left
}
const FIELD = "input:not([type=checkbox]),textarea,select,[contenteditable]";

export function DataTable<R>({ label, columns, rows, rowId, sort, onSort, hrefOf, onPeek, onOpen, openId, select, groups, loading, error, empty = <p className="lk-pad lk-f2" role="status">No rows to show.</p>, flush, wrap, summary, onNeedMore, panel, figures, loadingSay = "Loading" }: {
  label: string; columns: Column<R>[]; rows: R[]; rowId: (r: R) => string; sort?: { key: string; dir: "asc" | "desc" }; onSort?: (key: string) => void;
  hrefOf?: (r: R) => string; onPeek?: (r: R) => void; onOpen?: (r: R) => void; openId?: string | null; select?: Selection<R>; groups?: Group<R>[];
  loading?: boolean; /** what a screen reader hears while it loads */ loadingSay?: string; error?: ReactNode; empty?: ReactNode; flush?: boolean; wrap?: boolean; summary?: (r: R) => Summary; onNeedMore?: () => void; panel?: boolean; /** a table of figures: it keeps its columns, scrolls in its own box and pins the first one */ figures?: boolean;
}) {
  const width = useWidth();
  const phone = usePhone(), wrapRef = useRef<HTMLDivElement>(null), anchor = useRef<string | null>(null);
  const [win, setWin] = useState({ a: 0, b: 80 }), rowH = useRef(40);
  const [room, setRoom] = useState(0), narrow = columns.filter((c) => !c.from), cards = phone && !summary && !figures && !select && narrow.length > 3, drawn = !error && !cards && !(phone && summary);
  // Read before the first paint, so the widths never jump. The box is as wide as its page whatever the table does, so a new width cannot start a loop.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el || el.closest(".lk-xscroll")) return; // that box already scrolls its table
    const read = (): void => setRoom(el.clientWidth);
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [drawn]);
  const all = groups ? groups.flatMap((g) => g.rows) : rows;
  const virtual = !groups && !phone && all.length > WINDOW_AFTER;
  const chosen = select?.ids ?? new Set<string>();
  const can = (r: R): boolean => !select || !select.canSelect || select.canSelect(r);
  const toggle = (r: R, on: boolean, range = false): void => {
    if (!select) return;
    const next = new Set(chosen), id = rowId(r);
    if (range && anchor.current) {
      const ids = all.map(rowId), a = ids.indexOf(anchor.current), b = ids.indexOf(id);
      if (a >= 0 && b >= 0) for (const r2 of all.slice(Math.min(a, b), Math.max(a, b) + 1)) if (can(r2)) next.add(rowId(r2));
    } else if (on) next.add(id); else next.delete(id);
    anchor.current = id;
    select.onChange(next);
  };
  useEffect(() => {
    const table = wrapRef.current;
    if (!table) return;
    const box = table.closest<HTMLElement>(".lk-scroll") ?? table;
    const first = table.querySelector<HTMLElement>("tbody tr[data-row]");
    if (first && first.offsetHeight) rowH.current = first.offsetHeight;
    const onScroll = (): void => {
      if (!virtual) return;
      const offset = box === table ? box.scrollTop : box.getBoundingClientRect().top - table.getBoundingClientRect().top;
      const h = rowH.current, a = Math.min(all.length, Math.max(0, Math.floor(offset / h) - OVER));
      const b = Math.max(a, Math.min(all.length, Math.ceil((offset + box.clientHeight) / h) + OVER));
      setWin((w) => (w.a === a && w.b === b ? w : { a, b }));
      if (onNeedMore && b >= all.length - OVER) onNeedMore();
    };
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement;
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || !(t instanceof Element) || t.closest(FIELD)) return;
      const owner = t.closest("[data-testid=data-table]");
      if (owner && owner !== table) return;
      // From outside this table only j and k are heard, and only by the first table on the page: a fresh page has no row focused yet.
      if (!table.contains(t) && ((e.key !== "j" && e.key !== "k") || e.defaultPrevented || t.closest(`[data-testid=data-table],[role=menu],[role=listbox],dialog`)
        || document.querySelector("dialog[open]") || !table.contains(document.querySelector("tbody tr[data-row]")))) return;
      const trs = Array.from(table.querySelectorAll<HTMLElement>("tbody tr[data-row]")).filter((tr) => tr.closest("[data-testid=data-table]") === table), cur = t.closest<HTMLElement>("tr[data-row]"), at = cur ? trs.indexOf(cur) : -1;
      const row = cur && at >= 0 ? all.find((r) => rowId(r) === cur.dataset.row) : undefined;
      const k = e.key.toLowerCase();
      if (k === "j" || k === "k") { e.preventDefault(); trs[Math.max(0, Math.min(trs.length - 1, at + (k === "j" ? 1 : -1)))]?.focus(); }
      else if (!row || !cur) return;
      else if (k === "enter" && t === cur) { e.preventDefault(); if (onOpen) onOpen(row); else cur.querySelector<HTMLAnchorElement>("a")?.click(); }
      else if (k === "o") { e.preventDefault(); onPeek?.(row); }
      else if (k === "x" && select && can(row)) { e.preventDefault(); toggle(row, !chosen.has(rowId(row)), e.shiftKey); }
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("keydown", onKey);
    onScroll();
    return () => { box.removeEventListener("scroll", onScroll); document.removeEventListener("keydown", onKey); };
    // the handlers read the latest props on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  const act = onPeek ?? onOpen;
  // inside a section an empty table is its one line, with no head above it
  if (!loading && !error && all.length === 0 && !groups?.length && isValidElement<{ small?: boolean }>(empty) && empty.props.small) return empty;
  // a phone has no room for more than three columns: a table with no rows of its own is drawn as a title, a grey line and its buttons
  if (cards) {
    const block = (r: R): ReactNode => {
      const id = rowId(r), ctx: CellCtx = { selected: false, slot: (icon) => icon }, [head, ...rest] = narrow.map((c) => ({ key: c.key, label: c.label, v: c.cell(r, ctx) }));
      const shown = rest.filter((c) => c.v !== null && c.v !== undefined && c.v !== false && c.v !== ""), acts = shown.filter((c) => !c.label);
      const open = (el: HTMLElement): void => { if (act) act(r); else if (hrefOf) el.querySelector("a")?.click(); };
      return (
        <div key={id} className="lk-block" data-testid="row" data-row={id} tabIndex={act || hrefOf ? 0 : undefined}
          onClick={(e) => { if (!(e.target as HTMLElement).closest("a,button,input,label,summary")) open(e.currentTarget); }} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(e.currentTarget); }}>
          <div className="lk-name">{head!.v}</div>
          <div className="lk-xs lk-f3">{shown.filter((c) => c.label).map((c) => <div key={c.key}>{c.label}: {c.v}</div>)}</div>
          {acts.length ? <div className="lk-door">{acts.map((c) => <Fragment key={c.key}>{c.v}</Fragment>)}</div> : null}
        </div>
      );
    };
    if (loading) return <Skeleton say={loadingSay} />;
    if (error) return <>{error}</>;
    if (all.length === 0) return <>{empty}</>;
    return <ListRows label={label}>{groups ? groups.map((g) => <Fragment key={g.id}><ListGroup label={g.label} count={g.count} action={g.action} fold={g.fold} />{g.fold && !g.fold.open ? null : g.rows.map(block)}</Fragment>) : rows.map(block)}</ListRows>;
  }
  if (phone && summary) {
    const one = (r: R): ReactNode => {
      const s = summary(r), id = rowId(r), line = <ListRow key={id} href={s.href ?? hrefOf?.(r)} onClick={act && !s.href && !hrefOf ? () => act(r) : undefined} mark={s.mark} icon={s.icon} tone={s.tone} spin={s.spin} title={s.title} facts={s.facts} right={s.right} />;
      // a row that can be chosen has its box beside it, never inside its link
      return select && can(r) ? <div key={id} className="lk-pickrow"><label className="lk-tap"><input type="checkbox" className="lk-box" checked={chosen.has(id)} aria-label={`Select ${s.title}`} onChange={(e) => toggle(r, e.target.checked)} /></label>{line}</div> : line;
    };
    if (loading) return <Skeleton say={loadingSay} />;
    if (error) return <>{error}</>;
    if (all.length === 0) return <>{empty}</>;
    return <ListRows label={label}>{groups ? groups.map((g) => <Fragment key={g.id}><ListGroup label={g.label} count={g.count} action={g.action} fold={g.fold} />{g.fold && !g.fold.open ? null : g.rows.map(one)}</Fragment>) : rows.map(one)}</ListRows>;
  }
  if (error) return <>{error}</>;

  const beside = (panel ?? openId != null) && width >= 1280 && width < 1920;
  const cols = columns.filter((c) => !c.from || (width >= c.from && !beside)), pick = !!select?.column;
  const allIds = all.filter(can).map(rowId), nSel = allIds.filter((i) => chosen.has(i)).length;
  const span = cols.length + (pick ? 1 : 0), tight = phone || figures ? null : squeeze(cols, room, pick);
  const aria = (c: Column<R>): "ascending" | "descending" | undefined => (sort?.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined);
  const row = (r: R): ReactNode => {
    const id = rowId(r), on = chosen.has(id), canPick = !!select && can(r);
    const ctx: CellCtx = { selected: on, slot: (icon) => (canPick ? <span className="lk-slot">{icon}<label className="lk-tap" onClick={(e) => e.stopPropagation()}><input type="checkbox" className="lk-box" checked={on} aria-label={`Select: ${label} row`} onChange={(e) => toggle(r, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)} /></label></span> : icon) };
    return (
      <tr key={id} data-row={id} data-testid="row" tabIndex={-1} className={`${act || hrefOf ? "lk-go" : ""}${on ? " is-sel" : ""}${openId === id ? " is-open" : ""}`}
        onClick={(e) => { if ((e.target as HTMLElement).closest("a,button,input,label,summary")) return; if (act) act(r); else if (hrefOf) e.currentTarget.querySelector("a")?.click(); }}>
        {pick ? <td>{can(r) ? <label className="lk-tap" onClick={(e) => e.stopPropagation()}><input type="checkbox" className="lk-box" checked={on} aria-label={`Select a row of ${label}`} onChange={(e) => toggle(r, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)} /></label> : null}</td> : null}
        {cols.map((c) => { const v = c.cell(r, ctx); return <td key={c.key} className={c.num ? "lk-num" : undefined} title={typeof v === "string" ? v : undefined}>{v}</td>; })}
      </tr>
    );
  };
  const spacer = (h: number): ReactNode => (h > 0 ? <tr aria-hidden="true"><td colSpan={span} className="lk-spacer" style={vars({ "--h": `${h}px` })} /></tr> : null);
  const body: ReactNode = loading
    ? Array.from({ length: 8 }, (_, i) => <tr key={i} className="lk-skrow"><td colSpan={span}><i /></td></tr>)
    : groups
      ? groups.map((g) => (
        <Fragment key={g.id}>
          <tr className="lk-grouphead"><td colSpan={span}><span className="lk-line">
            {g.fold ? <button type="button" aria-expanded={g.fold.open} onClick={g.fold.onToggle}><Icon id={g.fold.open ? "down" : "right"} />{g.label} <span className="lk-f3">{g.count}</span></button> : <>{g.label} <span className="lk-f3">{g.count}</span>{g.note ? <span className="lk-f3 lk-xs">{g.note}</span> : null}</>}
            {g.action ? <><span className="lk-grow" />{g.action}</> : null}</span></td></tr>
          {g.fold && !g.fold.open ? null : g.rows.map(row)}
        </Fragment>))
      : virtual ? <>{spacer(win.a * rowH.current)}{rows.slice(win.a, win.b).map(row)}{spacer((rows.length - Math.min(win.b, rows.length)) * rowH.current)}</> : rows.map(row);
  return (
    <div ref={wrapRef} data-testid="data-table" {...(figures || tight?.min ? { className: figures ? "lk-xscroll lk-pin" : "lk-wider", tabIndex: 0, role: "group", "aria-label": `${label}, scrolls sideways` } : {})}>
      <table style={tight?.min ? vars({ "--min": `${tight.min}px` }) : undefined} className={`lk-table${tight ? " lk-tight" : ""}${flush ? " lk-flush" : ""}${!virtual && (wrap || (!figures && !tight)) ? " lk-wrap" : ""}${chosen.size ? " is-picking" : ""}`} aria-label={label} aria-rowcount={all.length}>
        <colgroup>{pick ? <col width={PICK} /> : null}{cols.map((c, i) => <col key={c.key} width={phone ? undefined : tight ? tight.w[i] : c.w} />)}</colgroup>
        <thead className={groups && !(onSort && cols.some((c) => c.sortable && c.label)) ? "lk-sr" : undefined}><tr>
          {pick ? <th scope="col"><label className="lk-tap"><input type="checkbox" className="lk-box" aria-label="Select all rows" checked={allIds.length > 0 && nSel === allIds.length} ref={(el) => { if (el) el.indeterminate = nSel > 0 && nSel < allIds.length; }} onChange={(e) => select?.onChange(e.target.checked ? new Set(allIds) : new Set())} /></label></th> : null}
          {cols.map((c) => (
            <th key={c.key} scope="col" title={tight && c.label ? c.label : undefined} className={c.num ? "lk-num" : undefined} aria-sort={aria(c)}>
              {c.sortable && onSort && c.label ? <button type="button" aria-label={`${c.label}, change sort order`} onClick={() => onSort(c.key)}>{c.label}{sort?.key === c.key ? <Icon id={sort.dir === "asc" ? "up" : "dn"} /> : null}</button> : c.label || <span className="lk-sr">Actions</span>}
            </th>))}
        </tr></thead>
        <tbody className={loading ? "lk-delay" : undefined}>{body}</tbody>
      </table>
      {loading ? <span className="lk-sr" role="status">{loadingSay}</span> : empty && all.length === 0 ? empty : null}
    </div>
  );
}
const Skeleton = ({ say }: { say: string }): ReactNode => <div className="lk-skel" role="status"><span className="lk-sr">{say}</span>{Array.from({ length: 8 }, (_, i) => <i key={i} />)}</div>;

/* ---------- list rows ---------- */
export function ListRows({ label, children }: { label: string; children: ReactNode }) {
  return <div className="lk-rows" data-testid="list-rows" data-label={label}>{children}</div>;
}
export const ListGroup = ({ label, count, action, fold }: { label: string; count?: number; action?: ReactNode; fold?: Group<unknown>["fold"] }) => {
  const head = <h2 className={action ? "lk-list-head lk-grow lk-long" : "lk-list-head"}>{fold ? <Fold label={label} count={count} open={fold.open} onToggle={fold.onToggle} /> : <>{label}{count !== undefined ? <> <span className="lk-f3">{count}</span></> : null}</>}</h2>;
  // the action sits beside the heading, not inside it, so what it opens does not take the heading's type
  return action ? <div className="lk-line">{head}{action}</div> : head;
};
/** One row in one line: the seal, the title (cut), the muted part, then what stands at the right. current: the row whose piece is open beside the list. */
export function ListRow({ href, onClick, mark: seal, icon, tone, spin, title, facts, right, current }: { href?: string; onClick?: () => void; mark?: ReactNode; icon?: IconId; tone?: Tone; spin?: boolean; title: string; facts?: string; right?: ReactNode; current?: boolean }) {
  const end = right ?? (href || onClick ? <Icon id="right" /> : null);
  const body = <>{seal ?? (icon ? <Icon id={icon} tone={tone} spin={spin} /> : null)}<span className="lk-row1-t" title={title}>{title}</span>{facts ? <span className="lk-row1-m" title={facts}>{facts}</span> : null}{end ? <span className="lk-row1-r">{end}</span> : null}</>;
  const mark = { className: "lk-row1", "data-testid": "list-row", "aria-current": current ? ("true" as const) : undefined };
  if (href) return <a {...mark} href={href}>{body}</a>;
  if (onClick) return <button type="button" {...mark} onClick={onClick}>{body}</button>;
  return <div {...mark}>{body}</div>;
}

/* ---------- toolbar ---------- */
export interface FilterDef { key: string; label: string; options: { value: string; label: string }[]; value: string[]; onChange: (v: string[]) => void; total?: number }
export function FilterBar({ lead, filters, search, right, compact }: { lead?: ReactNode; filters: FilterDef[]; search?: { value: string; onChange: (v: string) => void; placeholder?: string }; right?: ReactNode; compact?: boolean }) {
  const [dlg, setDlg] = useState(false), phone = usePhone();
  const small = compact || phone, on = filters.filter((f) => f.value.length);
  const nameOf = (f: FilterDef): string => f.value.map((v) => f.options.find((o) => o.value === v)?.label ?? v).join(", ");
  const field = search ? (
    <span className="lk-local"><Icon id="search" /><input className="lk-in" type="search" inputMode="search" enterKeyHint="search" autoCapitalize="none" placeholder={search.placeholder ?? "Search in list"} aria-label={search.placeholder ?? "Search in list"} value={search.value} onChange={(e) => search.onChange(e.target.value)} /></span>
  ) : null;
  return (
    <div className={`lk-bar${small ? " lk-even" : ""}`} data-testid="filter-bar">
      {small ? null : lead}
      {small ? <Button icon="filter" onClick={() => setDlg(true)}>Filter{on.length ? <Count n={on.length} /> : null}</Button>
        : filters.map((f) => (f.value.length
          ? <span key={f.key} className="lk-token">{f.label}: {nameOf(f)}<button type="button" aria-label={`Remove the filter ${f.label}`} onClick={() => f.onChange([])}><Icon id="x" /></button></span>
          : <MenuButton key={f.key} label={f.label} kind="plain" items={[...(f.total && f.total > f.options.length ? [{ group: `Showing ${f.options.length} of ${f.total}. Search to find the rest.` }] : []), ...f.options.map((o) => ({ label: o.label, checked: false, onSelect: () => f.onChange([o.value]) }))]} />))}
      {field}
      {small ? null : <><span className="lk-grow" />{right}</>}
      {dlg ? (
        <Dialog title="Filters" slim onClose={() => setDlg(false)} foot={<><Button onClick={() => { filters.forEach((f) => f.onChange([])); setDlg(false); }}>Clear filters</Button><Button kind="main" onClick={() => setDlg(false)}>Show</Button></>}>
          {filters.map((f) => <div key={f.key} className="lk-field"><span className="lk-label">{f.label}</span><Select label={f.label} value={f.value[0] ?? null} placeholder="Any" options={f.options} onChange={(v) => f.onChange([v])} /></div>)}
          {small && (lead || right) ? <div className="lk-bar">{lead}{right}</div> : null}
        </Dialog>) : null}
    </div>
  );
}
export function ViewMenu({ label, views, onSave, onCopy }: { label: string; views: { id: string; label: string; href: string; current?: boolean }[]; onSave?: () => void; onCopy?: () => void }) {
  const items: MenuItem[] = [...views.map((v) => ({ label: v.label, href: v.href, checked: !!v.current })), "line", { label: "Save view", icon: "save" as IconId, onSelect: onSave }, { label: "Copy link", icon: "copy" as IconId, onSelect: onCopy }];
  return <MenuButton kind="plain" icon="save" label={label} items={items} chevron />;
}
export function BulkBar({ count, children, onClear, note }: { count: number; children: ReactNode; onClear: () => void; note?: string }) {
  return <div className="lk-bar lk-bulk" data-testid="bulk-bar"><b className="lk-name">{count} selected</b>{children}<Button kind="plain" onClick={onClear}>Clear</Button>{note ? <span className="lk-sm lk-f2 lk-cut" title={note}>{note}</span> : null}</div>;
}
export function ColumnsMenu({ columns, onToggle }: { columns: { key: string; label: string; on: boolean }[]; onToggle: (key: string) => void }) {
  return <MenuButton kind="plain" icon="cols" label="Columns" items={columns.map((c) => ({ label: c.label, checked: c.on, onSelect: () => onToggle(c.key) }))} />;
}
