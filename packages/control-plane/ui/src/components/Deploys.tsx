// What is live where, since when, and every deploy, check and rollback that led there (#1016). One table of apps against environments (Now), the held builds above it,
// the changes that span repositories under it, and every line of the signed ship record as a table (History). A row opens its app in a panel beside the table. Drawn from
// GET /v1/ship/history, which reads the signed ship record (loki-ts/src/ship/ledger.ts). A held build is accepted or taken back from its place, by the person the Hub
// belongs to, through the same command the terminal runs (lib/ship.ts); anyone else reads who decides and the command. How delivered work stood is on Montrics.
import { rollbackPrompt } from "../../../../../loki-ts/src/cli/registry";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { getShipHistory, HttpError, sendJson, type DeployChecks, type NoPlace, type ShipEnvironment, type ShipLine, type ShipProgram, type ShipRepo, type Standing } from "../api";
import { useAct } from "../lib/data";
import { ago, day, safeHttpsHref } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, setQuery, useRoute } from "../lib/router";
import { acceptDeploy, rollBackDeploy } from "../lib/ship";
import { appHref, DoorActions, localSay, onThisComputer, Told } from "./AppDoor";
import { Button, CopyButton, MenuButton, PageHead, SidePanel, TextField, Tabs, type MenuItem } from "./Controls";
import { DataTable, FilterBar, usePhone, type Column, type Group, type Summary } from "./Table";
import { StateWord, type Weight } from "./LabelWord";
import { LookAfter } from "./LookAfter";
import { Moved } from "./Moved";
import { changeName, changesOf, ChangeView, moveResult, RecordedMove, stamp, StandWord, standingOf, type Change } from "./ProgramMoves";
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
  if (x.state === "empty") return "It has a database and no build yet.";
  if (x.state === "held") return "A build is there and nobody has accepted it.";
  if (x.state === "unknown") return "A deploy was cut off or failed there, so nobody knows what it runs.";
  return x.healthy ? "It answered when it was last checked." : "It was accepted, and nobody saw it answer.";
}

/** The word of one line of the record, how heavy it is, and what its place is after it. */
function wordOf(l: ShipLine): { word: string; mark: Stand | null; weight?: Weight } {
  if (!l.trusted) return { word: "Unverified record", mark: null, weight: "look" };
  if (l.data.rehearsal) {
    if (l.data.end === "held") return { word: "Rehearsal held", mark: null, weight: "look" };
    if (l.data.end === "failed" || l.data.end === "started") return { word: "Rehearsal incomplete", mark: null, weight: "look" };
    if (l.kind === "rollback") return { word: "Rollback rehearsal", mark: null, weight: "quiet" };
    return { word: "Rehearsal", mark: "Rehearsal", weight: "quiet" };
  }
  const end = l.data.end;
  if (l.kind === "rollback" && end === "started") return { word: "Rollback incomplete", mark: "Moving", weight: "look" };
  if (l.kind === "rollback") return end === "rolled back" ? { word: "Taken back", mark: "Taken back", weight: "quiet" } : end === "held" && l.data.rolled_back?.unseen ? { word: "Waits for you", mark: "Held", weight: "look" } : { word: end === "held" ? "Take-back on hold" : "Take-back failed", mark: end === "held" ? "Held" : "Failed", weight: "look" };
  if (l.kind === "deploy") {
    if (end === "accepted") return { word: "Live", mark: "Live" };
    if (end === "rolled back") return { word: "Taken back", mark: "Taken back", weight: "quiet" };
    if (end === "held") return { word: "Held", mark: "Held", weight: "look" };
    return end === "started" ? { word: "Not finished", mark: "Moving", weight: "look" } : { word: "Failed", mark: "Failed", weight: "look" };
  }
  if (l.kind === "accept" && end === "held") return { word: "Still held", mark: "Held", weight: "look" };
  if (l.kind === "accept") return l.data.withdrawn ? { word: "Acceptance taken back", mark: null, weight: "look" } : { word: "Accepted by a person", mark: "Live" };
  const other = { yes: "Yes given", approval: "Approved", database: "Database", incident: "Incident", program: "Change" }[l.kind];
  return { word: other, mark: null, weight: l.kind === "incident" ? "look" : undefined };
}
function sayOf(l: ShipLine): string {
  const d = l.data;
  const by = l.by ? ` by ${l.by}` : "";
  if (!l.trusted && (l.kind === "rollback" || d.rolled_back)) return "The rollback result could not be verified.";
  if (l.kind === "yes") return d.via ? `${l.by ?? "A named approver"}, a named approver, said yes, from ${d.via}, on ${stamp(l.at)}.` : `A yes for this build${by}, on ${stamp(l.at)}.`;
  if (l.kind === "approval") return `${ended(`approved ${(d.class ?? "a change").replace(/-/g, " ")}${by}`)}${d.note ? ` ${ended(d.note)}` : ""}`;
  if (l.kind === "accept" && d.finding) return `${ended(`${d.withdrawn ? "no longer accepted" : "a safety finding was accepted"}${by}: ${d.finding.plain ?? "not named"}`)}${d.reason ? ` The reason: ${ended(d.reason)}` : ""}`;
  if (l.kind === "accept" && d.end === "held") return ended(`asked to accept${by}, and it stays on hold: ${d.reason ?? "no reason was recorded"}`);
  if (l.kind === "accept") return `${ended(`accepted${by}: ${d.reason ?? "no reason was recorded"}`)}${d.held_for ? ` It was held because: ${ended(d.held_for)}` : ""}`;
  if (l.kind === "database") return `A database was made${by}.`;
  if (l.kind === "incident") return `An incident was linked to this build${by}.`;
  const complete = d.end === "rolled back";
  const back = d.rolled_back?.unseen ? ` The files of build ${short(d.rolled_back.to)} are back in the repository. Loki cannot see when they run: look, then accept.`
    : complete && d.rolled_back?.to ? ` It went back to ${short(d.rolled_back.to)}.`
    : d.rolled_back || l.kind === "rollback" ? " Check the running build and any migration results." : "";
  if (l.kind === "rollback") {
    const action = !complete ? "rollback requested" : d.rehearsal ? "rollback rehearsed" : "taken back";
    return `${ended(`${action}${by}${d.reason ? `: ${d.reason}` : ""}`)}${back}`;
  }
  if (d.end === "started") return "It started and did not end, so what is there is not known.";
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
    </div>
  );
}

function Line({ l }: { l: ShipLine }) {
  const w = wordOf(l);
  const link = safeHttpsHref(l.data.link);
  const data = [l.data.data?.note, l.data.rolled_back?.data?.note, l.data.data_back?.note].filter((x): x is string => !!x);
  const details = [l.data.statement ? `signed statement: ${l.data.statement}` : null, l.data.decision?.by ? `decided by: ${l.data.decision.by === "model" ? "a model that read the checks" : "a fixed rule"}` : null, `record: ${l.id}`].filter(Boolean).join("\n");
  return (
    <div role="listitem" className="lk-sect" data-testid="record-line">
      <div className="lk-line"><StateWord word={w.word} weight={w.weight} />{l.data.rehearsal ? <span className="lk-f3 lk-sm">rehearsal: nothing left this computer</span> : null}<span className="lk-grow" /><span className="lk-f3 lk-sm" title={l.at}>{ago(l.at)}{l.commit ? `, build ${short(l.commit)}` : ""}</span></div>
      <p>{sayOf(l)}</p>
      {link ? <div className="lk-line"><Button small icon="ext" href={link} target="_blank" rel="noopener noreferrer">Open the incident</Button></div> : null}
      {l.trusted && l.data.checks ? <Checks c={l.data.checks} /> : null}
      {l.trusted && data.map((x) => <p key={x} className="lk-f2">Data: {ended(x)}</p>)}
      {l.trusted ? null : <Note>This line is not signed by this computer, so nothing relies on it.</Note>}
      <details><summary>Details</summary><pre className="lk-code">{details}</pre></details>
    </div>
  );
}

/** Accept or take back the build held in one environment: a reason is asked for, production also asks for the environment's name. The server runs the command the
 *  terminal runs, so its refusal is the command's own sentence and is shown as it is. */
function Decide({ repo, target, environment, onDone }: { repo: string; target: string; environment: ShipEnvironment; onDone: () => void }) {
  const [kind, setKind] = useState<"accept" | "rollback" | null>(null);
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const { busy, said, act } = useAct(onDone), phone = usePhone();
  const needsName = kind === "rollback" && environment === "production";
  const ready = reason.trim().length > 0 && (!needsName || typed === environment);
  const send = (): void => {
    if (!kind || !ready) return;
    const body = { repo, target, environment, reason: reason.trim(), ...(needsName ? { confirm: typed } : {}) };
    void act(async () => (await (kind === "accept" ? acceptDeploy(body) : rollBackDeploy(body))).say).then((ok) => { if (ok) { setKind(null); setReason(""); setTyped(""); } });
  };
  return (
    <div className="lk-sect" data-testid="decide">
      {/* on a phone the two are stacked, never side by side */}
      <div className={phone ? "lk-field" : "lk-line"}>
        <Button full={phone} active={kind === "accept"} aria-expanded={kind === "accept"} onClick={() => setKind(kind === "accept" ? null : "accept")}>Accept this build</Button>
        <Button kind="harm" aria-expanded={kind === "rollback"} onClick={() => setKind(kind === "rollback" ? null : "rollback")}>Take back</Button>
      </div>
      {kind ? (
        <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <p>{kind === "accept" ? "Accepting lets this build stay and may run pending rollback migrations. Your name and reason are signed into the record." : rollbackPrompt(`${target} in ${environment}`)}</p>
          <TextField label="Reason" type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" autoFocus />
          {needsName ? <TextField label={`Type ${environment} to take back`} kind="code" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
          <div className="lk-line"><Button type="submit" kind={kind === "accept" ? "main" : "harm"} busy={busy} disabled={!ready}>{kind === "accept" ? "Accept" : `Take back in ${environment}`}</Button><Button onClick={() => setKind(null)}>Cancel</Button></div>
        </form>
      ) : null}
      <Told said={said} />
    </div>
  );
}

/* ---------- the matrix ---------- */
interface Cell { mark: Stand; commit: string | null; at: string | null; url: string | null; now: Standing | undefined }
interface App { id: string; repo: ShipRepo; name: string; cells: Record<ShipEnvironment, Cell> }
const appId = (repo: string, target: string): string => `${repo}|${target}`;
const placeLines = (r: ShipRepo, target: string, env: ShipEnvironment): ShipLine[] => r.history.filter((l) => l.target === target && l.environment === env);

/** What one place holds now. Failed, Moving and Taken back are read from the newest line of the place when the standing does not say them. */
function cellOf(r: ShipRepo, target: string, env: ShipEnvironment): Cell {
  const now = r.environments.find((e) => e.target === target && e.environment === env);
  const history = placeLines(r, target, env).filter((l) => l.kind === "deploy" || l.kind === "rollback");
  const move = history.filter((l) => l.trusted).sort((a, b) => a.at.localeCompare(b.at)).pop();
  const back = move?.data.end === "rolled back";
  const base = { commit: now?.commit ?? move?.commit ?? null, at: now?.at ?? move?.at ?? null, url: now?.url ?? null, now };
  if (now?.rehearsal ?? move?.data.rehearsal) return { ...base, mark: "Rehearsal", url: null };
  if (now) {
    if (now.state === "held") return { ...base, mark: "Held" };
    if (now.state === "unknown") return { ...base, mark: move?.data.end === "started" ? "Moving" : move?.data.end === "failed" ? "Failed" : "Unknown" };
    if (now.state === "empty") return { ...base, mark: "Never", commit: null };
    return { ...base, mark: back && move!.at >= now.at ? "Taken back" : "Live" };
  }
  if (!history.length) return { ...base, mark: "Never" };
  return { ...base, mark: back ? "Taken back" : move?.data.end === "started" ? "Moving" : move?.data.end === "failed" ? "Failed" : "Unknown" };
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
/** The name a person knows a repository by: the server names the folder of one that has no code host. */
const nameOf = (r: { repo: string; name?: string }): string => r.name ?? repoName(r.repo);
/** A link names a repository in full, without its host, or by its folder (the page of a new app does). */
const isNamed = (r: { repo: string; name?: string }, by: string): boolean => r.name === by || repoName(r.repo) === repoName(by) || r.repo.endsWith(`/${by}`);
const rank: Record<Stand, number> = { Failed: 0, Unknown: 1, Held: 2, Moving: 3, "Taken back": 4, Live: 5, Rehearsal: 6, Never: 7 };

/** The acts a cell's menu offers: only what can be done next here. Each opens the app's panel at the place, where the plan and the yes are. */
function cellMenu(a: App, env: ShipEnvironment, c: Cell, canDecide: boolean, open: (at: ShipEnvironment) => void): MenuItem[] {
  const acts = new Set((a.repo.door ?? []).find((d) => d.target === a.name)?.actions.filter((x) => canDecide && !x.instead && x.body?.["environment"] === env).map((x) => x.id));
  const url = appHref(c.url), items: MenuItem[] = [];
  if (url) items.push({ label: "Open the app", icon: "ext", href: url });
  if (c.mark === "Held" && canDecide) items.push({ label: "Accept this build", icon: "check", onSelect: () => open(env) });
  if (c.mark !== "Live" && c.mark !== "Held" && c.mark !== "Moving") {
    if (env === "preview" && acts.has("put_staging")) items.push({ label: "Start it on this computer", icon: "ship", onSelect: () => open(env) });
    if (env === "staging" && acts.has("put_staging")) items.push({ label: "Put live in staging", icon: "ship", onSelect: () => open(env) });
    if (env === "production" && acts.has("put_live")) items.push({ label: "Put live in production", icon: "ship", onSelect: () => open(env) });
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
  const retry = here.slice(0, index).find(l => l.kind === "accept" && l.commit === now.commit);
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
  return note("Before accepting", reason, follow);
}

function Place({ a, env, canDecide, onDecided, first }: { a: App; env: ShipEnvironment; canDecide: boolean; onDecided: () => void; first: boolean }) {
  const [all, setAll] = useState(false), phone = usePhone();
  const c = a.cells[env], lines = [...placeLines(a.repo, a.name, env)].reverse(), url = appHref(c.url);
  const SHOWN = 5;
  return (
    <section className="lk-sect" aria-label={`${cap(env)} of ${a.name}`} data-testid="place" data-first={first || undefined}>
      <div className="lk-line"><h2>{cap(env)}</h2><PlaceWord word={c.mark} /></div>
      {c.mark === "Rehearsal" ? <p className="lk-f2">Build {short(c.commit)} was rehearsed on this computer. This does not confirm a deployment.</p> :
        c.now ? <p className="lk-f2">{standingLine(c.now)}{c.now.commit && (c.now.state === "live" || c.now.state === "held") ? <> Build <span className="lk-mono" title={c.now.commit}>{short(c.now.commit)}</span> {c.now.verified ? "had a VERIFIED receipt" : "had no VERIFIED receipt"} on {day(c.now.at)}.</> : null}</p> :
        <p className="lk-f2">{c.mark === "Never" ? "Nothing has been put here through this Hub." : "The current build could not be confirmed."}</p>}
      {c.now && <Recovery now={c.now} lines={lines} />}
      {c.mark === "Held" ? (canDecide ? <Decide repo={a.repo.repo} target={a.name} environment={env} onDone={onDecided} /> : <details><summary>Who decides this</summary><p className="lk-f2 lk-sm"><Say text={`The person who runs this Hub decides this: \`loki deploy accept --target ${a.name} --environment ${env}\``} /></p></details>) : null}
      {!url && onThisComputer(c.url) ? <p className="lk-f2 lk-sm">{localSay(c.url!)}</p> : null}
      {url && phone ? <div className="lk-line"><span className="lk-long lk-sm">{url}</span><CopyButton text={url} small what="the app address" /></div> : null}
      {url ? <div className={phone ? "lk-field" : "lk-line"}><Button small={!phone} full={phone} className="lk-tap" icon="ext" href={url} target="_blank" rel="noopener noreferrer">Open it</Button></div> : null}
      {lines.length ? (
        <details><summary>Record of this place ({lines.length})</summary>
          <div role="list">{(all ? lines : lines.slice(0, SHOWN)).map((l, i) => <Line key={`${l.id}-${i}`} l={l} />)}</div>
          {lines.length > SHOWN && !all ? <Button small onClick={() => setAll(true)}>Show all {lines.length}</Button> : null}
        </details>
      ) : null}
    </section>
  );
}

function AppPanel({ a, at, canDecide, onDecided, onClose }: { a: App; at: ShipEnvironment | null; canDecide: boolean; onDecided: () => void; onClose: () => void }) {
  const door = (a.repo.door ?? []).find((d) => d.target === a.name);
  const order = at ? [at, ...ENVS.filter((e) => e !== at)] : [...ENVS].reverse();
  const elsewhere = a.repo.history.filter((l) => !l.target || !l.environment);
  return (
    <SidePanel held title={a.name} onClose={onClose} label={`${a.name}: what is live`}>
      <div className="lk-pad">
        <p className="lk-f3 lk-sm">{nameOf(a.repo)}</p>
        {order.map((e, i) => <Place key={e} a={a} env={e} canDecide={canDecide} onDecided={onDecided} first={i === 0} />)}
        {door ? <section className="lk-sect" aria-label="Moves"><h2>Put it somewhere, or take back</h2>{canDecide ? <DoorActions repo={a.repo.repo} door={door} onDone={onDecided} /> : <p className="lk-f2">The person who runs this Hub makes these moves.</p>}</section> : null}
        {door ? <section className="lk-sect" aria-label="Look after this app"><h2>Look after this app</h2><LookAfter target={a.name} repo={a.repo.repo} /></section> : null}
        {elsewhere.length ? <details><summary>Approvals and notes ({elsewhere.length})</summary><div role="list">{[...elsewhere].reverse().map((l) => <Line key={l.id} l={l} />)}</div></details> : null}
      </div>
    </SidePanel>
  );
}

/* ---------- history ---------- */
interface Past {
  id: string; line: ShipLine | ShipProgram; app: string; appId: string; env: string; word: string;
  weight?: Weight; mark: Stand | null; repo: string; move?: ShipProgram;
}
/** One entry per recorded move, even when a rollout and its rollback share the same program and target. */
function pastOf(repos: readonly ShipRepo[]): Past[] {
  const rows: Past[] = [];
  for (const r of repos) {
    for (const l of r.history) {
      if (!l.target || !l.environment || !["deploy", "rollback", "accept"].includes(l.kind)) continue;
      rows.push({ id: `app:${r.repo}|${l.id}`, line: l, app: l.target, appId: appId(r.repo, l.target), env: l.environment, ...wordOf(l), repo: nameOf(r) });
    }
    for (const p of r.programs ?? []) {
      const id = `move:${r.repo}|${p.id}`, [word, weight] = moveResult({ ...p, now: undefined }, true);
      rows.push({ id, line: p, move: p, app: p.trusted ? changeName(p) : "Unverified change", appId: id, env: p.environment, repo: nameOf(r), word, weight, mark: null });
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
    <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (ready) onYes(); }}>
      <p>Loki will write these lines into .loki/policies.json of {repoName(repo)}. Nothing is started by this. The app then runs on this computer only, not on the internet.</p>
      {fixed ? <Note>This browser cannot confirm a changed line over this address, so the fields are read only. Open the Hub over https or on its own computer to change them.</Note> : null}
      <TextField label="Start command" kind="code" value={start} readOnly={fixed} onChange={(e) => onStart(e.target.value)} autoComplete="off" help={found ? undefined : "Loki found no start command for this app. Write the command that starts it and reads the port from PORT."} />
      <TextField label="Port" kind="code" value={port} readOnly={fixed} onChange={(e) => onPort(e.target.value)} autoComplete="off" help="The app answers on this port of this computer." />
      <pre className="lk-code">{lines}</pre>
      <div className="lk-line"><Button type="submit" kind="main" busy={busy} disabled={!ready}>Set it up</Button><Button onClick={onClose}>Cancel</Button></div>
    </form>
  );
}

/** One first place: the press reads the proposal, the yes sends the hash of the lines shown, and lines that changed meanwhile are read again. */
export function SetUpPlace({ repo, name = repoName(repo), onDone }: { repo: string; name?: string; onDone: (say: string) => void }) {
  const [p, setP] = useState<Proposal | null>(null), [start, setStart] = useState(""), [port, setPort] = useState(""), [made, setMade] = useState<{ lines: string; sha256: string } | null>(null);
  const read = useAct(), send = useAct(), phone = usePhone(), fixed = !globalThis.crypto?.subtle;
  const fill = async (): Promise<void> => {
    const a = await hubGet<PlaceAnswer>(`/v1/ship/place?repo=${encodeURIComponent(repo)}`);
    if (a.has) return onDone(`${name} has a place already.`);
    if (!a.can || !a.proposal) throw new Error(a.why_not ?? "A place cannot be set up for this app from here.");
    setP(a.proposal); setStart(a.proposal.start); setPort(String(a.proposal.port)); setMade(a.proposal);
  };
  const same = !!p && start.trim() === p.start && port === String(p.port), good = start.trim() !== "" && /^\d+$/.test(port);
  useEffect(() => {
    if (!p) return;
    if (same) { setMade(p); return; }
    let live = true;
    setMade(null);
    if (!good || fixed) return;
    const lines = placeLinesFor(p.lines, start.trim(), Number(port));
    void hashText(lines).then((sha256) => { if (live) setMade({ lines, sha256 }); });
    return () => { live = false; };
  }, [p, start, port, same, good, fixed]);
  const yes = (): void => {
    if (!made) return;
    void send.act(async () => {
      try {
        const r = await sendJson<{ say: string }>("POST", "/v1/ship/place", { repo, start: start.trim(), port: Number(port), shown: made.sha256 });
        setP(null); onDone(r.say);
        return "";
      } catch (e) {
        if (e instanceof HttpError && e.code === "changed") await fill();
        throw e;
      }
    });
  };
  return (
    <div data-testid="set-up-place">
      <div className={phone ? "lk-field" : "lk-line"}><Button full={phone} busy={read.busy} aria-expanded={!!p} onClick={() => (p ? setP(null) : void read.act(async () => { await fill(); return ""; }))}>Set up a place on this computer</Button></div>
      {p ? <PlacePanel repo={name} start={start} port={port} lines={made?.lines ?? (good ? p.lines : "")} found={p.start !== ""} fixed={fixed} busy={send.busy} ready={good && !!made} onStart={setStart} onPort={setPort} onYes={yes} onClose={() => setP(null)} /> : null}
      <Told said={read.said?.bad ? read.said : null} />
      <Told said={send.said?.bad ? send.said : null} />
    </div>
  );
}

export interface DeploysViewProps {
  /** apps of this computer that name no place to run */ noPlace?: readonly NoPlace[];
  repos: readonly ShipRepo[] | null; err: { status: number; message: string } | null; onRetry: () => void;
  /** this viewer may accept and take back here (the Hub's owner, on its own machine) */ canDecide?: boolean; onDecided?: () => void;
  filter?: string;
  /** drawn under the deploys */ after?: ReactNode; tab?: "now" | "history"; open?: string | null; at?: string | null; onOpen?: (id: string | null, at?: ShipEnvironment | null) => void;
}
/** The page, pure in its props. */
export function DeploysView({ repos, filter, err, onRetry, canDecide = false, onDecided = () => undefined, after = null, tab = "now", open = null, at = null, onOpen = () => undefined, noPlace = [] }: DeploysViewProps) {
  const [placed, setPlaced] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "when", dir: "desc" });
  const [q, setQ] = useState(""), [result, setResult] = useState<string[]>([]), [env, setEnv] = useState<string[]>([]);
  const apps = useMemo(() => (repos ? appsOf(repos) : []), [repos]);
  const changes = useMemo(() => (repos ?? []).flatMap((r) => changesOf(r.programs ?? []).map((c) => ({ repo: r.repo, c }))), [repos]);
  const past = useMemo(() => (repos ? pastOf(repos) : []), [repos]);
  const nothing = !!repos && repos.length === 0;
  const deployButton = <Button kind="main" icon="ship" href={href.state("delivered")}>Deploy a piece of work</Button>;
  const scope = filter ? `?repo=${encodeURIComponent(filter)}` : "";
  const tabs = <Tabs label="Live" current={tab} tabs={[{ id: "now", label: "Now", href: href.hub("deploys") + scope }, { id: "history", label: "History", href: "#live/history" + scope, count: past.length }]} />;
  const selected = tab === "history" ? past.find((p) => p.move && p.id === open) : null;
  const openCell = (id: string, where: ShipEnvironment): void => onOpen(id, where);
  const openApp = apps.find((a) => a.id === open) ?? null, openChange = tab === "history" ? null : changes.find((x) => `change:${x.c.program}` === open) ?? null;
  const close = (): void => onOpen(null);

  if (err && (err.status === 403 || err.status === 404)) return <><div className="lk-scroll"><Empty icon="lock" title="What is live is read on the computer that runs this Hub" action={<Button href={href.state("all")}>See all work</Button>} center>Open the Hub there.</Empty></div></>;
  if (err) return <div className="lk-scroll"><ErrorNote what={err.message} who="Reading what was deployed failed." action={<Button onClick={onRetry}>Try again</Button>} /></div>;
  if (!repos) return <><div className="lk-scroll lk-pad"><Loading what="Reading what was deployed" rows={5} /></div></>;
  const places = noPlace.length || placed ? (
    <section className="lk-sect lk-pad" aria-label="Apps with no place yet" data-testid="no-place">
      {noPlace.length ? <h2>Apps with no place yet</h2> : null}
      {placed ? <Note tone="ok">{placed}</Note> : null}
      {noPlace.map((n) => (
        <div key={n.repo} className="lk-field">
          <p>{nameOf(n)} has an app and no place to run it.</p>
          {canDecide ? <SetUpPlace repo={n.repo} name={nameOf(n)} onDone={(say) => { setPlaced(say); onDecided(); }} /> : null}
        </div>
      ))}
    </section>
  ) : null;
  if (tab !== "history" && (nothing || (apps.length === 0 && past.length === 0 && changes.length === 0))) return <div className="lk-scroll">{places}<Empty icon="ship" title="Nothing has been deployed through this Hub yet." action={deployButton} center>An app gets a place first, then you put a build in it.</Empty>{after}</div>;

  const held = apps.flatMap((a) => ENVS.filter((e) => a.cells[e].mark === "Held").map((e) => ({ id: `${a.id}|${e}`, a, env: e }))), waiting = changes.filter(({ c }) => standingOf(c.latest) === "waiting");
  const heldGroups: Group<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = held.length + waiting.length ? [{ id: "held", label: "Held", count: held.length + waiting.length, rows: [...held.map((h) => ({ id: h.id, a: h.a, env: h.env })), ...waiting.map(({ c }) => ({ id: `change:${c.program}`, change: c }))] }] : [];
  const heldCols: Column<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = [
    { key: "what", label: "Held", cell: (h) => <span className="lk-line"><span className="lk-cut"><b className="lk-name">{h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest)}</b> <span className="lk-f2">{h.a ? "held, waiting for a yes" : "waits for a yes at one of its steps"}</span></span></span> },
    { key: "age", label: "Held since", w: 124, num: true, cell: (h) => <Time at={h.a ? h.a.cells[h.env!].at : h.change!.latest.at} /> },
    { key: "go", label: "", w: 96, num: true, cell: (h) => <Button small onClick={() => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))}>Open</Button> },
  ];

  const matrixCols: Column<App>[] = [
    { key: "app", label: "App", cell: (a) => <span className="lk-line"><b className="lk-name lk-fg">{a.name}</b><span className="lk-f3 lk-cut">{nameOf(a.repo)}</span></span> },
    ...ENVS.map<Column<App>>((e) => ({ key: e, label: cap(e), w: 280, cell: (a) => <CellView a={a} env={e} canDecide={canDecide} open={openCell} /> })),
  ];
  const phoneFacts = (a: App): string => ENVS.map((e) => `${cap(e)} ${a.cells[e].mark.toLowerCase()}`).join(", ");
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
  const onSort = (key: string): void => setSort((x) => ({ key: key as SortKey, dir: x.key === key && x.dir === "desc" ? "asc" : "desc" }));
  const histCols: Column<Past>[] = [
    { key: "result", label: "Result", w: 190, sortable: true, cell: (p) => (p.mark ? <PlaceWord word={p.mark} /> : <StateWord word={p.word} weight={p.weight} />) },
    { key: "app", label: "App or change", sortable: true, cell: (p) => <div className="lk-cut"><b className="lk-name lk-fg">{p.app}</b> <span className="lk-sm lk-f3">{p.repo}</span></div> },
    { key: "env", label: "Environment", w: 150, cell: (p) => cap(p.env) },
    { key: "version", label: "Build", w: 130, from: 1280, cell: (p) => <span className="lk-mono">{!p.line.trusted ? "Unknown" : p.move ? `${p.move.data.order.length} step${s(p.move.data.order.length)}` : short("commit" in p.line ? p.line.commit : null)}</span> },
    { key: "who", label: "Who", w: 150, cell: (p) => (p.line.trusted ? p.line.by : null) ?? <span className="lk-f3">not recorded</span> },
    { key: "when", label: "When", w: 120, num: true, sortable: true, cell: (p) => <Time at={p.line.at} /> },
  ];
  const readEntry = (p: Past): void => onOpen(p.appId, (ENVS as readonly string[]).includes(p.env) ? (p.env as ShipEnvironment) : null);
  const histSummary = (p: Past): Summary => ({ title: p.app, facts: `${cap(p.env)}, ${p.repo}, ${ago(p.line.at)}`, right: p.mark ? <PlaceWord word={p.mark} /> : <StateWord word={p.word} weight={p.weight} /> });

  const panel = selected?.move ? <SidePanel held title={selected.app} onClose={close} label="Recorded change across repositories"><RecordedMove p={selected.move} /></SidePanel>
    : openApp ? <AppPanel key={openApp.id} a={openApp} at={(ENVS as readonly string[]).includes(at ?? "") ? (at as ShipEnvironment) : null} canDecide={canDecide} onDecided={onDecided} onClose={close} />
    : openChange ? <SidePanel held title={changeName(openChange.c.latest)} onClose={close} label="A change across repositories"><ChangeView repo={openChange.repo} c={openChange.c} canDecide={canDecide} onDone={onDecided} /></SidePanel> : null;

  if (tab === "history") {
    return (
      <>
        {tabs}
        {past.length ? <FilterBar search={{ value: q, onChange: setQ, placeholder: "App or change" }} filters={[
          { key: "result", label: "Result", value: result, onChange: setResult, options: results.map((v) => ({ value: v, label: v })) },
          { key: "env", label: "Environment", value: env, onChange: setEnv, options: envs.map((v) => ({ value: v, label: cap(v) })) },
        ]} /> : null}
        <div className="lk-scroll" tabIndex={0}>
          {open?.startsWith("move:") && !selected ? <Note tone="warn">That move is unavailable in this history.</Note> : null}
          {changes.length ? <p className="lk-pad lk-f2 lk-sm">Recorded moves and their individual steps. A request blocked before it starts may have no entry.</p> : null}
          <DataTable<Past> label="Deploy history" columns={histCols} rows={sorted} rowId={(p) => p.id} sort={sort} onSort={onSort} openId={selected?.id ?? (openApp ? undefined : null)}
            onPeek={readEntry} onOpen={readEntry} summary={histSummary}
            empty={!past.length ? <Empty icon="ship" title="No rollout history yet" center>Deployments, rehearsals and rollbacks appear here once recorded.</Empty> : <Empty icon="search" title="Nothing in the record matches" action={<Button onClick={() => { setQ(""); setResult([]); setEnv([]); }}>Clear filters</Button>} center>Try fewer filters.</Empty>} />
        </div>
        {panel}
      </>
    );
  }
  return (
    <>
      {tabs}
      <div className="lk-bar lk-even"><span className="lk-f2 lk-sm lk-cut">{apps.length} app{s(apps.length)}{only(repos)}</span><span className="lk-grow" />{deployButton}</div>
      <div className="lk-scroll" tabIndex={0}>
        {places}
        {heldGroups.length ? <DataTable label="Held for a yes" columns={heldCols} rows={[]} groups={heldGroups} rowId={(h) => h.id} summary={(h) => ({ title: h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest), facts: "held, waiting for a yes" })} onPeek={(h) => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))} /> : null}
        <DataTable<App> label="What is live where" columns={matrixCols} rows={apps} rowId={(a) => a.id} openId={openApp?.id ?? null} panel={!!panel} onPeek={(a) => onOpen(a.id)} summary={sumry}
          empty={<Empty icon="ship" title="No app has a place yet." center />} />
        {changes.length ? <DataTable<{ repo: string; c: Change }> label="Changes across repositories" columns={changeCols} rows={changes} rowId={({ c }) => `change:${c.program}`} openId={openChange ? `change:${openChange.c.program}` : null} panel={!!panel} onPeek={({ c }) => onOpen(`change:${c.program}`)} summary={({ c }) => ({ title: changeName(c.latest), facts: `${cap(c.latest.environment)} of ${c.latest.target}, ${ago(c.latest.at)}`, right: <StandWord p={c.latest} /> })} /> : null}
        {after}
      </div>
      {panel}
    </>
  );
}
const only = (repos: readonly ShipRepo[]): string => (repos.length === 1 ? `, ${nameOf(repos[0]!)}` : "");

export function Deploys() {
  const route = useRoute();
  const [repos, setRepos] = useState<ShipRepo[] | null>(null), [canDecide, setCanDecide] = useState(false);
  const [err, setErr] = useState<DeploysViewProps["err"]>(null), [noPlace, setNoPlace] = useState<readonly NoPlace[]>([]);
  const [again, setAgain] = useState(0);
  const filter = route.query?.["repo"];
  useFrame({ title: "Live", repo: filter ?? null, ownMain: !!repos }); // Deploy a piece of work is the press of this page
  useEffect(() => {
    let live = true;
    getShipHistory().then((x) => { if (live) { setErr(null); setRepos(x.repos); setCanDecide(x.can_decide === true); setNoPlace(x.no_place ?? []); } }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  // the held count is part of Needs you: the rest of the page reads it again
  const decided = useCallback((): void => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }, []);
  const onOpen = useCallback((id: string | null, at?: ShipEnvironment | null): void => setQuery({ open: id, at: id ? at ?? null : null }), []);
  return <><div className="lk-pad lk-nobot"><PageHead title="Live" /></div><DeploysView filter={filter} repos={repos && filter ? repos.filter((r) => isNamed(r, filter)) : repos} err={err} onRetry={retry} noPlace={filter ? noPlace.filter((n) => isNamed(n, filter)) : noPlace} canDecide={canDecide} onDecided={decided} after={<Moved repo={filter ? repoName(filter) : undefined} />}
    tab={route.tab === "history" ? "history" : "now"} open={route.query?.["open"] ?? null} at={route.query?.["at"] ?? null} onOpen={onOpen} /></>;
}
