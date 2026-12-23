// The numbers of the Hub: the tile (3.18), the column chart and the bar list (3.19), drawn as svg with no outside library. The browser counts nothing here: heights come from the numbers given.
// Tile {label, value?, state?, href?, change?, sample?}   state: "value" (default) | "said" (the value is a sentence the server sent, drawn smaller) | "few" ("Too few to say", with sample under it) | "missing" ("not measured") | "loading" | "error".
//        change is the move against the period before, signed in its words ("+6 against the 30 days before"); sample is the size ("median of 41"). A tile with href is a link to the rows behind it; a zero is a plain 0.
// Tiles {children, flat?}   a row of tiles split by thin lines: four at 1440, six from 1920, two on a phone. flat drops the line above it.
// Columns {id, aria, series, items, onOpen, column?, size?: "page"|"panel"}   stacked columns on a fixed box (248 px in a page, 180 on a phone, 120 in a panel), the svg drawn at the pixel size of its box so labels stay 12 px.
//        Series are listed bottom first; the first is --ac, the second --fg-3, and hatch "dots" draws "not delivered" as a hatch. Under 5 columns with data there is no chart: the same numbers show as a table.
//        A column with partial is the week still running: an outline. Every segment is a button that opens its rows (onOpen(rows)); hover and focus on a column show its values; on a touch screen a tap picks a column, writes its sentence under the chart, and a second tap on a segment opens its rows. "The same as a table" stays under the chart.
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

export type Hatch = "solid" | "dots";
export interface ColumnSeries { name: string; hatch: Hatch }
/** One column: its label, and one segment per series (in the order of the series) with the words to print and the address of its rows. */
export interface ColumnItem { key: string; label: string; note?: string; partial?: boolean; segments: { value: number; text: string; rows: string }[]; /** a part of the first series counted on its own: drawn as a narrow column beside the stack, never added to it */ beside?: { value: number; text: string; rows: string } }

function useBox(): [React.RefObject<HTMLDivElement | null>, { w: number; h: number }] {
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
  }, []);
  return [ref, box];
}
/** Three or four round numbers from 0 to a little above the tallest column. */
function ticks(max: number): number[] {
  const step = [1, 2, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(Math.max(1, max) / 4))).find((s) => max / s <= 4) ?? 1;
  const top = Math.max(step, Math.ceil(max / step) * step);
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}
const sum = (it: ColumnItem): number => it.segments.reduce((a, s) => a + s.value, 0);
const L = 40, R = 8, T = 12, B = 24;

export function Columns({ id, aria, series, items, onOpen, column = "Week from", size = "page", besideName }: { besideName?: string; id: string; aria: string; series: readonly ColumnSeries[]; items: readonly ColumnItem[]; onOpen: (rows: string) => void; column?: string; size?: "page" | "panel" }) {
  const [ref, { w, h }] = useBox(), [tip, setTip] = useState<number | null>(null);
  const touch = useTouch(), phone = usePhone(), picked = useRef<number | null>(null);
  const pick = (i: number): void => { picked.current = i; setTip(i); };
  // on a touch screen the first tap on a column picks it; the next one opens the rows
  const open = (i: number, rows: string): void => { if (touch && picked.current !== i) pick(i); else onOpen(rows); };
  const leave = (): void => { if (!touch) setTip(null); };
  const sentence = (i: number): string => `${items[i]!.label}: ${items[i]!.segments.map((s, k) => `${s.text}${series.length > 1 ? ` ${series[k]?.name ?? ""}` : ""}`).join(", ")}${besideName && items[i]!.beside ? `, ${items[i]!.beside!.text} ${besideName}` : ""}`;
  const some = items.filter((it) => sum(it) > 0).length;
  const tk = ticks(Math.max(0, ...items.map(sum))), top = tk[tk.length - 1]!;
  const iw = Math.max(1, w - L - R), ih = Math.max(1, h - T - B), slot = iw / Math.max(1, items.length), bw = Math.min(24, slot * 0.6);
  const every = Math.max(1, Math.ceil(items.length / (phone ? 6 : 7))), hatch = `${id}-hatch`;
  const y = (v: number): number => T + ih - (v / top) * ih;
  const cols: Column<ColumnItem>[] = [
    { key: "label", label: column, cell: (it) => `${it.label}${it.note ? ` (${it.note})` : ""}` },
    ...series.map((s, k) => ({ key: s.name, label: s.name, num: true, cell: (it: ColumnItem) => <button type="button" className="lk-link lk-tap" onClick={() => onOpen(it.segments[k]!.rows)}>{it.segments[k]?.text}</button> })),
    ...(besideName ? [{ key: "beside", label: besideName, num: true, cell: (it: ColumnItem) => <button type="button" className="lk-link lk-tap" onClick={() => onOpen(it.beside!.rows)}>{it.beside?.text}</button> }] : []),
  ];
  const table = <DataTable label={aria} flush columns={cols} rows={[...items]} rowId={(it) => it.key} />;
  if (some < 5) return <div data-testid="chart-table">{table}</div>;
  return (
    <>
      <div ref={ref} className={`lk-chart${size === "panel" ? " lk-small" : ""}`} data-testid="chart">
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="group" aria-label={`${aria} The table below holds the same numbers.`}>
          <defs><pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" className="lk-hatchbg" /><rect width="2" height="6" className="lk-hatch" /></pattern></defs>
          {tk.map((v) => <g key={v}><line className="lk-grid" x1={L} x2={w - R} y1={y(v)} y2={y(v)} /><text x={L - 8} y={y(v) + 4} textAnchor="end">{v}</text></g>)}
          {items.map((it, i) => {
            const cx = L + slot * i + slot / 2;
            let base = 0;
            return (
              <g key={it.key} onMouseEnter={() => { if (!touch) setTip(i); }} onMouseLeave={leave}>
                <rect className="lk-hit" x={L + slot * i} y={T} width={slot} height={ih} onClick={() => { if (touch) pick(i); }} />
                {touch && tip === i ? <rect className="lk-bar1" x={L + slot * i} y={T + ih} width={slot} height={3} /> : null}
                {it.segments.map((sg, k) => {
                  if (sg.value <= 0) return null;
                  const y0 = y(base + sg.value), hh = y(base) - y0;
                  base += sg.value;
                  const dots = (series[k]?.hatch ?? "solid") === "dots";
                  return <rect key={k} className={it.partial ? "lk-part" : dots ? undefined : k ? "lk-bar2" : "lk-bar1"} fill={dots && !it.partial ? `url(#${hatch})` : undefined} role="button" tabIndex={0} x={cx - bw / 2} y={y0} width={bw} height={Math.max(1, hh)} rx={2}
                    aria-label={`${it.label}: ${sg.text}, ${series[k]?.name ?? ""}. Show the rows`} onFocus={() => setTip(i)} onBlur={leave} onClick={() => open(i, sg.rows)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(sg.rows); } }} />;
                })}
                {besideName && it.beside && it.beside.value > 0 ? <rect className="lk-beside" role="button" tabIndex={0} x={cx + bw / 2 + 1} y={y(it.beside.value)} width={bw / 3} height={Math.max(1, y(0) - y(it.beside.value))}
                  aria-label={`${it.label}: ${it.beside.text}, ${besideName}. Show the rows`} onFocus={() => setTip(i)} onBlur={leave} onClick={() => open(i, it.beside!.rows)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(it.beside!.rows); } }} /> : null}
                {i % every === 0 ? <text x={cx} y={h - 6} textAnchor="middle">{it.label}</text> : null}
              </g>
            );
          })}
        </svg>
        {!touch && tip !== null && items[tip] ? <div className="lk-tip" style={vars({ "--x": `${L + slot * tip + slot / 2}px` })}>{sentence(tip)}</div> : null}
      </div>
      {touch ? <p className="lk-f2 lk-sm" aria-live="polite">{tip !== null && items[tip] ? `${sentence(tip)}.` : ""}</p> : null}
      <div className="lk-legend">{series.map((s, k) => <span key={s.name}>{s.hatch === "dots" ? <svg className="lk-hatchsw" aria-hidden="true"><rect width="100%" height="100%" fill={`url(#${hatch})`} /></svg> : <i className={k ? "lk-two" : undefined} />}{s.name}</span>)}{besideName ? <span><svg className="lk-hatchsw" aria-hidden="true"><rect width="100%" height="100%" className="lk-beside" /></svg>{besideName} (narrow column)</span> : null}</div>
      <details className="lk-asTable"><summary className="lk-tap">The same as a table</summary>{table}</details>
    </>
  );
}

export interface BarItem { key: string; label: string; note?: string; n: number; text: string; rows: string }
export function Bars({ items, onOpen, aria }: { items: readonly BarItem[]; onOpen: (rows: string) => void; aria: string }): ReactNode {
  const tall = Math.max(1, ...items.map((x) => x.n));
  return (
    <div className="lk-hbars" role="group" aria-label={aria} data-testid="bars">
      {items.map((x) => (
        <button key={x.key} type="button" onClick={() => onOpen(x.rows)} aria-label={`${x.label}: ${x.text}. Show the rows`}>
          <span><span className="lk-name">{x.label}{x.note ? <> <span className="lk-f3">{x.note}</span></> : null}</span><span className="lk-track"><span className="lk-fill" style={vars({ "--w": (x.n / tall) * 100 })} /></span></span>
          <span className="lk-sm lk-f2">{x.text}</span>
        </button>
      ))}
    </div>
  );
}
