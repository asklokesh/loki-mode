// The door to a running app: Open your app, Put it in staging, Put it live, Take back staging or live, from the server's repo.door (GET /v1/ship/history). New file: Deploys, a finished
// run's page and a finished goal all show the same door, and Goals.tsx held a private copy. A put button first shows the plan (GET /v1/ship/plan) with how its
// provider was tried; the yes sends that plan's digest, and a plan that changed meanwhile is shown again. Buttons exist only for what the server listed.
import { useEffect, useState } from "react";
import { doAction, getShipHistory, HttpError, type AppDoor as DoorOf, type NeedAction, type PlanView, type ShipPlanAnswer } from "../api";
import { useAct } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { moveDeploy, planDeploy, sayYes } from "../lib/ship";
import { Icon } from "./Icon";
import { LookAfter } from "./LookAfter";
import { Said } from "./Shell";

const ENV_OF: Partial<Record<NeedAction["id"], string>> = { put_staging: "staging", put_live: "production" };
const PLAN_CHANGED = "The plan changed since you looked. Read it again.";

/** The line beside a plan: how its provider was tried before. "not run" says so; it is never worded as a pass. */
export const triedLine = (t: PlanView["tried"]): string => {
  const at = t.checked_at ? `, ${day(t.checked_at)}` : "";
  return t.mark === "not run" ? "Tried against: not run" : `Tried against: ${t.words}${t.against ? ` (${t.against})` : ""}${at}`;
};

/** The plan, read: one line per change, the note, and beside it how it was tried. Pure. */
export function PlanText({ plans }: { plans: readonly PlanView[] }) {
  return (
    <div className="blk">
      {plans.map((p) => (
        <div key={`${p.target} ${p.environment}`}>
          <p className="plain">Build <span className="mono">{p.commit.slice(0, 12)}</span></p>
          {p.there ? <p className="plain">This build is already there, so there is nothing to do.</p> : p.changes.length > 0 ? <ul className="plainlist">{p.changes.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p className="plain">This move changes nothing the plan can name.</p>}
          {p.note ? <p className="plain">{p.note}</p> : null}
          <p className="note">{triedLine(p.tried)}</p>
          {p.unsupported ? <p className="msg bad" role="status">This provider cannot make this move from here.</p> : !p.ok ? <p className="msg bad" role="status">The plan is not ready, so nothing can be put there yet.</p> : (p.blocked ?? []).length > 0 ? <ul className="plainlist">{p.blocked!.map((b, i) => <li key={i} className="msg bad">{b[0]!.toUpperCase() + b.slice(1)}.</li>)}</ul> : null}
        </div>
      ))}
    </div>
  );
}

/** A named person's yes to this build in production, which the plan said is missing. The server takes it only from a named approver. */
function SayYes({ repo, target, commit, onDone }: { repo: string; target: string; commit: string; onDone: () => void }) {
  const [by, setBy] = useState(""), { busy, said, act } = useAct(onDone);
  return (
    <div>
      <label className="fld">Your name, as the approvers list has it<input className="inp" type="text" value={by} onChange={(e) => setBy(e.target.value)} autoComplete="name" /></label>
      <div className="btns"><button type="button" className="btn pri" disabled={busy || !by.trim()} onClick={() => void act(async () => (await sayYes({ repo, target, environment: "production", commit, by: by.trim(), via: "the Hub" })).say)}>Say yes to this build</button></div>
      <Said said={said} />
    </div>
  );
}
const FIRST: Record<"preview" | "staging", string> = { preview: "Put it in preview first", staging: "Put it in staging first" };

/** One put button: press reads the plan, the yes sends its digest. Production also asks for the word. A yes that could not work is not offered: the plan says what is
 *  missing, with the button for that step when a person can take it here. */
function Put({ repo, target, a, onDone, environment = ENV_OF[a.id] ?? "staging" }: { repo: string; target: string; a: NeedAction; onDone: () => void; environment?: string }) {
  const [plan, setPlan] = useState<ShipPlanAnswer | null>(null), [typed, setTyped] = useState(""), [again, setAgain] = useState(false);
  const read = useAct(), send = useAct(onDone);
  const look = (): void => void read.act(async () => { setPlan(await planDeploy(repo, target, environment)); setTyped(""); return ""; });
  const needsWord = a.ask.some((f) => f.name === "confirm"), can = !!plan && plan.plans.length > 0 && plan.plans.every((p) => p.ok && !p.unsupported && !p.there && !(p.blocked ?? []).length), ready = can && (!needsWord || typed === environment), step = plan?.plans[0]?.next ?? null;
  const yes = (): void => {
    if (!plan || !ready) return;
    void send.act(async () => {
      try { const r = await moveDeploy({ repo, target, environment, digest: plan.digest, ...(needsWord ? { confirm: typed } : {}) }); setPlan(null); return r.say || "Done."; } catch (e) {
        if (e instanceof HttpError && e.code === "plan_changed") { setAgain(true); setPlan(await planDeploy(repo, target, environment)); throw new Error(PLAN_CHANGED); }
        throw e;
      }
    });
  };
  return (
    <div>
      <div className="btns"><button type="button" className={a.primary ? "btn pri" : "btn"} disabled={read.busy} aria-expanded={!!plan} onClick={() => (plan ? setPlan(null) : look())}>{a.label}</button></div>
      {plan ? (
        <form className="ask" onSubmit={(e) => { e.preventDefault(); yes(); }}>
          {again ? <p className="msg" role="status">{PLAN_CHANGED}</p> : null}
          <p className="plain">This is what would change in {environment}. Nothing is changed until you say yes.</p>
          <PlanText plans={plan.plans} />
          {needsWord && can ? <label className="fld">Type {environment} to confirm<input className="inp" type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label> : null}
          <div className="btns">{can ? <button type="submit" className="btn pri" disabled={!ready || send.busy}>{send.busy ? "Working" : `Yes, ${a.label.toLowerCase()}`}</button> : null}<button type="button" className="btn" onClick={() => setPlan(null)}>{can ? "Cancel" : "Close"}</button></div>
        </form>
      ) : null}
      {plan && step === "yes" ? <SayYes repo={repo} target={target} commit={plan.plans[0]!.commit} onDone={look} /> : null}
      {plan && (step === "preview" || step === "staging") ? <Put repo={repo} target={target} environment={step} a={{ ...a, id: "put_staging", label: FIRST[step], ask: [], primary: false }} onDone={() => { onDone(); look(); }} /> : null}
      <Said said={read.said?.bad ? read.said : null} />
      <Said said={send.said} />
    </div>
  );
}

/** Take back one place: the server's own asks (a reason, and in production the word), then its route. */
function Back({ a, onDone }: { a: NeedAction; onDone: () => void }) {
  const [open, setOpen] = useState(false), [asked, setAsked] = useState<Record<string, string>>({});
  const { busy, said, act } = useAct(onDone);
  const ready = a.ask.every((f) => !f.required || (asked[f.name] ?? "").trim() !== "");
  return (
    <div>
      <div className="btns"><button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{a.label}</button></div>
      {open ? (
        <form className="ask" onSubmit={(e) => { e.preventDefault(); if (ready) void act(() => doAction(a, asked)).then((ok) => { if (ok) setOpen(false); }); }}>
          {a.confirm ? <p className="plain">{a.confirm}</p> : <p className="plain">This takes the last deploy back, code and data.</p>}
          {a.ask.map((f) => <label key={f.name} className="fld">{f.label}<input className="inp" type="text" required={f.required} value={asked[f.name] ?? ""} onChange={(e) => setAsked({ ...asked, [f.name]: e.target.value })} autoComplete="off" /></label>)}
          <div className="btns"><button type="submit" className="btn" disabled={busy || !ready}>{busy ? "Working" : a.label}</button><button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button></div>
        </form>
      ) : null}
      <Said said={said} />
    </div>
  );
}

export const NOT_THIS = "This is the app as it is on the main copy, not this change. The change is in it once it is merged.";
/** One target's door. open_app is the link; the rest come from door.actions. Pure in its props. */
export function AppDoor({ repo, door, onDone = () => undefined, notThis = false }: { repo: string; door: DoorOf; onDone?: () => void; /** shown on the page of one run, whose change may not be in it */ notThis?: boolean }) {
  const at = safeHttpsHref(door.open?.url);
  const instead = [...new Set(door.actions.map((a) => a.instead).filter((x): x is string => !!x))];
  return (
    <div className="card">
      <h3>Your app: {door.target}</h3>
      {notThis ? <p className="note">{NOT_THIS}</p> : null}
      <div className="door">
      {at ? <div className="btns"><a className="btn pri" href={at} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open your app</a></div> : <p className="plain">No running address was recorded for {door.target}.</p>}
      {door.actions.filter((a) => !a.instead).map((a) => (ENV_OF[a.id] ? <Put key={a.id} repo={repo} target={door.target} a={a} onDone={onDone} /> : a.id === "take_back" ? <Back key={a.label} a={a} onDone={onDone} /> : null))}
      {instead.map((x) => <p key={x} className="note">{x}</p>)}
      {notThis ? null : <LookAfter target={door.target} repo={repo} />}
      </div>
    </div>
  );
}

/** The doors of one repository, read from the ship record: for a page that has a repository and no list of deploys (a finished run, a finished goal). Nothing is drawn while it loads; a Hub that cannot say shows one sentence and the way to Deploys. */
export function RepoDoor({ repo, quiet = false, notThis = false }: { repo: string; /** a page that is not about the app says nothing when there is no door */ quiet?: boolean; notThis?: boolean }) {
  const [found, setFound] = useState<{ repo: string; doors: DoorOf[] } | null | undefined>(undefined), [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    getShipHistory().then((x) => {
      if (!live) return;
      const name = repo.replace(/^github\.com\//, ""), r = x.repos.find((y) => y.repo === repo || y.repo.replace(/^github\.com\//, "") === name || y.repo.endsWith(`/${name}`));
      setFound(r?.door ? { repo: r.repo, doors: r.door } : null);
    }).catch(() => { if (live) setFound(null); });
    return () => { live = false; };
  }, [repo, n]);
  if (found === undefined) return null;
  if (!found || found.doors.length === 0) return quiet ? null : <div className="card"><p className="plain">No running address was recorded. <a className="lnk" href="#deploys">Open Deploys</a></p></div>;
  return <>{found.doors.map((d) => <AppDoor key={d.target} repo={found.repo} door={d} notThis={notThis} onDone={() => setN((x) => x + 1)} />)}</>;
}
