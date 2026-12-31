// The numbers of the Hub: the tile (3.18), the column chart and the bar list (3.19), drawn as svg with no outside library. The browser counts nothing here: heights come from the numbers given.
// Tile {label, value?, state?, href?, change?, sample?}   state: "value" (default) | "said" (the value is a sentence the server sent, drawn smaller) | "few" ("Too few to say", with sample under it) | "missing" ("not measured") | "loading" | "error".
//        change is the move against the period before, signed in its words ("+6 against the 30 days before"); sample is the size ("median of 41"). A tile with href is a link to the rows behind it; a zero is a plain 0.
// Tiles {children, flat?}   a row of tiles split by thin lines: four at 1440, six from 1920, two on a phone. flat drops the line above it.
// Columns {aria, series, items, onOpen, column?, size?: "page"|"panel"}   one row of bars for each series, its name written above it and the figures above the bars, all rows on one scale: nothing has to be told apart
//        by colour, so there is no legend. The bars are ink; the column under the pointer, in focus or picked by a tap turns violet. Under 5 columns with data there is no chart: the same numbers show as a table.
//        A column with partial is the week still running: an outline. Every bar is a button that opens its rows (onOpen(rows)); on a touch screen a tap picks a column, writes its sentence under the chart, and a second
//        tap on a bar opens its rows. "The same as a table" stays under the chart.
// Bars {items, onOpen, aria}   a list of bars, longest first as given; the server sorts and cuts. Each bar is a button; the count at the right is the number of rows it opens.
import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DataTable, usePhone, type Column } from "./Table";
import { useTouch } from "../lib/touch";
import { Loading } from "./Status";
import { vars } from "./Controls";

export function Tile({ label, value, state = "value", href, change, sample }: {
  label: string; value?: ReactNode; state?: "value" | "said" | "few" | "missing" | "loading" | "error"; href?: string;
  change?: string; sample?: string;
}) {
  const body = state === "loading" ? <Loading what={`Reading ${label}`} rows={2} shape="tiles" /> : (
    <>
      <span className="lk-label">{label}</span>
      {state === "few" ? <b className="lk-few">Too few to say</b> : state === "missing" ? <b className="lk-few lk-f3">not measured</b> : state === "error" ? <b className="lk-few lk-f3">could not be read</b> : state === "said" ? <b className="lk-few">{value}</b> : <b>{value}</b>}
      {change || sample ? <span className="lk-xs lk-f3 lk-line">{change && state === "value" ? change : null}{change && sample && state === "value" ? " · " : null}{sample}</span> : null}
    </>
  );
  return href && state !== "loading" ? <a href={href} data-testid="tile">{body}</a> : <div data-testid="tile">{body}</div>;
}
export const Tiles = ({ children, flat }: { children: ReactNode; flat?: boolean }) => <div className={`lk-tiles${Children.toArray(children).length === 5 ? " lk-five" : ""}${flat ? " lk-flat" : ""}`} data-testid="tiles">{children}</div>;

export interface ColumnSeries { name: string }
/** One column: its label, and one segment per series (in the order of the series) with the words to print and the address of its rows. */
export interface ColumnItem { key: string; label: string; note?: string; partial?: boolean; segments: { value: number; text: string; rows: string }[]; /** a part of the first series counted on its own: drawn in its own row, never added to it */ beside?: { value: number; text: string; rows: string } }

function useBox(enabled: boolean): [React.RefObject<HTMLDivElement | null>, { w: number; h: number }] {
  const ref = useRef<HTMLDivElement>(null), [box, set] = useState({ w: 640, h: 248 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = (): void => set((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled]);
  return [ref, box];
}
const sum = (it: ColumnItem): number => it.segments.reduce((a, s) => a + s.value, 0);
/** The height of a row's name, of the figures over its bars, and of the dates under the last row. */
const NAME = 18, FIG = 16, DATES = 22;

export function Columns({ aria, series, items, onOpen, column = "Week from", size = "page", besideName }: { besideName?: string; aria: string; series: readonly ColumnSeries[]; items: readonly ColumnItem[]; onOpen: (rows: string) => void; column?: string; size?: "page" | "panel" }) {
  const some = items.filter((it) => sum(it) > 0 || (it.beside?.value ?? 0) > 0).length;
  const [ref, { w, h }] = useBox(some >= 5), [tip, setTip] = useState<number | null>(null);
  const touch = useTouch(), phone = usePhone(), picked = useRef<number | null>(null);
  const pick = (i: number): void => { picked.current = i; setTip(i); };
  // on a touch screen the first tap on a column picks it; the next one opens the rows
  const open = (i: number, rows: string): void => { if (touch && picked.current !== i) pick(i); else onOpen(rows); };
  const leave = (): void => { if (!touch) setTip(null); };
  const sentence = (i: number): string => `${items[i]!.label}: ${items[i]!.segments.map((s, k) => `${s.text}${series.length > 1 ? ` ${series[k]?.name ?? ""}` : ""}`).join(", ")}${besideName && items[i]!.beside ? `, ${items[i]!.beside!.text} ${besideName}` : ""}`;
  type Bar = { value: number; text: string; rows: string } | undefined;
  const rows: { name: string; bars: Bar[]; max: number }[] = [...series.map((s, k) => ({ name: s.name, bars: items.map((it): Bar => it.segments[k]) })), ...(besideName ? [{ name: besideName, bars: items.map((it): Bar => it.beside) }] : [])]
    .map((r) => ({ ...r, max: Math.max(0, ...r.bars.map((b) => b?.value ?? 0)) }));
  const full = rows.length > 1 ? 272 : h, all = rows.reduce((a, r) => a + r.max, 0) || 1, slot = w / Math.max(1, items.length), bw = Math.min(28, slot * 0.6);
  const ih = Math.max(1, full - DATES - rows.reduce((a, r) => a + (rows.length > 1 ? NAME : 0) + (r.max ? FIG : 0), 0)), every = Math.max(1, Math.ceil(items.length / (phone || size === "panel" ? 5 : 13)));
  // Repeated peak amounts share a baseline. In a narrow row reserve
  // space for one peak or the selected value. Keep every value in the table.
  const labelWidth = (text: string) => 8 * text.length + 6;
  const tableValue = (it: ColumnItem, name: string, value: Bar): ReactNode => value?.rows
    ? <button type="button" className="lk-link lk-tap" aria-label={`${it.label}, ${name}: ${value.text}. Show source rows`} onClick={() => onOpen(value.rows)}>{value.text}</button>
    : value?.text ?? "Not measured";
  const cols: Column<ColumnItem>[] = [
    { key: "label", label: column, cell: (it) => `${it.label}${it.note ? ` (${it.note})` : ""}` },
    ...series.map((s, k) => ({ key: s.name, label: s.name, num: true, cell: (it: ColumnItem) => tableValue(it, s.name, it.segments[k]) })),
    ...(besideName ? [{ key: "beside", label: besideName, num: true, cell: (it: ColumnItem) => tableValue(it, besideName, it.beside) }] : []),
  ];
  const table = <DataTable label={aria} flush columns={cols} rows={[...items]} rowId={(it) => it.key} />;
  if (some < 5) return <div data-testid="chart-table">{table}</div>;
  return (
    <>
      <div ref={ref} className={`lk-chart lk-inkbars${size === "panel" ? " lk-small" : ""}`} style={rows.length > 1 ? { height: full } : undefined} data-testid="chart">
        <svg width={w} height={full} viewBox={`0 0 ${w} ${full}`} role="group" aria-label={`${aria} The table below holds the same numbers.`}>
          {items.map((it, i) => <rect key={it.key} className="lk-hit" x={slot * i} y={0} width={slot} height={full} onMouseEnter={() => { if (!touch) setTip(i); }} onMouseLeave={leave} onClick={() => { if (touch) pick(i); }} />)}
          {rows.map((r, k) => {
            const roomy = r.bars.every(b => !b || !b.value || slot >= labelWidth(b.text));
            const focus = tip !== null && (r.bars[tip]?.value ?? 0) > 0 ? tip : r.bars.findIndex(b => b?.value === r.max);
            const top = rows.slice(0, k).reduce((a, x) => a + NAME + (x.max ? FIG + (x.max / all) * ih : 0), 0), foot = top + (rows.length > 1 ? NAME : 0) + (r.max ? FIG + (r.max / all) * ih : 0);
            return (
              <g key={r.name}>
                {rows.length > 1 ? <text className="lk-rowname" x={0} y={top + 12}>{r.name}{r.max ? "" : ": none"}</text> : null}
                {r.max ? <line className="lk-foot" x1={0} x2={w} y1={foot} y2={foot} /> : null}
                {r.bars.map((b, i) => {
                  if (!b || b.value <= 0) return null;
                  const it = items[i]!, cx = slot * i + slot / 2, tall = Math.max(2, (b.value / all) * ih), on = tip === i;
                  return (
                    <g key={it.key} onMouseEnter={() => { if (!touch) setTip(i); }} onMouseLeave={leave}>
                      <rect className={`lk-ink${it.partial ? " is-part" : ""}${on ? " is-on" : ""}`} role="button" tabIndex={0} x={cx - bw / 2} y={foot - tall} width={bw} height={tall}
                        aria-label={`${it.label}: ${b.text}, ${r.name}. Show the rows`} onFocus={() => setTip(i)} onBlur={leave} onClick={() => open(i, b.rows)}
                        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(b.rows); } }} />
                      {roomy || (focus === i && labelWidth(b.text) <= w) ? <text className="lk-barfig" x={Math.min(w - labelWidth(b.text) / 2, Math.max(labelWidth(b.text) / 2, cx))} y={foot - tall - 5} textAnchor="middle">{b.text}</text> : null}
                    </g>
                  );
                })}
              </g>
            );
          })}
          {items.map((it, i) => ((items.length - 1 - i) % every === 0 ? <text key={it.key} x={Math.min(w - 16, slot * i + slot / 2)} y={full - 5} textAnchor="middle">{/^\d{4}-\d{2}-\d{2}$/.test(it.label) ? it.label.slice(5) : it.label}</text> : null))}
        </svg>
      </div>
      {/* the column being looked at, in words; the line keeps its place so nothing moves */}
      <p className="lk-f2 lk-sm" aria-live="polite">{tip !== null && items[tip] ? `${sentence(tip)}.` : items.some((it) => it.partial) ? "The outlined week contains data through the latest read." : "\u00a0"}</p>
      <details className="lk-asTable"><summary className="lk-tap">Show chart values as a table</summary>{table}</details>
    </>
  );
}

export interface BarItem { key: string; label: string; note?: string; n: number; text: string; rows: string }
export function Bars({ items, onOpen, aria }: { items: readonly BarItem[]; onOpen: (rows: string) => void; aria: string }): ReactNode {
  const tall = Math.max(1, ...items.map((x) => x.n));
  return (
    <div className="lk-hbars" role="group" aria-label={aria} data-testid="bars">
      {items.map((x) => (
        <button key={x.key} type="button" onClick={() => onOpen(x.rows)} aria-label={`${x.label}${x.note ? ` ${x.note}` : ""}: ${x.text}. Show the rows`}>
          <span><span className="lk-name">{x.label}{x.note ? <> <span className="lk-f3">{x.note}</span></> : null}</span><span className="lk-track"><span className="lk-fill" style={vars({ "--w": (x.n / tall) * 100 })} /></span></span>
          <span className="lk-sm lk-f2">{x.text}</span>
        </button>
      ))}
    </div>
  );
}
