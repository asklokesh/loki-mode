// Settings, Runners: the runner registry from GET /v1/runners (server routes/runners.ts): every machine that reports here, its kind, version, what it is running, when it
// was last heard and whether it is live, quiet or gone. One toolbar (state, group by, search), one table; a row opens a panel with what the table has no room for and,
// for a gone runner, Forget (DELETE /v1/runners/:id, the owner's only). "Add a runner" opens the panel with the two settings to copy. "Stop everything" is in the More
// menu as a Harm act and opens StopEverything, the one dialog the frame opens too: a reason and a typed word (POST /v1/stop, and Lift on POST /v1/stop/:id/lift, routes/stop.ts). Runs that carry no runner identity show as one row per
// source. RELEASE C: where it runs, its pool and repositories, filters and group-by from the hash query (#settings/runners?state=live&group=pool; the part is drawn inside Connections), gone runners hidden
// unless asked for (with their count), and the serving machine's projects counted from folders that still exist (GET /v1/fleet/summary).
import { queueWorkers } from "../lib/hubHealth";
import { useEffect, useState } from "react";
import { forgetRunner, getQueueStats, getRunnerKeys, getRunners, getWorkIndex, liftStopById, notServed, postStop, type Runner, type RunnerKeyRow, type RunnersResponse, type StopView } from "../api";
import { useGoals, useStops } from "../lib/data";
import { goalsOn } from "./WorkList";
import { day } from "../lib/model";
import { hubGet } from "../lib/pages";
import { setQuery, useRoute } from "../lib/router";
import { useDo } from "./Admin";
import { Button, ConfirmDialog, Dialog, MenuButton, PageHead, Select, SidePanel, TextField, CopyButton, Tip } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { DataTable, FilterBar, type Column, type Group, type Summary } from "./Table";
import { Empty, ErrorNote, FactList, Loading, Money, Note, NotAllowed, Time } from "./Status";
import { StopEffects } from "./StopEffects";

export interface FleetSummary { /** the projects */ total_runs: number; /** the runs of all of them */ every_run?: number; running_runs: number; stopped_runs: number; total_cost_usd: number | null; total_cost_partial: boolean; skipped_folders?: number }
const getFleetSummary = (): Promise<FleetSummary> => hubGet<FleetSummary>("/v1/fleet/summary");

export interface RunnersData { rows: Runner[] | null; thresholds: RunnersResponse["thresholds"] | null; err: string | null; missing: boolean; fleet: FleetSummary | null; hiddenGone?: number; runningNow?: number | null; counts?: RunnersResponse["counts"]; newest?: string | null; queue?: QueueDepth | null; keys?: RunnerKeyRow[] }
/** live: runners heard now, over every runner this viewer sees, filters aside; null when not known. */
export interface QueueDepth { queued: number; leased: number; halted: boolean; live: number | null; /** live queue workers that wait for a sign-in; they are not counted in live */ signIn?: number }

const KIND_WORD: Record<string, string> = { cli: "A person's CLI", queue: "Queue worker", ci: "CI", unknown: "No runner identity reported" };
const WHERE_WORD: Record<string, string> = { machine: "Machine", container: "Container", pod: "Pod", ci: "CI job" };
export type RunnerGroup = "none" | "pool" | "repo" | "where";
/** The runner filters a person can pick, with choices from the rows on screen (a picked value stays listed). Pure. */
export function runnerSpecs(rows: readonly Runner[]): { key: string; label: string; options: { value: string; label: string }[] }[] {
  const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return [
    { key: "state", label: "State", options: ["live", "quiet", "gone"].map((v) => ({ value: v, label: `${v[0]!.toUpperCase()}${v.slice(1)}` })) },
    { key: "repo", label: "Repository", options: uniq(rows.flatMap((r) => r.repos ?? [])).map((v) => ({ value: v, label: v })) },
    { key: "where", label: "Where", options: uniq(rows.map((r) => r.where)).map((v) => ({ value: v, label: WHERE_WORD[v] ?? v })) },
    { key: "pool", label: "Pool", options: uniq(rows.map((r) => r.pool)).map((v) => ({ value: v, label: v })) },
    { key: "version", label: "Version", options: uniq(rows.map((r) => r.version)).map((v) => ({ value: v, label: v })) },
  ];
}
/** Rows grouped for display: one group per pool, repository (a runner with two repositories is in both) or place; "none" is one unnamed group. Pure. */
export function groupRunners(rows: readonly Runner[], by: RunnerGroup): { key: string; rows: Runner[]; live: number; quiet: number; gone: number }[] {
  const keysOf = (r: Runner): string[] => by === "pool" ? [r.pool || "No pool"] : by === "where" ? [WHERE_WORD[r.where ?? ""] ?? "Not reported"] : by === "repo" ? (r.repos?.length ? r.repos : ["No repository"]) : [""];
  const m = new Map<string, Runner[]>(); for (const r of rows) for (const k of keysOf(r)) m.set(k, [...(m.get(k) ?? []), r]);
  return [...m].sort(([a], [b]) => a.localeCompare(b)).map(([key, rs]) => ({ key, rows: rs, live: rs.filter((r) => r.state === "live").length, quiet: rs.filter((r) => r.state === "quiet").length, gone: rs.filter((r) => r.state === "gone").length }));
}
const STATE: Record<Runner["state"], [string, Weight]> = { live: ["Live", undefined], quiet: ["Quiet", "quiet"], gone: ["Gone", "quiet"] };
const waiting = (r: Runner): boolean => r.state !== "gone" && r.waits === "sign_in";
const stateOf = (r: Runner): [string, Weight] => (waiting(r) ? ["Waits for a sign-in", "look"] : STATE[r.state]);
const mins = (s: number): string => (s % 3600 === 0 ? `${s / 3600} hour${s === 3600 ? "" : "s"}` : `${Math.round(s / 60)} minutes`);
/** Only a reported runner that is gone can be forgotten, and only by the owner: the button is not drawn otherwise. */
export const canForget = (r: Runner, owner: boolean): boolean => owner && r.identity === "reported" && r.state === "gone";
/** "3 live, 1 waits for a sign-in, 1 quiet, 9 gone" of the rows the server sent, with the gone ones it kept back. A waiting runner is not counted as live or quiet. */
export const factsOf = (rows: readonly Runner[], hiddenGone = 0): string => {
  const n = (s: Runner["state"]): number => rows.filter((r) => r.state === s && !waiting(r)).length, w = rows.filter(waiting).length;
  return `${n("live")} live, ${w ? `${w} wait${w === 1 ? "s" : ""} for a sign-in, ` : ""}${n("quiet")} quiet, ${n("gone") + hiddenGone} gone`;
};
const stateWord = (r: Runner): React.ReactNode => <StateWord word={stateOf(r)[0]} weight={stateOf(r)[1]} />;
const nameNote = (r: Runner): string => (r.identity === "local" ? "This Hub's machine" : r.identity === "recorded" ? "From its runs" : "");
const seen = (r: Runner): React.ReactNode => (r.identity !== "reported" ? <>Last run <Time at={r.last_heard_at} /></> : <Time at={r.last_heard_at} />);

const settingsText = (origin: string | null): string => `export LOKI_CONTROL_URL='${origin ?? "https://your-hub.example.com"}'\nexport LOKI_CONTROL_TOKEN='REPLACE_WITH_YOUR_RUNNER_TOKEN'`;

function AddPanel({ origin, onClose }: { origin: string | null; onClose: () => void }) {
  return (
    <SidePanel held title="Add a runner" onClose={onClose} label="Add a runner">
      <p>On the runner host, configure this Hub’s address and a runner token issued for the intended organisation and repositories. Replace the placeholder through your secret manager. Then start the runner using its assigned service or job configuration.</p>
      <pre className="lk-code" tabIndex={0}>{settingsText(origin)}</pre>
      <div className="lk-acts"><CopyButton text={settingsText(origin)} label="Copy the settings" /></div>
      <section className="lk-sect"><h2>Names</h2>
        <p className="lk-f2">On this machine a runner is named user@host. A remote Hub never gets a user or host name by default: it shows a neutral name made from the runner's id, with where it runs, its pool and version. Set LOKI_RUNNER_NAME (or LOKI_RUNNER_POOL) on the runner to give it a name you choose.</p></section>
      <section className="lk-sect"><h2>If the Hub is down</h2>
        <p className="lk-f2">A run never waits for the Hub. It keeps working and keeps its record and signed receipt on disk. To send what did not arrive, run this in the repository once the Hub is back:</p>
        <pre className="lk-code" tabIndex={0}>loki control backfill</pre></section>
    </SidePanel>
  );
}

function RunnerPanel({ r, owner, busy, onForget, onClose, th, newest }: { r: Runner; owner: boolean; busy: boolean; onForget: () => void; onClose: () => void; th: RunnersData["thresholds"]; newest?: string | null }) {
  const [forget, setForget] = useState(false);
  const activity = r.state !== "live" ? "Current activity is unknown" : r.capacity !== null && r.holding !== null
    ? `${r.running} run${r.running === 1 ? "" : "s"}, ${r.holding} of ${r.capacity} slot${r.capacity === 1 ? "" : "s"} held`
    : r.kind === "queue" ? "Queue capacity has not been reported" : r.running > 0 ? `${r.running} run${r.running === 1 ? "" : "s"}` : "Idle";
  return (
    <SidePanel held title={r.name} onClose={onClose} label={`${r.name}, details`}>
      <p className="lk-line">{stateWord(r)}<span className="lk-f3">{seen(r)}</span></p>
      {waiting(r) ? <p>This runner lost its sign-in to the model provider and takes no work. Sign in on that machine; it takes work again by itself.</p> : null}
      {r.state !== "live" ? <p>Check that the runner is still running and can reach this Hub. A fresh report will update its status.</p> : null}
      <FactList rail items={[["Kind", KIND_WORD[r.kind] ?? r.kind], ["Where", r.where ? WHERE_WORD[r.where] ?? r.where : "Not reported"], ["Pool", r.pool ?? ""], ["Version", r.version ? `${r.version}${r.version_behind ? `, behind the newest version of the Hub or any runner${newest ? `, ${newest}` : ""}. Update that machine${r.kind === "queue" ? " and restart its worker" : ""}` : ""}` : "Not reported"], ["Repositories", (r.repos ?? []).join(", ")],
        ["Running now", activity], ["Runs", r.runs_total === undefined ? "" : String(r.runs_total)], ["Note", nameNote(r)], ["Id", <code key="i">{r.id}</code>]]} />
      {th ? <p className="lk-f2 lk-sm">A runner reports itself when a run starts and every minute while it works. Live: heard in the last {mins(th.live_s)}. Quiet: heard within {mins(th.gone_s)}. Gone: older. Loki forgets a gone pod, container or CI runner by itself, unless its key was trusted or revoked; a gone machine stays until the owner forgets it. A later report brings a runner back.</p> : null}
      {canForget(r, owner) ? <div className="lk-acts"><Button kind="harm" busy={busy} onClick={() => setForget(true)}>Forget this runner</Button></div> : r.state === "gone" ? <NotAllowed>Only the owner of this Hub can forget a runner, and only one that reported itself.</NotAllowed> : null}
      {forget && canForget(r, owner) ? <ConfirmDialog title={`Forget ${r.name}?`} say={`Removes this runner’s registration (${r.id}) from the Hub. A later report can add it again.`} verb="Forget runner" busy={busy} onClose={() => setForget(false)} onConfirm={() => { setForget(false); onForget(); }} /> : null}
    </SidePanel>
  );
}

const where = (s: StopView): string => (s.kind === "all" ? "everything" : `${s.kind} ${s.target}`);
const stopMessage = (s: StopView): string => s.reached.not_reached.length
  ? "Stop in effect. Some actions still need confirmation."
  : "Stop in effect. The Hub confirmed the requested actions.";

/** A retry belongs to one existing stop. A lost reply does not establish whether the stop took effect. */
async function requestStop(kind: StopView["kind"], target: string | undefined, reason: string, retryId?: string): Promise<StopView> {
  const { stop } = await postStop(kind, reason, kind === "all" ? undefined : target, retryId);
  if (!stop?.id || stop.lifted_at !== null || stop.kind !== kind || (kind !== "all" && target !== stop.target) ||
      (retryId && stop.id !== retryId) || !Array.isArray(stop.reached?.not_reached) || !Array.isArray(stop.reached.still_alive))
    throw new Error("The Hub did not confirm this stop. Check its status before trying again.");
  return stop;
}

/** Show the outcome of the last operator request, even after a reload or an unsuccessful retry. */
function StopNotes({ stops, busy, onLift, onRetry, canAct }: { stops: StopView[]; busy: boolean; onLift: (id: string) => void; onRetry?: (s: StopView) => void; canAct: (s: StopView) => boolean }) {
  return <>{stops.filter((s) => !s.lifted_at).map((s) => (
    <Note key={s.id} tone="bad" icon="stop">
      <span>{s.reached.not_reached.length ? "Stop requested by" : "Stopped by"} {s.by} <Time at={s.at} />{s.reason ? `: ${s.reason.trim().replace(/[.\s]+$/, "")}` : ""} ({where(s)}). Reached {s.reached.gates} gates, {s.reached.boxes} boxes and {s.reached.items} queue items.</span>
      {s.reached.not_reached.length ? <>
        <br /><strong>Unconfirmed on the last stop request</strong>
        {s.reached.not_reached.map((reason, i) => <span key={i}><br />{reason}</span>)}
        {s.kind === "all" || s.kind === "org" ? <span><br />The Hub may retry cancellations in the background. Check any pending merges on the code host.</span> : null}
      </> : null}
      {s.reached.still_alive.length ? <span><br />Still active: {s.reached.still_alive.join(". ")}.</span> : null}
      {canAct(s) ? <>
        {onRetry && s.id && s.reached.not_reached.length ? <>{" "}<Button small disabled={busy} onClick={() => onRetry(s)}>Retry stop</Button></> : null}
        {" "}<Button small aria-label={`Lift: ${where(s)}`} disabled={busy} onClick={() => onLift(s.id)}>Lift</Button>
      </> : null}
    </Note>))}</>;
}

const hubChanged = (): void => { window.dispatchEvent(new Event("loki-hub-changed")); };

export interface StopScope { kind: "run" | "goal" | "org"; target: string; name: string; repo?: string }
/** Stop everything, or one run, goal or organisation (scope): a reason and a typed word, then the stop is in force until a person lifts it.
 *  With one in force it shows the stops and Lift, and no form. */
export function StopEverything({ onClose, onDone, scope }: { onClose: () => void; onDone?: () => void; scope?: StopScope }) {
  const [reason, setReason] = useState(""), [typed, setTyped] = useState(""), [refused, setRefused] = useState<string | null>(null);
  const [partial, setPartial] = useState<StopView | null>(null);
  const all = useStops(0);
  useEffect(() => {
    if (partial && all.stops.some((s) => s.id === partial.id && s.lifted_at)) setPartial(null);
  }, [all.stops, partial]);
  const stops = partial ? [partial] : all.stops.filter((s) => !s.lifted_at && (scope ? s.kind === scope.kind && s.target === scope.target : s.kind === "all"));
  const { busy, run } = useDo();
  const noun = scope?.kind === "org" ? "organisation" : (scope?.kind ?? "");
  const named = scope?.kind === "goal" ? "This goal" : scope ? `${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${scope.name}` : "Everything";
  const word = scope ? "stop" : "stop everything";
  const locked = reason.trim() === "" || typed !== word;
  const stop = async (retry?: StopView): Promise<void> => {
    let why = "", incomplete = false;
    setRefused(null);
    const ok = await run(async () => {
      try {
        const result = await requestStop(scope?.kind ?? "all", scope?.target, retry ? retry.reason ?? "" : reason.trim(), retry?.id);
        incomplete = result.reached.not_reached.length > 0;
        if (incomplete) {
          setPartial(result);
          setReason("");
          setTyped("");
        }
        return stopMessage(result);
      } catch (e) { why = (e as Error).message; throw e; }
    });
    hubChanged(); // after a failure too: a late answer may hide a stop that is in force, and then this dialog shows it
    if (!ok) { setRefused(why); return; }
    onDone?.();
    if (!incomplete) onClose();
  };
  const lift = (id: string): void => void run(async () => {
    await liftStopById(id);
    hubChanged();
    onDone?.();
    onClose();
    return "The stop is lifted.";
  });
  if (stops.length) return (
    <Dialog title={stops.some((s) => s.reached.not_reached.length) ? "Stop needs confirmation" : `${named} is stopped`} slim onClose={onClose} foot={<Button onClick={onClose}>Close</Button>}>
      <StopNotes stops={stops} busy={busy} onLift={lift} onRetry={stop} canAct={() => !!scope || all.mayStop} />
      {refused !== null ? <Note tone="bad">{refused}</Note> : null}
    </Dialog>
  );
  return (
    <Dialog title={scope?.kind === "goal" ? "Stop this goal on every runner?" : scope ? `Stop ${noun} ${scope.name}?` : "Stop everything?"} slim onClose={onClose} foot={<><Button onClick={onClose}>Cancel</Button><Button kind="harm" busy={busy} disabled={locked} reason={`Write why, and type ${word}`} onClick={() => void stop()}>{scope ? `Stop ${noun} now` : "Stop everything now"}</Button></>}>
      <p>The Hub asks runners to stop active work and blocks jobs in this scope from starting until a person lifts the stop. Commits, pull requests and records are kept.
        {scope?.kind === "goal" ? " Use Stop on the goal page for work started without a runner." : !scope || scope.kind === "org" ? " The Hub also requests cancellation of pending automatic merges. Check any unconfirmed requests on the code host." : ""}</p>
      {scope?.kind === "goal" ? <><p className="lk-f2">Below is what the goal's own record shows. The block on runners applies either way.</p><StopEffects programId={scope.target} repo={scope.repo} /></> : null}
      <TextField autoFocus label={scope ? "Why are you stopping it?" : "Why are you stopping everything?"} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
      <TextField kind="code" label={`Type ${word} to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
      {refused !== null ? <Note tone="bad">{refused}</Note> : null}
    </Dialog>
  );
}

/** The receipt keys runners reported, read only; trusting and revoking are not done here. Drawn for the owner, who alone may read them. */
function RunnerKeys({ keys }: { keys: readonly RunnerKeyRow[] }) {
  const cols: Column<RunnerKeyRow>[] = [
    { key: "name", label: "Runner", cell: (k) => <b className="lk-name lk-cut">{k.name}</b> },
    { key: "kid", label: "Key id", cell: (k) => <code className="lk-long">{k.kid}</code> },
    { key: "state", label: "State", w: 110, cell: (k) => k.state },
    { key: "at", label: "Since", w: 120, cell: (k) => (k.state_at ? <Time at={k.state_at} /> : "Not recorded") },
  ];
  return (
    <section className="lk-sect" aria-label="Runner signing keys">
      <h2>Runner signing keys</h2>
      <DataTable label="Runner signing keys" columns={cols} rows={[...keys]} rowId={(k) => k.id} flush wrap summary={(k) => ({ title: k.name, facts: `Key ${k.kid} · ${k.state}${k.state_at ? ` since ${day(k.state_at)}` : ""}` })} />
    </section>
  );
}

export interface RunnersViewProps { d: RunnersData; origin: string | null; owner?: boolean; busy?: boolean; onForget?: (id: string) => void; query?: Readonly<Record<string, string>>; onQuery?: (q: Record<string, string | null>) => void; stops?: StopView[]; stopBusy?: boolean; onLift?: (id: string) => void; onRetry?: (stop: StopView) => void; onStopped?: () => void; onReload?: () => void; /** drawn as a part of another page, under that page's own title */ under?: boolean; /** the signed-in person's organisation, when there is one */ org?: { id: string; name: string } }
/** The page, pure in its props. origin is this page's own address, the value LOKI_CONTROL_URL takes; null when it cannot be read. */
export function RunnersView({ d, origin, owner = true, busy = false, onForget = () => {}, query = {}, onQuery = () => {}, stops = [], stopBusy = false, onLift = () => {}, onRetry, onStopped, onReload, under = false, org }: RunnersViewProps) {
  const specs = runnerSpecs(d.rows ?? []), group = (["pool", "repo", "where"].includes(query.group ?? "") ? query.group : "none") as RunnerGroup, open = query.open ?? null;
  const [stopping, setStopping] = useState<{ kind: "all" } | { kind: "org"; target: string; name: string } | null>(null);
  const stopAllowed = stopping?.kind === "all" ? owner : stopping?.kind === "org" && stopping.target === org?.id;
  const rows = d.rows ?? [], th = d.thresholds, one = rows.find((r) => r.id === open) ?? null;
  const c = d.counts, total = !c ? 0 : query.state ? c[query.state as Runner["state"]] ?? 0 : c.live + c.quiet + (query.include_gone === "1" ? c.gone : 0);
  const filtered = Object.keys(query).some((k) => ["state", "repo", "where", "pool", "version", "q"].includes(k) && query[k]);
  const cols: Column<Runner>[] = [
    { key: "name", label: "Runner", cell: (r) => <span className="lk-line"><Tip text={r.id}><b className="lk-name lk-cut">{r.name}</b></Tip>{nameNote(r) ? <span className="lk-f3 lk-cut">{nameNote(r)}</span> : null}</span> },
    { key: "state", label: "State", w: 160, cell: (r) => stateWord(r) },
    { key: "where", label: "Where", from: 1280, w: 110, cell: (r) => (r.where ? WHERE_WORD[r.where] ?? r.where : <span className="lk-f3">Not reported</span>) },
    { key: "pool", label: "Pool", from: 1280, w: 120, cell: (r) => r.pool ?? "" },
    { key: "version", label: "Version", from: 1400, w: 110, cell: (r) => (r.version ? <span>{r.version}{r.version_behind ? <span className="lk-f3"> behind{d.newest ? ` ${d.newest}` : ""}</span> : null}</span> : <span className="lk-f3">Not reported</span>) },
    { key: "now", label: "Running now", w: 120, num: true, cell: (r) => r.running },
    { key: "runs", label: "Runs", from: 1400, w: 90, num: true, cell: (r) => r.runs_total ?? "" },
    { key: "seen", label: "Last seen", w: 130, num: true, cell: (r) => seen(r) },
  ];
  const groups: Group<Runner>[] | undefined = group === "none" ? undefined : groupRunners(rows, group).map((g) => ({ id: g.key, label: g.key, count: g.rows.length, note: `${g.live} live, ${g.quiet} quiet${g.gone ? `, ${g.gone} gone` : ""}`, rows: g.rows }));
  const summary = (r: Runner): Summary => ({ title: r.name, facts: `${r.where ? WHERE_WORD[r.where] ?? r.where : "Not reported"} · ${r.version ?? "no version"}`, right: stateWord(r) });
  const noneText = filtered ? "No runner matches these filters." : (d.hiddenGone ?? 0) > 0 ? `No runner is live. ${d.hiddenGone} ${d.hiddenGone === 1 ? "is" : "are"} gone.` : "No runner has reported here yet.";
  const body = d.missing ? <Empty icon="server" title="This Hub does not list runners yet">Update Loki and restart the Hub, then come back.</Empty>
    : d.err ? <ErrorNote what="Runners could not be read." who="Check that this Hub is reachable and that you still have access." action={onReload ? <Button onClick={onReload}>Retry runner list</Button> : undefined} />
    : d.rows === null ? <Loading what="Reading the runners" rows={4} />
    : <DataTable label="Runners" columns={cols} rows={rows} rowId={(r) => r.id} groups={groups} openId={open && open !== "add" ? open : null} onPeek={(r) => onQuery({ ...query, open: r.id })} flush summary={summary}
        empty={<Empty icon="server" title={noneText} action={(d.hiddenGone ?? 0) > 0 && query.include_gone !== "1" ? <Button onClick={() => onQuery({ ...query, include_gone: "1" })}>Show gone</Button> : !filtered ? <Button kind="main" icon="plus" onClick={() => onQuery({ ...query, open: "add" })}>Add a runner</Button> : <Button onClick={() => onQuery({ state: null, repo: null, where: null, pool: null, version: null, q: null, open: null })}>Clear filters</Button>}>{!filtered && !(d.hiddenGone ?? 0) ? "Add one with the two settings in the panel." : ""}</Empty>} />;
  const set = (key: string) => (v: string[]): void => onQuery({ ...query, [key]: v[0] ?? null, open: null });
  const facts = d.rows ? <span className={under ? "lk-f2 lk-sm" : undefined}>{factsOf(rows, d.hiddenGone ?? 0)}</span> : null;
  const acts = <><Button kind={under ? "quiet" : "main"} icon="plus" onClick={() => onQuery({ ...query, open: "add" })}>Add a runner</Button>
    {owner || org ? <MenuButton ariaLabel="More runner actions" items={[
      ...(owner ? [{ label: "Stop everything", icon: "stop" as const, harm: true, onSelect: () => setStopping({ kind: "all" }) }] : []),
      ...(org ? [{ label: `Stop organisation ${org.name}`, icon: "stop" as const, harm: true, onSelect: () => setStopping({ kind: "org", target: org.id, name: org.name }) }] : []),
    ]} /> : null}</>;
  return (
    <>
      {under ? <div className="lk-list-head"><h2>Runners</h2>{facts}<span className="lk-grow" />{acts}</div> : <PageHead title="Runners" facts={facts} actions={acts} />}
      <StopNotes stops={stops} busy={stopBusy} onLift={onLift} onRetry={onRetry}
        canAct={(s) => owner || (!!org && (s.kind === "org" ? s.target === org.id : s.kind !== "all" && s.org_id === org.id))} />
      {d.queue ? (
        <p role="status">
          Work queue: {d.queue.queued} queued, {d.queue.leased} leased{d.queue.halted ? ", halted: nothing more is handed out" : ""}.
          {d.queue.halted ? stops.some((s) => !s.lifted_at && s.kind === "all") ? " Lift the stop above to hand work out again." : <> The owner lifts it by sending <code>{'{"halt": false}'}</code> to <code>POST /v1/queue/settings</code>.</> : null}
          {d.queue.queued > 0 && d.queue.live === 0 ? <> Work is waiting with no live runner. {d.queue.signIn ? "A worker waits for a sign-in: sign in on that machine and it takes work again by itself." : <>Start one with: <code>loki queue work</code></>}</> : null}
        </p>
      ) : null}
      {d.rows ? (
        <FilterBar search={{ value: query.q ?? "", onChange: (v) => onQuery({ ...query, q: v || null, open: null }), placeholder: "Search in list" }}
          filters={specs.map((s) => ({ ...s, value: query[s.key] ? [query[s.key]!] : [], onChange: set(s.key) }))}
          right={<><Select label="Group by" value={group} options={[{ value: "none", label: "Group by: nothing" }, { value: "pool", label: "Group by: pool" }, { value: "repo", label: "Group by: repository" }, { value: "where", label: "Group by: where" }]} onChange={(v) => onQuery({ ...query, group: v === "none" ? null : v, open: null })} />
            {(d.hiddenGone ?? 0) > 0 || query.include_gone === "1" ? <Button kind={query.include_gone === "1" ? "quiet" : "plain"} active={query.include_gone === "1"} onClick={() => onQuery({ ...query, include_gone: query.include_gone === "1" ? null : "1" })}>{query.include_gone === "1" ? "Hide gone" : `Show gone (${d.hiddenGone})`}</Button> : null}</>} />
      ) : null}
      {body}
      {d.rows && total > d.rows.length ? <p className="lk-f2" role="status">Showing {d.rows.length} of {total} runners. Narrow the list with a filter.</p> : null}
      {owner && d.keys?.length ? <RunnerKeys keys={d.keys} /> : null}
      {d.fleet ? (
        <section className="lk-sect" aria-label="Projects on this machine">
          <h2>Projects on the machine that serves this page</h2>
          <FactList items={[["Projects", `${d.fleet.total_runs}${d.fleet.every_run ? `, ${d.fleet.every_run} run${d.fleet.every_run === 1 ? "" : "s"} in all` : ""}`], ["Running now", d.runningNow === null ? "Not known" : String(d.runningNow ?? d.fleet.running_runs)], ["Measured spend, all time, this machine only", d.fleet.total_cost_usd !== null ? <><Money usd={d.fleet.total_cost_usd} />{d.fleet.total_cost_partial ? " (some runs have no measured cost)" : ""}</> : "Not measured"]]} />
          <p className="lk-f2 lk-sm">From that machine's own Loki project registry, counting only folders that still exist and are not temporary.{d.fleet.skipped_folders ? ` ${d.fleet.skipped_folders} registered folder${d.fleet.skipped_folders === 1 ? " is" : "s are"} gone or temporary and not counted.` : ""}</p>
        </section>
      ) : null}
      {open === "add" ? <AddPanel origin={origin} onClose={() => onQuery({ ...query, open: null })} /> : null}
      {one ? <RunnerPanel key={one.id} r={one} owner={owner} busy={busy} th={th} newest={d.newest} onForget={() => onForget(one.id)} onClose={() => onQuery({ ...query, open: null })} /> : null}
      {stopping && stopAllowed ? <StopEverything key={stopping.kind === "org" ? stopping.target : "all"} scope={stopping.kind === "org" ? stopping : undefined} onClose={() => setStopping(null)} onDone={onStopped} /> : null}
      {stopping && !stopAllowed ? <Note tone="bad">Stop authority changed. Review your current runner scope before opening a new stop. <Button small kind="plain" onClick={() => setStopping(null)}>Dismiss</Button></Note> : null}
    </>
  );
}

export function Runners({ tick = 0, under = false, org }: { tick?: number; under?: boolean; org?: { id: string; name: string } }) {
  const route = useRoute(), query = route.query ?? {}, qkey = JSON.stringify(query);
  const [d, setD] = useState<RunnersData>({ rows: null, thresholds: null, err: null, missing: false, fleet: null });
  const [again, setAgain] = useState(0);
  const { stops, mayStop: owner } = useStops(`${tick}:${again}`);
  const { busy, run } = useDo();
  // The Running tab counts long goals beside the server's pieces. Until the goals were read once, how many run is not known.
  const goals = useGoals(tick), runningGoals = goalsOn(goals.data?.programs ?? [], "running").length, goalsUnread = !goals.data && goals.served && goals.here;
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<RunnersData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    const { group: _g, open: _o, ...server } = query; // group is drawn here, never asked of the server; open is the panel
    getRunners(server).then((r) => put({ rows: r.runners, thresholds: r.thresholds, err: null, missing: false, hiddenGone: r.hidden_gone ?? 0, counts: r.counts, newest: r.newest_version ?? null }))
      .catch((e: unknown) => put({ rows: null, err: (e as Error).message, missing: notServed(e) }));
    getFleetSummary().then((f) => put({ fleet: typeof f.total_runs === "number" && (f.total_runs > 0 || (f.skipped_folders ?? 0) > 0) ? f : null })).catch(() => put({ fleet: null }));
    getWorkIndex({ limit: 1 }).then((w) => put({ runningNow: w.states.running })).catch(() => put({ runningNow: null })); // the Running list's own count
    // a sign-in that may not read the queue, or a Hub with no queue, shows no line
    getQueueStats().then(async (s) => {
      const queued = s.queued ?? s.states?.queued ?? 0, leased = s.leased ?? s.states?.leased ?? 0;
      const workers = queued > 0 ? await getRunners().then((r) => queueWorkers(r.runners), () => null) : null;
      put({ queue: { queued, leased, halted: s.halted === true, live: workers?.live ?? null, signIn: workers?.signIn ?? 0 } });
    }).catch(() => put({ queue: null }));
    return () => { alive = false; };
  }, [tick, again, qkey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let alive = true;
    if (!owner) return;
    getRunnerKeys().then((k) => { if (alive) setD((o) => ({ ...o, keys: k.keys })); }, () => { if (alive) setD((o) => ({ ...o, keys: [] })); });
    return () => { alive = false; };
  }, [owner, tick, again]);
  let origin: string | null = null;
  try { origin = globalThis.location?.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : null; } catch { origin = null; }
  const then = (f: () => Promise<unknown>, said: string): void => void run(async () => { await f(); setAgain((n) => n + 1); return said; });
  return <RunnersView under={under} org={org} d={d.runningNow == null ? d : { ...d, runningNow: goalsUnread ? null : d.runningNow + runningGoals }} origin={origin} owner={owner} busy={busy} query={query} onQuery={setQuery} stops={stops} stopBusy={busy}
    onForget={(id) => then(() => forgetRunner(id), "Forgotten. If it reports again it comes back.")}
    onLift={(id) => then(async () => { await liftStopById(id); hubChanged(); }, "The stop is lifted.")}
    onRetry={(s) => void run(async () => {
      try { return stopMessage(await requestStop(s.kind, s.target, s.reason ?? "", s.id)); }
      finally { hubChanged(); }
    })}
    onStopped={() => setAgain((n) => n + 1)} onReload={() => setAgain((n) => n + 1)} />;
}
