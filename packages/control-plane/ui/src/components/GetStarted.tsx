// Get started (the first run panel under the empty work list): four steps from nothing to a change you can merge, the first one the start box, each ticked
// only when the server knows it is done (GET /v1/doctor for this machine, GET /v1/runners for a runner reporting here, GET /v1/stats for a run and a finished
// run), then the check on pull requests (it needs no model and no run of Loki; VerifySetup.tsx has the steps) and the label glossary.
import { useEffect, useState, type ReactNode } from "react";
import { getRunners, getStats } from "../api";
import { href } from "../lib/router";
import { GLOSSARY, hubGet, labelClass, labelText, stepStates, type DoctorCheck, type StepFacts } from "../lib/pages";
import { ownerName, PickRepo } from "./VerifySetup";

export interface StartData { facts: StepFacts; doctorErr: string | null; failing: DoctorCheck[] }

const done = (on: boolean | null): string | undefined => (on ? "did" : undefined);

/** The page, pure in its props. firstRepo: the first repository the Hub knows; a name that is not owner/name is not on GitHub as far as Loki knows. */
export function GetStartedView({ d, onNew, firstRepo = null, startBox = null }: { d: StartData; onNew: () => void; onSearch?: () => void; firstRepo?: string | null; startBox?: ReactNode }) {
  const st = stepStates(d.facts), doc = d.facts.doctor, first = ownerName(firstRepo ?? "");
  return (
    <section className="page">
      <div className="dwrap narrow">
        <div className="card">
          <h2>Hand work to Loki</h2>
          <p className="plain">Four steps from nothing to a change you can merge. A step is ticked when Loki Hub knows it is done.</p>
          <ol className="steps">
            <li className={done(st.handedIn)}><div><b>Say what to build or fix</b>
              <div className="plain">Write an idea, paste an issue link, or name a repository. Loki says what it read, then you press Start.</div>
              {startBox ?? <div className="btns"><button className="btn pri" onClick={onNew}>Start</button></div>}
            </div></li>
            <li className={done(st.machine)}><div><b>Check this machine</b>
              <div className="plain">Loki looks for a model login, git and the GitHub CLI, and fixes what it can.</div>
              <pre className="cmd">loki doctor --fix</pre>
              {d.doctorErr ? <p className="note">The check could not run here: {d.doctorErr}</p>
                : !doc ? <p className="note">Checking the machine that serves this page...</p>
                : <p className="note">{doc.pass} check{doc.pass === 1 ? "" : "s"} pass{doc.pass === 1 ? "es" : ""}, {doc.warn} warn, {doc.fail} fail on the machine that serves this page.</p>}
              {d.failing.length ? <details><summary>What needs fixing</summary><div className="raw">{d.failing.map((c) => `${c.name}: ${c.detail}`).join("\n")}</div></details> : null}
            </div></li>
            <li className={done(st.connected)}><div><b>Point it at the Hub</b>
              <div className="plain">So the people you work with can see what ran and what it cost. Each machine that runs Loki needs two settings.</div>
              <div className="btns"><a className="btn" href={href.hub("runners")}>How to add a runner</a></div>
            </div></li>
            <li className={done(st.decided)}><div><b>Read the result and decide</b>
              <div className="plain">Every run ends with a label, the things you need to check, and a signed receipt.</div>
              <div className="btns"><a className="btn" href={href.view("needs")}>Needs you</a></div>
            </div></li>
          </ol>
        </div>
        <section className="card clip" aria-labelledby="gs-h">
          <h2 id="gs-h">A check on your pull requests</h2>
          <p className="plain">One file of about ten lines. It uses no AI model, so there is no model bill. It runs on GitHub Actions and uses your Actions minutes, which GitHub may charge for on private repositories.</p>
          {first ? <><div className="btns"><a className="btn pri qbtn" style={{ borderRadius: 22 }} href={href.repo(first, "checks")}>Set it up on {first}</a></div><details><summary>Another repository</summary><PickRepo /></details></> : <PickRepo />}
        </section>
        <div className="card">
          <h2>What the labels mean</h2>
          <div className="tw"><table><tbody>
            {GLOSSARY.map(([k, v]) => <tr key={k}><td style={{ width: 190 }}><span className={labelClass(k)}>{labelText(k)}</span></td><td>{v}</td></tr>)}
          </tbody></table></div>
        </div>
      </div>
    </section>
  );
}

export function GetStarted({ onNew, onSearch, tick = 0, firstRepo = null, startBox = null }: { onNew: () => void; onSearch?: () => void; tick?: number; firstRepo?: string | null; startBox?: ReactNode }) {
  const [d, setD] = useState<StartData>({ facts: { doctor: null, reporters: null, runs: null, finished: null }, doctorErr: null, failing: [] });
  useEffect(() => {
    let alive = true;
    hubGet<{ checks: DoctorCheck[] }>("/v1/doctor").then((r) => {
      if (!alive) return;
      const n = (s: DoctorCheck["status"]): number => r.checks.filter((c) => c.status === s).length;
      setD((o) => ({ ...o, facts: { ...o.facts, doctor: { pass: n("pass"), warn: n("warn"), fail: n("fail") } }, doctorErr: null, failing: r.checks.filter((c) => c.status === "fail") }));
    }).catch((e: Error) => { if (alive) setD((o) => ({ ...o, doctorErr: e.message })); });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    let alive = true;
    getStats(null).then((s) => { if (alive) setD((o) => ({ ...o, facts: { ...o.facts, runs: s.runs_total, finished: s.runs_finished } })); }).catch(() => { /* no tick without an answer */ });
    getRunners().then((r) => { if (alive) setD((o) => ({ ...o, facts: { ...o.facts, reporters: r.runners.length } })); }).catch(() => { /* falls back to the run count */ });
    return () => { alive = false; };
  }, [tick]);
  return <GetStartedView d={d} onNew={onNew} onSearch={onSearch} firstRepo={firstRepo} startBox={startBox} />;
}
