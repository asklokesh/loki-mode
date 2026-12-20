// What is real today (a fold in Settings): which parts of the Hub and which documented features are released, what shows each one works (a real run,
// a test suite, or code only), and which are not built. The rows come from the CLI's evidence registry (lib/pages.ts REAL and
// REAL_FEATURES, read from loki-ts/src/cli/registry.ts FEATURES, #777). Code-only rows sit under the Experimental heading. Static.
import { EVIDENCE_WORD, EXPERIMENTAL_HEADING, REAL, REAL_FEATURES, REAL_WORD, realGroups, type RealRow } from "../lib/pages";

const cls = { live: "wire live", prev: "wire prev", none: "wire" } as const;
const evCls = { "real-run": "wire live", suite: "wire prev", "code-only": "wire" } as const;

function RealTable({ rows, evidence }: { rows: readonly RealRow[]; evidence: boolean }) {
  if (!rows.length) return <p className="plain" style={{ marginLeft: 4 }}>None.</p>;
  return (
    <div className="card flush">
      <div className="tw"><table>
        <thead><tr><th>Part</th><th>State</th>{evidence ? <th>Evidence</th> : null}<th>How it is reached</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.part}>
            <td>{r.part}</td>
            <td><span className={cls[r.state]}>{REAL_WORD[r.state]}</span></td>
            {evidence ? <td><span className={evCls[r.evidence]}>{EVIDENCE_WORD[r.evidence]}</span><div style={{ color: "var(--fg2)" }}>{r.basis}</div></td> : null}
            <td className="mono" style={{ color: "var(--fg2)" }}>{r.behind}</td>
          </tr>
        ))}</tbody>
      </table></div>
    </div>
  );
}

export function Real() {
  const hub = realGroups(REAL), features = realGroups(REAL_FEATURES);
  return (
    <section className="page" tabIndex={0} aria-label="What is real today">
      <div className="dwrap narrow">
        <p className="lede">Every page in this Hub reads the runs this control service holds; none shows example data. Each part says what shows it works: a real run on a real repository, a test suite (on the release named), or only the code. Code-only parts are there to use, but nothing has shown them working yet, so they are listed apart.</p>
        <div className="legend">
          <span><span className="wire live">live</span> released and on</span>
          <span><span className="wire prev">preview</span> released, off until you set its switch</span>
          <span><span className="wire">not built</span> not in this release</span>
        </div>
        <h2>Hub parts</h2>
        <RealTable rows={hub.proven} evidence />
        <h2>{EXPERIMENTAL_HEADING}</h2>
        <RealTable rows={hub.experimental} evidence />
        <h2>Not built</h2>
        <RealTable rows={hub.notBuilt} evidence={false} />
        <h2>Features in the release notes</h2>
        <RealTable rows={features.proven} evidence />
        <h2>{EXPERIMENTAL_HEADING}</h2>
        <RealTable rows={features.experimental} evidence />
      </div>
    </section>
  );
}
