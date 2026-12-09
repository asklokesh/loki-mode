// What is real today (#real): which parts of the Hub are released and on, which are released but off until a switch is set (the switch name the
// code reads), and which are not built. The list is lib/pages.ts REAL. Static: no fetch, no controls.
import { REAL, REAL_WORD } from "../lib/pages";

const cls = { live: "wire live", prev: "wire prev", none: "wire" } as const;

export function Real() {
  return (
    <section className="page">
      <div className="dwrap narrow">
        <p className="lede">Three states, and nothing is claimed beyond them. Every page in this Hub reads the runs this control service holds; none shows example data.</p>
        <div className="legend">
          <span><span className="wire live">live</span> released and on</span>
          <span><span className="wire prev">preview</span> released, off until you set its switch</span>
          <span><span className="wire">not built</span> not in this release</span>
        </div>
        <div className="card flush">
          <div className="tw"><table>
            <thead><tr><th>Part</th><th>State</th><th>Behind it</th></tr></thead>
            <tbody>{REAL.map(([part, st, behind]) => (
              <tr key={part}><td>{part}</td><td><span className={cls[st]}>{REAL_WORD[st]}</span></td><td className="mono" style={{ color: "var(--fg2)" }}>{behind}</td></tr>
            ))}</tbody>
          </table></div>
        </div>
      </div>
    </section>
  );
}
