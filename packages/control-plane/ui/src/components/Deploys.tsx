// What is live where, since when, and every deploy, check and rollback that led there (#1016). One table of apps against environments (Now), the held builds above it,
// the changes that span repositories under it, and every line of the signed ship record as a table (History). A row opens its app in a panel beside the table. Drawn from
// GET /v1/ship/history, which reads the signed ship record (loki-ts/src/ship/ledger.ts). A held build is accepted or taken back from its place, by the person the Hub
// belongs to, through the same command the terminal runs (lib/ship.ts); anyone else reads who decides and the command. How delivered work stood is on Montrics.
import { rollbackPrompt } from "../../../../../loki-ts/src/cli/registry";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authToken, base, deploymentDecisionReceipt, deploymentId, deploymentReview, get, getShipHistory, HttpError, sendJson, type AccessPageFinding, type DeployChecks, type KeptAccessibility, type NoPlace, type ShipEnvironment, type ShipLine, type ShipProgram, type ShipRepo, type Standing } from "../api";
import { actionFailure, outcomeUnknown, useAct } from "../lib/data";
import { ago, day, safeHttpsHref } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { acceptDeploy, rollBackDeploy } from "../lib/ship";
import { appHref, DoorActions, localSay, onThisComputer, Told } from "./AppDoor";
import { Button, CopyButton, Fold, MenuButton, PageHead, SidePanel, TextField, Tabs, type MenuItem } from "./Controls";
import { DataTable, FilterBar, usePhone, type Column, type Group, type Summary } from "./Table";
import { StateWord, type Weight } from "./LabelWord";
import { Affected } from "./Affected";
import { LookAfter } from "./LookAfter";
import { Moved } from "./Moved";
import { ServiceRecord } from "./ServiceRecord";
import { Settlement } from "./Settlement";
import { changeName, changesOf, ChangeView, moveResult, RecordedMove, SchemaWrites, stamp, StandWord, standingOf, type Change } from "./ProgramMoves";
import { useFrame, Say } from "./Shell";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "none");
const ended = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1).replace(/[.\s]+$/, "")}.`;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];

/** Heavy when a person should look. A local rehearsal says nothing about the deployed app. */
export type Stand = "Live" | "Held" | "Moving" | "Failed" | "Taken back" | "Never" | "Rehearsal" | "Unknown";
const WEIGHT: Record<Stand, Weight> = { Live: undefined, Held: "look", Moving: undefined, Failed: "look", "Taken back": "quiet", Never: "quiet", Rehearsal: "quiet", Unknown: "look" };
export const PlaceWord = ({ word }: { word: Stand }) => <span data-testid="deploy-mark" data-mark={word}><StateWord word={word} weight={WEIGHT[word]} /></span>;

/** One plain sentence for what is in an environment now. */
function standingLine(x: Standing): string {
  if (x.state === "empty") return "No build is recorded for this environment.";
  if (x.gitops && x.state === "held") return x.controller_required && controllerFresh(x)
    ? "A matching controller report is current. This GitOps move still needs owner acceptance."
    : "This GitOps move waits for the owner to confirm what the controller applied and which image is serving.";
  if (x.gitops && x.state === "live" && x.controller_verified)
    return `Controller observed at ${stamp(x.controller_observed_at!)}. This records the serving image at that time. Customer outcomes require separate evidence.`;
  if (x.gitops || x.controller_verified === false) return "Controller state is unconfirmed. Check the applied revision in Argo CD or Flux and the image serving traffic.";
  if (x.state === "held") return "A build is there and nobody has accepted it.";
  if (x.state === "unknown") return "The last move there was not confirmed, so nobody knows what it runs.";
  return x.healthy ? "It answered at the last recorded check, which is not a check made now." : "A build was accepted. Its health is not confirmed: open the app and check it.";
}

const configOid = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
function gitopsOf(l: ShipLine | undefined): ShipLine["gitops"] {
  if (!l?.trusted || l.data.rehearsal || (l.kind !== "deploy" && l.kind !== "rollback")) return;
  const fact = l.gitops;
  if (!fact) return;
  if (fact.state === "unconfirmed") return fact;
  if (fact.state === "confirmed" && l.data.end === "started") return;
  return configOid(fact.commit) ? fact : undefined;
}
function GitOpsFacts({ fact, observation }: { fact: NonNullable<ShipLine["gitops"]>; observation?: Standing }) {
  const status = fact.state === "attempted" ? "Attempted configuration commit" : "Configuration commit confirmed in Git";
  const reported = fact.state === "confirmed" && fact.reported && typeof fact.reported.by === "string" &&
    fact.reported.by && Number.isFinite(Date.parse(fact.reported.at)) ? fact.reported : null;
  return <section className="lk-field lk-long" aria-label="GitOps configuration">
    <h3>GitOps configuration</h3>
    {fact.state === "unconfirmed" ? <p>The configuration commit could not be confirmed.</p> :
      <div className="lk-field"><span>{status}</span><div className="lk-line lk-long">
        <code className="lk-long">{fact.commit}</code><CopyButton small text={fact.commit} what="configuration commit" />
      </div></div>}
    {fact.state === "attempted" ? <p>The push is unconfirmed. Compare the configuration branch, the controller’s applied revision and serving image, and any recorded database changes before taking another action.</p> : null}
    {observation ? <p>A signed controller report matched the applied configuration and serving image at <Time at={observation.controller_observed_at} ago={false} />.
      The report expires at <Time at={observation.controller_valid_until} ago={false} />.</p> :
      <p>The applied configuration and serving image are unconfirmed. Check both in Argo CD or Flux.</p>}
    {reported ? <p>{reported.by} signed an operator report on <Time at={reported.at} ago={false} />.</p> : null}
  </section>;
}

function reversalIds(rollback: unknown, migration: unknown, acceptance: unknown, automatic?: true): boolean {
  if (automatic !== undefined) return automatic === true && acceptance === null && typeof rollback === "string" &&
    deploymentId.test(rollback) && rollback === migration;
  const ids = acceptance === null ? [rollback, migration] : [rollback, migration, acceptance];
  return ids.every(id => typeof id === "string" && deploymentId.test(id)) && new Set(ids).size === ids.length;
}

function signedReview(l: ShipLine): boolean {
  const d = l.data;
  return l.kind === "migration_review" && l.trusted === true && typeof l.by === "string" && !!l.by.trim() &&
    typeof l.id === "string" && deploymentId.test(l.id) &&
    d.observation === "matches_before" && reversalIds(d.expected_deploy, d.migration_deploy, d.acceptance, d.automatic) &&
    ![d.expected_deploy, d.migration_deploy, d.acceptance].includes(l.id);
}

/** A finished move whose own record does not show what is serving. It is neither failed nor taken back: it may have landed. */
function unconfirmed(l: ShipLine): boolean {
  const state = (l.data as { now?: { state?: string } }).now?.state, end = l.data.end;
  return (l.kind === "deploy" || l.kind === "rollback") && !l.data.rehearsal &&
    (end === "failed" ? !state || state === "unknown" : (end === "held" || end === "rolled back") && state === "unknown");
}
const UNKNOWN_OUTCOME = "The outcome is unknown. Check what is serving before another move.";

/** The word of one line of the record, how heavy it is, and what its place is after it. */
function wordOf(l: ShipLine): { word: string; mark: Stand | null; weight?: Weight } {
  if (!l.trusted) return { word: "Unverified record", mark: null, weight: "look" };
  if (l.kind === "migration_review") return { word: signedReview(l) ? "Database review" : "Database review unconfirmed", mark: null, weight: "look" };
  if (l.data.rehearsal) {
    if (l.data.end === "held") return { word: "Rehearsal held", mark: null, weight: "look" };
    if (l.data.end === "failed" || l.data.end === "started") return { word: "Rehearsal incomplete", mark: null, weight: "look" };
    if (l.kind === "rollback") return { word: "Rollback rehearsal", mark: null, weight: "quiet" };
    return { word: "Rehearsal", mark: "Rehearsal", weight: "quiet" };
  }
  const end = l.data.end;
  if (gitopsOf(l)?.state === "attempted") return { word: "Push unconfirmed", mark: "Unknown", weight: "look" };
  if (gitopsOf(l)?.state === "unconfirmed") return { word: "Configuration unconfirmed", mark: "Unknown", weight: "look" };
  if (l.kind === "deploy" && l.data.provider === "gitops" && end === "accepted")
    return { word: "Controller unconfirmed", mark: "Unknown", weight: "look" };
  if (unconfirmed(l)) return { word: l.kind === "rollback" ? "Take-back unconfirmed" : "Outcome unknown", mark: "Unknown", weight: "look" };
  if (l.kind === "deploy" && end === "withdrawn") return { word: "Not started", mark: null, weight: "quiet" };
  if (l.kind === "rollback" && end === "started") return { word: "Rollback incomplete", mark: "Moving", weight: "look" };
  if (l.kind === "rollback") return end === "rolled back" ? { word: "Taken back", mark: "Taken back", weight: "quiet" } : end === "held" && l.data.rolled_back?.unseen ? { word: "Waits for you", mark: "Held", weight: "look" } : { word: end === "held" ? "Take-back on hold" : "Take-back failed", mark: end === "held" ? "Held" : "Failed", weight: "look" };
  if (l.kind === "deploy") {
    if (end === "accepted") return { word: "Accepted", mark: null };
    if (end === "rolled back") return { word: "Taken back", mark: "Taken back", weight: "quiet" };
    if (end === "held") return { word: "Held", mark: "Held", weight: "look" };
    return end === "started" ? { word: "Not finished", mark: "Moving", weight: "look" } : { word: "Failed", mark: "Failed", weight: "look" };
  }
  if (l.kind === "accept" && end === "started") return { word: "Acceptance unfinished", mark: null, weight: "look" };
  if (l.kind === "accept" && end === "held") return { word: "Still held", mark: "Held", weight: "look" };
  if (l.kind === "accept" && l.data.provider === "gitops")
    return { word: end === "accepted" && configOid(l.data.operator_reported_configuration) ? "Operator report" : "Report unconfirmed", mark: null, weight: "look" };
  if (l.kind === "accept") return l.data.withdrawn ? { word: "Acceptance taken back", mark: null, weight: "look" } : { word: "Accepted by a person", mark: null };
  if (l.kind === "yes" && l.data.withdrawn) return { word: "Yes taken back", mark: null, weight: "look" };
  const other = { yes: "Yes given", approval: "Approved", database: "Database", incident: "Incident", program: "Change", recovery: "Automatic recovery" }[l.kind];
  return { word: other, mark: null, weight: l.kind === "incident" ? "look" : undefined };
}
function sayOf(l: ShipLine): string {
  const d = l.data;
  const by = l.by ? ` by ${l.by}` : "";
  if (l.kind === "migration_review") return signedReview(l)
    ? d.automatic
      ? `The database matched its pre-migration state at review time. Recorded${by} for automatic reversal of deployment ${d.expected_deploy}. The review left the deployment held.`
      : `The database matched its pre-migration state at review time. Recorded${by} for rollback ${d.expected_deploy}, migration ${d.migration_deploy}${d.acceptance ? `, acceptance ${d.acceptance}` : ""}. The review left the rollback held.`
    : "The original signed migration records could not be confirmed. Ask the database operator to review them.";
  if (l.kind === "yes" && d.withdrawn) return `${l.by ?? "A named person"} took back their yes${d.via ? `, from ${d.via},` : ""} on ${stamp(l.at)}.`;
  if (l.kind === "yes") return d.via ? `${l.by ?? "A named approver"}, a named approver, said yes, from ${d.via}, on ${stamp(l.at)}.` : `A yes for this build${by}, on ${stamp(l.at)}.`;
  if (l.kind === "approval") return `${ended(`approved ${(d.class ?? "a change").replace(/-/g, " ")}${by}`)}${d.note ? ` ${ended(d.note)}` : ""}`;
  if (l.kind === "accept" && d.finding) return `${ended(`${d.withdrawn ? "no longer accepted" : "a safety finding was accepted"}${by}: ${d.finding.plain ?? "not named"}`)}${d.reason ? ` The reason: ${ended(d.reason)}` : ""}`;
  if (l.kind === "accept" && d.end === "started") return "Acceptance did not finish. Reconcile the migration records and database before retrying.";
  if (l.kind === "accept" && d.end === "held") return ended(`asked to accept${by}, and it stays on hold: ${d.reason ?? "no reason was recorded"}`);
  if (l.kind === "accept" && d.provider === "gitops")
    return d.end === "accepted" && configOid(d.operator_reported_configuration)
      ? `Operator report${by} for configuration ${d.operator_reported_configuration}. Controller state is unconfirmed.`
      : "The original operator report could not be confirmed. Review the signed record and controller history.";
  if (d.provider === "gitops" && d.end === "accepted") return "The signed Git record cannot establish which image is serving.";
  if (l.kind === "accept") return `${ended(`accepted${by}: ${d.reason ?? "no reason was recorded"}`)}${d.held_for ? ` It was held because: ${ended(d.held_for)}` : ""}`;
  if (l.kind === "recovery") return `${ended(`${d.reason ?? "automatic recovery was changed"}${by}`)}`;
  if (l.kind === "database") return `A database was made${by}.`;
  if (l.kind === "incident") return d.deploy ? `An incident was recorded against deployment ${d.deploy}${by}.` : `An incident was recorded${by}. Its exact deployment is unknown.`;
  if (l.kind === "deploy" && d.end === "withdrawn") return `${d.reason ? `${ended(d.reason)} ` : ""}The new build was not put there. Resolve this before you deploy again.`;
  if (unconfirmed(l)) return l.kind === "rollback" ? `${ended(`rollback requested${by}${d.reason ? `: ${d.reason}` : ""}`)} ${UNKNOWN_OUTCOME}`
    : `${d.decision?.reason ? `${ended(d.decision.reason)} ` : ""}${UNKNOWN_OUTCOME}`;
  const complete = d.end === "rolled back";
  const back = d.rolled_back?.unseen ? ` The files of build ${short(d.rolled_back.to)} are back in the repository. Loki cannot see when they run: look, then accept.`
    : complete && d.rolled_back?.to ? ` It went back to ${short(d.rolled_back.to)}.`
    : d.rolled_back || l.kind === "rollback" ? " Check the running build and any migration results." : "";
  if (l.kind === "rollback") {
    const action = !complete ? "rollback requested" : d.rehearsal ? "rollback rehearsed" : "taken back";
    return `${ended(`${action}${by}${d.reason ? `: ${d.reason}` : ""}`)}${back}`;
  }
  if (d.end === "started") return "It started and did not end, so what is there is not known. Check what is serving before another move.";
  if (l.kind === "deploy" && d.end === "failed" && !d.rehearsal && !d.decision?.reason) return `The deploy stopped before it changed what is serving. Read the data note, then deploy again.${back}`;
  return `${d.decision?.reason ? ended(d.decision.reason) : ended(d.end ?? "no result was recorded")}${back}`;
}

export function Checks({ c }: { c: DeployChecks }) {
  const passed = c.scripts.filter((x) => x.ok).length;
  const lines = c.lines?.lines ?? [];
  const missed = lines.filter((x) => x.state !== "shown"), failed = missed.some((x) => x.state === "not_shown");
  const { state, new_errors, allowed } = c.errors;
  const row = (end: "ok" | "bad" | "idle" | "partial", text: string): ReactNode => <div role="listitem"><StateWord word={end === "ok" ? "Passed" : end === "bad" ? "Failed" : end === "partial" ? "Incomplete" : "Not checked"} weight={end === "bad" || end === "partial" ? "look" : end === "idle" ? "quiet" : undefined} /> {text}</div>;
  return (
    <div role="list" aria-label="What was checked">
      {row(c.health.status === "healthy" ? "ok" : c.health.status === "unchecked" ? "idle" : "bad", `Does it answer: ${c.health.note}`)}
      {row(failed ? "bad" : missed.length === lines.length ? "idle" : missed.length ? "partial" : "ok",
        c.lines ? `App checks: ${ended(c.lines.note)}${missed.map((x) => ` ${ended(`line ${x.n}, ${x.line}: ${x.reason || x.state.replace(/_/g, " ")}`)}`).join("")}` : "No app checks were recorded for this build.")}
      {row(c.scripts.length === 0 ? "idle" : passed === c.scripts.length ? "ok" : "bad", `${c.scripts.length === 0 ? "No acceptance script ran against it." : `${passed} of ${c.scripts.length} acceptance script${s(c.scripts.length)} passed against it.`}${c.scripts.filter((x) => !x.ok).map((x) => ` ${x.script}: ${ended(x.note)}`).join("")}`)}
      {row(state !== "watched" || new_errors == null || allowed == null ? "idle" : new_errors > allowed ? "bad" : "ok", `Errors after it: ${c.errors.note}`)}
      {(c.numbers ?? []).map((n, i) => <Fragment key={i}>{row(n.state === "within" ? "ok" : n.state === "over" ? "bad" : "idle",
        `${n.name}: ${n.value ?? "unknown"}${n.unit ? ` ${n.unit}` : ""}, limit ${n.direction === "max" ? "at most" : "at least"} ${n.limit}${n.state !== "within" && n.note ? `. ${ended(said(n.note, n.name))}` : ""}`)}</Fragment>)}
      {c.availability ? row(c.availability.state === "met" ? "ok" : c.availability.state === "not met" ? "bad" : "idle",
        `${percent(c.availability.ratio)} of ${c.availability.samples} health sample${s(c.availability.samples)} answered over ${c.availability.window_s} seconds, target ${percent(c.availability.target)}${c.availability.state === "unknown" && c.availability.note ? `. ${ended(said(c.availability.note, "availability"))}` : ""}`) : null}
    </div>
  );
}

/** A watch note without the name its row already starts with. */
const said = (note: string, name: string): string => (note.startsWith(`${name}: `) ? note.slice(name.length + 2) : note);

/** A share as a percent, cut and never rounded up, so a miss does not read as the target. Not measured is a word, never 0. */
const percent = (x: number | null): string => (x === null ? "unknown" : `${Math.floor(x * 10_000 + 1e-6) / 100}%`);

/** The kept accessibility reading of one place: what is new since the build before, then the rest, the pages nobody read and what no program can judge. */
export function Accessibility({ kept, build, at }: { kept: KeptAccessibility; build: string | null; /** when the latest change at this place was recorded */ at?: string }) {
  const [open, setOpen] = useState(false);
  const { last, compared, cannot_judge } = kept;
  const read = last.pages.filter((p) => p.state === "read").length, unread = last.pages.filter((p) => p.state === "not_read");
  const key = (f: AccessPageFinding): string => JSON.stringify([f.page, f.rule, f.element]);
  const added = new Set((compared?.new ?? []).map(key));
  const fresh = last.findings.filter((f) => added.has(key(f))), rest = last.findings.filter((f) => !added.has(key(f)));
  const list = (items: AccessPageFinding[], label: string): ReactNode => <ul aria-label={label}>{items.map((f, i) => <li key={i} className="lk-long">{f.page} <code>{f.element}</code>: {f.detail}</li>)}</ul>;
  const other = !build || last.build !== build;
  const apart = compared?.not_compared ?? [], both = last.pages.some((p) => p.state === "read" && !apart.includes(p.page));
  const limited = last.pages.filter((p) => p.state === "read" && p.note);
  const noted = (pages: typeof unread): string => pages.map((p) => (p.note ? `${p.page} (${p.note})` : p.page)).join(", ");
  return (
    <section className="lk-field" aria-label="Accessibility" data-testid="accessibility">
      <h3>Accessibility</h3>
      {other ? <p>This build was not checked. The last reading was of {last.build ? `build ${short(last.build)}` : "a build that was not recorded"}.</p> : <>
      <p className="lk-f2">Read on {day(last.at)}.</p>
      {at && Date.parse(last.at) < Date.parse(at) ? <p>This reading is older than the latest change recorded here.</p> : null}
      {!read ? <p>Accessibility was not checked: no page was read.</p> : <>
        {compared === null ? <p className="lk-f2">There is no earlier build to compare with.</p> :
          fresh.length ? <><p>New since the build before:</p>{list(fresh, "New findings")}</> :
          !both ? <p>No page was read in both builds, so nothing was compared.</p> : <p>Nothing new {apart.length ? "on the pages both builds read" : "since the build before"}.</p>}
        {apart.length ? <p className="lk-long">Read in only one of the two builds, so not compared: {apart.join(", ")}</p> : null}
        {rest.length ? <><Fold label={compared === null ? "Findings" : "Other findings"} count={rest.length} open={open} onToggle={() => setOpen(!open)} />{open ? list(rest, "Other findings") : null}</> :
          fresh.length ? null : <p>No findings on the {read} page{s(read)} read.</p>}
      </>}
      {limited.length ? <p className="lk-long">Read in part: {noted(limited)}</p> : null}
      {unread.length ? <p className="lk-long">Not read: {noted(unread)}</p> : null}
      </>}
      <p>An automatic check cannot judge:</p>
      <ul>{cannot_judge.map((x) => <li key={x}>{x}</li>)}</ul>
    </section>
  );
}

function Line({ l }: { l: ShipLine }) {
  const w = wordOf(l);
  const link = l.trusted ? safeHttpsHref(l.data.link) : null;
  const data = [l.data.data?.note, l.data.rolled_back?.data?.note, l.data.data_back?.note].filter((x): x is string => !!x);
  const gitops = gitopsOf(l);
  const details = [
    `record: ${l.id}`,
    l.trusted ? `recorded at: ${l.at}` : null,
    l.trusted && l.by ? `recorded by: ${l.by}` : null,
    l.trusted && l.commit ? `build: ${l.commit}` : null,
    l.trusted && l.data.rolled_back?.to ? `rollback target: ${l.data.rolled_back.to}` : null,
    l.trusted && l.data.statement ? `signed statement: ${l.data.statement}` : null,
    l.trusted && l.data.decision?.by ? `decided by: ${l.data.decision.by === "model" ? "a model that read the checks" : "a fixed rule"}` : null,
  ].filter(Boolean).join("\n");
  return (
    <div role="listitem" className="lk-sect" data-testid="record-line">
      <div className="lk-line"><StateWord word={w.word} weight={w.weight} />{l.trusted && l.data.rehearsal ? <span className="lk-f3 lk-sm">rehearsal: nothing left this computer</span> : null}<span className="lk-grow" /><span className="lk-f3 lk-sm" title={l.at}>{ago(l.at)}{l.trusted && l.commit ? `, build ${short(l.commit)}` : ""}</span></div>
      {l.trusted ? <p>{sayOf(l)}</p> : null}
      {gitops ? <GitOpsFacts fact={gitops} /> : null}
      {link ? <div className="lk-line"><Button small icon="ext" href={link} target="_blank" rel="noopener noreferrer">Open the incident</Button></div> : null}
      {l.trusted && l.data.checks?.health && Array.isArray(l.data.checks.scripts) && l.data.checks.errors ? <Checks c={l.data.checks} /> : null}
      {l.trusted && data.map((x) => <p key={x} className="lk-f2">Data: {ended(x)}</p>)}
      {l.trusted ? null : <Note>This line is not signed by this computer, so nothing relies on it.</Note>}
      <details><summary>Details</summary><pre className="lk-code">{details}</pre></details>
    </div>
  );
}

/** Accept or take back the build held in one environment: a reason is asked for, production also asks for the environment's name. The server runs the command the
 *  terminal runs, so its refusal is the command's own sentence and is shown as it is. */
type GitOpsDecision = { move: string; commit: string } | "unconfirmed";
type DecisionFence = { state: "ready"; key: string; reserve: () => Promise<(() => void) | undefined> } |
  { state: "reading" | "held" | "unavailable"; key?: string };
function useDecisionFences(a: App, enabled: boolean): (environment: ShipEnvironment) => DecisionFence {
  const token = authToken(), hub = base();
  const scope = JSON.stringify([hub, a.repo.repo, a.name, ENVS.map(e => a.cells[e].now?.deploy ?? null)]);
  const [read, setRead] = useState<{ scope: string; keys: (string | null)[] }>();
  const [, refresh] = useState(0);
  const keyFor = async (environment: ShipEnvironment) => {
    const move = a.cells[environment].now?.deploy;
    if (!move || !deploymentId.test(move)) return null;
    try {
      const input = JSON.stringify(["loki.deploy-decision/1", hub, token, a.repo.repo, a.name, environment, move]);
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
      return "loki.deploy-decision.v1." + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
    } catch { return null; }
  };
  useLayoutEffect(() => {
    setRead(undefined);
    if (!enabled) return;
    let live = true;
    void Promise.all(ENVS.map(keyFor)).then(keys => { if (live && token === authToken() && hub === base()) setRead({ scope, keys }); });
    return () => { live = false; };
  }, [enabled, scope, token]);
  return environment => {
    if (!enabled || read?.scope !== scope) return { state: "reading" };
    const key = read.keys[ENVS.indexOf(environment)];
    if (!key) return { state: "unavailable" };
    try {
      if (sessionStorage.getItem(key) !== null) return { state: "held", key };
    } catch { return { state: "unavailable" }; }
    return { state: "ready", key, reserve: async () => {
      const address = location.hash;
      if (await keyFor(environment) !== key || token !== authToken() || hub !== base() || address !== location.hash) return;
      const now = a.cells[environment].now;
      if (now?.gitops && now.state === "live" && !controllerFresh(now)) return;
      try {
        if (sessionStorage.getItem(key) !== null) return;
        sessionStorage.setItem(key, "pending");
      } catch {
        setRead({ scope, keys: read.keys.map(value => value === key ? null : value) });
        return;
      }
      refresh(n => n + 1);
      return () => {
        try { sessionStorage.removeItem(key); } catch { /* Preserve the hold. */ }
        refresh(n => n + 1);
      };
    } };
  };
}
type DecisionReceipt = NonNullable<ReturnType<typeof deploymentDecisionReceipt>> & {
  kind: "accept" | "rollback"; repo: string; target: string; environment: ShipEnvironment; expected_deploy: string;
};
type OnDecisionReceipt = (receipt: DecisionReceipt) => void;

type Draft = { kind?: "accept" | "rollback" | null; reason?: string; said?: string; until?: string; issue?: string | null; start?: string; port?: string };
/** Typed words and a refusal outlive the Loading state drawn while Live is read again. Memory only, kept apart by sign-in and Hub. */
// kept across a re-read only: going anywhere else drops them, as before
globalThis.addEventListener?.("hashchange", () => drafts.clear());
const drafts = new Map<string, Draft>();
const draftKey = (...of: (string | undefined)[]): string => JSON.stringify([base(), authToken(), ...of]);
const keep = (key: string, value: Draft): void => { drafts.set(key, { ...drafts.get(key), ...value }); };

function Decide({ repo, target, environment, move, onDone, onReceipt, gitops, fence, rollbackLabel, controller }: {
  repo: string; target: string; environment: ShipEnvironment; move?: string; onDone: () => void; gitops?: GitOpsDecision;
  fence: DecisionFence; rollbackLabel?: string; controller?: Standing; onReceipt?: OnDecisionReceipt;
}) {
  // the move list's take back is its own form: it must never open with what was typed into the place's
  const draft = draftKey(repo, target, environment, move, rollbackLabel);
  // a refusal because the move changed is said beside the move that is there now
  const place = draftKey(repo, target, environment, undefined, rollbackLabel);
  const [kept] = useState((): Draft => drafts.get(draft) ?? {});
  // an accept whose report lapsed while it was away is opened again by the person; the reason stays
  const [kind, setKind] = useState<"accept" | "rollback" | null>(kept.kind === "accept" && kept.until && Date.now() >= Date.parse(kept.until) ? null : kept.kind ?? null);
  // the word typed to confirm production is never kept: it is typed again
  const [reason, setReason] = useState(kept.reason ?? "");
  const [typed, setTyped] = useState("");
  const [migrationIssue, setMigrationIssue] = useState<string | null>(kept.issue ?? null);
  useEffect(() => { keep(draft, { kind, reason, until: controller?.controller_valid_until }); }, [draft, kind, reason, controller?.controller_valid_until]);
  const heldHeading = useRef<HTMLParagraphElement>(null), controls = useRef<HTMLDivElement>(null), submitted = useRef(false);
  const { busy, said, act } = useAct(onDone), phone = usePhone();
  useEffect(() => {
    // the read that follows an unconfirmed answer draws this again (Hold): the focus it dropped goes back to the answer
    if (!busy && fence.state === "held" && (submitted.current || (!!kept.issue && document.activeElement === document.body))) heldHeading.current?.focus();
    // the pressed button was replaced while the Hub answered: a refusal puts the keyboard back on the controls it is said beside
    else if (!busy && said?.bad) controls.current?.focus();
  }, [busy, fence.state, said]);
  const needsName = kind === "rollback" && environment === "production";
  const confirmed = typeof gitops === "object" ? gitops : undefined;
  const canAccept = !controller || controllerFresh(controller);
  useEffect(() => { if (kind === "accept" && !canAccept) setKind(null); }, [kind, canAccept]);
  const forget = (): void => { keep(draft, { said: undefined }); drafts.delete(place); };
  const refused = drafts.get(draft)?.said ?? drafts.get(place)?.said;
  const identity = JSON.stringify([repo, target, environment, move, kind, confirmed?.commit, fence.key,
    controller?.controller_observed_at, controller?.controller_valid_until]);
  const mountedIdentity = useRef<string | null>(null);
  useLayoutEffect(() => {
    mountedIdentity.current = identity;
    return () => { mountedIdentity.current = null; };
  }, [identity]);
  const ready = reason.trim().length > 0 && (!needsName || typed === environment) &&
    (kind !== "accept" || (canAccept && (!gitops || (!!confirmed && reason.match(/[0-9a-f]+/gi)?.includes(confirmed.commit)))));
  const send = (): void => {
    if (!kind || !ready || !move || !deploymentId.test(move) || fence.state !== "ready") return;
    const body = { repo, target, environment, expected_deploy: move, reason: reason.trim(), ...(needsName ? { confirm: typed } : {}),
      ...(kind === "accept" && confirmed ? { gitops_move: confirmed.move } : {}) };
    const address = location.hash, token = authToken(), hub = base();
    const sameScope = () => location.hash === address && authToken() === token && base() === hub;
    forget();
    void act(async () => {
      const release = await fence.reserve();
      if (!release) throw new Error("The original decision could not be reserved. Refresh the deployment evidence.");
      if (mountedIdentity.current !== identity || !sameScope()) {
        release();
        throw new Error("The deployment review changed before the request was sent.");
      }
      if (kind === "accept" && controller && !controllerFresh(controller)) {
        release();
        throw new Error("The controller report expired. Import a fresh report and refresh deployment evidence.");
      }
      submitted.current = true;
      try {
        const answer = await (kind === "accept" ? acceptDeploy(body) : rollBackDeploy(body));
        const receipt = deploymentDecisionReceipt(answer, move);
        if (!receipt || (kind === "accept" && receipt.waits))
          throw new Error("The decision result did not match the original deployment.");
        if (sameScope() && mountedIdentity.current === identity)
          onReceipt?.({ ...receipt, kind, repo, target, environment, expected_deploy: move });
        release();
        drafts.delete(draft);
        return receipt.say;
      } catch (e) {
        const migrationHeld = e instanceof HttpError && e.status === 409 && e.code === "migration_unconfirmed";
        const beforeWrite = e instanceof HttpError && e.status === 409 && e.code === "migration_not_attempted";
        const applicationHeld = kind === "accept" && e instanceof HttpError && e.status === 409 && e.code === "migration_application_held" &&
          e.body?.expected_deploy === move && typeof e.body.result_deploy === "string" &&
          deploymentId.test(e.body.result_deploy) && e.body.result_deploy !== move &&
          (e.body.application_hold === "authority_changed" || e.body.application_hold === "application_unhealthy" ||
            e.body.application_hold === "reversal_reconciled");
        if (applicationHeld) { release(); setKind(null); setReason(""); setTyped(""); keep(draft, { kind: null, reason: "" }); }
        if (e instanceof HttpError && (beforeWrite || (e.status === 409 && ["gitops_changed", "move_changed", "repo_ambiguous"].includes(e.code ?? "")) ||
            [400, 401, 403, 404].includes(e.status))) release();
        else { setKind(null); setReason(""); setTyped(""); keep(draft, { kind: null, reason: "" }); }
        if (sameScope()) {
          const issue = "Ask the database operator to review the original database and signed reversal records before taking another action.";
          const moved = e instanceof HttpError && e.code === "move_changed";
          if (migrationHeld) setMigrationIssue(issue);
          keep(moved ? place : draft, { said: actionFailure(e), ...(migrationHeld ? { issue } : {}) });
          // read Live again for a held answer, or when the form that sent this is no longer the one drawn
          if (migrationHeld || beforeWrite || applicationHeld || mountedIdentity.current !== identity) onDone();
        }
        throw e;
      }
    }).then((ok) => { if (ok) { setKind(null); setReason(""); setTyped(""); } });
  };
  if (busy) return <p role="status">Waiting for the Hub to confirm this decision.</p>;
  if (fence.state === "held") return <div className="lk-sect">
    <p role="status" ref={heldHeading} tabIndex={-1}>The previous decision is unconfirmed. A held deployment record alone cannot tell whether the action changed the environment or its data.</p>
    <Button small onClick={onDone}>Refresh original decision evidence</Button>
    <p>{migrationIssue ?? "Review the original move and any recorded data changes before taking another action."}</p>
  </div>;
  if (fence.state !== "ready") return <p role="status">{fence.state === "reading"
    ? "Checking for a previous decision."
    : "Decision controls are unavailable. Reopen the deployment from the owner’s local Hub with Web Crypto and session storage enabled. Check the original move ID before acting."}</p>;
  if (gitops === "unconfirmed") return <p role="status">The original GitOps configuration could not be confirmed. Review the source checkout, applied revision in Argo CD or Flux and serving image before acting.</p>;
  return (
    <div className="lk-sect" data-testid="decide" ref={controls} tabIndex={-1}>
      {/* on a phone the two are stacked, never side by side */}
      <div className={phone ? "lk-field" : "lk-line"}>
        {!rollbackLabel && canAccept ? <Button full={phone} active={kind === "accept"} aria-expanded={kind === "accept"} onClick={() => { forget(); setKind(kind === "accept" ? null : "accept"); }}>Accept this build</Button> : null}
        <Button kind="harm" aria-expanded={kind === "rollback"} onClick={() => { forget(); setKind(kind === "rollback" ? null : "rollback"); }}>{rollbackLabel ?? "Take back"}</Button>
      </div>
      {kind && (kind !== "accept" || canAccept) ? (
        <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <p>{kind === "accept" ? "Accepting lets this build stay and may run pending rollback migrations. Your name and reason are signed into the record." : rollbackPrompt(`${target} in ${environment}`)}</p>
          {kind === "accept" && confirmed ? <p>Check the applied configuration and serving image in Argo CD or Flux, then include the complete configuration commit in your reason.</p> : null}
          <TextField label="Reason" type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" autoFocus />
          {needsName ? <TextField label={`Type ${environment} to take back`} kind="code" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
          <div className="lk-line"><Button type="submit" kind={kind === "accept" ? "main" : "harm"} busy={busy} disabled={!ready}>{kind === "accept" ? "Accept" : rollbackLabel ?? `Take back in ${environment}`}</Button><Button onClick={() => { forget(); setKind(null); }}>Cancel</Button></div>
        </form>
      ) : null}
      <Told said={said ?? (refused ? { t: refused, bad: true } : null)} />
    </div>
  );
}

/* ---------- the matrix ---------- */
interface Cell { mark: Stand; commit: string | null; at: string | null; url: string | null; now: Standing | undefined; report?: ShipLine | null }
interface App { id: string; repo: ShipRepo; name: string; cells: Record<ShipEnvironment, Cell> }
const unwell = (c: Cell): boolean => c.mark === "Live" && !!c.now && !c.now.healthy;
const appId = (repo: string, target: string): string => `${repo}|${target}`;
const placeLines = (r: ShipRepo, target: string, env: ShipEnvironment): ShipLine[] => r.history.filter((l) => l.target === target && l.environment === env);

function controllerFresh(s: Standing): boolean {
  if (typeof s.controller_observed_at !== "string" || typeof s.controller_valid_until !== "string") return false;
  const observed = Date.parse(s.controller_observed_at), until = Date.parse(s.controller_valid_until), now = Date.now();
  return s.controller_verified === true && observed <= now && now < until && until - observed <= 300_000 &&
    new Date(observed).toISOString() === s.controller_observed_at && new Date(until).toISOString() === s.controller_valid_until;
}

function operatorReport(lines: ShipLine[], id?: string): ShipLine | null {
  if (!id || !deploymentId.test(id)) return null;
  const original = onlyMatch(lines, l => l.id === id);
  const fact = gitopsOf(original ?? undefined);
  if (!original || original.data.provider !== "gitops" || original.data.end !== "held" ||
      fact?.state !== "confirmed" || !configOid(fact.build) ||
      (original.kind === "deploy" ? original.commit : original.data.rolled_back?.to) !== fact.build ||
      !fact.reported?.by || !Number.isFinite(Date.parse(fact.reported.at))) return null;
  const reports = lines.filter(l => l.kind === "accept" && l.data.accepts === id);
  if (reports.some(l => l.data.end === "started")) return null;
  const report = onlyMatch(reports, l => l.data.end === "accepted");
  return report?.trusted && report.data.provider === "gitops" && !report.data.withdrawn && deploymentId.test(report.id) &&
    report.data.operator_reported_configuration === fact.commit && report.commit === fact.build &&
    report.by === fact.reported.by && report.at === fact.reported.at ? report : null;
}

/** What one place holds now. Failed, Moving and Taken back are read from the newest line of the place when the standing does not say them. */
function cellOf(r: ShipRepo, target: string, env: ShipEnvironment): Cell {
  const standing = r.environments.find((e) => e.target === target && e.environment === env);
  const lines = placeLines(r, target, env);
  const history = lines.filter((l) => (l.kind === "deploy" || l.kind === "rollback") && l.data.end !== "withdrawn");
  // An older Hub may call an operator-confirmed GitOps move live. A signed
  // report alone cannot establish what the controller currently serves.
  const gitops = standing?.gitops || standing?.controller_verified !== undefined ||
    history.some(l => l.trusted && l.id === standing?.deploy && (l.gitops || l.data.provider === "gitops"));
  const report = gitops ? operatorReport(lines, standing?.deploy) : null;
  const fresh = !!standing?.gitops && controllerFresh(standing);
  const observed = fresh && standing?.state === "live" && report && report.commit === standing.commit;
  const now = standing && gitops && !standing.rehearsal && standing.state !== "empty" && !observed
    ? { ...standing, gitops: true as const, controller_verified: standing.state === "held" && fresh && !report, verified: false, healthy: false, url: null,
        ...(standing.state === "held" && !report ? {} : { state: "unknown" as const, commit: null }) }
    : standing;
  const move = history.filter((l) => l.trusted).sort((a, b) => a.at.localeCompare(b.at)).pop();
  const back = move?.data.end === "rolled back";
  const base = { commit: now?.commit ?? move?.commit ?? null, at: now?.at ?? move?.at ?? null, url: now?.url ?? null, now, report };
  if (now?.state === "unknown" && !now.commit)
    return { ...base, mark: "Unknown", commit: null, url: null };
  if (now?.rehearsal ?? move?.data.rehearsal) return { ...base, mark: "Rehearsal", url: null };
  if (now) {
    if (now.state === "held") return { ...base, mark: "Held" };
    if (now.state === "unknown") return { ...base, mark: move?.data.end === "started" ? "Moving" : "Unknown" };
    if (now.state === "empty") return { ...base, mark: "Never", commit: null };
    return { ...base, mark: back && move!.at >= now.at ? "Taken back" : "Live" };
  }
  if (!history.length) return { ...base, mark: "Never" };
  return { ...base, mark: back ? "Taken back" : move?.data.end === "started" ? "Moving" : move?.data.end === "failed" && !unconfirmed(move) ? "Failed" : "Unknown" };
}
function appsOf(repos: readonly ShipRepo[]): App[] {
  return repos.flatMap((r) => {
    const targets = new Set<string>();
    for (const x of [...r.environments, ...r.history]) if (x.target) targets.add(x.target);
    for (const d of r.door ?? []) targets.add(d.target);
    return [...targets].sort().map((t) => ({ id: appId(r.repo, t), repo: r, name: t, cells: { preview: cellOf(r, t, "preview"), staging: cellOf(r, t, "staging"), production: cellOf(r, t, "production") } }));
  });
}
const repoName = (r: string): string => r.replace(/^github\.com\//, "");
const paymentRepoKey = /^(?!local\/)[a-z0-9_][a-z0-9_.-]{0,252}(?::[1-9][0-9]{0,4})?\/[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/;
/** The name a person knows a repository by: the server names the folder of one that has no code host. */
const nameOf = (r: { repo: string; name?: string }): string => r.name ?? repoName(r.repo);
/** Only the canonical repository key or the full GitHub owner and repository is a scope. */
const repoMatches = (key: string, scope: string): boolean => key.toLowerCase() === scope.toLowerCase() ||
  (key.startsWith("github.com/") && /^[^/]+\/[^/]+$/.test(scope) && repoName(key).toLowerCase() === scope.toLowerCase());
const programId = (repo: string, program: string): string => `change:${repo}|${program}`;
const onlyMatch = <T,>(rows: readonly T[], matches: (row: T) => boolean): T | null => {
  const found = rows.filter(matches);
  return found.length === 1 ? found[0]! : null;
};
const rank: Record<Stand, number> = { Failed: 0, Unknown: 1, Held: 2, Moving: 3, "Taken back": 4, Live: 5, Rehearsal: 6, Never: 7 };

/** The acts a cell's menu offers: only what can be done next here. Each opens the app's panel at the place, where the plan and the yes are. */
function cellMenu(a: App, env: ShipEnvironment, c: Cell, canDecide: boolean, open: (at: ShipEnvironment) => void): MenuItem[] {
  const acts = new Set((a.repo.door ?? []).find((d) => d.target === a.name)?.actions.filter((x) => canDecide && !x.instead && x.body?.["environment"] === env).map((x) => x.id));
  const url = appHref(c.url), items: MenuItem[] = [];
  if (url) items.push({ label: "Open the app", icon: "ext", href: url });
  if (c.mark === "Held" && canDecide) items.push({ label: "Accept this build", icon: "check", onSelect: () => open(env) });
  // an unknown place offers its record first: what is serving is checked before another move
  if (c.mark !== "Live" && c.mark !== "Held" && c.mark !== "Moving" && c.mark !== "Unknown") {
    if (env === "preview" && acts.has("put_staging")) items.push({ label: "Start it on this computer", icon: "ship", onSelect: () => open(env) });
    if (env === "staging" && acts.has("put_staging")) items.push({ label: "Put live in staging", icon: "ship", onSelect: () => open(env) });
    if (env === "production" && acts.has("put_live") && (!a.cells.staging.now?.gitops || a.cells.staging.mark === "Live"))
      items.push({ label: "Put live in production", icon: "ship", onSelect: () => open(env) });
  }
  items.push({ label: "See its record", icon: "list", onSelect: () => open(env) });
  if ((c.mark === "Live" || c.mark === "Held") && acts.has("take_back")) items.push("line", { label: "Take back", icon: "back", harm: true, onSelect: () => open(env) });
  return items;
}

function CellView({ a, env, canDecide, open }: { a: App; env: ShipEnvironment; canDecide: boolean; open: (id: string, at: ShipEnvironment) => void }) {
  const c = a.cells[env];
  const items = cellMenu(a, env, c, canDecide, (at) => open(a.id, at));
  return (
    <span className="lk-line">
      <PlaceWord word={c.mark} />
      {unwell(c) ? <span className="lk-f2 lk-sm">health not confirmed</span> : null}
      {c.at && c.mark !== "Never" ? <span className="lk-f3 lk-wideonly"><Time at={c.at} ago={false} /></span> : null}
      <span className="lk-grow" />
      <MenuButton icon="more" bare={`${a.name}, ${cap(env)}: what you can do`} ariaLabel={`${a.name}, ${cap(env)}: what you can do`} items={items} align="end" small />
    </span>
  );
}

/* ---------- the panel ---------- */
/** The standing keeps the original move id even after a failed acceptance. A commit
 * alone is ambiguous when a build was retried or a rollback restored an older one.
 * The place record is newest first. Never borrow a reason from an earlier move. */
export function Recovery({ now, lines }: { now: Standing & { deploy?: string }; lines: readonly ShipLine[] }) {
  if (now.rehearsal || now.state === "empty") return null;
  const here = lines.filter(l => l.trusted && !l.data.rehearsal && l.target === now.target && l.environment === now.environment);
  const index = here.findIndex(l => now.deploy && l.id === now.deploy && (l.kind === "deploy" || l.kind === "rollback"));
  const move = here[index], back = move?.data.rolled_back;
  const restored = now.state === "live" && move?.data.end === "rolled back" && back?.ok === true && back.to === now.commit;
  if (now.state === "live" && !restored) return null;
  const note = (title: string, reason: string | undefined, follow: string) =>
    <div className="lk-field lk-long" role="group" aria-label={title}>
      <h3>{title}</h3>
      {reason ? <p className="lk-f2">{ended(reason)}</p> : null}
      <p>{follow}</p>
    </div>;
  if (!move) return note("Check the running build", undefined, "No signed move matches this environment. Confirm the running revision and review its record before deciding.");
  const retry = here.slice(0, index).find(l => l.kind === "accept" && l.data.accepts === now.deploy && l.commit === now.commit);
  if (now.state === "held" && retry?.data.end === "held") return note("Still on hold", retry.data.data_back?.note, "Check the migration result and app health before another acceptance.");
  if (back?.unseen) return note("Confirm the rollback", undefined, "Only the repository change is confirmed. Check the running revision, data and customer flow before accepting.");
  if (restored) return note("Confirm recovery", move.data.decision?.reason, "Test the affected customer flow on the restored build and check for new errors.");
  if (back || move.kind === "rollback") return note("Check the rollback", back?.data?.note, "Confirm which build is running and check the migration result before another move.");
  if (now.state === "unknown") return note("Check the running build", undefined, "Confirm whether the deployment finished and which revision is serving traffic before retrying.");

  const checks = move.data.checks, reason = move.data.decision?.reason;
  const failed = checks?.lines?.lines.find(x => x.state === "not_shown");
  const errors = checks?.errors;
  const follow = checks?.health.status === "FAILED_HEALTH" ? "Restore the health endpoint and check the affected customer flow."
    : failed ? `Recheck step ${failed.n} on this build before accepting. ${ended(failed.reason || failed.line || "The customer flow failed")}`
    : checks?.scripts.some(x => !x.ok) ? "Review the failed acceptance scripts in the record and repeat them against this build."
    : errors?.state === "watched" && errors.new_errors != null && errors.allowed != null && errors.new_errors > errors.allowed ? "Compare new errors with the previous build and check the affected customer flow."
    : errors?.state === "not read" ? "Restore the error measurement and check this build again."
    : "Review any missing checks in the record and confirm the customer flow on this build.";
  const migration = move.data.data?.note;
  return <>{note("Before accepting", reason, follow)}{migration && migration !== reason ?
    <div className="lk-field lk-long" role="group" aria-label="Recorded migration result">
      <h3>Recorded migration result</h3><p>{ended(migration)}</p>
    </div> : null}</>;
}

function Place({ a, env, canDecide, onDecided, onReceipt, first, historical, fence }: { a: App; env: ShipEnvironment; canDecide: boolean; onDecided: () => void; first: boolean; historical: boolean; fence: DecisionFence; onReceipt?: OnDecisionReceipt }) {
  const [all, setAll] = useState(false), phone = usePhone(), record = useRef<HTMLDivElement>(null);
  useEffect(() => { if (all) record.current?.focus(); }, [all]); // "Show all" goes away once pressed
  const c = a.cells[env], lines = [...placeLines(a.repo, a.name, env)].reverse(), url = appHref(c.url);
  const current = !historical && c.mark === "Live" ? currentPaymentDeployment(c.now, lines) : null;
  const moves = lines.filter(l => l.trusted && (l.kind === "deploy" || l.kind === "rollback") && l.id === c.now?.deploy);
  const original = moves.length === 1 ? moves[0] : undefined;
  const gitops = gitopsOf(original);
  const image = (c.now as { image_digest?: unknown } | undefined)?.image_digest;
  const isGitOps = c.now?.gitops || moves.some(l => l.gitops !== undefined || l.data.provider === "gitops");
  const report = c.report;
  const observation = c.now && controllerFresh(c.now) ? c.now : undefined;
  const reversal = c.now?.pending_reversal;
  const interruption = c.now?.interrupted_reversal;
  const reviewId = c.now?.reversal_review_id;
  const review = reviewId && onlyMatch(lines, l => l.id === reviewId);
  const before = original?.data.rolled_back?.automatic_previous_deploy;
  const automatic = original?.kind === "deploy" && c.now?.rehearsal === true && !isGitOps && original.data.rehearsal === true &&
    original.data.provider === "rehearsal" && original.data.decision?.action === "roll_back" &&
    typeof before === "string" && deploymentId.test(before) && before !== original.id &&
    original.data.rolled_back?.data?.failed_migration_deploy === original.id;
  const originalRollback = !!original && (original.kind === "rollback" || automatic) && original.trusted === true && original.data.end === "held" &&
    c.now?.state === "held" && !!c.now.commit && original.data.rolled_back?.to === c.now.commit;
  const reviewed = originalRollback && review && signedReview(review) && c.now?.rehearsal === true && !isGitOps &&
    review.commit === c.now.commit && review.data.acceptance === null && review.data.expected_deploy === c.now.deploy &&
    (automatic ? review.data.automatic === true : review.data.automatic === undefined &&
      original.data.rolled_back_deploy === review.data.migration_deploy);
  const interrupted = lines.some(l => l.kind === "accept" && l.data.accepts === c.now?.deploy && l.data.end === "started");
  const interruptedStart = interruption && onlyMatch(lines, l => l.id === interruption.acceptance && l.kind === "accept" &&
    l.trusted === true && l.commit === c.now?.commit && l.data.end === "started" && l.data.accepts === interruption.deployment);
  const guarded = original?.kind === "deploy" && original.data.rehearsal === true && original.data.provider === "rehearsal" &&
    c.now?.rehearsal === true && !isGitOps && original.data.rolled_back?.to === c.now.commit &&
    original.data.rolled_back?.data?.blocked_before_write === true &&
    Array.isArray(original.data.rolled_back.data.waits) && original.data.rolled_back.data.waits.length === 1 &&
    original.data.rolled_back.data.waits[0] === original.id;
  const interruptedPins = interruption && typeof interruption.acceptance === "string" &&
    (interruption.automatic === true ? guarded && interruption.deployment === interruption.migration &&
      deploymentId.test(interruption.deployment) && deploymentId.test(interruption.acceptance) &&
      interruption.acceptance !== interruption.deployment
      : interruption.automatic === undefined && reversalIds(interruption.deployment, interruption.migration, interruption.acceptance));
  const interruptedReview = interruption && typeof interruption.acceptance === "string" && interruptedStart &&
    c.now?.state === "held" && !!c.now.commit && original?.data.end === "held" &&
    (original.commit === c.now.commit || originalRollback || guarded) &&
    !reversal && !reviewId && !c.now.reversal_unconfirmed && !c.now.reversal_blocked_before_write && !c.now.application_hold &&
    interruption.deployment === original.id && interruptedPins &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.name) && canDecide && !historical;
  const unresolved = c.now?.reversal_unconfirmed || (reviewId !== undefined && !reviewed) || (interruption && !interruptedReview);
  const pinnedReversal = !unresolved && !reviewId && reversal && originalRollback && reversal.deployment === original.id &&
    reversal.automatic === (automatic ? true : undefined) &&
    reversalIds(reversal.deployment, reversal.migration, reversal.acceptance, reversal.automatic) &&
    (automatic || reversal.acceptance !== null || (c.now?.rehearsal === true && !isGitOps && original.data.rolled_back_deploy === reversal.migration));
  const requiresController = c.now?.controller_required === true && isGitOps;
  const decision = gitops?.state === "confirmed" && !gitops.reported && !interrupted && original?.data.end === "held" && configOid(gitops.build) && gitops.build === c.now?.commit
    ? { move: original.id, commit: gitops.commit }
    : isGitOps ? "unconfirmed" as const : undefined;
  const controllerFlags = requiresController && !interrupted && original && gitops?.state === "confirmed" &&
    deploymentId.test(original.id) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.name)
    ? `--target ${a.name} --environment ${env} --expected-deploy ${original.id}` : undefined;
  const SHOWN = 5;
  return (
    <section className="lk-sect" aria-label={`${cap(env)} of ${a.name}`} data-testid="place" data-first={first || undefined}>
      <SchemaWrites rows={a.repo.schema_writes?.filter((w) => w.target === a.name && w.environment === env)} />
      <div className="lk-line"><h2>{cap(env)}</h2><PlaceWord word={c.mark} /></div>
      {c.mark === "Rehearsal" ? <p className="lk-f2">Build {short(c.commit)} was rehearsed on this computer. This does not confirm a deployment.</p> :
        c.now ? <p className="lk-f2">{standingLine(c.now)}{!isGitOps && c.now.commit && (c.now.state === "live" || c.now.state === "held") ? <> Build <span className="lk-mono" title={c.now.commit}>{short(c.now.commit)}</span> {c.now.verified ? "had a VERIFIED receipt" : "had no VERIFIED receipt"} on {day(c.now.at)}.</> : null}</p> :
        <p className="lk-f2">{c.mark === "Never" ? "Nothing has been put here through this Hub." : "The current build could not be confirmed."}</p>}
      {(c.mark === "Live" || c.mark === "Held" || c.mark === "Taken back") && c.now?.accessibility ? <Accessibility kept={c.now.accessibility} build={c.now.commit} at={c.now.at} /> : null}
      {c.now?.deploy && deploymentId.test(c.now.deploy) && c.now.state !== "empty" ?
        <p className="lk-long">Deployment <code>{c.now.deploy}</code> <CopyButton small text={c.now.deploy} what="deployment ID" /></p> : null}
      {typeof image === "string" && image ? <p className="lk-long">Recorded image <code>{image}</code> <CopyButton small text={image} what="image digest" />. The Hub has not read the image that is serving.</p> : null}
      {interruptedReview ? <section className="lk-field" aria-label="Interrupted migration reversal">
        <p role="status">The acceptance was interrupted. Reopen the signed receipts for each completed migration step from the original checkout.</p>
        <p>This command reads the retained receipts in order. It makes no new database observation, runs no SQL and makes no cluster calls. Application acceptance requires a separate operator decision.</p>
        <code className="lk-long">{`loki deploy reconcile-data --target ${a.name} --environment ${env} --expected-deploy ${interruption.deployment} ${interruption.automatic ? "--automatic" : `--migration-deploy ${interruption.migration}`} --acceptance ${interruption.acceptance} --by NAME --reason TEXT`}</code>
        <Button small onClick={onDecided}>Refresh reversal evidence</Button>
      </section> : reversal || unresolved ? <section className="lk-field" aria-label="Unconfirmed migration reversal">
        <p role="status">The migration reversal is unconfirmed. Ask the database operator to review the original database and signed records before another decision.</p>
        {pinnedReversal ? <dl className="lk-long">
          <dt>{automatic ? "Held automatic reversal" : "Held rollback"}</dt><dd><code>{reversal.deployment}</code> <CopyButton small text={reversal.deployment} what={automatic ? "held deployment ID" : "held rollback ID"} /></dd>
          {reversal.acceptance !== null ? <><dt>Acceptance</dt><dd><code>{reversal.acceptance}</code> <CopyButton small text={reversal.acceptance} what="acceptance ID" /></dd></> : null}
          {!automatic ? <><dt>Migration deployment</dt><dd><code>{reversal.migration}</code> <CopyButton small text={reversal.migration} what="migration deployment ID" /></dd></> : null}
        </dl> : null}
        {pinnedReversal && reversal.acceptance === null && c.now?.rehearsal && canDecide && !historical ? <p>
          The database operator can review a local SQLite rehearsal with its original pinned proof using <code>{automatic ? "loki deploy reconcile-data --automatic" : "loki deploy reconcile-data"}</code>.
          {automatic ? " Use the held deployment ID for --expected-deploy. This only records a database observation. Application acceptance is separate." : ""}
          Other providers stay held for operator reconciliation.
        </p> : null}
        {!historical ? <Button small onClick={onDecided}>Refresh reversal evidence</Button> : null}
      </section> : reviewed ? <section className="lk-field" aria-label="Reviewed migration reversal">
        <p role="status">The signed database review recorded a match at review time. {automatic ? "The deployment remains held." : "The rollback remains held."}</p>
        <a className="lk-link lk-long" href={withQuery("#live/history", { repo: a.repo.repo, open: `app:${a.repo.repo}|${reviewId}`, at: env })}>
          Review database observation {reviewId}</a>
        {canDecide && !historical && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.name) ? <p>
          Verify the application, current database and reviewer permissions in the original checkout. Only if a separate acceptance is appropriate,
          supply your name and reason to <code className="lk-long">{`loki deploy accept --target ${a.name} --environment ${env} --expected-deploy ${c.now?.deploy} --by NAME --reason TEXT`}</code>.
        </p> : <p>Ask the local operator to check the application and database before any separate acceptance.</p>}
        {!historical ? <Button small onClick={onDecided}>Refresh reversal evidence</Button> : null}
      </section> : c.now?.application_hold === "reversal_reconciled" ?
        <p role="status">The signed migration step receipts were confirmed. The application remains held and requires a separate operator decision based on current policy and health.</p>
        : c.now?.application_hold === "authority_changed" || c.now?.application_hold === "application_unhealthy" ?
        <p role="status">The pending migrations were reversed. The application remains held because {c.now.application_hold === "authority_changed"
          ? "the acceptance authority changed" : "its health could not be confirmed"}. Review the current evidence before deciding again.</p> :
        c.now?.reversal_blocked_before_write === true ?
        <p role="status">The pending reversal stopped before that step wrote data. Review the original deployment and current authority before deciding again.</p> : null}
      {isGitOps ? <>
        <GitOpsFacts fact={gitops?.state === "confirmed" && !report
          ? { state: "confirmed", commit: gitops.commit } : gitops ?? { state: "unconfirmed" }} observation={observation} />
        {!observation && controllerFlags && !historical ? <section className="lk-field" aria-label="Controller report required">
          <p role="status">A fresh signed controller report is required for this move. Ask the controller owner for a matching report.</p>
          {canDecide ? <details><summary className="lk-tap">Request and import the controller report</summary>
            <p>Run these commands from the original checkout. Import the report from the controller owner, then refresh Live.</p>
            <code className="lk-long">{`loki deploy controller request ${controllerFlags}`}</code>
            <code className="lk-long">{`loki deploy controller import observation.json ${controllerFlags}`}</code>
            <p><Button small onClick={onDecided}>Refresh controller evidence</Button></p>
          </details> : null}
        </section> : null}
        {interrupted ? <p role="status">Acceptance did not finish. Reconcile the signed migration records with the database before acting.</p> : null}
        {gitops?.state === "confirmed" && configOid(gitops.build) ? <p className="lk-long">Recorded build <code>{gitops.build}</code></p> : null}
        {report ? <p><a className="lk-link lk-long" href={withQuery("#live/history", { repo: a.repo.repo, open: `app:${a.repo.repo}|${report.id}`, at: env })}>
          Review signed operator report {report.id}</a></p> : null}
        {original?.data.data?.note ? <p className="lk-f2">Data: {ended(original.data.data.note)}</p> : null}
      </> : c.now && <Recovery now={c.now} lines={lines} />}
      {current && paymentScope(a.repo.repo, current) ? <p><a className="lk-link" href={paymentHistoryHref(a.repo.repo, current)}>Payment incidents for this deployment</a></p> : null}
      {!interruption && !reversal && !unresolved && !reviewed && (c.mark === "Held" || (canDecide && c.mark !== "Live" && fence.state === "held")) ? (canDecide ? <Decide key={JSON.stringify([c.now?.deploy, decision, fence.key])} repo={a.repo.repo}
        target={a.name} environment={env} move={c.now?.deploy} onDone={onDecided} onReceipt={onReceipt} gitops={decision} fence={fence}
        controller={requiresController ? c.now : undefined} />
        : <details><summary>Who decides this</summary><p className="lk-f2 lk-sm">Ask the Hub owner to review the original deployment in Live.</p></details>) : null}
      {!url && onThisComputer(c.url) ? <p className="lk-f2 lk-sm">{localSay(c.url!)}</p> : null}
      {url && phone ? <div className="lk-line"><span className="lk-long lk-sm">{url}</span><CopyButton text={url} small what="the app address" /></div> : null}
      {url ? <div className={phone ? "lk-field" : "lk-line"}><Button small={!phone} full={phone} className="lk-tap" icon="ext" href={url} target="_blank" rel="noopener noreferrer">Open {a.name} in {env}</Button></div> : null}
      {lines.length ? (
        <details><summary>Record of this place ({lines.length})</summary>
          <div role="list" ref={record} tabIndex={-1}>{(all ? lines : lines.slice(0, SHOWN)).map((l, i) => <Line key={`${l.id}-${i}`} l={l} />)}</div>
          {lines.length > SHOWN && !all ? <Button small onClick={() => setAll(true)}>Show all {lines.length}</Button> : null}
        </details>
      ) : null}
    </section>
  );
}

type Incident = { id: string; deploy_id?: string; target: string; environment: string; release: string; opened: string; recovered_at?: string; team: string; orders?: string[];
  deadline?: string; acknowledged_at?: string | null; escalated_at?: string | null; overdue?: boolean };
const incidentId = /^[a-f0-9]{64}$/;
function paymentScope(repo: string, record: ShipLine): string | null {
  if (!paymentRepoKey.test(repo)) return null;
  const exact = record.incident_repo;
  if (exact === undefined) return repo.startsWith("github.com/") ? repo : null;
  if (!paymentRepoKey.test(exact)) return null;
  // Older History rows group by hostname without the port. Only the signed
  // incident projection can supply that port, and it must name the same repo.
  const [authority, owner, name] = exact.split("/");
  if (!authority) return null;
  try { if (new URL(`https://${authority}`).host !== authority) return null; }
  catch { return null; }
  if (exact === repo) return exact;
  const [host, port] = authority.split(":");
  return port && host !== "github.com" && repo === `${host}/${owner}/${name}` ? exact : null;
}
const paymentHistoryHref = (repo: string, record: ShipLine, incident?: string) =>
  withQuery("#live/history", { repo, open: `app:${repo}|${record.id}`, at: record.environment, incident, incident_repo: record.incident_repo });
function hostedPaymentDeployment(line: ShipLine): boolean {
  const scope = (line.data as { scope?: unknown }).scope;
  return line.trusted && line.kind === "deploy" && line.data.end === "accepted" && line.data.rehearsal !== true &&
    scope !== "offline_simulation" && scope !== "rehearsal" && deploymentId.test(line.id) && !!line.commit && !!line.environment && !!line.target;
}
export function currentPaymentDeployment(now: (Standing & { deploy?: string }) | undefined, history: readonly ShipLine[]): ShipLine | null {
  if (!now?.deploy || now.state !== "live" || now.rehearsal || !now.commit) return null;
  return onlyMatch(history, line => hostedPaymentDeployment(line) && line.id === now.deploy && line.commit === now.commit &&
    line.target === now.target && line.environment === now.environment);
}
export function incidentReadback(repo: string, response: { repo: string; incidents: Incident[] }): Incident[] | null {
  const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
  if (response?.repo !== repo || !Array.isArray(response.incidents) || response.incidents.some(row =>
    !row || typeof row.id !== "string" || !incidentId.test(row.id) || typeof row.target !== "string" ||
    typeof row.environment !== "string" || typeof row.team !== "string" || typeof row.release !== "string" ||
    (row.deploy_id !== undefined && (typeof row.deploy_id !== "string" || !deploymentId.test(row.deploy_id))) ||
    !date(row.opened) || (row.recovered_at !== undefined && (!date(row.recovered_at) || Date.parse(row.recovered_at) < Date.parse(row.opened))) ||
    (row.orders !== undefined && (!Array.isArray(row.orders) || !row.orders.every(order => typeof order === "string" && incidentId.test(order)) || new Set(row.orders).size !== row.orders.length))) ||
    new Set(response.incidents.map(row => row.id)).size !== response.incidents.length) return null;
  return response.incidents;
}

export function originalIncidentDeployment(history: readonly ShipLine[], incident: ShipLine): ShipLine | null {
  if (incident.kind !== "incident" || !incident.trusted || typeof incident.data.deploy !== "string" || !incident.data.deploy ||
      !incident.target || !incident.environment || !incident.commit) return null;
  return onlyMatch(history, row => row.trusted && row.kind === "deploy" && row.id === incident.data.deploy &&
    row.target === incident.target && row.environment === incident.environment && row.commit === incident.commit);
}

type ShipAnswer = Awaited<ReturnType<typeof getShipHistory>>;
/** Judge one incident read against a signed history read made with it. Without the one original deployment every related incident is withheld, and counted. */
export function incidentEvidence(repo: string, exactRepo: string, record: ShipLine, incidents: readonly Incident[], history: ShipAnswer | { failed: unknown }) {
  const found = "repos" in history && Array.isArray(history.repos) ? onlyMatch(history.repos, r => r?.repo === repo) : null;
  const lines = found && Array.isArray(found.history) && found.history.every(row => row?.data) ? found.history : null;
  const deployment = (id: string, target: string | null, environment: string | null, commit: string | null): ShipLine | null => {
    const line = lines && onlyMatch(lines, row => row.id === id);
    return line && hostedPaymentDeployment(line) && line.target === target && line.environment === environment && line.commit === commit ? line : null;
  };
  const same = deployment(record.id, record.target, record.environment, record.commit);
  const original = same && paymentScope(repo, same) === exactRepo ? same : null;
  const hold = "failed" in history ? history.failed instanceof HttpError && [401, 403].includes(history.failed.status)
      ? "This sign-in cannot read the signed deployment history for this repository. Ask the Hub owner to confirm your access, then refresh."
      : "The signed deployment history did not answer. Refresh to try again, and ask the Hub owner to check the Hub if it still does not."
    : original ? null : "The signed deployment history does not hold one matching record of this deployment. Ask the owning team to review the original record, then refresh.";
  const related = incidents.filter(p => p.deploy_id === record.id ||
    (p.target === record.target && p.environment === record.environment && p.release === record.commit));
  const confirmed = hold ? [] : related.filter(p => p.deploy_id && deployment(p.deploy_id, p.target, p.environment, p.release));
  const installed = found && Array.isArray(found.environments) ? onlyMatch(found.environments,
    row => row?.target === record.target && row?.environment === record.environment) : null;
  const active = original && lines && installed?.healthy === true ? currentPaymentDeployment(installed, lines) : null;
  return {
    hold,
    items: confirmed.filter(p => p.deploy_id === record.id),
    unlinked: hold ? 0 : related.filter(p => !p.deploy_id).length,
    withheld: hold ? related.length : related.filter(p => p.deploy_id && !confirmed.includes(p)).length,
    serving: !active ? "unconfirmed" as const : active.id !== record.id ? "replaced" as const
      : paymentScope(repo, active) === exactRepo ? "current" as const : "unconfirmed" as const,
  };
}

function PaymentIncidents({ repo, record, selected }: { repo: string; record: ShipLine; selected: string | null }) {
  const token = authToken(), hub = base();
  const address = globalThis.location?.hash ?? "";
  const exactRepo = paymentScope(repo, record);
  type IncidentRead = (ReturnType<typeof incidentEvidence> & { at: number }) | { error: string } | { stale: true };
  const [read, setRead] = useState<{ token: string | null; hub: string; address: string; turn: number; value: IncidentRead }>();
  const [retry, setRetry] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null), evidence = useRef<HTMLDivElement>(null);
  const refresh = useCallback(() => { setRetry(n => n + 1); }, []);
  useEffect(() => {
    if (!exactRepo) return;
    let live = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const sameScope = () => live && token === authToken() && hub === base() && address === location.hash;
    const put = (value: IncidentRead) => setRead({ token, hub, address, turn: retry, value });
    Promise.all([
      get<{ repo: string; incidents: Incident[] }>(`/v1/ship/incidents?${new URLSearchParams({ repo: exactRepo })}`, { fresh: true }),
      get<ShipAnswer>(`/v1/ship/history?${new URLSearchParams({ repo })}`, { fresh: true }).catch((failed: unknown) => ({ failed })),
    ]).then(([x, history]) => {
      if (!sameScope()) return;
      const records = incidentReadback(exactRepo, x);
      put(records ? { ...incidentEvidence(repo, exactRepo, record, records, history), at: Date.now() } :
        { error: "The Hub could not match a single incident history to this repository." });
      if (records) timeout = setTimeout(() => {
        if (!sameScope()) return;
        if (evidence.current?.contains(document.activeElement)) heading.current?.focus();
        put({ stale: true });
      }, 30_000);
    }, e => {
      if (sameScope()) put({ error: e instanceof HttpError && [401, 403].includes(e.status) ?
        (exactRepo.startsWith("github.com/") ? "This sign-in cannot read the incident for this repository. Confirm access with the owning team." :
          "Incident access could not be confirmed for this installation. Ask the Hub owner to check its enrollment and your team access.") :
        e instanceof HttpError && e.code === "incident_evidence_unavailable" ?
          "Signed incident evidence could not be matched to this installation. Ask the owning team for the signed deployment and incident records." :
        e instanceof HttpError && [404, 409].includes(e.status) ?
          "The Hub could not confirm the signed incident history for this repository and deployment." : "The incident record did not answer." });
    });
    return () => { live = false; if (timeout) clearTimeout(timeout); };
  }, [repo, exactRepo, record.id, record.commit, record.target, record.environment, retry, token, hub, address]);
  const answer = read && read.token === token && read.hub === hub && read.turn === retry && read.address === address ? read.value : undefined;
  const evidenceRead = answer && "items" in answer ? answer : undefined;
  const items = evidenceRead?.items;
  const error = answer && "error" in answer ? answer.error : undefined;
  const current = evidenceRead?.serving === "current";
  const exact = items?.filter(p => !selected || p.id === selected).sort((a, b) => Date.parse(a.opened) - Date.parse(b.opened));
  const unlinked = !selected ? evidenceRead?.unlinked : 0;
  const withheld = evidenceRead?.withheld ?? 0;
  const dispositionTime = (time: unknown, p: Incident): time is string => typeof time === "string" && Date.parse(time) >= Date.parse(p.opened) && Date.parse(time) <= Date.now();
  const previewCheck = current && exactRepo?.startsWith("github.com/") && record.environment === "preview" &&
    record.target && /^[a-z0-9][a-z0-9-]{0,39}$/.test(record.target)
    ? `loki journeys check --at live --target ${record.target} --environment preview` : null;
  return <section className="lk-sect" aria-label="Payment incident evidence">
    <h3 ref={heading} tabIndex={-1}>Payment incident evidence</h3>
    <p><Button small busy={!answer} disabled={!answer} onClick={refresh}>{error ? "Retry incidents" : "Refresh incident evidence"}</Button>
      {evidenceRead && selected ? <> <a className="lk-link" href={paymentHistoryHref(repo, record)}>Show incidents for this deployment</a></> : null}</p>
    {answer && "at" in answer ? <p className="lk-f2">Hub checked the incident history at <Time at={answer.at} ago={false} />.
      {evidenceRead && !evidenceRead.hold ? current ? " This deployment is serving now." :
        `${evidenceRead.serving === "replaced" ? " Historical deployment: a different deployment is serving now." : " The Hub could not confirm that this deployment is serving now."} This evidence stays with the selected deployment.` : null}</p> : null}
    <div ref={evidence}>{error ? <ErrorNote what={error} />
      : answer && "stale" in answer ? <p role="status">Refresh incident evidence to confirm current access and check for a signed recovery.</p>
      : !evidenceRead ? <Loading what="Reading payment incidents" rows={2} />
      : evidenceRead.hold ? <p role="status">{withheld ? `${withheld} payment incident${s(withheld)} ${withheld === 1 ? "is" : "are"} withheld.` : "Payment incidents are withheld, so this does not mean there are none."} {evidenceRead.hold}</p>
      : exact?.length ? <ul>{exact.map(p => {
        const recovered = dispositionTime(p.recovered_at, p);
        return <li key={p.id}>
          <p><a className="lk-link lk-mono lk-long" href={paymentHistoryHref(repo, record, p.id)}>Incident {p.id}</a></p>
          <p>Team {p.team}. Opened <Time at={p.opened} />. {recovered
            ? <>Signed recovery confirmed <Time at={p.recovered_at} />.</> : "Verified recovery time is unknown."}</p>
          {dispositionTime(p.acknowledged_at, p) ? <div>Acknowledged <Time at={p.acknowledged_at} />.</div> : null}
          {dispositionTime(p.escalated_at, p) ? <div>Escalated <Time at={p.escalated_at} />.</div> : null}
          {!recovered && !dispositionTime(p.acknowledged_at, p) ? exactRepo?.startsWith("github.com/") ?
            <p>{p.overdue === true ? "Acknowledgment is overdue." : "No acknowledgment is recorded."}
              {typeof p.deadline === "string" && Date.parse(p.deadline) >= Date.parse(p.opened) ? <> Due <Time at={p.deadline} ago={false} />.</> : null}</p> :
            <p>Team acknowledgment is unavailable for this enrollment.</p> : null}
          {!recovered ? <p className="lk-f2">{previewCheck ? <>Ask {p.team} to refresh both signed preview observations after settlement. For this target, run <code className="lk-long">{previewCheck}</code> from the authorised checkout.</>
            : current ? `Ask ${p.team} for fresh signed observations from both services on this deployment after settlement.`
              : `Review the incident with ${p.team} using this deployment’s retained records. Recovery on a later deployment belongs to its own history.`}</p> : null}
          {p.orders?.length ? <details><summary>{p.orders.length} affected {p.orders.length === 1 ? "order" : "orders"}</summary>
            <ul>{p.orders.map(order => <li key={order}><code className="lk-long">{order}</code></li>)}</ul>
          </details> : null}
          {exactRepo ? <Settlement repo={exactRepo} incident={p.id} /> : null}
        </li>;
      })}</ul>
      : withheld || unlinked ? null : <p>{selected ? "The selected incident could not be confirmed for this deployment, environment and revision." : "No payment incident is linked to this deployment in the available record."}</p>}
    {!evidenceRead?.hold && withheld ? <p role="status">{withheld} payment incident{s(withheld)} {withheld === 1 ? "is" : "are"} withheld because the recorded deployment, revision or environment does not match the signed history. Ask the owning team to reconcile the incident record, then refresh.</p> : null}
    {unlinked ? <p>{unlinked} older {unlinked === 1 ? "incident has" : "incidents have"} no confirmed deployment ID for this build and target.</p> : null}</div>
  </section>;
}

function AppPanel({ a, at, record, incident, historical, canDecide, onDecided, onReceipt, onClose, onAllPlaces, lead, turn, off }: { turn: number; off: boolean; lead?: ReactNode; a: App; at: ShipEnvironment | null; record?: ShipLine; incident: string | null; historical: boolean; canDecide: boolean; onDecided: () => void; onReceipt?: OnDecisionReceipt; onClose: () => void; onAllPlaces: () => void }) {
  const appDoor = onlyMatch(a.repo.door ?? [], (d) => d.target === a.name);
  const fenceFor = useDecisionFences(a, canDecide);
  const actions = appDoor?.actions.filter(act => {
    const env = ENVS.find(e => e === act.body?.["environment"]);
    if (!env) return !at && act.id !== "take_back";
    const move = a.cells[env].now?.deploy;
    if (at && env !== at) return false;
    const now = a.cells[env].now;
    if (now?.pending_reversal || now?.interrupted_reversal || now?.reversal_unconfirmed || now?.reversal_review_id !== undefined) return false;
    if (act.id === "take_back") {
      const review = deploymentReview(act);
      return !!review && review.repo === a.repo.repo && review.target === a.name && review.environment === env &&
        review.expected_deploy === move && review.gitops === (a.cells[env].now?.gitops === true) && a.cells[env].mark === "Live";
    }
    if (act.id === "put_live" && a.cells.staging.now?.gitops && a.cells.staging.mark !== "Live") return false;
    if (a.cells[env].now?.gitops && a.cells[env].mark === "Unknown") return false;
    return !canDecide || !move || (a.cells[env].mark !== "Held" && fenceFor(env).state === "ready");
  }) ?? [];
  const door = appDoor && { ...appDoor, actions: actions.filter(act => act.id !== "take_back") };
  const rollbacks = actions.filter(act => act.id === "take_back" && !act.instead);
  const order = at ? historical ? [at, ...ENVS.filter((e) => e !== at)] : [at] : [...ENVS].reverse();
  const elsewhere = a.repo.history.filter((l) => !l.target || !l.environment);
  const original = record ? originalIncidentDeployment(a.repo.history, record) : null;
  const selectedDeployment = original ?? (record && hostedPaymentDeployment(record) ? record : null);
  const current = selectedDeployment?.environment && paymentRepoKey.test(a.repo.repo)
    ? currentPaymentDeployment(a.cells[selectedDeployment.environment].now, a.repo.history) : null;
  const selectedScope = selectedDeployment && paymentScope(a.repo.repo, selectedDeployment);
  const replacement = current && selectedScope && current.id !== selectedDeployment?.id &&
    paymentScope(a.repo.repo, current) === selectedScope ? current : null;
  return (
    <SidePanel held title={a.name} onClose={onClose} label={record ? `${a.name}: rollout history and current status` : `${a.name}: what is live`}>
      <div className="lk-pad">
        {lead}
        <Hold turn={turn} off={off}>
        <p className="lk-f3 lk-sm">{nameOf(a.repo)}</p>
        {at && !historical ? <Button small onClick={onAllPlaces}>See every environment for this app</Button> : null}
        {record ? (
          <section className="lk-sect" aria-label="Selected history record">
            <h2>Recorded {record.kind === "migration_review" ? "database review" : record.kind === "rollback" ? "rollback" : record.kind === "accept" ? "decision" : record.kind === "incident" ? "incident" : "deployment"} in {record.environment}</h2>
            <div role="list"><Line l={record} /></div>
            {record.trusted && record.kind === "deploy" ? <>
              {a.repo.history.filter(l => l.kind === "incident" && l.trusted && l.target === record.target && l.environment === record.environment && l.commit === record.commit && l.data.deploy === record.id).map(l => <Line key={l.id} l={l} />)}
              {hostedPaymentDeployment(record) && paymentRepoKey.test(a.repo.repo) ? paymentScope(a.repo.repo, record) ?
                <PaymentIncidents key={JSON.stringify([a.repo.repo, record.incident_repo, record.id, record.commit, incident])} repo={a.repo.repo} record={record} selected={incident} /> :
                <p>The Hub could not confirm a payment incident scope for this deployment.</p> : null}
            </> : null}
            {original && paymentScope(a.repo.repo, original) ? <Button small href={paymentHistoryHref(a.repo.repo, original)}>Inspect the original deployment</Button>
              : record.kind === "incident" ? <p>The original deployment could not be confirmed for this incident.</p> : null}
            {replacement ? <p>The current deployment is <a className="lk-link" href={paymentHistoryHref(a.repo.repo, replacement)}>a different recorded deployment</a>. This history entry stays on the original revision.</p> : null}
            <p className="lk-f2">The environments below show the latest recorded status.</p>
          </section>
        ) : null}
        {order.map((e, i) => <Place key={e} a={a} env={e} canDecide={canDecide} onDecided={onDecided} onReceipt={onReceipt} first={i === 0} historical={historical} fence={fenceFor(e)} />)}
        {door && (door.actions.length > 0 || rollbacks.length > 0) && !historical ? <section className="lk-sect" aria-label="Moves">
          <h2>{at ? `Moves in ${at}` : "Put it somewhere, or take back"}</h2>
          {canDecide ? <>
            {door.actions.length ? <DoorActions repo={a.repo.repo} door={door} onDone={onDecided} /> : null}
            {rollbacks.map(act => {
              const env = ENVS.find(e => e === act.body?.["environment"])!;
              const move = a.cells[env].now?.deploy;
              const fence = fenceFor(env);
              return <Decide key={JSON.stringify([env, move, fence.key])} repo={a.repo.repo} target={a.name} environment={env} move={move}
                onDone={onDecided} onReceipt={onReceipt} fence={fence} rollbackLabel={act.label} />;
            })}
          </> : <p className="lk-f2">The person who runs this Hub makes these moves.</p>}
        </section> : null}
        {appDoor && !historical && (!at || at === "production") ? <section className="lk-sect" aria-label="Look after this app"><h2>Look after this app</h2><LookAfter key={a.id} target={a.name} repo={a.repo.repo} /></section> : null}
        {!historical && (!at || at === "production") && a.repo.repo.startsWith("github.com/") ? <section className="lk-sect" aria-label="Who was affected"><h2>Who was affected</h2><Affected key={a.repo.repo} repo={repoName(a.repo.repo)} /></section> : null}
        {elsewhere.length ? <details><summary>Approvals and notes ({elsewhere.length})</summary><div role="list">{[...elsewhere].reverse().map((l) => <Line key={l.id} l={l} />)}</div></details> : null}
        </Hold>
      </div>
    </SidePanel>
  );
}

/* ---------- history ---------- */
interface Past {
  id: string; line: ShipLine | ShipProgram; app: string; appId: string; env: string; word: string;
  weight?: Weight; mark: Stand | null; repo: string; repoKey: string; move?: ShipProgram;
}
/** One entry per recorded move, even when a rollout and its rollback share the same program and target. */
function pastOf(repos: readonly ShipRepo[]): Past[] {
  const rows: Past[] = [];
  for (const r of repos) {
    for (const l of r.history) {
      if (!l.target || !l.environment || !["deploy", "rollback", "accept", "incident", "migration_review"].includes(l.kind)) continue;
      rows.push({ id: `app:${r.repo}|${l.id}`, line: l, app: l.target, appId: appId(r.repo, l.target), env: l.environment, ...wordOf(l), repo: nameOf(r), repoKey: r.repo });
    }
    for (const p of r.programs ?? []) {
      const id = `move:${r.repo}|${p.id}`, [word, weight] = moveResult({ ...p, now: undefined }, true);
      rows.push({ id, line: p, move: p, app: p.trusted ? changeName(p) : "Unverified change", appId: id, env: p.environment, repo: nameOf(r), repoKey: r.repo, word, weight, mark: null });
    }
  }
  return rows;
}

/* ---------- the page ---------- */
type SortKey = "when" | "app" | "result";
/* ---------- a first place on this computer ---------- */
interface Proposal { target: string; environment: string; start: string; start_from: string; port: number; lines: string; sha256: string }
interface PlaceAnswer { has?: boolean; can?: boolean; why_not?: string | null; proposal?: Proposal | null }

/** The proposed lines with the two fields a person may change, written as the server wrote them: the same keys, order and indent. */
export function placeLinesFor(lines: string, start: string, port: number): string {
  const swap = (v: unknown): unknown => (Array.isArray(v) ? v.map(swap) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "start" ? ["sh", "-c", start] : k === "port" ? port : swap(x)])) : v);
  return `${JSON.stringify(swap(JSON.parse(lines)), null, /\n([ \t]+)/.exec(lines)?.[1])}${lines.endsWith("\n") ? "\n" : ""}`;
}
async function hashText(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The lines a yes is for, the two fields that make them, and the yes. Pure in its props. */
export function PlacePanel({ repo, start, port, lines, found, fixed, busy, ready, onStart, onPort, onYes, onClose }: { repo: string; start: string; port: string; lines: string; /** Loki found a start command */ found: boolean; /** this page cannot confirm changed lines */ fixed: boolean; busy: boolean; ready: boolean; onStart: (v: string) => void; onPort: (v: string) => void; onYes: () => void; onClose: () => void }) {
  return (
    <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) onYes(); }}>
      <p>Loki will write these lines into .loki/policies.json of {repoName(repo)}. Nothing is started by this. The app then runs on this computer only, not on the internet.</p>
      {fixed ? <Note>This browser cannot confirm a changed line over this address, so the fields are read only. Open the Hub over https or on its own computer to change them.</Note> : null}
      <TextField label="Start command" kind="code" value={start} readOnly={fixed} onChange={(e) => onStart(e.target.value)} autoComplete="off" help={found ? undefined : "Loki found no start command for this app. Write the command that starts it and reads the port from PORT."} />
      <TextField label="Port" kind="code" value={port} readOnly={fixed} onChange={(e) => onPort(e.target.value)} autoComplete="off" help="The app answers on this port of this computer." />
      {lines ? <pre className="lk-code">{lines}</pre> : <p className="lk-f2 lk-sm" role="status">Enter a start command and a port from 1 to 65535 to review the policy.</p>}
      <div className="lk-line"><Button type="submit" kind="main" busy={busy} disabled={!ready}>Set it up</Button><Button onClick={onClose}>Cancel</Button></div>
    </form>
  );
}

/** One first place: the press reads the proposal, the yes sends the hash of the lines shown, and lines that changed meanwhile are read again. */
export function SetUpPlace({ repo, name = repoName(repo), onDone }: { repo: string; name?: string; onDone: (say: string) => void }) {
  const [p, setP] = useState<Proposal | null>(null), [start, setStart] = useState(""), [port, setPort] = useState(""), [made, setMade] = useState<{ lines: string; sha256: string } | null>(null);
  const [hashError, setHashError] = useState("");
  const read = useAct(), send = useAct(), phone = usePhone(), fixed = !globalThis.crypto?.subtle;
  const draft = draftKey("place", repo);
  const fill = async (): Promise<void> => {
    const a = await hubGet<PlaceAnswer>(`/v1/ship/place?repo=${encodeURIComponent(repo)}`);
    if (a.has) return onDone(`${name} has a place already.`);
    if (!a.can || !a.proposal) throw new Error(a.why_not ?? "A place cannot be set up for this app from here.");
    JSON.parse(a.proposal.lines);
    const typed = drafts.get(draft);
    setP(a.proposal); setStart(typed?.start ?? a.proposal.start); setPort(typed?.port ?? String(a.proposal.port)); setMade(a.proposal);
  };
  const same = !!p && start.trim() === p.start && port === String(p.port), good = start.trim() !== "" && /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const lines = p ? same ? p.lines : good && !fixed ? placeLinesFor(p.lines, start.trim(), Number(port)) : "" : "";
  const ready = good && !!made && !!lines && made.lines === lines;
  useEffect(() => {
    if (!p) return;
    setHashError("");
    if (same) { setMade(p); return; }
    let live = true;
    setMade(null);
    if (!lines) return;
    void hashText(lines).then((sha256) => { if (live) setMade({ lines, sha256 }); }, () => { if (live) setHashError("Could not review these policy lines. Reopen setup and try again."); });
    return () => { live = false; };
  }, [p, same, lines]);
  const yes = (): void => {
    if (!ready || !made || send.busy) return;
    void send.act(async () => {
      try {
        const r = await sendJson<{ say: string }>("POST", "/v1/ship/place", { repo, start: start.trim(), port: Number(port), shown: made.sha256 });
        drafts.delete(draft); setP(null); onDone(r.say);
        return "";
      } catch (e) {
        if (e instanceof HttpError && e.code === "changed") { drafts.delete(draft); await fill(); }
        // a lost reply may have written the policy: the form closes, so another yes starts from a fresh read
        else if (outcomeUnknown(e)) setP(null);
        throw e;
      }
    });
  };
  return (
    <div data-testid="set-up-place">
      <div className={phone ? "lk-field" : "lk-line"}><Button full={phone} busy={read.busy} aria-expanded={!!p} onClick={() => (p ? setP(null) : void read.act(async () => { await fill(); return ""; }))}>Set up a place on this computer</Button></div>
      {p ? <PlacePanel repo={name} start={start} port={port} lines={lines} found={p.start !== ""} fixed={fixed} busy={send.busy} ready={ready} onStart={(v) => { setStart(v); keep(draft, { start: v }); }} onPort={(v) => { setPort(v); keep(draft, { port: v }); }} onYes={yes} onClose={() => { drafts.delete(draft); setP(null); }} /> : null}
      {hashError ? <Note tone="bad">{hashError}</Note> : null}
      <Told said={read.said?.bad ? read.said : null} />
      <Told said={send.said?.bad ? send.said : null} />
    </div>
  );
}

export interface DeploysViewProps {
  /** the way back and a recorded decision: drawn inside the open panel, which covers the page on a phone */ lead?: ReactNode;
  /** apps of this computer that name no place to run */ noPlace?: readonly NoPlace[];
  repos: readonly ShipRepo[] | null; err: { status: number; message: string } | null; onRetry: () => void;
  /** this viewer may accept and take back here (the Hub's owner, on its own machine) */ canDecide?: boolean; onDecided?: () => void; onReceipt?: OnDecisionReceipt;
  filter?: string;
  /** drawn under the deploys */ after?: ReactNode; tab?: "now" | "history"; open?: string | null; at?: string | null; incident?: string | null; incidentRepo?: string | null;
  commitPin?: string; targetPin?: string; onOpen?: (id: string | null, at?: ShipEnvironment | null) => void;
  /** the rows are from an earlier answer: `turn` counts the reads, `failed` says why the last one did not answer */ earlier?: { turn: number; off: boolean; failed: string | null };
  /** History's search, filters and sort, as the address holds them */ query?: Readonly<Record<string, string>>; onFilter?: (q: Record<string, string | null>) => void;
}
/** Every control that decides stands in one of these. It is off while the rows are from an earlier answer, and starts over with each new read. */
function Hold({ turn, off, children }: { turn: number; off: boolean; children: ReactNode }) {
  return <fieldset key={turn} disabled={off} style={{ display: "contents" }}>{children}</fieldset>;
}
/** The page, pure in its props. */
export function DeploysView({ repos, filter, err, onRetry, canDecide = false, onDecided = () => undefined, onReceipt, after = null, tab = "now", open = null, at = null, incident = null, incidentRepo = null, commitPin, targetPin, onOpen = () => undefined, noPlace = [], lead: given = null, earlier, query = {}, onFilter = () => undefined }: DeploysViewProps) {
  const turn = earlier?.turn ?? 0, off = earlier?.off ?? false;
  const old = earlier?.failed ? <div className="lk-pad"><Note tone="warn">Could not read again: {/[.!?]$/.test(earlier.failed) ? earlier.failed : `${earlier.failed}.`} What is shown was read earlier and may be old, so nothing can be decided from it. <Button small onClick={onRetry}>Try again</Button></Note></div> : null;
  const lead = old || given ? <>{old}{given}</> : null;
  const [placed, setPlaced] = useState("");
  const sort: { key: SortKey; dir: "asc" | "desc" } = { key: query["sort"] === "result" || query["sort"] === "app" ? query["sort"] : "when", dir: query["dir"] === "asc" ? "asc" : "desc" };
  const q = query["q"] ?? "", result = query["result"] ? [query["result"]] : [], env = query["env"] ? [query["env"]] : [];
  const setQ = (v: string): void => onFilter({ q: v || null }), setResult = (v: string[]): void => onFilter({ result: v[0] ?? null }), setEnv = (v: string[]): void => onFilter({ env: v[0] ?? null });
  const [expired, setExpired] = useState(0);
  const apps = useMemo(() => (repos ? appsOf(repos) : []), [repos, expired]);
  useEffect(() => {
    let deadline = Infinity;
    for (const app of apps) for (const env of ENVS) {
      const s = app.cells[env].now;
      if (s?.gitops && s.controller_verified && (s.state === "live" || s.state === "held"))
        deadline = Math.min(deadline, Date.parse(s.controller_valid_until ?? ""));
    }
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setExpired(n => n + 1), Math.max(1, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [apps]);
  const changes = useMemo(() => (repos ?? []).flatMap((r) => changesOf(r.programs ?? []).map((c) => ({ repo: r.repo, c }))), [repos]);
  const past = useMemo(() => (repos ? pastOf(repos) : []), [repos]);
  const mergedWork = <Button kind="main" icon="work" href={href.state("delivered", filter ? { repo: filter } : undefined)}>Review merged work</Button>;
  const scope = filter ? `?repo=${encodeURIComponent(filter)}` : "";
  const tabs = <>{open ? null : old}<Tabs label="Live" current={tab} tabs={[{ id: "now", label: "Now", href: href.hub("deploys") + scope }, { id: "history", label: "History", href: "#live/history" + scope, count: past.length }]} /></>;
  const routeEnv = ENVS.find((env) => env === at) ?? null, validEnv = at == null || routeEnv !== null;
  const selected = tab === "history" && validEnv ? onlyMatch(past, p => p.id === open && (!routeEnv || p.env === routeEnv) &&
    (commitPin === undefined || (!!routeEnv && filter === p.repoKey && "commit" in p.line &&
      hostedPaymentDeployment(p.line) && p.line.commit === commitPin && p.line.target === targetPin)) &&
    (incidentRepo === null || (!!routeEnv && filter === p.repoKey && "commit" in p.line && hostedPaymentDeployment(p.line) &&
      p.line.incident_repo === incidentRepo && paymentScope(p.repoKey, p.line) === incidentRepo)) &&
    (incident === null || (incidentId.test(incident) && !!routeEnv && filter === p.repoKey && paymentRepoKey.test(p.repoKey) && !p.move &&
      ("commit" in p.line) && hostedPaymentDeployment(p.line) && !!paymentScope(p.repoKey, p.line) &&
      (p.line.incident_repo === undefined || incidentRepo === p.line.incident_repo)))) : null;
  const record = selected && selected.line.kind !== "program" ? selected.line : undefined;
  const openCell = (id: string, where: ShipEnvironment): void => onOpen(id, where);
  const openApp = !validEnv ? null : onlyMatch(apps, a => a.id === (selected?.appId ?? (tab === "now" ? open : null)));
  const openChange = tab === "history" || !validEnv ? null : onlyMatch(changes, x =>
    (!routeEnv || x.c.latest.environment === routeEnv) && (programId(x.repo, x.c.program) === open || `change:${x.c.program}` === open));
  const close = (): void => onOpen(null);

  const early = open ? lead : null;
  if (err && [401, 403, 404].includes(err.status)) return <div className="lk-scroll">{early}<Empty icon="lock" title="The Hub could not confirm access to deployment history"
    action={<Button onClick={onRetry}>Check access again</Button>} center>Check your sign-in and organization. For local deployment controls, open the Hub on its own machine.</Empty></div>;
  if (err) return <div className="lk-scroll">{early}<ErrorNote what={err.message} who="Reading what was deployed failed." action={<Button onClick={onRetry}>Try again</Button>} /></div>;
  if (!repos) return <><div className="lk-scroll lk-pad">{early}<Loading what="Reading what was deployed" rows={5} /></div></>;
  const places = noPlace.length || placed ? (
    <Hold turn={turn} off={off}><section className="lk-sect lk-pad" aria-label="Apps with no place yet" data-testid="no-place">
      {noPlace.length ? <h2>Apps with no place yet</h2> : null}
      {placed ? <Note tone="ok">{placed}</Note> : null}
      {noPlace.map((n) => (
        <div key={n.repo} className="lk-field lk-long">
          <p><a className="lk-link" href={href.repo(n.repo)}>{nameOf(n)}</a> needs a place to run.</p>
          {canDecide ? <SetUpPlace repo={n.repo} name={nameOf(n)} onDone={(say) => { setPlaced(say); onDecided(); }} /> : <p className="lk-f2 lk-sm">Ask the Hub owner to set up a place on the Hub computer.</p>}
        </div>
      ))}
    </section></Hold>
  ) : null;
  const under = <Hold turn={turn} off={off}>{after}</Hold>;
  if (!open && tab !== "history" && apps.length === 0 && past.length === 0 && changes.length === 0) return <div className="lk-scroll"><div className="lk-pad lk-nobot">{tabs}</div>{places}{noPlace.length ? null : <Empty icon="ship" title={filter ? "No deployments for this repository" : "No deployments recorded"} action={filter ? <Button href={href.repo(filter)}>Open repository</Button> : mergedWork} center>Set up a place for an app before deploying its first build.</Empty>}{under}</div>;

  const held = apps.flatMap((a) => ENVS.filter((e) => a.cells[e].mark === "Held").map((e) => ({ id: `${a.id}|${e}`, a, env: e }))), waiting = changes.filter(({ c }) => standingOf(c.latest) === "waiting");
  const heldGroups: Group<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = held.length + waiting.length ? [{ id: "held", label: "Held", count: held.length + waiting.length, rows: [...held.map((h) => ({ id: h.id, a: h.a, env: h.env })), ...waiting.map(({ repo, c }) => ({ id: programId(repo, c.program), change: c }))] }] : [];
  const heldCols: Column<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = [
    { key: "what", label: "Held", cell: (h) => <span className="lk-line"><span className="lk-cut"><b className="lk-name">{h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest)}</b> <span className="lk-f2">{h.a ? "held, waiting for a yes" : "waits for a yes at one of its steps"}</span></span></span> },
    { key: "age", label: "Held since", w: 124, num: true, cell: (h) => <Time at={h.a ? h.a.cells[h.env!].at : h.change!.latest.at} /> },
    { key: "go", label: "", w: 96, num: true, cell: (h) => <Button small aria-label={`Open ${h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest)}`} onClick={() => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))}>Open</Button> },
  ];

  const matrixCols: Column<App>[] = [
    { key: "app", label: "App", cell: (a) => <span className="lk-line"><b className="lk-name lk-fg">{a.name}</b><span className="lk-f3 lk-cut">{nameOf(a.repo)}</span></span> },
    ...ENVS.map<Column<App>>((e) => ({ key: e, label: cap(e), w: 280, cell: (a) => <CellView a={a} env={e} canDecide={canDecide} open={openCell} /> })),
  ];
  const phoneFacts = (a: App): string => ENVS.map((e) => `${cap(e)} ${a.cells[e].mark.toLowerCase()}${unwell(a.cells[e]) ? ", health not confirmed" : ""}`).join(", ");
  const worst = (a: App): Stand => ENVS.map((e) => a.cells[e].mark).sort((x, y) => rank[x] - rank[y])[0]!;
  const sumry = (a: App): Summary => ({ title: a.name, facts: phoneFacts(a), right: <PlaceWord word={worst(a)} /> });

  const changeCols: Column<{ repo: string; c: Change }>[] = [
    { key: "name", label: "Change across repositories", cell: ({ c }) => <span className="lk-line"><b className="lk-name lk-cut">{changeName(c.latest)}</b>{c.latest.goal_words ? <span className="lk-f3">{c.latest.data.order.length} step{s(c.latest.data.order.length)}</span> : null}</span> },
    { key: "where", label: "Where", w: 220, cell: ({ c }) => `${cap(c.latest.environment)} of ${c.latest.target}` },
    { key: "state", label: "State", w: 180, cell: ({ c }) => <StandWord p={c.latest} /> },
    { key: "when", label: "When", w: 110, num: true, cell: ({ c }) => <Time at={c.latest.at} /> },
  ];

  const results = [...new Set(past.map((p) => p.word))].sort(), envs = [...new Set(past.map((p) => p.env))];
  const rows = past.filter((p) => (!q || `${p.app} ${p.repo} ${p.move?.target ?? ""}`.toLowerCase().includes(q.toLowerCase())) && (!result.length || result.includes(p.word)) && (!env.length || env.includes(p.env)));
  const cmp = (a: Past, b: Past): number => (sort.key === "app" ? a.app.localeCompare(b.app) : sort.key === "result" ? a.word.localeCompare(b.word) : Date.parse(a.line.at) - Date.parse(b.line.at)) * (sort.dir === "asc" ? 1 : -1);
  // The ledger appends later events after earlier ones. For equal times, newest-first reverses that order too.
  const sorted = (sort.key === "when" && sort.dir === "desc" ? [...rows].reverse() : [...rows]).sort(cmp);
  const onSort = (key: string): void => onFilter({ sort: key, dir: sort.key === key && sort.dir === "desc" ? "asc" : "desc" });
  const histCols: Column<Past>[] = [
    { key: "result", label: "Result", w: 190, sortable: true, cell: (p) => (p.mark ? <PlaceWord word={p.mark} /> : <StateWord word={p.word} weight={p.weight} />) },
    { key: "app", label: "App or change", sortable: true, cell: (p) => <div className="lk-cut"><b className="lk-name lk-fg">{p.app}</b> <span className="lk-sm lk-f3">{p.repo}</span></div> },
    { key: "env", label: "Environment", w: 150, cell: (p) => cap(p.env) },
    { key: "version", label: "Build", w: 130, from: 1280, cell: (p) => <span className="lk-mono">{!p.line.trusted ? "Unknown" : p.move ? `${p.move.data.order.length} step${s(p.move.data.order.length)}` : short("commit" in p.line ? p.line.commit : null)}</span> },
    { key: "who", label: "Who", w: 150, cell: (p) => (p.line.trusted ? p.line.by : null) ?? <span className="lk-f3">not recorded</span> },
    { key: "when", label: "When", w: 120, num: true, sortable: true, cell: (p) => <Time at={p.line.at} /> },
  ];
  const readEntry = (p: Past): void => onOpen(p.id, (ENVS as readonly string[]).includes(p.env) ? (p.env as ShipEnvironment) : null);
  const histSummary = (p: Past): Summary => ({ title: p.app, facts: `${cap(p.env)}, ${p.repo}, ${ago(p.line.at)}`, right: p.mark ? <PlaceWord word={p.mark} /> : <StateWord word={p.word} weight={p.weight} /> });

  const panelEnv = record?.environment ?? routeEnv;
  const panel = selected?.move ? <SidePanel held title={selected.app} onClose={close} label="Recorded change across repositories">{lead}<Hold turn={turn} off={off}><RecordedMove p={selected.move} repo={selected.repoKey} /></Hold></SidePanel>
    : openApp && (incident === null || selected) ? <AppPanel key={JSON.stringify([selected?.id ?? openApp.id, panelEnv, tab, incident])} a={openApp} record={record} incident={incident} at={panelEnv} historical={tab === "history"} canDecide={canDecide && tab !== "history"} onDecided={onDecided} onReceipt={onReceipt} onClose={close} onAllPlaces={() => onOpen(openApp.id)} lead={lead} turn={turn} off={off} />
    : openChange ? <SidePanel held title={changeName(openChange.c.latest)} onClose={close} label="A change across repositories">{lead}<Hold turn={turn} off={off}><ChangeView key={programId(openChange.repo, openChange.c.program)} repo={openChange.repo} c={openChange.c} canDecide={canDecide} onDone={onDecided} /></Hold></SidePanel> : open ? <SidePanel held title="Record unavailable" onClose={close}>{lead}<p>The requested identity does not match a single record in this repository and environment. Choose the entry directly from Live.</p></SidePanel> : null;

  if (tab === "history") {
    return (
      <>
        {tabs}
        {past.length ? <FilterBar search={{ value: q, onChange: setQ, placeholder: "App or change" }} filters={[
          { key: "result", label: "Result", value: result, onChange: setResult, options: results.map((v) => ({ value: v, label: v })) },
          { key: "env", label: "Environment", value: env, onChange: setEnv, options: envs.map((v) => ({ value: v, label: cap(v) })) },
        ]} /> : null}
        <div className="lk-scroll" tabIndex={0}>
          {!selected && !openApp && (open?.startsWith("move:") || open?.startsWith("app:")) ? <Note tone="warn">That move is unavailable in this history.</Note> : null}
          {changes.length ? <p className="lk-pad lk-f2 lk-sm">Recorded moves and their individual steps. A request blocked before it starts may have no entry.</p> : null}
          <DataTable<Past> label="Deploy history" columns={histCols} rows={sorted} rowId={(p) => p.id} sort={sort} onSort={onSort} openId={selected?.id ?? null} panel={!!panel}
            onPeek={readEntry} onOpen={readEntry} summary={histSummary}
            empty={!past.length ? <Empty icon="ship" title="No rollout history yet" center>Deployments, rehearsals and rollbacks appear here once recorded.</Empty> : <Empty icon="search" title="Nothing in the record matches" action={<Button onClick={() => onFilter({ q: null, result: null, env: null })}>Clear filters</Button>} center>Try fewer filters.</Empty>} />
        </div>
        {panel}
      </>
    );
  }
  return (
    <>
      {tabs}
      <div className="lk-bar lk-even"><span className="lk-f2 lk-sm lk-cut">{apps.length} app{s(apps.length)}{only(repos)}</span><span className="lk-grow" />{mergedWork}</div>
      <div className="lk-scroll" tabIndex={0}>
        {places}
        {heldGroups.length ? <DataTable label="Held for a yes" columns={heldCols} rows={[]} groups={heldGroups} rowId={(h) => h.id} summary={(h) => ({ title: h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest), facts: "held, waiting for a yes" })} onPeek={(h) => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))} /> : null}
        <DataTable<App> label="What is live where" columns={matrixCols} rows={apps} rowId={(a) => a.id} openId={openApp?.id ?? null} panel={!!panel} onPeek={(a) => onOpen(a.id)} summary={sumry}
          empty={<Empty icon="ship" title="No app has a place yet." center />} />
        {changes.length ? <DataTable<{ repo: string; c: Change }> label="Changes across repositories" columns={changeCols} rows={changes} rowId={({ repo, c }) => programId(repo, c.program)} openId={openChange ? programId(openChange.repo, openChange.c.program) : null} panel={!!panel} onPeek={({ repo, c }) => onOpen(programId(repo, c.program))} summary={({ c }) => ({ title: changeName(c.latest), facts: `${cap(c.latest.environment)} of ${c.latest.target}, ${ago(c.latest.at)}`, right: <StandWord p={c.latest} /> })} /> : null}
        {under}
      </div>
      {panel}
    </>
  );
}
const only = (repos: readonly ShipRepo[]): string => (repos.length === 1 ? `, ${nameOf(repos[0]!)}` : "");

/** The service record, folded. It is read only once opened: the Hub asks each declared cost source for it. */
function Services() {
  const [shown, setShown] = useState(false);
  return <details className="lk-sect" onToggle={(e) => { if (e.currentTarget.open) setShown(true); }}><summary className="lk-tap">Service record</summary>{shown ? <ServiceRecord /> : null}</details>;
}

export function Deploys() {
  const route = useRoute();
  const [again, setAgain] = useState(0);
  const pageHeading = useRef<HTMLDivElement>(null);
  const token = authToken(), hub = base();
  const selectors = new URLSearchParams((globalThis.location?.hash ?? "").split("?").slice(1).join("?"));
  const review = selectors.has("expected_deploy") ? selectors.toString() : null;
  type HistoryRead = { token: typeof token; hub: string; request: number; review: string | null };
  const [read, setRead] = useState<HistoryRead & { history?: Awaited<ReturnType<typeof getShipHistory>>; error?: NonNullable<DeploysViewProps["err"]> }>();
  // the rows of the same view (this sign-in, Hub and link) stay while it is read again, with every decision off
  const same = read && read.token === token && read.hub === hub && read.review === review ? read : undefined;
  const history = same?.history ?? null, pending = same?.request !== again;
  const err = !pending && !history ? same?.error ?? null : null;
  const earlier = { turn: again, off: pending || !!same?.error, failed: history ? same?.error?.message ?? null : null };
  const repos = history?.repos ?? null, noPlace = history?.no_place ?? [];
  const filter = route.query?.["repo"], app = route.query?.["app"];
  useFrame({ title: "Live", repo: filter ?? null, ownMain: !!repos });
  const retry = useCallback((): void => {
    if (document.activeElement?.closest('[data-testid="side-panel"]')) pageHeading.current?.focus();
    setAgain(n => n + 1);
  }, []);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") retry(); };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("loki-hub-changed", retry);
    return () => {
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("loki-hub-changed", retry);
    };
  }, [retry]);
  useEffect(() => {
    let live = true;
    const current = () => live && token === authToken() && hub === base();
    const scope = { token, hub, request: again, review };
    get<Awaited<ReturnType<typeof getShipHistory>>>("/v1/ship/history", { fresh: true }).then(value => {
      if (current()) setRead({ ...scope, history: value });
    }, (e: unknown) => {
      if (!current()) return;
      const status = e instanceof HttpError ? e.status : 0;
      // a refusal or a record that is not there drops the rows; any other failure leaves them, said to be old
      setRead(had => ({ ...scope, error: { status, message: (e as Error).message },
        history: ![401, 403, 404].includes(status) && had?.token === token && had.hub === hub && had.review === review ? had.history : undefined }));
    });
    return () => { live = false; };
  }, [again, token, hub, review]);
  // the held count is part of Needs you: the rest of the page reads it again
  const decided = useCallback((): void => { window.dispatchEvent(new Event("loki-hub-changed")); }, []);
  const [ack, setAck] = useState<{ receipt: DecisionReceipt; token: typeof token; hub: string; address: string }>();
  const acknowledged = ack && ack.token === token && ack.hub === hub && ack.address === location.hash && !err && history?.can_decide !== false
    ? ack.receipt : null;
  // after the panel's own focus, on the first draw and again when the reload after a decision has drawn the page
  const ackNode = useRef<HTMLDivElement>(null), loaded = !!repos;
  const answered = pending ? null : again;
  useEffect(() => { if (acknowledged && answered !== null) ackNode.current?.focus(); }, [acknowledged, loaded, answered]);
  const onReceipt: OnDecisionReceipt = receipt => setAck({ receipt, token, hub, address: location.hash });
  const resultRepo = history?.can_decide === true && acknowledged ? onlyMatch(history.repos, r => r.repo === acknowledged.repo) : null;
  const resultLine = acknowledged && resultRepo && onlyMatch(resultRepo.history, l => l.id === acknowledged.result_deploy);
  const resultHref = acknowledged && resultLine?.trusted && resultLine.kind === acknowledged.kind &&
    resultLine.target === acknowledged.target && resultLine.environment === acknowledged.environment &&
    (acknowledged.kind === "accept" ? resultLine.data.accepts : resultLine.data.rolled_back_deploy) === acknowledged.expected_deploy
    ? withQuery("#live/history", { repo: acknowledged.repo, open: `app:${acknowledged.repo}|${acknowledged.result_deploy}`, at: acknowledged.environment })
    : null;
  const acknowledgment = acknowledged && <div className="lk-pad" ref={ackNode} tabIndex={-1} aria-label="Recorded deployment decision">
    <p role="status">{acknowledged.say}</p>
    {acknowledged.waits ? <p>Review the recorded rollback and confirm the serving revision before taking another action.</p> : null}
    {resultHref ? <Button href={resultHref}>Review the recorded {acknowledged.kind === "rollback" ? "rollback" : "acceptance"}</Button> : null}
  </div>;
  const onOpen = useCallback((id: string | null, at?: ShipEnvironment | null): void => setQuery({ ...route.query, open: id, app: null,
    incident: null, incident_repo: null, head: null, target: null, expected_deploy: null, at: id ? at ?? null : null }), [route.query]);
  const scoped = repos && filter ? repos.filter(r => repoMatches(r.repo, filter)) : repos;
  const appScope = filter && app && scoped?.length === 1 ? appId(scoped[0]!.repo, app) : null;
  const selected = route.query?.["open"];
  // A generic action can select a record, never authorize a replacement.
  if (review && history) {
    const expected = route.query?.["expected_deploy"], at = route.query?.["at"];
    const repo = scoped?.length === 1 && scoped[0]?.repo === filter ? scoped[0] : null;
    const place = repo && onlyMatch(repo.environments, s => appId(repo.repo, s.target) === selected && s.environment === at);
    const record = repo && onlyMatch(repo.history, l => l.id === expected);
    const fields = ["repo", "open", "at", "expected_deploy"];
    if (route.tab === "history" || [...selectors.keys()].some(k => !fields.includes(k)) ||
        fields.some(k => selectors.getAll(k).length !== 1 || !route.query?.[k] || selectors.get(k) !== route.query[k]) ||
        !expected || !deploymentId.test(expected) || !place || place.deploy !== expected ||
        !record?.trusted || (record.kind !== "deploy" && record.kind !== "rollback") ||
        record.target !== place.target || record.environment !== place.environment) {
      return <div className="lk-scroll lk-pad">{acknowledgment}<Empty icon="ship" title={acknowledged ? "Original deployment is no longer selected" : "Deployment review unavailable"}
        action={<Button href={href.hub("deploys")}>Open Live</Button>} center>
        The current signed record does not match this deployment link. Review the original move in Live before acting.
      </Empty></div>;
    }
  }
  const incidentLink = selectors.has("incident") || selectors.has("incident_repo");
  const conflictingIncident = incidentLink && (route.tab !== "history" || selectors.has("app") ||
    ["repo", "open", "at"].some(key => selectors.getAll(key).length !== 1 || !route.query?.[key]) ||
    ["incident", "incident_repo"].some(key => selectors.has(key) && (selectors.getAll(key).length !== 1 || !route.query?.[key])));
  const targetPin = route.query?.["target"], commitPin = route.query?.["head"];
  const pinnedHistory = route.tab === "history" && (selectors.has("target") || selectors.has("head"));
  const conflictingDeployment = pinnedHistory && (selectors.has("app") || ["repo", "open", "at", "target", "head"].some(key =>
    selectors.getAll(key).length !== 1 || !route.query?.[key]) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commitPin ?? "") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(targetPin ?? ""));
  const open = conflictingIncident || conflictingDeployment ? "unavailable-record" :
    app ? appScope && (!selected || selected === appScope) ? appScope : "unavailable-app" : selected ?? null;
  const lead = acknowledgment || null;
  return <><div className="lk-pad lk-nobot" ref={pageHeading} tabIndex={-1} aria-label="Live"><PageHead title="Live" />{open ? null : lead}{open ? null : <Services />}</div><DeploysView key={filter ?? ""} lead={lead} filter={filter} repos={scoped} err={err} onRetry={() => { pageHeading.current?.focus(); retry(); }} noPlace={filter ? noPlace.filter(n => repoMatches(n.repo, filter)) : noPlace} canDecide={history?.can_decide === true} onDecided={decided} onReceipt={onReceipt} earlier={earlier} after={<Moved repo={filter ? repoName(filter) : undefined} />}
    tab={route.tab === "history" ? "history" : "now"} open={open} at={route.query?.["at"] ?? null} incident={route.query?.["incident"] ?? null} incidentRepo={route.query?.["incident_repo"] ?? null}
    commitPin={pinnedHistory ? commitPin : undefined} targetPin={pinnedHistory ? targetPin : undefined} onOpen={onOpen} query={route.query} onFilter={(q) => setQuery({ ...route.query, ...q })} /></>;
}
