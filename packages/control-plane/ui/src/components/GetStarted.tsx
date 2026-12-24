// Start here (Settings, #settings/start): four steps from nothing to a change you can merge, each ticked only when the server knows it is done (GET /v1/doctor for this
// computer, the first repository the Hub knows, GET /v1/stats for a run and a finished run), a fifth that turns on the parts that fit (SetUpFor, GET /v1/switches), then the check on pull requests (it needs no model and no run of
// Loki; VerifySetup.tsx has the steps). When all five are done the page says so and links to the docs.
import { useEffect, useState, type ReactNode } from "react";
import { getStats } from "../api";
import { href } from "../lib/router";
import { hubGet, stepStates, type DoctorCheck, type StepFacts } from "../lib/pages";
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

export interface StartData { facts: StepFacts; doctorErr: string | null; failing: DoctorCheck[] }

/** The page, pure in its props. firstRepo: the first repository the Hub knows; a name that is not owner/name is not on GitHub as far as Loki knows. */
export function GetStartedView({ d, onNew, firstRepo = null, startBox = null, partsOn = null, setUpBox = null }: { d: StartData; onNew: () => void; onSearch?: () => void; firstRepo?: string | null; startBox?: ReactNode; partsOn?: boolean | null; setUpBox?: ReactNode }) {
  const st = stepStates(d.facts, firstRepo), doc = d.facts.doctor, first = ownerName(firstRepo ?? ""), [other, setOther] = useState(false);
  const flags = [st.machine, st.repo, st.handedIn, st.decided, partsOn], n = flags.filter(Boolean).length;
  const step = (on: boolean | null, title: string, say: ReactNode, extra?: ReactNode): ReactNode => (
    <li className="lk-sect"><p className="lk-line"><Icon id={on ? "check" : "dash"} tone={on ? "ok" : "f3"} /><b className="lk-name">{title}</b>{on ? <span className="lk-f3">Done</span> : null}</p><div className="lk-f2">{say}</div>{extra}</li>
  );
  return (
    <>
      <PageHead title="Start here" facts={<span>{n === 5 ? "Set-up is done" : `Set up: ${n} of 5 done`}</span>} />
      {n === 5 ? <Empty icon="done" title="Set-up is done" action={<Button href="https://github.com/asklokesh/loki-mode/tree/main/docs" target="_blank" rel="noreferrer">Open the docs</Button>}>All five steps are ticked. The check on pull requests is below.</Empty> : null}
      <ol>
        {step(st.machine, "Check this computer", doc ? `${doc.pass} check${doc.pass === 1 ? "" : "s"} pass${doc.pass === 1 ? "es" : ""}, ${doc.warn} warn, ${doc.fail} fail on the machine that serves this page. Loki looks for a model login, git and the GitHub CLI.` : d.doctorErr ? `The check could not run here: ${d.doctorErr}` : "Checking the machine that serves this page...",
          d.failing.length ? <><Note tone="warn" icon="alert">{d.failing.map((c) => `${c.name}: ${c.detail}`).join(" ")} To fix what it can, run this in a terminal on that machine.</Note><pre className="lk-code">loki doctor --fix</pre><div><CopyButton small text="loki doctor --fix" what="the command" /></div></> : undefined)}
        {step(st.repo, "Add a repository", "Loki works in a folder on this computer. Add one from GitHub, or start the Hub in the folder of your project.", <div className="lk-acts"><Button href={href.hub("repos")}>Repositories</Button></div>)}
        {step(st.handedIn, "Say what to build or fix", "Write an idea, paste an issue link, or name a repository. Loki says what it read, then you press Start.", startBox ?? <div className="lk-acts"><Button kind="main" onClick={onNew}>Start</Button></div>)}
        {step(st.decided, "Read the result and merge", "Every run ends with a label, what you should check, and a signed receipt. A change that is ready has Merge it when the rules pass on its card.", <div className="lk-acts"><Button href={href.view("needs")}>Needs you</Button></div>)}
        {step(partsOn, "Turn on what fits", "Choose who uses this Hub. Each part says what it does and what it spends, and you can put it back.", setUpBox)}
      </ol>
      <p className="lk-line"><span className="lk-f2">More than one computer? A runner lets another machine do work for this Hub.</span><a className="lk-tap" href={href.settings("runners?open=add")}>How to add a runner</a></p>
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
  const [d, setD] = useState<StartData>({ facts: { doctor: null, runs: null, finished: null }, doctorErr: null, failing: [] });
  const [partsOn, setPartsOn] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    // the tick reads the switches itself: a viewer and a set-up both see it
    getSwitches().then((a) => { if (alive) setPartsOn(a.switches.some((s) => s.on)); }).catch(() => { /* no tick without an answer */ });
    return () => { alive = false; };
  }, [tick]);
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
    return () => { alive = false; };
  }, [tick]);
  return <GetStartedView d={d} onNew={onNew} onSearch={onSearch} firstRepo={firstRepo} startBox={startBox} partsOn={partsOn} setUpBox={<SetUpFor onRead={(a) => setPartsOn(a.switches.some((s) => s.on))} />} />;
}
