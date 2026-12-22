// What is live where, since when, and every deploy, check and rollback that led there (#1016). The Signed record tab (Record.tsx) shows the deploys of one
// piece of work; nothing else showed an environment. Drawn from GET /v1/ship/history, which reads the signed ship record (loki-ts/src/ship/ledger.ts). A held
// build is accepted or rolled back from its row, by the person the Hub belongs to, through the same command the terminal runs (lib/ship.ts); anyone else reads
// who decides and the command. How delivered work stood is on Montrics. Moves are drawn here only when a move exists.
import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import { getShipHistory, HttpError, type DeployChecks, type ShipEnvironment, type ShipLine, type ShipRepo, type Standing } from "../api";
import { ago, day, safeHttpsHref } from "../lib/model";
import { useAct } from "../lib/data";
import { labelClass } from "../lib/pages";
import { useRoute } from "../lib/router";
import { acceptDeploy, rollBackDeploy } from "../lib/ship";
import { AppDoor } from "./AppDoor";
import { Icon } from "./Icon";
import { Moves } from "./Moves";
import { ProgramMoves, stamp } from "./ProgramMoves";
import { EmptyState, Loading, Said, Say } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "none");
const ended = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1).replace(/[.\s]+$/, "")}.`;
const ORDER: readonly ShipEnvironment[] = ["production", "staging", "preview"];

const STATE: Record<Standing["state"], [word: string, cls: string]> = { live: ["LIVE", labelClass("VERIFIED")], held: ["ON HOLD", labelClass("NOT_PROVEN")], unknown: ["NOT KNOWN", labelClass("NOT_PROVEN")], empty: ["NO BUILD YET", labelClass("")] };
/** One plain sentence for what is in an environment now. */
function standingLine(x: Standing): string {
  if (x.state === "empty") return "It has a database and no build yet.";
  if (x.state === "held") return "A build is there and nobody has accepted it.";
  if (x.state === "unknown") return "A deploy was cut off or failed there, so nobody knows what it runs.";
  return x.healthy ? "It answered when it was last checked." : "It was accepted, and nobody saw it answer.";
}

/** The word, the chip and the tone of one line of the record. */
function wordOf(l: ShipLine): { word: string; cls: string; tone: string } {
  const end = l.data.end;
  if (l.kind === "rollback") return end === "rolled back" ? { word: "ROLLED BACK", cls: labelClass("TESTED"), tone: "warn" } : end === "held" && l.data.rolled_back?.unseen ? { word: "WAITS FOR YOU", cls: labelClass("NOT_PROVEN"), tone: "warn" } : { word: end === "held" ? "ROLLBACK ON HOLD" : "ROLLBACK FAILED", cls: labelClass("FAILED"), tone: "bad" };
  if (l.kind === "deploy") {
    if (end === "accepted") return { word: "ACCEPTED", cls: labelClass("VERIFIED"), tone: "ok" };
    if (end === "rolled back") return { word: "ROLLED BACK", cls: labelClass("TESTED"), tone: "warn" };
    if (end === "held") return { word: "ON HOLD", cls: labelClass("NOT_PROVEN"), tone: "warn" };
    return end === "started" ? { word: "NOT FINISHED", cls: labelClass("NOT_PROVEN"), tone: "warn" } : { word: "FAILED", cls: labelClass("FAILED"), tone: "bad" };
  }
  if (l.kind === "accept" && end === "held") return { word: "STILL ON HOLD", cls: labelClass("NOT_PROVEN"), tone: "warn" };
  if (l.kind === "accept") return l.data.withdrawn ? { word: "ACCEPTANCE TAKEN BACK", cls: labelClass("NOT_PROVEN"), tone: "warn" } : { word: "ACCEPTED BY A PERSON", cls: labelClass("TESTED"), tone: "ok" };
  const other = { yes: "YES GIVEN", approval: "APPROVED", database: "DATABASE", incident: "INCIDENT", program: "CHANGE" }[l.kind];
  return { word: other, cls: labelClass(l.kind === "incident" ? "FAILED" : ""), tone: l.kind === "incident" ? "bad" : "idle" };
}
function sayOf(l: ShipLine): string {
  const d = l.data;
  const by = l.by ? ` by ${l.by}` : "";
  if (l.kind === "yes") return d.via ? `${l.by ?? "A named approver"}, a named approver, said yes, from ${d.via}, on ${stamp(l.at)}.` : `A yes for this build${by}, on ${stamp(l.at)}.`;
  if (l.kind === "approval") return `${ended(`approved ${(d.class ?? "a change").replace(/-/g, " ")}${by}`)}${d.note ? ` ${ended(d.note)}` : ""}`;
  if (l.kind === "accept" && d.finding) return `${ended(`${d.withdrawn ? "no longer accepted" : "a safety finding was accepted"}${by}: ${d.finding.plain ?? "not named"}`)}${d.reason ? ` The reason: ${ended(d.reason)}` : ""}`;
  if (l.kind === "accept" && d.end === "held") return ended(`asked to accept${by}, and it stays on hold: ${d.reason ?? "no reason was recorded"}`);
  if (l.kind === "accept") return `${ended(`accepted${by}: ${d.reason ?? "no reason was recorded"}`)}${d.held_for ? ` It was held because: ${ended(d.held_for)}` : ""}`;
  if (l.kind === "database") return `A database was made${by}.`;
  if (l.kind === "incident") return `An incident was linked to this build${by}.`;
  const back = d.rolled_back?.unseen ? ` The files of build ${short(d.rolled_back.to)} are back in the repository. Loki cannot see when they run: look, then accept.` : d.rolled_back ? ` It went back to ${short(d.rolled_back.to)}.` : "";
  if (l.kind === "rollback") return `${ended(`taken back${by}${d.reason ? `: ${d.reason}` : ""}`)}${back}`;
  if (d.end === "started") return "It started and did not end, so what is there is not known.";
  return `${d.decision?.reason ? ended(d.decision.reason) : ended(d.end ?? "no result was recorded")}${back}`;
}

function Checks({ c }: { c: DeployChecks }) {
  const passed = c.scripts.filter((x) => x.ok).length;
  const lines = c.lines?.lines ?? [];
  const broken = lines.filter((x) => x.state === "not_shown" || x.state === "not_runnable");
  const over = (c.errors.new_errors ?? 0) > (c.errors.allowed ?? 0);
  const health = c.health.status === "healthy" ? "ok" : c.health.status === "unchecked" ? "idle" : "bad";
  return (
    <ul className="checks" style={{ display: "block" }}>
      <li><span className={`st ${health}`} /><span>Does it answer: {c.health.note}</span></li>
      {c.lines ? <li><span className={`st ${broken.length ? "bad" : lines.some((x) => x.state === "shown") ? "ok" : "idle"}`} /><span>Its own lines: {ended(c.lines.note)}{broken.map((x) => ` ${ended(`line ${x.n}, ${x.line}: ${x.reason}`)}`)}</span></li> : null}
      <li><span className={`st ${c.scripts.length === 0 ? "idle" : passed === c.scripts.length ? "ok" : "bad"}`} /><span>{c.scripts.length === 0 ? "No acceptance script ran against it." : `${passed} of ${c.scripts.length} acceptance script${s(c.scripts.length)} passed against it.`}{c.scripts.filter((x) => !x.ok).map((x) => ` ${x.script}: ${ended(x.note)}`)}</span></li>
      <li><span className={`st ${c.errors.state !== "watched" ? "idle" : over ? "bad" : "ok"}`} /><span>Errors after it: {c.errors.note}</span></li>
    </ul>
  );
}

function Line({ l }: { l: ShipLine }) {
  const w = wordOf(l);
  const link = safeHttpsHref(l.data.link);
  const data = [l.data.data?.note, l.data.rolled_back?.data?.note, l.data.data_back?.note].filter((x): x is string => !!x);
  return (
    <li className="item" style={{ gridTemplateColumns: "18px minmax(0,1fr)" }}>
      <span className={`st ${w.tone}`} style={{ marginTop: 4 }} />
      <div>
        <div className="ihead" style={{ flexWrap: "wrap" }}><span><span className={w.cls}>{w.word}</span> {l.data.rehearsal ? <span className="lbl">rehearsal: nothing left this computer</span> : null}</span><span className="sub" title={l.at}>{ago(l.at)}{l.commit ? `, build ${short(l.commit)}` : ""}</span></div>
        <p className="plain">{sayOf(l)} {link ? <a href={link} target="_blank" rel="noopener noreferrer">Open the incident</a> : null}</p>
        {l.data.checks ? <Checks c={l.data.checks} /> : null}
        {data.map((x) => <p key={x} className="plain">Data: {ended(x)}</p>)}
        {l.trusted ? null : <p className="note warn">This line is not signed by this computer, so nothing relies on it.</p>}
        {l.data.statement || l.data.decision?.by ? <details><summary>Details</summary><div className="raw">{[l.data.statement ? `signed statement: ${l.data.statement}` : null, l.data.decision?.by ? `decided by: ${l.data.decision.by === "model" ? "a model that read the checks" : "a fixed rule"}` : null, `record: ${l.id}`].filter(Boolean).join("\n")}</div></details> : null}
      </div>
    </li>
  );
}

/** Accept or roll back the build held in one environment: a reason is asked for, production rollback also asks for the environment's name. The server runs
 *  the command the terminal runs, so its refusal is the command's own sentence and is shown as it is. */
function Decide({ repo, target, environment, onDone }: { repo: string; target: string; environment: ShipEnvironment; onDone: () => void }) {
  const [kind, setKind] = useState<"accept" | "rollback" | null>(null);
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const { busy, said, act } = useAct(onDone);
  const id = `decide-${target}-${environment}`;
  const needsName = kind === "rollback" && environment === "production";
  const ready = reason.trim().length > 0 && (!needsName || typed === environment);
  const send = (): void => {
    if (!kind || !ready) return;
    const body = { repo, target, environment, reason: reason.trim(), ...(needsName ? { confirm: typed } : {}) };
    void act(async () => (await (kind === "accept" ? acceptDeploy(body) : rollBackDeploy(body))).say).then((ok) => { if (ok) { setKind(null); setReason(""); setTyped(""); } });
  };
  return (
    <div>
      <div className="btns">
        <button type="button" className="btn pri" aria-expanded={kind === "accept"} onClick={() => setKind(kind === "accept" ? null : "accept")}>Accept this build</button>
        <button type="button" className="btn" aria-expanded={kind === "rollback"} onClick={() => setKind(kind === "rollback" ? null : "rollback")}>Roll back</button>
      </div>
      {kind ? (
        <form className="ask" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <p className="plain">{kind === "accept" ? "Accepting says this build may stay here. Your name and reason are signed into the record." : "This takes the last deploy back, code and data."}</p>
          <label className="f" htmlFor={`${id}-why`}>Reason</label>
          <input className="inp" id={`${id}-why`} type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />
          {needsName ? <><label className="f" htmlFor={`${id}-name`}>Type {environment} to roll it back</label><input className="inp" id={`${id}-name`} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></> : null}
          <div className="btns"><button type="submit" className={kind === "accept" ? "btn pri" : "btn"} disabled={!ready || busy}>{busy ? "Working" : kind === "accept" ? "Accept" : "Roll back"}</button><button type="button" className="btn" onClick={() => setKind(null)}>Cancel</button></div>
        </form>
      ) : null}
      <Said said={said} />
    </div>
  );
}

const SHOWN = 10;
/** One environment of one target: what is there now, then everything that happened there, the newest first. */
function Place({ now, lines, target, environment, repo, canDecide, onDecided }: { now: Standing | undefined; lines: readonly ShipLine[]; target: string; environment: ShipEnvironment; repo: string; canDecide: boolean; onDecided: () => void }) {
  const [all, setAll] = useState(false);
  const newest = [...lines].reverse();
  const url = safeHttpsHref(now?.url);
  return (
    <div className="card">
      <div className="ihead" style={{ flexWrap: "wrap" }}><h3>{environment.charAt(0).toUpperCase()}{environment.slice(1)} of {target}</h3>{now ? <span className={STATE[now.state][1]}>{STATE[now.state][0]}</span> : null}</div>
      {now ? <p className="plain">{standingLine(now)}{now.commit && (now.state === "live" || now.state === "held") ? ` Build ${short(now.commit)}, ${now.verified ? "shipped with a VERIFIED receipt" : "not proven when it shipped"}, there since ${day(now.at)}.` : ""}{now.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}</p> : null}
      {now?.state === "held" ? (canDecide ? <Decide repo={repo} target={target} environment={environment} onDone={onDecided} /> : <p className="plain"><Say text={`The person who runs this Hub decides this: \`loki deploy accept --target ${target} --environment ${environment}\``} /></p>) : null}
      {url ? <div className="btns"><a className="btn" href={url} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open it</a></div> : null}
      <ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>{(all ? newest : newest.slice(0, SHOWN)).map((l, i) => <Line key={`${l.id}-${i}`} l={l} />)}</ul>
      {newest.length > SHOWN && !all ? <button type="button" className="more" onClick={() => setAll(true)}>Show all {newest.length}</button> : null}
    </div>
  );
}

function History({ repos, canDecide, onDecided }: { repos: readonly ShipRepo[]; canDecide: boolean; onDecided: () => void }) {
  if (repos.length === 0) return <EmptyState say="Nothing has been deployed through Loki on this computer yet." next={<p className="plain"><Say text="A deploy is started by a person, in a terminal: `loki deploy to preview`. A change across several repositories is first moved with `loki deploy program <id> --target T --environment E`, and has its card here after that." /></p>} />;
  return <>{repos.map((r) => {
    const places = new Map<string, { target: string; environment: ShipEnvironment }>();
    for (const x of [...r.environments, ...r.history]) if (x.target && x.environment) places.set(`${x.target} ${x.environment}`, { target: x.target, environment: x.environment });
    const sorted = [...places.values()].sort((a, b) => a.target.localeCompare(b.target) || ORDER.indexOf(a.environment) - ORDER.indexOf(b.environment));
    const elsewhere = r.history.filter((l) => !l.target || !l.environment);
    return (
      <Fragment key={r.repo}>
        <h2>{r.repo.replace(/^github\.com\//, "")}</h2>
        {(r.door ?? []).map((d) => <AppDoor key={`door ${d.target}`} repo={r.repo} door={d} onDone={onDecided} />)}
        {sorted.map((p) => <Place key={`${p.target} ${p.environment}`} {...p} repo={r.repo} canDecide={canDecide} onDecided={onDecided} now={r.environments.find((e) => e.target === p.target && e.environment === p.environment)} lines={r.history.filter((l) => l.target === p.target && l.environment === p.environment)} />)}
        <ProgramMoves repo={r.repo} programs={r.programs} canDecide={canDecide} onDone={onDecided} />
        {elsewhere.length ? <div className="card"><h3>Approvals</h3><ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>{[...elsewhere].reverse().map((l) => <Line key={l.id} l={l} />)}</ul></div> : null}
      </Fragment>
    );
  })}</>;
}

export interface DeploysViewProps { repos: readonly ShipRepo[] | null; err: { status: number; message: string } | null; onRetry: () => void; /** this viewer may accept and roll back here (the Hub's owner, on its own machine) */ canDecide?: boolean; onDecided?: () => void; /** drawn under the deploys: Moves, when one exists */ after?: ReactNode }
/** The page, pure in its props. */
export function DeploysView({ repos, err, onRetry, canDecide = false, onDecided = () => undefined, after = null }: DeploysViewProps) {
  let body: ReactNode;
  if (err && (err.status === 403 || err.status === 404)) body = <EmptyState say="Deploys are read from the computer that runs this Hub, by the person it belongs to. Open the Hub there." next={<a className="btn" href="#work">See all work</a>} />;
  else if (err) body = <div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  else if (!repos) body = <Loading what="Reading what was deployed" rows={5} />;
  else body = <History repos={repos} canDecide={canDecide} onDecided={onDecided} />;
  return (
    <section className="page"><div className="dwrap">
      <p className="lede">What is live where, since when, and what is waiting for a yes.</p>
      {body}
      {after}
    </div></section>
  );
}

export function Deploys() {
  const route = useRoute();
  const [repos, setRepos] = useState<ShipRepo[] | null>(null), [canDecide, setCanDecide] = useState(false);
  const [err, setErr] = useState<DeploysViewProps["err"]>(null);
  const [again, setAgain] = useState(0);
  const only = route.query?.["repo"];
  useEffect(() => {
    let live = true;
    setErr(null);
    getShipHistory().then((x) => { if (live) { setRepos(x.repos); setCanDecide(x.can_decide === true); } }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  // the held count is part of Needs you: the rest of the page reads it again
  const decided = useCallback((): void => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }, []);
  return <DeploysView repos={repos && only ? repos.filter((r) => r.repo === only) : repos} err={err} onRetry={retry} canDecide={canDecide} onDecided={decided} after={<Moves quiet />} />;
}
