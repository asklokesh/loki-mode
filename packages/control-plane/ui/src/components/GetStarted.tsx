// Start here (Settings, #settings/start): four steps from nothing to a change you can merge, each ticked only when the server knows it is done (GET /v1/doctor for this
// machine, GET /v1/runners for a runner reporting here, GET /v1/stats for a run and a finished run), then the check on pull requests (it needs no model and no run of
// Loki; VerifySetup.tsx has the steps). When all four are done the page says so and links to the docs.
import { useEffect, useState, type ReactNode } from "react";
import { getRunners, getStats } from "../api";
import { href } from "../lib/router";
import { hubGet, stepStates, type DoctorCheck, type StepFacts } from "../lib/pages";
import { Button, Fold, PageHead, CopyButton } from "./Controls";
import { Icon } from "./Icon";
import { Empty, Note } from "./Status";
import { ownerName, PickRepo } from "./VerifySetup";

export interface StartData { facts: StepFacts; doctorErr: string | null; failing: DoctorCheck[] }

/** The page, pure in its props. firstRepo: the first repository the Hub knows; a name that is not owner/name is not on GitHub as far as Loki knows. */
export function GetStartedView({ d, onNew, firstRepo = null, startBox = null }: { d: StartData; onNew: () => void; onSearch?: () => void; firstRepo?: string | null; startBox?: ReactNode }) {
  const st = stepStates(d.facts), doc = d.facts.doctor, first = ownerName(firstRepo ?? ""), [other, setOther] = useState(false);
  const flags = [st.handedIn, st.machine, st.connected, st.decided], n = flags.filter(Boolean).length;
  const step = (on: boolean | null, title: string, say: ReactNode, extra?: ReactNode): ReactNode => (
    <li className="lk-sect"><p className="lk-line"><Icon id={on ? "check" : "dash"} tone={on ? "ok" : "f3"} /><b className="lk-name">{title}</b>{on ? <span className="lk-f3">Done</span> : null}</p><div className="lk-f2">{say}</div>{extra}</li>
  );
  return (
    <>
      <PageHead title="Start here" facts={<span>{n === 4 ? "Set-up is done" : `Set up: ${n} of 4 done`}</span>} />
      {n === 4 ? <Empty icon="done" title="Set-up is done" action={<Button href="https://github.com/asklokesh/loki-mode/tree/main/docs" target="_blank" rel="noreferrer">Open the docs</Button>}>All four steps are ticked. The check on pull requests is below.</Empty> : null}
      <ol>
        {step(st.handedIn, "Say what to build or fix", "Write an idea, paste an issue link, or name a repository. Loki says what it read, then you press Start.", startBox ?? <div className="lk-acts"><Button kind="main" onClick={onNew}>Start</Button></div>)}
        {step(st.machine, "Check this machine", doc ? `${doc.pass} check${doc.pass === 1 ? "" : "s"} pass${doc.pass === 1 ? "es" : ""}, ${doc.warn} warn, ${doc.fail} fail on the machine that serves this page. Loki looks for a model login, git and the GitHub CLI.` : d.doctorErr ? `The check could not run here: ${d.doctorErr}` : "Checking the machine that serves this page...",
          d.failing.length ? <><Note tone="warn" icon="alert">{d.failing.map((c) => `${c.name}: ${c.detail}`).join(" ")} To fix what it can, run this in a terminal on that machine.</Note><pre className="lk-code">loki doctor --fix</pre><div><CopyButton small text="loki doctor --fix" what="the command" /></div></> : undefined)}
        {step(st.connected, "Point it at the Hub", "So the people you work with can see what ran and what it cost. Each machine that runs Loki needs two settings.", <div className="lk-acts"><Button href={href.settings("runners?open=add")}>How to add a runner</Button></div>)}
        {step(st.decided, "Read the result and decide", "Every run ends with a label, the things you need to check, and a signed receipt.", <div className="lk-acts"><Button href={href.view("needs")}>Needs you</Button></div>)}
      </ol>
      <section className="lk-sect" aria-labelledby="gs-h">
        <h2 id="gs-h">A check on your pull requests</h2>
        <p className="lk-f2">One file of about ten lines. It uses no AI model, so there is no model bill. It runs on GitHub Actions and uses your Actions minutes, which GitHub may charge for on private repositories.</p>
        {first ? <div className="lk-acts"><Button kind="main" className="lk-cut" href={href.repo(first, "checks")}><span className="lk-cut lk-long">Set it up on {first}</span></Button></div> : <PickRepo />}
        {first ? <><Fold label="Another repository" open={other} onToggle={() => setOther(!other)} />{other ? <PickRepo /> : null}</> : null}
      </section>
    </>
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
