// Start here (Settings, #settings/start): the road of a person with an idea, each step ticked only when the server knows it is done (GET /v1/doctor for this
// computer, GET /v1/stats for a run, a finished run and a second one, GET /v1/ship/history for a build in a place on this computer), a last step that turns on the parts
// that fit (SetUpFor, GET /v1/switches), then the check on pull requests (it needs no model and no run of Loki; VerifySetup.tsx has the steps). A repository is a
// choice, not a step. When all six are done the page says so and links to the docs.
import { useEffect, useState, type ReactNode } from "react";
import { getShipHistory, getStats, startIssues, type ShipRepo } from "../api";
import { getBacklog } from "../lib/backlog";
import { outcomeText } from "../lib/issues";
import { href } from "../lib/router";
import { hubGet, missingFrom, openStep, stepStates, type DoctorCheck, type FirstAnswer, type FirstWork, type Missing, type StepFacts } from "../lib/pages";
import { getSwitches, setUp, undoSetUp, type Profile, type SwitchesAnswer } from "../lib/switches";
import { PARTS } from "../lib/switches";
import { useDo } from "./Admin";
import { Button, Fold, PageHead, CopyButton, SidePanel } from "./Controls";
import { Icon } from "./Icon";
import { useRead } from "./Org";
import { Empty, Loading, Note, Unread } from "./Status";
import { ownerName, PickRepo } from "./VerifySetup";

/** The names of the parts a profile only offers: each does nothing until a person connects it. */
const LABEL_OF = new Map(PARTS);

/** The hash of the lines a yes is for. With every part ticked it is the server's own, so a page without crypto.subtle (plain http) still works. */
async function hashOf(p: Profile, lines: string[]): Promise<string> {
  const text = lines.join("\n");
  if (text === p.text) return p.shown;
  if (!globalThis.crypto?.subtle) throw new Error("This browser cannot confirm a shorter list over this address. Tick every part, or open the Hub over https.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The guided set-up: three choices, a tick per part that is off, one yes, and a way back. compact is one line that opens the same in a sheet. */
export function SetUpFor({ compact, onRead }: { compact?: boolean; onRead?: (a: SwitchesAnswer) => void }): ReactNode {
  const read = useRead(getSwitches, []), { busy, run } = useDo();
  const [key, setKey] = useState<Profile["key"]>("me"), [left, setLeft] = useState<string[]>([]), [said, setSaid] = useState<string | null>(null), [open, setOpen] = useState(false);
  useEffect(() => {
    if (read.data) onRead?.(read.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.data]);
  if (read.err) return <Unread what="The switches could not be read." details={read.err.message} retry={read.again} />;
  const a = read.data;
  if (!a) return <Loading what="Reading the switches" />;
  if (!a.can.set) return <p className="lk-f2">Someone who may change this Hub's settings can turn its parts on.</p>;
  const profile = a.profiles.find((p) => p.key === key) ?? a.profiles[0];
  if (!profile) return null;
  const part = (name: string) => a.switches.find((x) => x.name === name);
  // profile.text holds one line per part that is off, in the order of turns_on
  const texts = profile.text.split("\n");
  const off = profile.turns_on.filter((n) => !part(n)?.on).map((name, i) => ({ name, line: texts[i] ?? "" }));
  const picked = off.filter((o) => !left.includes(o.name));
  const turnOn = (): void => void run(async () => {
    const done = await setUp(profile.key, picked.map((o) => o.name), await hashOf(profile, picked.map((o) => o.line)));
    read.set(done);
    setSaid(done.say);
    return done.say;
  });
  const putBack = (id: string): void => void run(async () => {
    const done = await undoSetUp(id);
    read.set(done);
    setSaid(done.say);
    return done.say;
  });
  const act = off.length ? <Button kind="main" className="lk-tap" busy={busy} disabled={picked.length === 0} onClick={turnOn}>Turn these on</Button> : null;
  const last = a.last_setup;
  const body = (
    <>
      <div role="radiogroup" aria-label="Who uses this Hub" className="lk-picks">
        {a.profiles.map((p) => (
          <label key={p.key} className="lk-check lk-tap">
            <input type="radio" className="lk-box" name={compact ? "set-up-sheet" : "set-up"} checked={p.key === profile.key} onChange={() => { setKey(p.key); setLeft([]); setSaid(null); }} />
            <span className="lk-grow"><b className="lk-name">{p.label}</b> <span className="lk-f2">{p.say}</span></span>
          </label>
        ))}
      </div>
      <ul aria-label="Parts this turns on" className="lk-picks">
        {profile.turns_on.map((name) => {
          const sw = part(name), line = off.find((o) => o.name === name)?.line;
          if (line === undefined) return <li key={name} className="lk-check"><Icon id="check" tone="ok" /><span className="lk-grow"><b className="lk-name">{LABEL_OF.get(name) ?? name}</b> <span className="lk-f3">Already on</span></span></li>;
          return (
            <li key={name}>
              <label className="lk-check lk-tap">
                <input type="checkbox" className="lk-box" checked={!left.includes(name)} onChange={(e) => setLeft(e.target.checked ? left.filter((n) => n !== name) : [...left, name])} />
                <span className="lk-grow"><b className="lk-name">{line.split(": ")[0]}</b> <span className="lk-f2">{sw?.say}</span>{sw?.spends ? <span className="lk-f3"> {sw.spends}</span> : null}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {profile.offers.length ? <p className="lk-line"><span>Worth setting up next:</span>{profile.offers.map((n) => <a key={n} className="lk-tap" href={href.settings(`connections?part=${n}`)}>{LABEL_OF.get(n) ?? n}</a>)}</p> : null}
      {said ? <Note tone="ok" icon="check">{said}</Note> : null}
      {last?.can_undo ? <div className="lk-acts"><Button className="lk-tap" busy={busy} onClick={() => putBack(last.id)}>Put it back</Button></div> : null}
    </>
  );
  if (!compact) return <>{body}{act ? <div className="lk-acts">{act}</div> : null}</>;
  return (
    <>
      <p className="lk-line"><span className="lk-f2">Parts are off until you turn them on.</span><Button small className="lk-tap" onClick={() => { read.again(); setOpen(true); }}>Set up for me</Button></p>
      {open ? <SidePanel title="Set up for me" label="Set up for me" onClose={() => setOpen(false)} foot={act}>{body}</SidePanel> : null}
    </>
  );
}

export interface StartData { facts: StepFacts; doctorErr: string | null; missing: Missing | null; /** gh passes */ hostOk: boolean | null; first: FirstAnswer | null }

/** The proposed first piece of work: text and one press. `blocked` is the sentence that stands where Start would be when it cannot work. */
function Proposal({ w, ready, blocked }: { w: FirstWork; ready: boolean; blocked: string | null }): ReactNode {
  const { busy, run } = useDo(), [said, setSaid] = useState<string | null>(null), [started, setStarted] = useState(false);
  const number = Number(w.start.issue?.split("#").pop());
  const start = (): void => void run(async () => {
    const r = await startIssues({ repo: w.start.repo, numbers: [number], where: "managed", parallel: 1 });
    const text = r.ok ? outcomeText(true, r.issues) : r.issues[0]?.reason ?? r.error;
    setStarted(r.ok);
    setSaid(text);
    if (!r.ok) throw new Error(text);
    return text;
  });
  return (
    <>
      <p className="lk-text"><b className="lk-name">A first piece of work: {w.title}</b></p>
      <p className="lk-text">{w.why}</p>
      <p className="lk-text">Time: {w.time}. Cost: {w.cost}.{w.from_runs > 0 ? ` From ${w.from_runs} finished run${w.from_runs === 1 ? "" : "s"} on this Hub.` : ""}</p>
      {w.kind === "hole" ? <div className="lk-acts"><Button className="lk-tap" href={href.repo(w.start.repo, "holes")}>Open its known holes</Button></div> : null}
      {said ? <p className="lk-text">{said}</p> : null}
      {w.kind !== "issue" || started ? null : blocked ? <p className="lk-text">{blocked}</p> : ready && number > 0 ? <div className="lk-acts"><Button kind="main" className="lk-tap" busy={busy} onClick={start}>Start</Button></div> : null}
    </>
  );
}

/** The page, pure in its props. firstRepo: the first repository the Hub knows; a name that is not owner/name is not on GitHub as far as Loki knows. */
export function GetStartedView({ d, onNew, onCheck, firstRepo = null, startBox = null, partsOn = null, setUpBox = null }: { d: StartData; onNew: () => void; onSearch?: () => void; onCheck?: () => void; firstRepo?: string | null; startBox?: ReactNode; partsOn?: boolean | null; setUpBox?: ReactNode }) {
  const st = stepStates(d.facts, firstRepo), doc = d.facts.doctor, first = ownerName(firstRepo ?? ""), [other, setOther] = useState(false);
  const flags = [st.machine, st.handedIn, st.decided, st.opened, st.changedIt, partsOn], n = flags.filter(Boolean).length;
  const [turned, setTurned] = useState<Record<number, boolean>>({}), auto = openStep(flags);
  const step = (i: number, title: string, body: ReactNode): ReactNode => {
    const on = flags[i], shown = turned[i] ?? i === auto;
    return (
      <li className="lk-sect"><p className="lk-line"><Icon id={on ? "check" : "dash"} tone={on ? "ok" : "f3"} /><Fold label={title} open={shown} onToggle={() => setTurned({ ...turned, [i]: !shown })} />{on ? <span className="lk-f3">Done</span> : null}</p>{shown ? body : null}</li>
    );
  };
  const m = d.missing, w = d.first?.first ?? null;
  const blocked = st.machine === false ? m?.say ?? null : w?.kind === "issue" && d.hostOk === false ? "The GitHub CLI is missing or not signed in on that computer, so Loki cannot read this issue yet." : null;
  const startToday = (
    <>
      <p className="lk-f2">Write an idea and Loki makes a new app in its own folder. Or paste an issue link, or choose a repository you added. Loki says what it read, then you press Start.</p>
      {startBox ?? <div className="lk-acts"><Button kind="main" onClick={onNew}>Start</Button></div>}
    </>
  );
  const something = <div className="lk-acts"><Button className="lk-tap" onClick={onNew}>Something else</Button></div>;
  const work = !first ? <><p className="lk-f2">This Hub knows no repository yet. Describe a new app here, paste an issue link, or add a repository of yours first.</p><div className="lk-acts"><Button className="lk-tap" icon="plus" href={href.hub("repos")}>Add a repository</Button></div>{startBox ?? something}</>
    : w ? <><Proposal key={w.ref} w={w} ready={st.machine === true && d.hostOk === true} blocked={blocked} />{something}</>
    : d.first?.none ? <><p className="lk-f2">{d.first.none}</p><div className="lk-acts"><Button className="lk-tap" href={href.repo(first, "issues")}>Open its issues</Button></div>{startToday}</>
    : startToday;
  return (
    <>
      <PageHead title="Start here" facts={<span>{n === 6 ? "Set-up is done" : `Set up: ${n} of 6 done`}</span>} />
      {n === 6 ? <Empty icon="done" title="Set-up is done" action={<Button href="https://github.com/asklokesh/loki-mode/tree/main/docs" target="_blank" rel="noreferrer">Open the docs</Button>}>All six steps are ticked. The check on pull requests is below.</Empty> : null}
      <ol className="lk-road">
        {step(0, "Check this computer", <>
          <p className="lk-f2">{doc ? `${doc.pass} check${doc.pass === 1 ? "" : "s"} pass${doc.pass === 1 ? "es" : ""}, ${doc.warn} warn, ${doc.fail} fail on the machine that serves this page.` : d.doctorErr ? `The check could not run here: ${d.doctorErr}` : "Checking the machine that serves this page..."}</p>
          {m ? <>
            <Note tone="warn" icon="alert">{m.say}{!m.command && m.do ? ` ${m.do}` : ""}{m.more > 0 ? ` (and ${m.more} more after this)` : ""}</Note>
            {m.command && m.do ? <><p className="lk-f2">Run this in a terminal on that computer.</p><pre className="lk-code">{m.do}</pre><div><CopyButton small text={m.do} what="the command" /></div></> : null}
          </> : null}
          {doc || d.doctorErr ? <><div className="lk-acts"><Button className="lk-tap" onClick={onCheck}>Check again</Button></div><p className="lk-f3">The Hub checks this computer at most once a minute.</p></> : null}
        </>)}
        {step(1, "Say what to build or fix", work)}
        {step(2, "Read the result", <><p className="lk-f2">When a run ends, Loki says what it did and what is left for you. Work in a repository on a code host ends as a pull request you can merge. A new app with no repository stays in its folder until you make one for it on its page.</p><div className="lk-acts"><Button href={href.view("needs")}>Needs you</Button></div></>)}
        {step(3, "Open it on this computer", <><p className="lk-f2">Give the app a place on this computer and put a build in it. It runs on this computer only, not on the internet.</p><div className="lk-acts"><Button href={href.hub("deploys")}>Deploys</Button></div></>)}
        {step(4, "Change it", <><p className="lk-f2">Say what should be different, in New work or while it builds. Loki builds it as the next piece of work.</p><div className="lk-acts"><Button onClick={onNew}>New work</Button></div></>)}
        {step(5, "Turn on what fits", <><p className="lk-f2">Choose who uses this Hub. Each part says what it does and what it spends, and you can put it back.</p>{setUpBox}</>)}
      </ol>
      {n === 6 ? <p className="lk-line"><span className="lk-f2">More than one computer? A runner lets another machine do work for this Hub.</span><a className="lk-tap" href={href.settings("runners?open=add")}>How to add a runner</a></p> : null}
      <section className="lk-sect" aria-labelledby="gs-h">
        <h2 id="gs-h">A check on your pull requests</h2>
        <p className="lk-f2">One file of about ten lines. It uses no AI model, so there is no model bill. It runs on GitHub Actions and uses your Actions minutes, which GitHub may charge for on private repositories.</p>
        {first ? <div className="lk-acts"><Button kind="main" className="lk-cut" href={href.repo(first, "checks")}><span className="lk-cut lk-long">Set it up on {first}</span></Button></div> : <PickRepo />}
        {first ? <><Fold label="Another repository" open={other} onToggle={() => setOther(!other)} />{other ? <PickRepo /> : null}</> : null}
      </section>
    </>
  );
}

/** A build of this Hub's own computer: live or held, not a rehearsal, at an address of this computer. A yes, a failed move or an outside host is none. */
const runsHere = (repos: ShipRepo[]): boolean => repos.some((r) => r.environments.some((s) => (s.state === "live" || s.state === "held") && !s.rehearsal && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(s.url ?? "")));

export function GetStarted({ onNew, onSearch, tick = 0, firstRepo = null, startBox = null }: { onNew: () => void; onSearch?: () => void; tick?: number; firstRepo?: string | null; startBox?: ReactNode }) {
  const [d, setD] = useState<StartData>({ facts: { doctor: null, runs: null, finished: null, placed: null, changed: null }, doctorErr: null, missing: null, hostOk: null, first: null });
  const [partsOn, setPartsOn] = useState<boolean | null>(null);
  const [again, setAgain] = useState(0), repo = ownerName(firstRepo ?? "");
  useEffect(() => {
    let alive = true;
    // the tick reads the switches itself: a viewer and a set-up both see it
    getSwitches().then((a) => { if (alive) setPartsOn(a.switches.some((s) => s.on)); }).catch(() => { /* no tick without an answer */ });
    return () => { alive = false; };
  }, [tick]);
  useEffect(() => {
    let alive = true;
    hubGet<{ checks: DoctorCheck[]; missing?: Missing | null }>("/v1/doctor").then((r) => {
      if (!alive) return;
      const n = (s: DoctorCheck["status"]): number => r.checks.filter((c) => c.status === s).length;
      const missing = missingFrom(r), hostOk = r.checks.some((c) => c.name === "gh" && c.status === "pass");
      setD((o) => ({ ...o, facts: { ...o.facts, doctor: { pass: n("pass"), warn: n("warn"), fail: n("fail"), blocked: missing !== null } }, doctorErr: null, missing, hostOk }));
    }).catch((e: Error) => { if (alive) setD((o) => ({ ...o, doctorErr: e.message })); });
    return () => { alive = false; };
  }, [again]);
  useEffect(() => {
    let alive = true;
    setD((o) => ({ ...o, first: null }));
    // no answer (an older Hub, Backlog unreadable) leaves today's Start button
    if (repo) getBacklog(repo).then((r) => { if (alive) setD((o) => ({ ...o, first: r.first ?? null })); }).catch(() => { /* no proposal without an answer */ });
    return () => { alive = false; };
  }, [repo]);
  useEffect(() => {
    let alive = true;
    getStats(null).then((s) => { if (alive) setD((o) => ({ ...o, facts: { ...o.facts, runs: s.runs_total, finished: s.runs_finished, changed: s.runs_finished >= 2 } })); }).catch(() => { /* no tick without an answer */ });
    return () => { alive = false; };
  }, [tick]);
  useEffect(() => {
    let alive = true;
    getShipHistory().then((a) => { if (alive) setD((o) => ({ ...o, facts: { ...o.facts, placed: runsHere(a.repos) } })); }).catch(() => { /* no tick without an answer */ });
    return () => { alive = false; };
  }, [tick]);
  return <GetStartedView d={d} onNew={onNew} onSearch={onSearch} onCheck={() => setAgain((k) => k + 1)} firstRepo={firstRepo} startBox={startBox} partsOn={partsOn} setUpBox={<SetUpFor onRead={(a) => setPartsOn(a.switches.some((s) => s.on))} />} />;
}
