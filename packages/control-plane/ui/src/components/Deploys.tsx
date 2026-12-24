// What is live where, since when, and every deploy, check and rollback that led there (#1016). One table of apps against environments (Now), the held builds above it,
// the changes that span repositories under it, and every line of the signed ship record as a table (History). A row opens its app in a panel beside the table. Drawn from
// GET /v1/ship/history, which reads the signed ship record (loki-ts/src/ship/ledger.ts). A held build is accepted or taken back from its place, by the person the Hub
// belongs to, through the same command the terminal runs (lib/ship.ts); anyone else reads who decides and the command. How delivered work stood is on Montrics.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { getShipHistory, HttpError, sendJson, type DeployChecks, type NoPlace, type ShipEnvironment, type ShipLine, type ShipRepo, type Standing } from "../api";
import { useAct } from "../lib/data";
import { ago, day, safeHttpsHref } from "../lib/model";
import { hubGet } from "../lib/pages";
import { href, setQuery, useRoute } from "../lib/router";
import { acceptDeploy, rollBackDeploy } from "../lib/ship";
import { appHref, DoorActions, localSay, onThisComputer, Told } from "./AppDoor";
import { Button, CopyButton, MenuButton, SidePanel, TextField, Tabs, type MenuItem } from "./Controls";
import { DataTable, FilterBar, usePhone, type Column, type Group } from "./Table";
import { Icon, type IconId, type Tone } from "./Icon";
import { LookAfter } from "./LookAfter";
import { Moved } from "./Moved";
import { changeName, changesOf, ChangeView, Chip, stamp, StandChip, standingOf, type Change } from "./ProgramMoves";
import { useFrame, Say } from "./Shell";
import { Empty, ErrorNote, Loading, Note, NotAllowed, Time } from "./Status";

const s = (n: number): string => (n === 1 ? "" : "s");
const cap = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "none");
const ended = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1).replace(/[.\s]+$/, "")}.`;
const ENVS: readonly ShipEnvironment[] = ["preview", "staging", "production"];

/** The six things a place can be, each with its own mark. A word and a shape, never a colour alone. */
export type Mark = "Live" | "Held" | "Moving" | "Failed" | "Taken back" | "Never";
const MARK: Record<Mark, [IconId, Tone, spin?: boolean]> = { Live: ["check", "ok"], Held: ["needs", "warn"], Moving: ["running", "ac", true], Failed: ["x", "bad"], "Taken back": ["back", "f3"], Never: ["dash", "f3"] };
export const MarkOf = ({ word }: { word: Mark }) => <span className="lk-mark" data-testid="deploy-mark" data-mark={word}><Icon id={MARK[word][0]} tone={MARK[word][1]} spin={MARK[word][2]} /><span>{word}</span></span>;

/** One plain sentence for what is in an environment now. */
function standingLine(x: Standing): string {
  if (x.state === "empty") return "It has a database and no build yet.";
  if (x.state === "held") return "A build is there and nobody has accepted it.";
  if (x.state === "unknown") return "A deploy was cut off or failed there, so nobody knows what it runs.";
  return x.healthy ? "It answered when it was last checked." : "It was accepted, and nobody saw it answer.";
}

/** The word, the mark and the tone of one line of the record. */
function wordOf(l: ShipLine): { word: string; mark: Mark | null; tone: Tone | undefined } {
  const end = l.data.end;
  if (l.kind === "rollback") return end === "rolled back" ? { word: "Taken back", mark: "Taken back", tone: "f3" } : end === "held" && l.data.rolled_back?.unseen ? { word: "Waits for you", mark: "Held", tone: "warn" } : { word: end === "held" ? "Take-back on hold" : "Take-back failed", mark: end === "held" ? "Held" : "Failed", tone: end === "held" ? "warn" : "bad" };
  if (l.kind === "deploy") {
    if (end === "accepted") return { word: "Live", mark: "Live", tone: "ok" };
    if (end === "rolled back") return { word: "Taken back", mark: "Taken back", tone: "f3" };
    if (end === "held") return { word: "Held", mark: "Held", tone: "warn" };
    return end === "started" ? { word: "Not finished", mark: "Moving", tone: "warn" } : { word: "Failed", mark: "Failed", tone: "bad" };
  }
  if (l.kind === "accept" && end === "held") return { word: "Still held", mark: "Held", tone: "warn" };
  if (l.kind === "accept") return l.data.withdrawn ? { word: "Acceptance taken back", mark: null, tone: "warn" } : { word: "Accepted by a person", mark: "Live", tone: "ok" };
  const other = { yes: "Yes given", approval: "Approved", database: "Database", incident: "Incident", program: "Change" }[l.kind];
  return { word: other, mark: null, tone: l.kind === "incident" ? "bad" : undefined };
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
  const row = (tone: "ok" | "bad" | "idle", text: string): ReactNode => <div role="listitem" className="lk-line"><Icon id={tone === "ok" ? "check" : tone === "bad" ? "x" : "dash"} tone={tone === "idle" ? "f3" : tone} /><span>{text}</span></div>;
  return (
    <div role="list" aria-label="What was checked">
      {row(c.health.status === "healthy" ? "ok" : c.health.status === "unchecked" ? "idle" : "bad", `Does it answer: ${c.health.note}`)}
      {c.lines ? row(broken.length ? "bad" : lines.some((x) => x.state === "shown") ? "ok" : "idle", `Its own lines: ${ended(c.lines.note)}${broken.map((x) => ` ${ended(`line ${x.n}, ${x.line}: ${x.reason}`)}`).join("")}`) : null}
      {row(c.scripts.length === 0 ? "idle" : passed === c.scripts.length ? "ok" : "bad", `${c.scripts.length === 0 ? "No acceptance script ran against it." : `${passed} of ${c.scripts.length} acceptance script${s(c.scripts.length)} passed against it.`}${c.scripts.filter((x) => !x.ok).map((x) => ` ${x.script}: ${ended(x.note)}`).join("")}`)}
      {row(c.errors.state !== "watched" ? "idle" : over ? "bad" : "ok", `Errors after it: ${c.errors.note}`)}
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
      <div className="lk-line"><Chip word={w.word} tone={w.tone} />{l.data.rehearsal ? <span className="lk-f3 lk-sm">rehearsal: nothing left this computer</span> : null}<span className="lk-grow" /><span className="lk-f3 lk-sm" title={l.at}>{ago(l.at)}{l.commit ? `, build ${short(l.commit)}` : ""}</span></div>
      <p>{sayOf(l)}</p>
      {link ? <div className="lk-line"><Button small icon="ext" href={link} target="_blank" rel="noopener noreferrer">Open the incident</Button></div> : null}
      {l.data.checks ? <Checks c={l.data.checks} /> : null}
      {data.map((x) => <p key={x} className="lk-f2">Data: {ended(x)}</p>)}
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
          <p>{kind === "accept" ? "Accepting says this build may stay here. Your name and reason are signed into the record." : `This takes the last deploy of ${target} in ${environment} back, code and data.`}</p>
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
interface Cell { mark: Mark; commit: string | null; at: string | null; url: string | null; now: Standing | undefined }
interface App { id: string; repo: ShipRepo; name: string; cells: Record<ShipEnvironment, Cell> }
const appId = (repo: string, target: string): string => `${repo}|${target}`;
const placeLines = (r: ShipRepo, target: string, env: ShipEnvironment): ShipLine[] => r.history.filter((l) => l.target === target && l.environment === env);

/** What one place holds now. Failed, Moving and Taken back are read from the newest line of the place when the standing does not say them. */
function cellOf(r: ShipRepo, target: string, env: ShipEnvironment): Cell {
  const now = r.environments.find((e) => e.target === target && e.environment === env);
  const move = placeLines(r, target, env).filter((l) => l.kind === "deploy" || l.kind === "rollback").sort((a, b) => a.at.localeCompare(b.at)).pop();
  const back = !!move && move.kind === "rollback" && move.data.end === "rolled back";
  const base = { commit: now?.commit ?? move?.commit ?? null, at: now?.at ?? move?.at ?? null, url: now?.url ?? null, now };
  if (now) {
    if (now.state === "held") return { ...base, mark: "Held" };
    if (now.state === "unknown") return { ...base, mark: move?.data.end === "started" ? "Moving" : "Failed" };
    if (now.state === "empty") return { ...base, mark: "Never", commit: null };
    return { ...base, mark: back && move!.at >= now.at ? "Taken back" : "Live" };
  }
  if (!move) return { ...base, mark: "Never" };
  return { ...base, mark: back ? "Taken back" : move.data.end === "started" ? "Moving" : move.data.end === "accepted" ? "Live" : move.data.end === "held" ? "Held" : "Failed" };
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
const rank: Record<Mark, number> = { Failed: 0, Held: 1, Moving: 2, "Taken back": 3, Live: 4, Never: 5 };

/** The acts a cell's menu offers: only what can be done next here. Each opens the app's panel at the place, where the plan and the yes are. */
function cellMenu(a: App, env: ShipEnvironment, c: Cell, canDecide: boolean, open: (at: ShipEnvironment) => void): MenuItem[] {
  const acts = new Set((a.repo.door ?? []).find((d) => d.target === a.name)?.actions.filter((x) => !x.instead).map((x) => (x.id === "put_staging" ? `${x.id}@${String(x.body?.["environment"])}` : x.id)));
  const url = appHref(c.url), items: MenuItem[] = [];
  if (url) items.push({ label: "Open the app", icon: "ext", href: url });
  if (c.mark === "Held" && canDecide) items.push({ label: "Accept this build", icon: "check", onSelect: () => open(env) });
  if (c.mark !== "Live" && c.mark !== "Held" && c.mark !== "Moving") {
    if (env === "preview" && acts.has("put_staging@preview")) items.push({ label: "Start it on this computer", icon: "ship", onSelect: () => open(env) });
    if (env === "staging" && acts.has("put_staging@staging")) items.push({ label: "Put live in staging", icon: "ship", onSelect: () => open(env) });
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
      <MarkOf word={c.mark} />
      {c.commit ? <span className="lk-mono lk-f3">{short(c.commit)}</span> : null}
      {c.at && c.mark !== "Never" ? <span className="lk-f3 lk-wideonly"><Time at={c.at} ago={false} /></span> : null}
      <span className="lk-grow" />
      <MenuButton icon="more" bare={`${a.name}, ${cap(env)}: what you can do`} ariaLabel={`${a.name}, ${cap(env)}: what you can do`} items={items} align="end" small />
    </span>
  );
}

/* ---------- the panel ---------- */
function Place({ a, env, canDecide, onDecided, first }: { a: App; env: ShipEnvironment; canDecide: boolean; onDecided: () => void; first: boolean }) {
  const [all, setAll] = useState(false), phone = usePhone();
  const c = a.cells[env], lines = [...placeLines(a.repo, a.name, env)].reverse(), url = appHref(c.url);
  const SHOWN = 5;
  return (
    <section className="lk-sect" aria-label={`${cap(env)} of ${a.name}`} data-testid="place" data-first={first || undefined}>
      <div className="lk-line"><h2>{cap(env)}</h2><MarkOf word={c.mark} />{c.commit ? <span className="lk-mono lk-f3">{short(c.commit)}</span> : null}</div>
      {c.now ? <p className="lk-f2">{standingLine(c.now)}{c.now.commit && (c.now.state === "live" || c.now.state === "held") ? ` Build ${short(c.now.commit)}, ${c.now.verified ? "shipped with a VERIFIED receipt" : "not proven when it shipped"}, there since ${day(c.now.at)}.` : ""}{c.now.rehearsal ? " This was a rehearsal: nothing left this computer." : ""}</p> : <p className="lk-f2">{c.mark === "Never" ? "Nothing has been put here through this Hub." : "The record has lines for this place and no standing."}</p>}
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
interface Past { id: string; line: ShipLine; app: string; appId: string; env: string; word: string; tone: Tone | undefined; mark: Mark | null; repo: string }
function pastOf(repos: readonly ShipRepo[]): Past[] {
  return repos.flatMap((r) => r.history.filter((l) => l.target && l.environment && (l.kind === "deploy" || l.kind === "rollback" || l.kind === "accept")).map((l) => {
    const w = wordOf(l);
    return { id: l.id, line: l, app: l.target!, appId: appId(r.repo, l.target!), env: l.environment!, word: w.word, tone: w.tone, mark: w.mark, repo: r.repo };
  }));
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
  /** drawn under the deploys */ after?: ReactNode; tab?: "now" | "history"; open?: string | null; at?: string | null; onOpen?: (id: string | null, at?: ShipEnvironment | null) => void;
}
/** The page, pure in its props. */
export function DeploysView({ repos, err, onRetry, canDecide = false, onDecided = () => undefined, after = null, tab = "now", open = null, at = null, onOpen = () => undefined, noPlace = [] }: DeploysViewProps) {
  const [placed, setPlaced] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "when", dir: "desc" });
  const [q, setQ] = useState(""), [result, setResult] = useState<string[]>([]), [env, setEnv] = useState<string[]>([]);
  const apps = useMemo(() => (repos ? appsOf(repos) : []), [repos]);
  const changes = useMemo(() => (repos ?? []).flatMap((r) => changesOf(r.programs ?? []).map((c) => ({ repo: r.repo, c }))), [repos]);
  const past = useMemo(() => (repos ? pastOf(repos) : []), [repos]);
  const nothing = !!repos && repos.length === 0;
  const deployButton = <Button kind="main" icon="ship" href={href.state("delivered")}>Deploy a piece of work</Button>;
  const tabs = <Tabs label="Live" current={tab} tabs={[{ id: "now", label: "Now", href: href.hub("deploys") }, { id: "history", label: "History", href: "#deploys/history", count: past.length }]} />;
  const openCell = (id: string, where: ShipEnvironment): void => onOpen(id, where);
  const openApp = apps.find((a) => a.id === open) ?? null, openChange = changes.find((x) => `change:${x.c.program}` === open) ?? null;
  const close = (): void => onOpen(null);

  if (err && (err.status === 403 || err.status === 404)) return <><div className="lk-scroll"><Empty icon="lock" title="Deploys are read on the computer that runs this Hub" action={<Button href={href.state("all")}>See all work</Button>} center>The person this Hub belongs to sees what is live. Open the Hub there.</Empty></div></>;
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
  if (nothing || (apps.length === 0 && past.length === 0 && changes.length === 0)) return <div className="lk-scroll">{places}<Empty icon="ship" title="Nothing has been deployed through this Hub yet." action={deployButton} center>An app gets a place first, then you put a build in it.</Empty>{after}</div>;

  const held = apps.flatMap((a) => ENVS.filter((e) => a.cells[e].mark === "Held").map((e) => ({ id: `${a.id}|${e}`, a, env: e }))), waiting = changes.filter(({ c }) => standingOf(c.latest) === "waiting");
  const heldGroups: Group<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = held.length + waiting.length ? [{ id: "held", label: "Held", count: held.length + waiting.length, rows: [...held.map((h) => ({ id: h.id, a: h.a, env: h.env })), ...waiting.map(({ c }) => ({ id: `change:${c.program}`, change: c }))] }] : [];
  const heldCols: Column<{ id: string; a?: App; env?: ShipEnvironment; change?: Change }>[] = [
    { key: "what", label: "Held", cell: (h) => <span className="lk-line"><Icon id="needs" tone="warn" /><span className="lk-cut"><b className="lk-name">{h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest)}</b> <span className="lk-f2">{h.a ? "held, waiting for a yes" : "waits for a yes at one of its steps"}</span></span></span> },
    { key: "age", label: "Held since", w: 124, num: true, cell: (h) => <Time at={h.a ? h.a.cells[h.env!].at : h.change!.latest.at} /> },
    { key: "go", label: "", w: 96, num: true, cell: (h) => <Button small onClick={() => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))}>Open</Button> },
  ];

  const matrixCols: Column<App>[] = [
    { key: "app", label: "App", cell: (a) => <span className="lk-line"><b className="lk-name lk-fg">{a.name}</b><span className="lk-f3 lk-cut">{nameOf(a.repo)}</span></span> },
    ...ENVS.map<Column<App>>((e) => ({ key: e, label: cap(e), w: 280, cell: (a) => <CellView a={a} env={e} canDecide={canDecide} open={openCell} /> })),
  ];
  const phoneFacts = (a: App): string => ENVS.map((e) => `${cap(e)} ${a.cells[e].mark.toLowerCase()}`).join(", ");
  const worst = (a: App): Mark => ENVS.map((e) => a.cells[e].mark).sort((x, y) => rank[x] - rank[y])[0]!;
  const sumry = (a: App): { icon: IconId; tone: Tone; spin: boolean; title: string; facts: string } => ({ icon: MARK[worst(a)][0], tone: MARK[worst(a)][1], spin: !!MARK[worst(a)][2], title: a.name, facts: phoneFacts(a) });

  const changeCols: Column<{ repo: string; c: Change }>[] = [
    { key: "name", label: "Change across repositories", cell: ({ c }) => <span className="lk-line"><b className="lk-name lk-cut">{changeName(c.latest)}</b><span className="lk-f3">{c.latest.data.order.length} step{s(c.latest.data.order.length)}</span></span> },
    { key: "where", label: "Where", w: 220, cell: ({ c }) => `${cap(c.latest.environment)} of ${c.latest.target}` },
    { key: "state", label: "State", w: 180, cell: ({ c }) => <StandChip p={c.latest} /> },
    { key: "when", label: "When", w: 110, num: true, cell: ({ c }) => <Time at={c.latest.at} /> },
  ];

  const results = [...new Set(past.map((p) => p.word))].sort(), envs = [...new Set(past.map((p) => p.env))];
  const rows = past.filter((p) => (!q || `${p.app} ${p.repo}`.toLowerCase().includes(q.toLowerCase())) && (!result.length || result.includes(p.word)) && (!env.length || env.includes(p.env)));
  const cmp = (a: Past, b: Past): number => (sort.key === "app" ? a.app.localeCompare(b.app) : sort.key === "result" ? a.word.localeCompare(b.word) : a.line.at.localeCompare(b.line.at)) * (sort.dir === "asc" ? 1 : -1);
  const sorted = [...rows].sort(cmp);
  const onSort = (key: string): void => setSort((x) => ({ key: key as SortKey, dir: x.key === key && x.dir === "desc" ? "asc" : "desc" }));
  const histCols: Column<Past>[] = [
    { key: "result", label: "Result", w: 170, sortable: true, cell: (p) => (p.mark ? <MarkOf word={p.mark} /> : <Chip word={p.word} tone={p.tone} />) },
    { key: "app", label: "App", sortable: true, cell: (p) => <b className="lk-name lk-fg">{p.app}</b> },
    { key: "env", label: "Environment", w: 150, cell: (p) => cap(p.env) },
    { key: "version", label: "Version", w: 130, from: 1280, cell: (p) => <span className="lk-mono">{short(p.line.commit)}</span> },
    { key: "who", label: "Who", w: 150, cell: (p) => p.line.by ?? <span className="lk-f3">not recorded</span> },
    { key: "when", label: "When", w: 120, num: true, sortable: true, cell: (p) => <Time at={p.line.at} /> },
  ];
  const histSummary = (p: Past): { icon: IconId; tone: Tone; spin: boolean; title: string; facts: string } => ({ icon: p.mark ? MARK[p.mark][0] : "dash", tone: p.mark ? MARK[p.mark][1] : "f3", spin: !!(p.mark && MARK[p.mark][2]), title: `${p.app} to ${p.env}`, facts: `${p.word}${p.line.by ? `, ${p.line.by.split(" ")[0]}` : ""}, ${ago(p.line.at)}` });

  const panel = openApp ? <AppPanel key={openApp.id} a={openApp} at={(ENVS as readonly string[]).includes(at ?? "") ? (at as ShipEnvironment) : null} canDecide={canDecide} onDecided={onDecided} onClose={close} />
    : openChange ? <SidePanel held title={changeName(openChange.c.latest)} onClose={close} label="A change across repositories"><ChangeView repo={openChange.repo} c={openChange.c} canDecide={canDecide} onDone={onDecided} /></SidePanel> : null;

  if (tab === "history") {
    return (
      <>
        {tabs}
        <FilterBar search={{ value: q, onChange: setQ, placeholder: "Search by app" }} filters={[
          { key: "result", label: "Result", value: result, onChange: setResult, options: results.map((v) => ({ value: v, label: v })) },
          { key: "env", label: "Environment", value: env, onChange: setEnv, options: envs.map((v) => ({ value: v, label: cap(v) })) },
        ]} />
        <div className="lk-scroll" tabIndex={0}>
          <DataTable<Past> label="Deploy history" columns={histCols} rows={sorted} rowId={(p) => p.id} sort={sort} onSort={onSort} openId={openApp ? undefined : null}
            onPeek={(p) => onOpen(p.appId, (ENVS as readonly string[]).includes(p.env) ? (p.env as ShipEnvironment) : null)} summary={histSummary}
            empty={<Empty icon="search" title="Nothing in the record matches" action={<Button onClick={() => { setQ(""); setResult([]); setEnv([]); }}>Clear filters</Button>} center>Try fewer filters.</Empty>} />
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
        {heldGroups.length ? <DataTable label="Held for a yes" columns={heldCols} rows={[]} groups={heldGroups} rowId={(h) => h.id} summary={(h) => ({ icon: "needs", tone: "warn", title: h.a ? `${h.a.name} to ${h.env}` : changeName(h.change!.latest), facts: "held, waiting for a yes" })} onPeek={(h) => (h.a ? openCell(h.a.id, h.env!) : onOpen(h.id))} /> : null}
        <DataTable<App> label="What is live where" columns={matrixCols} rows={apps} rowId={(a) => a.id} openId={openApp?.id ?? null} panel={!!panel} onPeek={(a) => onOpen(a.id)} summary={sumry}
          empty={<Empty icon="ship" title="No app has a place yet." center />} />
        {changes.length ? <DataTable<{ repo: string; c: Change }> label="Changes across repositories" columns={changeCols} rows={changes} rowId={({ c }) => `change:${c.program}`} openId={openChange ? `change:${openChange.c.program}` : null} panel={!!panel} onPeek={({ c }) => onOpen(`change:${c.program}`)} summary={({ c }) => ({ icon: "move", tone: "f2", title: changeName(c.latest), facts: `${cap(c.latest.environment)} of ${c.latest.target}, ${ago(c.latest.at)}` })} /> : null}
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
  useFrame({ title: "Live", repo: filter ?? null });
  useEffect(() => {
    let live = true;
    setErr(null);
    getShipHistory().then((x) => { if (live) { setRepos(x.repos); setCanDecide(x.can_decide === true); setNoPlace(x.no_place ?? []); } }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  // the held count is part of Needs you: the rest of the page reads it again
  const decided = useCallback((): void => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }, []);
  const onOpen = useCallback((id: string | null, at?: ShipEnvironment | null): void => setQuery({ open: id, at: id ? at ?? null : null }), []);
  return <DeploysView repos={repos && filter ? repos.filter((r) => isNamed(r, filter)) : repos} err={err} onRetry={retry} noPlace={filter ? noPlace.filter((n) => isNamed(n, filter)) : noPlace} canDecide={canDecide} onDecided={decided} after={<Moved repo={filter ? repoName(filter) : undefined} />}
    tab={route.tab === "history" ? "history" : "now"} open={route.query?.["open"] ?? null} at={route.query?.["at"] ?? null} onOpen={onOpen} />;
}
