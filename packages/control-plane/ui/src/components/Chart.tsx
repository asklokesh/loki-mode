// The two charts of the Montrics page, drawn as svg with no outside library: columns by week and a list of bars. A series is told apart by its hatch and its words, never by
// colour alone, and each chart is followed by "The same as a table" holding every number it draws. Every column and bar is a button that opens the rows it counted.
// The browser counts nothing here: the heights come from the numbers it is given, and the words come from the same numbers.
import type { ReactNode } from "react";

export type Hatch = "solid" | "dots";
export interface ColumnSeries { name: string; hatch: Hatch }
/** One column: its label, and one segment per series (in the order of the series) with the words to print and the address of its rows. */
export interface ColumnItem { key: string; label: string; note?: string; segments: { value: number; text: string; rows: string }[] }

const H = 150, TOP = 24, BASE = TOP + H;
/** Stacked columns. series are listed bottom first. Without a data point (every value 0) the chart still draws its axis so a quiet week is seen as quiet. */
export function Columns({ id, aria, series, items, onOpen, column = "Week from" }: { id: string; aria: string; series: readonly ColumnSeries[]; items: readonly ColumnItem[]; onOpen: (rows: string) => void; column?: string }) {
  const bw = items.length > 8 ? 34 : 48, gap = 12, w = 16 + items.length * (bw + gap);
  const tall = Math.max(1, ...items.map((it) => it.segments.reduce((a, s) => a + s.value, 0)));
  const sum = (it: ColumnItem): number => it.segments.reduce((a, s) => a + s.value, 0);
  // the word above a column: how many, when the segments are counts of the same thing; else only the highest column's own words
  const above = (it: ColumnItem): string => (sum(it) === 0 ? "" : series.length > 1 ? String(sum(it)) : sum(it) === tall ? it.segments[0]!.text : "");
  const pat = `${id}-dots`;
  return (
    <>
      <svg className="g" viewBox={`0 0 ${w} ${BASE + 30}`} role="img" aria-label={`${aria} The table below holds the same numbers.`}>
        <defs><pattern id={pat} width="5" height="5" patternUnits="userSpaceOnUse" stroke="none"><rect width="5" height="5" fill="var(--badbg)" /><circle cx="2.5" cy="2.5" r="1.2" fill="var(--bad)" /></pattern></defs>
        <line x1="0" x2={w} y1={BASE} y2={BASE} stroke="var(--line2)" />
        {items.map((it, i) => {
          const x = 8 + i * (bw + gap);
          let y = BASE;
          return (
            <g key={it.key}>
              {it.segments.map((sg, k) => {
                const h = (sg.value / tall) * H;
                y -= h;
                const hatch = series[k]?.hatch ?? "solid";
                return sg.value > 0
                  ? <rect key={k} className="hit" role="button" tabIndex={0} aria-label={`${it.label}: ${sg.text}, ${series[k]?.name ?? ""}. Show the rows`} x={x} y={y} width={bw} height={h} rx={3}
                      fill={hatch === "dots" ? `url(#${pat})` : "var(--fg)"} stroke={hatch === "dots" ? "var(--bad)" : undefined} onClick={() => onOpen(sg.rows)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(sg.rows); } }}><title>{`${it.label}: ${sg.text}`}</title></rect>
                  : null;
              })}
              {above(it) ? <text x={x + bw / 2} y={y - 6} textAnchor="middle">{above(it)}</text> : null}
              {i % (items.length > 8 ? 2 : 1) === 0 ? <text x={x + bw / 2} y={BASE + 21} textAnchor="middle">{it.label}</text> : null}
            </g>
          );
        })}
      </svg>
      <div className="legend">{series.map((s) => <span key={s.name}><i className={s.hatch === "dots" ? "dots" : "solid"} />{s.name}{s.hatch === "dots" ? " (dotted)" : ""}</span>)}</div>
      <details><summary>The same as a table</summary>
        <div className="tw"><table>
          <thead><tr><th>{column}</th>{series.map((s) => <th key={s.name} className="num">{s.name}</th>)}</tr></thead>
          <tbody>{items.map((it) => (
            <tr key={it.key}><td>{it.label}{it.note ? ` (${it.note})` : ""}</td>{it.segments.map((sg, k) => <td key={k} className="num" data-label={series[k]?.name}><button type="button" className="lnk" onClick={() => onOpen(sg.rows)}>{sg.text}</button></td>)}</tr>
          ))}</tbody>
        </table></div>
      </details>
    </>
  );
}

export interface BarItem { key: string; label: string; note?: string; n: number; text: string; rows: string }
/** A list of bars, longest first as given. Each bar is a button: the count on the right is the number of rows it opens. */
export function Bars({ items, onOpen, aria }: { items: readonly BarItem[]; onOpen: (rows: string) => void; aria: string }): ReactNode {
  const tall = Math.max(1, ...items.map((x) => x.n));
  return (
    <div className="bars" role="list" aria-label={aria}>
      {items.map((x) => (
        <button key={x.key} type="button" role="listitem" className="bar" onClick={() => onOpen(x.rows)} aria-label={`${x.label}: ${x.text}. Show the rows`}>
          <span>
            <span className="t">{x.label}{x.note ? <> <span className="w">{x.note}</span></> : null}</span>
            <span className="track"><span className="fill" style={{ width: `${(x.n / tall) * 100}%` }} /></span>
          </span>
          <span className="n">{x.text}</span>
        </button>
      ))}
    </div>
  );
}
