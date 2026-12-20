// Get started (the first run panel under the empty work list): first the check on pull requests (it needs no model and no run of Loki; VerifySetup.tsx has the steps), then four
// steps from nothing to a change you can merge, each ticked only when the server knows it is done (GET
// /v1/doctor for this machine, GET /v1/runners for a runner reporting here, GET /v1/stats for a run and a finished run), the label glossary,
// and the pointer to Search or do anything.
import { useEffect, useState, type FormEvent } from "react";
import { getRunners, getStats } from "../api";
import { href } from "../lib/router";
import { GLOSSARY, hubGet, labelClass, labelText, stepStates, type DoctorCheck, type StepFacts } from "../lib/pages";
import { ownerName } from "./VerifySetup";

export interface StartData { facts: StepFacts; doctorErr: string | null; failing: DoctorCheck[] }

const done = (on: boolean | null): string | undefined => (on ? "did" : undefined);

/** Names a repository on GitHub and opens its page, where the check is set up. For a first visit, when the Hub knows no repository yet, or another one. */
function PickRepo() {
  const [text, setText] = useState(""), [bad, setBad] = useState(false);
  const go = (e: FormEvent): void => { e.preventDefault(); const slug = ownerName(text); if (slug) location.hash = href.repo(slug); else setBad(true); };
  return (
    <form onSubmit={go}>
      <label className="f">Repository on GitHub, as owner/name
        <input className="inp" autoCapitalize="none" autoComplete="off" spellCheck={false} value={text} aria-invalid={bad} aria-describedby="gs-repo-msg" onChange={(e) => { setText(e.target.value); setBad(false); }} />
      </label>
      <p id="gs-repo-msg" className="msg" role="status">{bad ? "Give it as owner/name, or paste its GitHub address." : ""}</p>
      <div className="btns"><button className="btn pri">Set it up</button></div>
    </form>
  );
}

/** The page, pure in its props. firstRepo: the first repository the Hub knows; a name that is not owner/name is not on GitHub as far as Loki knows. */
export function GetStartedView({ d, onNew, onSearch, firstRepo = null }: { d: StartData; onNew: () => void; onSearch?: () => void; firstRepo?: string | null }) {
  const st = stepStates(d.facts), doc = d.facts.doctor, first = ownerName(firstRepo ?? "");
  return (
    <section className="page">
      <div className="dwrap narrow">
        <section className="card clip" aria-labelledby="gs-h">
          <h2 id="gs-h">The fastest start: a check on your pull requests</h2>
          <p className="plain">One file of about ten lines. It uses no AI model, so there is no model bill. It runs on GitHub Actions and uses your Actions minutes, which GitHub may charge for on private repositories.</p>
          {first ? <><div className="btns"><a className="btn pri qbtn" style={{ borderRadius: 22 }} href={href.repo(first)}>Set it up on {first}</a></div><details><summary>Another repository</summary><PickRepo /></details></> : <PickRepo />}
        </section>
        <div className="card">
          <h2>Hand work to Loki</h2>
          <p className="plain">Four steps from nothing to a change you can merge. A step is ticked when this control service knows it is done.</p>
          <ol className="steps">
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
            <li className={done(st.handedIn)}><div><b>Hand in one small piece of work</b>
              <div className="plain">Pick an issue with clear acceptance lines. Check it first to see what Loki will hold itself to before it spends.</div>
              <div className="btns"><button className="btn pri" onClick={onNew}>New work</button></div>
            </div></li>
            <li className={done(st.decided)}><div><b>Read the result and decide</b>
              <div className="plain">Every run ends with a label, the things you need to check, and a signed receipt.</div>
              <div className="btns"><a className="btn" href={href.view("needs")}>Needs you</a></div>
            </div></li>
          </ol>
        </div>
        <div className="card">
          <h2>What the labels mean</h2>
          <div className="tw"><table><tbody>
            {GLOSSARY.map(([k, v]) => <tr key={k}><td style={{ width: 190 }}><span className={labelClass(k)}>{labelText(k)}</span></td><td>{v}</td></tr>)}
          </tbody></table></div>
        </div>
        <div className="card">
          <h2>Everything the command line does, from here</h2>
          <p className="plain">Press Ctrl K or Cmd K, or use Search or do anything at the top. Type what you want in your own words. Each action shows the command it runs, so nothing in the Hub is a mystery, and anything can be scripted.</p>
          {onSearch ? <div className="btns"><button className="btn" onClick={onSearch}>Open it</button></div> : null}
        </div>
      </div>
    </section>
  );
}

export function GetStarted({ onNew, onSearch, tick = 0, firstRepo = null }: { onNew: () => void; onSearch?: () => void; tick?: number; firstRepo?: string | null }) {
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
  return <GetStartedView d={d} onNew={onNew} onSearch={onSearch} firstRepo={firstRepo} />;
}
