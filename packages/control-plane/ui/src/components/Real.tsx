// What is real today (#real): which parts of the Hub are released, which are switched off by default, and which are not built.
// The Pages lane replaces this first version with the full list.
import { Icon } from "./Icon";
export function Real() {
  return (
    <section className="page">
      <div className="dwrap narrow">
        <p className="lede">Every page in this Hub reads the runs this control service holds. Nothing here is example data.</p>
        <div className="card">
          <h3>Live in this release</h3>
          <ul className="checks">
            <li><Icon id="check" /><span>Runs, labels, acceptance lines, proof, cost and signed receipts.</span></li>
            <li><Icon id="check" /><span>Live progress of a run, and stop, retry and answer a question from its page.</span></li>
            <li><Icon id="check" /><span>Starting new work from the Hub, and why runs fail.</span></li>
          </ul>
        </div>
      </div>
    </section>
  );
}
