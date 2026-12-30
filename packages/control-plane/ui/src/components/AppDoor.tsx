// The door to a running app: Open your app, Put it in staging, Put it live, Take back staging or live, from the server's repo.door (GET /v1/ship/history). New file: Live, a finished
// run's page and a finished goal all show the same door, and Goals.tsx held a private copy. A put button first shows the plan (GET /v1/ship/plan) with how its
// provider was tried; the yes sends that plan's digest, and a plan that changed meanwhile is shown again. Buttons exist only for what the server listed.
import { rollbackPrompt } from "../../../../../loki-ts/src/cli/registry";
import { href } from "../lib/router";
import { useEffect, useState } from "react";
import { doAction, getShipHistory, HttpError, type AppDoor as DoorOf, type NeedAction, type PlanView, type ShipPlanAnswer } from "../api";
import { useAct } from "../lib/data";
import { day, safeHttpsHref } from "../lib/model";
import { moveDeploy, planDeploy, sayYes } from "../lib/ship";
import { Button, CopyButton, TextField } from "./Controls";
import { usePhone } from "./Table";
import { LookAfter } from "./LookAfter";
import { Say } from "./Shell";
import { Note } from "./Status";

const ENV_OF: Partial<Record<NeedAction["id"], string>> = { put_staging: "staging", put_live: "production" };
/** An address of this computer alone: http on the loopback host with a port and at most a path. */
export function onThisComputer(url: string | null | undefined): boolean {
  if (!url) return false;
  try { const u = new URL(url); return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.port !== "" && !u.username && !u.password && !u.search && !u.hash; } catch { return false; }
}
/** The address a page may link: an https one, or one of this computer when the page itself is read on this computer, so nobody is sent to their own loopback. */
export function appHref(url: string | null | undefined): string | null {
  const at = safeHttpsHref(url);
  if (at) return at;
  return onThisComputer(url) && ["127.0.0.1", "localhost", "[::1]"].includes(globalThis.location?.hostname ?? "") ? url! : null;
}
export const localSay = (url: string): string => `It answers at ${url} on the computer that runs this Hub. Open the Hub there to open it.`;

/** The line beside a plan: how its provider was tried before. "not run" says so; it is never worded as a pass. */
export const triedLine = (t: PlanView["tried"]): string => {
  const at = t.checked_at ? `, ${day(t.checked_at)}` : "";
  return t.mark === "not run" ? "Tried against: not run" : `Tried against: ${t.words}${t.against ? ` (${t.against})` : ""}${at}`;
};

/** The plan, read: one line per change, the note, and beside it how it was tried. Pure. */
export function PlanText({ plans, environment }: { plans: readonly PlanView[]; environment?: string }) {
  if (plans.length === 0) return <Note>{environment ? `This app has no ${environment} set up, so there is nothing to put a build in.` : "There is nothing to move: the app has no place set up for it."}</Note>;
  return (
    <div className="lk-sect">
      {plans.map((p) => (
        <div key={`${p.target} ${p.environment}`} className="lk-sect">
          <p className="lk-f2">Build <span className="lk-mono">{p.commit.slice(0, 12)}</span></p>
          {p.there ? <p>This build is already there, so there is nothing to do.</p> : p.changes.length > 0 ? <div role="list">{p.changes.map((c, i) => <div role="listitem" key={i}>{c}</div>)}</div> : <p>This move changes nothing the plan can name.</p>}
          {p.note ? <p>{p.note}</p> : null}
          <p className="lk-f3 lk-sm">{triedLine(p.tried)}</p>
          {p.unsupported ? <Note tone="bad">This move is not made from the Hub for this app. A person with a terminal on the Hub's computer makes it.<details><summary>The command</summary><Say text={`\`loki deploy to ${p.environment} --target ${p.target}\``} /></details></Note> : !p.ok ? <Note tone="bad">The plan is not ready, so nothing can be put there yet.</Note> : (p.blocked ?? []).length > 0 ? <div role="list">{p.blocked!.map((b, i) => <Note key={i} tone="bad">{b[0]!.toUpperCase() + b.slice(1)}.</Note>)}</div> : null}
        </div>
      ))}
    </div>
  );
}

/** A named person's yes to this build in production, which the plan said is missing. The server takes it only from a named approver. */
function SayYes({ repo, target, commit, onDone }: { repo: string; target: string; commit: string; onDone: () => void }) {
  const [by, setBy] = useState(""), { busy, said, act } = useAct(onDone);
  return (
    <div className="lk-sect">
      <TextField label="Your name, as the approvers list has it" type="text" value={by} onChange={(e) => setBy(e.target.value)} autoComplete="name" />
      <div className="lk-line"><Button busy={busy} disabled={!by.trim()} onClick={() => void act(async () => (await sayYes({ repo, target, environment: "production", commit, by: by.trim(), via: "the Hub" })).say)}>Say yes to this build</Button></div>
      <Told said={said} />
    </div>
  );
}
const FIRST: Record<"preview" | "staging", string> = { preview: "Put it in preview first", staging: "Put it in staging first" };
/** What a move said, or why it failed, as a note. */
export const Told = ({ said }: { said: { t: string; bad: boolean } | null }) => (said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null);

/** One put button: press reads the plan, the yes sends its digest. Production also asks for the word. A yes that could not work is not offered: the plan says what is
 *  missing, with the button for that step when a person can take it here. */
function Put({ repo, target, a, onDone, environment = (typeof a.body?.["environment"] === "string" ? a.body["environment"] : ENV_OF[a.id]) ?? "staging" }: { repo: string; target: string; a: NeedAction; onDone: () => void; environment?: string }) {
  const [plan, setPlan] = useState<ShipPlanAnswer | null>(null), [typed, setTyped] = useState("");
  const read = useAct(), send = useAct(onDone), phone = usePhone();
  const look = (): void => void read.act(async () => { setTyped(""); setPlan(null); setPlan(await planDeploy(repo, target, environment)); return ""; });
  const row = plan?.plans[0], matches = !!row && plan?.plans.length === 1 && row.target === target && row.environment === environment && !!row.commit && !!plan.digest;
  const may = matches && plan?.can_decide === true, step = may ? row.next : null;
  const needsWord = environment === "production" || a.ask.some((f) => f.name === "confirm");
  const can = may && row.ok && !row.unsupported && !row.there && !row.next && !(row.blocked ?? []).length;
  const ready = can && !read.busy && !send.busy && (!needsWord || typed === environment);
  const yes = (): void => {
    if (!plan || !ready) return;
    void send.act(async () => {
      try { const r = await moveDeploy({ repo, target, environment, digest: plan.digest, ...(needsWord ? { confirm: typed } : {}) }); setPlan(null); return r.say || "Done."; } catch (e) {
        if (e instanceof HttpError && ["plan_changed", "plan_blocked", "outcome_unknown"].includes(e.code ?? "")) {
          setTyped(""); setPlan(null);
          if (e.code === "plan_changed") setPlan(await planDeploy(repo, target, environment));
          if (e.code === "outcome_unknown") onDone();
        }
        throw e;
      }
    });
  };
  return (
    <div data-testid="put">
      <div className={phone ? "lk-field" : "lk-line"}><Button full={phone} busy={read.busy} disabled={send.busy} aria-expanded={!!plan} onClick={() => (plan ? setPlan(null) : look())}>{a.label}</Button></div>
      {plan ? (
        <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); yes(); }}>
          <p className="lk-long">Review the build for {target} in {environment}, from {repo}. Confirm to apply this plan.</p>
          <PlanText plans={plan.plans} environment={environment} />
          {row && !matches ? <Note tone="bad">The plan does not identify one build for {target} in {environment}. Read it again.</Note> : !plan.can_decide ? <Note>Only the owner of this Hub can move a build here.</Note> : null}
          {needsWord && can ? <TextField label={`Type ${environment} to confirm`} kind="code" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
          <div className="lk-line">{can ? <Button type="submit" kind="main" busy={send.busy} disabled={!ready}>{`Yes, ${a.label.toLowerCase()}`}</Button> : null}<Button onClick={() => setPlan(null)}>{can ? "Cancel" : "Close"}</Button></div>
        </form>
      ) : null}
      {row && step === "yes" && environment === "production" ? <SayYes key={row.commit} repo={repo} target={target} commit={row.commit} onDone={look} /> : null}
      {plan && (step === "preview" || step === "staging") ? <Put repo={repo} target={target} environment={step} a={{ ...a, id: "put_staging", label: FIRST[step], ask: [], primary: false }} onDone={() => { onDone(); look(); }} /> : null}
      <Told said={read.said?.bad ? read.said : null} />
      <Told said={send.said} />
    </div>
  );
}

/** Take back one place: the server's own asks (a reason, and in production the word), then its route. */
function Back({ a, onDone }: { a: NeedAction; onDone: () => void }) {
  const [open, setOpen] = useState(false), [asked, setAsked] = useState<Record<string, string>>({});
  const { busy, said, act } = useAct(onDone), phone = usePhone();
  const ready = a.ask.every((f) => !f.required || (asked[f.name] ?? "").trim() !== "") && (a.body?.["environment"] !== "production" || asked["confirm"] === "production");
  return (
    <div data-testid="back">
      <div className={phone ? "lk-field" : "lk-line"}><Button kind="harm" aria-expanded={open} onClick={() => setOpen(!open)}>{a.label}</Button></div>
      {open ? (
        <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (ready) void act(() => doAction(a, asked)).then((ok) => { if (ok) setOpen(false); }); }}>
          <p>{a.confirm ?? rollbackPrompt()}</p>
          {a.ask.map((f) => <TextField key={f.name} label={f.label} kind={f.name === "confirm" ? "code" : "text"} required={f.required} value={asked[f.name] ?? ""} onChange={(e) => setAsked({ ...asked, [f.name]: e.target.value })} autoComplete="off" />)}
          <div className="lk-line"><Button type="submit" kind="harm" busy={busy} disabled={!ready}>{a.label}</Button><Button onClick={() => setOpen(false)}>Cancel</Button></div>
        </form>
      ) : null}
      <Told said={said} />
    </div>
  );
}

export const NOT_THIS = "These controls are for the app, not this change. Check the build in each environment to see what is running.";
/** The running address: on a phone it is written out to read and copy, and the link is a full-width button. */
function Address({ at, label }: { at: string; label?: string }) {
  const phone = usePhone();
  return (
    <>
      {phone ? <div className="lk-line"><span className="lk-long lk-sm">{at}</span><CopyButton text={at} small what="the address" /></div> : null}
      <div className={phone ? "lk-field" : "lk-line"}><Button full={phone} className="lk-tap" icon="ext" href={at} target="_blank" rel="noopener noreferrer" aria-label={label}>Open your app</Button></div>
    </>
  );
}

/** What a person can do to one target: the put and take-back buttons from door.actions, and the sentences for what the server said cannot be done. Pure in its props. */
export function DoorActions({ repo, door, onDone = () => undefined }: { repo: string; door: DoorOf; onDone?: () => void }) {
  const instead = [...new Set(door.actions.map((a) => a.instead).filter((x): x is string => !!x))];
  return (
    <div className="lk-door" data-testid="door-actions">
      {door.actions.filter((a) => !a.instead).map((a) => {
        const key = `${repo}/${door.target}/${a.id}/${String(a.body?.["environment"] ?? a.label)}`;
        return ENV_OF[a.id] ? <Put key={key} repo={repo} target={door.target} a={a} onDone={onDone} /> : a.id === "take_back" ? <Back key={key} a={a} onDone={onDone} /> : null;
      })}
      {instead.map((x) => <p key={x} className="lk-f2 lk-sm">{x}</p>)}
    </div>
  );
}
/** One target's door. open_app is the link; the rest come from door.actions. Pure in its props. */
export function AppDoor({ repo, door, onDone = () => undefined, notThis = false }: { repo: string; door: DoorOf; onDone?: () => void; /** shown on the page of one run, whose change may not be in it */ notThis?: boolean }) {
  const at = appHref(door.open?.url), url = door.open?.url;
  return (
    <section className="lk-sect" aria-label={`Your app: ${door.target}`}>
      <h2>Your app: {door.target}</h2>
      {notThis ? <p className="lk-f3 lk-sm">{NOT_THIS}</p> : null}
      {at ? <Address at={at} /> : <p className="lk-f2">{onThisComputer(url) ? localSay(url!) : `No running address was recorded for ${door.target}.`}</p>}
      <DoorActions repo={repo} door={door} onDone={onDone} />
      {notThis ? null : <LookAfter target={door.target} repo={repo} />}
    </section>
  );
}

/** Every target of one repository as one block: what is said about the app is said once, and each target has its name, its address and its buttons. Pure in its props. */
export function AppDoors({ repo, doors, notThis = false, onDone = () => undefined }: { repo: string; doors: readonly DoorOf[]; notThis?: boolean; onDone?: () => void }) {
  if (doors.length === 1) return <AppDoor repo={repo} door={doors[0]!} notThis={notThis} onDone={onDone} />;
  return (
    <section className="lk-sect" aria-label="Your app">
      <h2>Your app</h2>
      {notThis ? <p className="lk-f3 lk-sm">{NOT_THIS}</p> : null}
      {doors.map((d) => {
        const at = appHref(d.open?.url), url = d.open?.url;
        return (
          <div key={d.target} className="lk-field" data-testid="door-target">
            <p><b>{d.target}</b>{at ? null : <span className="lk-f2"> {onThisComputer(url) ? localSay(url!) : "No running address was recorded."}</span>}</p>
            {at ? <Address at={at} label={`Open your app: ${d.target}`} /> : null}
            <DoorActions repo={repo} door={d} onDone={onDone} />
            {notThis ? null : <LookAfter target={d.target} repo={repo} />}
          </div>
        );
      })}
    </section>
  );
}

/** The buttons of each door a page may draw: none for a change that was taken back, and no take back for one that is not merged. */
export const doorsShown = (doors: readonly DoorOf[], openOnly: boolean, noBack: boolean): DoorOf[] => doors.map((d) => ({ ...d, actions: openOnly ? [] : noBack ? d.actions.filter((a) => a.id !== "take_back") : d.actions }));
/** The doors of one repository, read from the ship record: for a page that has a repository and no list of deploys (a finished run, a finished goal). Nothing is drawn while it loads; a Hub that cannot say shows one sentence and the way to Live. */
export function RepoDoor({ repo, quiet = false, notThis = false, openOnly = false, noBack = false }: { repo: string; /** a page that is not about the app says nothing when there is no door */ quiet?: boolean; notThis?: boolean; /** the change of this page is not merged: there is nothing of it to take back */ noBack?: boolean; /** the change of this page was taken back: the app can be opened, and no build is moved from here */ openOnly?: boolean }) {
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
  if (!found || found.doors.length === 0) return quiet ? null : <section className="lk-sect"><p className="lk-f2">No running address was recorded.</p><div className="lk-line"><Button href={href.hub("deploys")}>Open Live</Button></div></section>;
  const doors = doorsShown(found.doors, openOnly, noBack);
  return <AppDoors repo={found.repo} doors={doors} notThis={notThis} onDone={() => setN((x) => x + 1)} />;
}
