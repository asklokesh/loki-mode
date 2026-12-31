// CLI-MODERN-2: `loki status` on the Loki 10 engine. Reads only .loki/runs/<id>/events.jsonl (the
// engine's own record), never STATUS.txt or any legacy state.
import { decisionLine } from "../engine10/fix_in_run.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverControlUrl } from "../../../packages/control-plane/src/shipper/discover.ts";
import { endedCostUsd, fold, readEvents, runCostUsd, validateEnvelope } from "../engine10/events.ts";
import { formatDuration, plainLine } from "../engine10/output.ts";
import { STAGE_BUDGETS, type EventEnvelope } from "../engine10/types.ts";
import { fourLines, labelOf, type RunResult } from "../engine10/hold_labels.ts";
import { STAGE_ORDER, controlRunLink, resultOfRun, statusNextStep, workItemBlockers, workItemId, workItemState, type WorkItemState } from "../util/run_outputs.ts";
import { liveRun, liveRuns, readRunControl, stopRunNow, writeRunControl, type RunControlAction } from "../util/run_control.ts";
import { readAliveBeat, readRunPid, runOwnerAlive } from "../util/run_pid.ts";
import { isRunId } from "./undo.ts";
import { usedWithdrawn, withdrawnNote } from "../util/provenance.ts";
import { recordDir, registeredCheckouts, repoId, runsOfFolders, worktreeRuns } from "../util/repo_record.ts";
import { runSource } from "../../../packages/control-plane/src/shipper/ship.ts";
import { cardWithIssueLines, INTENT_ANSWER_FILE, issueAcceptanceOf, renderIntent } from "../util/intent_card.ts";

export const NO_RUN_HINT = "No Loki 10 runs here yet. Start one with: loki \"<task>\" or loki owner/repo#N";
const TERMINAL = new Set(["stage.completed", "stage.failed", "stage.skipped"]);

interface ModernStatus {
  engine: "loki10";
  run_id: string | null;
  run_dir: string | null; // the folder that holds this run's record
  ref: string | null;
  state: WorkItemState;
  work_item_id: string | null;
  blockers: string[];
  stage: string | null;
  elapsed_s: number | null;
  cost_usd: number | null;
  usd_so_far: number | null; // null = not measured, never 0 (moat P7)
  usd_projected: number | null; // spend so far over the completed stage share; null when unmeasured or no stage has completed
  outcome: string | null;
  pr_url: string | null;
  receipt_path: string | null;
  control_plane_url: string | null;
  last_event_ago_s: number | null;
  last_event_seq: number | null;
  control_plane_run_url?: string | null;
}

export function runsRoot(env: NodeJS.ProcessEnv, repoDir: string): string {
  return env.LOKI_DIR ? join(resolve(repoDir, env.LOKI_DIR), "runs") : join(repoDir, ".loki", "runs");
}

/** Run ids under a runs root, sorted. Ids embed a sortable UTC timestamp (e10-<ISO-ish>-<rand>), so the last is the newest. */
export const LEGACY_BRANCHES_DIR = "legacy-branches"; // saved branches of earlier runs that have no run dir (util/base_guard.ts sweepRunBranches); not a run
export function listRunIds(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== LEGACY_BRANCHES_DIR).map((d) => d.name).sort();
}

export function latestRunId(root: string): string | null {
  const ids = listRunIds(root);
  return ids.length ? ids[ids.length - 1]! : null;
}

export function eventsPath(root: string, runId: string): string {
  return join(root, runId, "events.jsonl");
}

// Comparison deliberately reads a bounded snapshot. The live status reader tolerates
// damaged lines, which would silently shift every subsequent comparison by one.
interface Observation { seq: number; stage: string; outcome: string; check?: string }
type Recorded = { steps: Observation[] } | { problem: string };
function recordedSteps(root: string, id: string): Recorded {
  const path = eventsPath(root, id);
  let fd: number | undefined;
  try {
    if (!lstatSync(dirname(root)).isDirectory() || !lstatSync(root).isDirectory() ||
        !lstatSync(dirname(path)).isDirectory()) return { problem: "unsafe_path" };
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1) return { problem: "unsafe_path" };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    if (!before.isFile() || before.dev !== file.dev || before.ino !== file.ino) return { problem: "changed_log" };
    if (before.size > 8 * 1024 * 1024) return { problem: "size_limit" };
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) return { problem: "changed_log" };
      offset += read;
    }
    const after = fstatSync(fd);
    if (before.size !== after.size || before.ctimeMs !== after.ctimeMs) return { problem: "changed_log" };
    if (bytes.at(-1) !== 10) return { problem: "unfinished_log" };
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1)).split("\n", 50001);
    if (lines.length > 50000) return { problem: "event_limit" };
    const steps: Observation[] = [], open = new Set<string>();
    let done = false, stages = 0;
    for (const [index, line] of lines.entries()) {
      const e: EventEnvelope = JSON.parse(line);
      if (validateEnvelope(e) || e.run !== id || e.seq !== index || (index === 0) !== (e.type === "run.started")) return { problem: "invalid_sequence" };
      if (e.type === "tamper.detected") return { problem: "tamper_recorded" };
      if (e.type === "run.resumed") done = false;
      if (e.type === "run.completed") {
        if (done || open.size) return { problem: "ambiguous_run" };
        done = true;
      }
      if (!TERMINAL.has(e.type) && e.type !== "stage.started" && e.type !== "test.result") continue;
      if (done || !e.stage || !Object.hasOwn(STAGE_BUDGETS, e.stage)) return { problem: "ambiguous_stage" };
      const { stage, seq } = e;
      if (e.type === "stage.started") {
        if (open.has(stage)) return { problem: "ambiguous_stage" };
        open.add(stage);
      } else if (e.type === "test.result") {
        const { name, cmd, cwd, result } = e.data;
        if (typeof name !== "string" || !name || typeof cmd !== "string" || !cmd || (cwd !== undefined && typeof cwd !== "string") ||
            typeof result !== "string" || !["pass", "fail", "not_run", "flaky"].includes(result)) return { problem: "invalid_check" };
        if (name === "holdout" && cmd === "holdout") return { problem: "hidden_check" };
        steps.push({ seq, stage, outcome: result, check: JSON.stringify([name, cmd, cwd]) });
      } else {
        open.delete(stage);
        stages++;
        steps.push({ seq, stage, outcome: e.type.slice("stage.".length) });
      }
    }
    return done && stages ? { steps } : { problem: "unfinished_run" };
  } catch {
    return { problem: fd === undefined ? "unavailable_log" : "unreadable_log" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function compareStatus(argv: readonly string[], root: string): number {
  const json = argv.includes("--json"), args = argv.filter(a => a !== "--json");
  if (args.length !== 3 || args[0] !== "--compare" || !args.slice(1).every(isRunId) || argv.length > 4) {
    process.stderr.write("Usage: loki status --compare <first-run-id> <second-run-id> [--json]\n");
    return 2;
  }
  const a = recordedSteps(root, args[1]!), b = recordedSteps(root, args[2]!);
  if ("problem" in a || "problem" in b) {
    const left = "problem" in a ? a.problem : null, right = "problem" in b ? b.problem : null;
    process.stdout.write((json ? JSON.stringify({ comparison: "incomplete", left, right }) :
      `Comparison incomplete. First run: ${left ?? "read"}. Second run: ${right ?? "read"}.`) + "\n");
    return 1;
  }
  // Match by recording order only. Parallel completion order can vary, so a
  // changed check identity is reported separately from a changed result.
  const visible = (s?: Observation) => s ? { seq: s.seq, stage: s.stage, outcome: s.outcome } : null;
  const describe = (s?: Observation) => s ? `${s.stage} ${s.outcome} (event ${s.seq})` : "no further step";
  for (let i = 0; i < Math.max(a.steps.length, b.steps.length); i++) {
    const x = a.steps[i], y = b.steps[i];
    const kind = !x || !y ? "length" : x.stage !== y.stage || !!x.check !== !!y.check ? "order" :
      x.check !== y.check ? "check_identity" : x.outcome !== y.outcome ? "outcome" : null;
    if (kind === null) continue;
    process.stdout.write((json ? JSON.stringify({ comparison: "different", kind, step: i + 1, left: visible(x), right: visible(y) }) :
      `First recorded difference at step ${i + 1} (${kind}). ${describe(x)} vs ${describe(y)}. Recording order alone cannot establish cause.`) + "\n");
    return 0;
  }
  process.stdout.write((json ? JSON.stringify({ comparison: "no_difference", steps: a.steps.length }) :
    `No recorded difference in ${a.steps.length} stage outcomes and test results. Other run details were not compared.`) + "\n");
  return 0;
}

const lastTs = (ev: EventEnvelope[]): number => (ev.length ? Date.parse(ev[ev.length - 1]!.ts) : 0);

/** Projected total spend: spend so far divided by the share of pipeline stages completed. null (never Infinity or NaN) when spend is unmeasured or nothing has completed. */
function projectUsd(soFar: number | null, completedStages: number, runDone: boolean): number | null {
  if (soFar === null || !Number.isFinite(soFar)) return null;
  if (runDone) return soFar;
  return completedStages > 0 ? soFar / (completedStages / STAGE_ORDER.length) : null;
}

const STOPPED_UNEXPECTEDLY = "stopped unexpectedly";
/** A resume appends to the same log, after the earlier end. A publish resume does not reopen the run: it may stop with no new end. */
const reopens = (e: EventEnvelope): boolean => e.type === "run.resumed" && e.data.phase !== "publish";
const runFinished = (events: readonly EventEnvelope[]): boolean => events.findLast((e) => e.type === "run.completed" || reopens(e))?.type === "run.completed";
/** The status record for one run's events (and whether its recorded process still runs). */
export function summarize(runId: string, events: EventEnvelope[], root: string, nowMs: number): Omit<ModernStatus, "control_plane_url" | "control_plane_run_url"> {
  const back = events.findLastIndex(reopens), reopened = back >= 0 && !runFinished(events);
  if (reopened) events = events.filter((e, i) => i > back || (e.type !== "run.completed" && e.type !== "receipt.sealed")); // going on again: the earlier end and its receipt are not this run's
  const f = fold(events), usdNow = f.run.completed?.data.cost_usd === null ? null : (f.run.completed ? endedCostUsd : runCostUsd)(events, false, dirname(root)); // a total recorded as unknown stays unknown: a recount would be partial
  const done = f.run.completed !== null;
  const startMs = f.run.started ? Date.parse(f.run.started.ts) : (events[0] ? Date.parse(events[0].ts) : nowMs);
  const endMs = f.run.completed ? Date.parse(f.run.completed.ts) : nowMs;
  const open = new Set<string>();
  for (const e of events) {
    if (e.stage === null) continue;
    if (e.type === "stage.started") open.add(e.stage);
    else if (TERMINAL.has(e.type)) open.delete(e.stage);
  }
  const issue = f.run.started?.data.issue_ref;
  const pr = events.findLast((e) => e.type === "pr.opened")?.data.url ?? f.run.completed?.data.pr_url ?? (events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data.continued_from as { pr_url?: unknown } | undefined)?.pr_url; // a run that goes on with a pull request works on it from the start
  const sealed = events.findLast((e) => e.type === "receipt.sealed")?.data.path;
  const receipt = join(root, runId, "receipt.json");
  const dir = join(root, runId), gone = !done && !runOwnerAlive(dir) && (readRunPid(dir) !== null || readAliveBeat(dir) !== null); // the recorded process is dead, or left without an end: the run is not going on, whatever its last event says
  const state = gone ? "stalled" : workItemState(events, nowMs);
  return {
    engine: "loki10",
    run_id: runId,
    run_dir: dir,
    ref: typeof issue === "string" && issue ? issue : null,
    state,
    work_item_id: workItemId(events),
    blockers: workItemBlockers(events),
    stage: !done && open.size ? [...open].sort().join("+") : null,
    elapsed_s: Math.max(0, ((gone && events.length ? lastTs(events) : endMs) - startMs) / 1000),
    cost_usd: usdNow,
    usd_so_far: usdNow,
    usd_projected: projectUsd(usdNow, STAGE_ORDER.filter((n) => f.completed.includes(n)).length, done),
    outcome: gone ? STOPPED_UNEXPECTEDLY : state === "cancelled" ? "cancelled" : f.run.verdict ?? (done ? "completed" : state === "stalled" ? "stalled (no events for 30m+)" : "running"),
    pr_url: typeof pr === "string" && pr ? pr : null,
    last_event_ago_s: events.length && Number.isFinite(lastTs(events)) ? Math.max(0, Math.round((nowMs - lastTs(events)) / 1000)) : null,
    last_event_seq: events.length ? events[events.length - 1]!.seq : null,
    receipt_path: typeof sealed === "string" && sealed && existsSync(sealed) ? sealed : !reopened && existsSync(receipt) ? receipt : null,
  };
}

/** The live run if one is recent, else the newest run; null when there are none. Runs are ordered by events.jsonl mtime and only the newest non-empty file is read (a live run always has the newest mtime). */
export function pickRun(root: string, _nowMs: number): { id: string; events: EventEnvelope[] } | null {
  const ranked: Array<{ id: string; mtime: number }> = [];
  for (const id of listRunIds(root)) {
    try { ranked.push({ id, mtime: statSync(eventsPath(root, id)).mtimeMs }); } catch { /* no events file */ }
  }
  ranked.sort((x, y) => y.mtime - x.mtime || (x.id < y.id ? 1 : -1));
  for (const { id } of ranked) {
    const events = readEvents(eventsPath(root, id));
    if (events.length > 0) return { id, events };
  }
  return null;
}

export function render(s: ModernStatus, r: RunResult | null = null, toProve: readonly { line: string; status?: string }[] = [], decided: readonly string[] = [], note: string | null = null): string {
  const cost = s.cost_usd === null ? "cost not recorded" : `$${s.cost_usd.toFixed(2)}`;
  const lines = [
    r ? `Loki 10 run ${s.run_id}: ${labelOf(r.label).words}` : `Loki 10 run ${s.run_id}: ${s.outcome === STOPPED_UNEXPECTEDLY ? s.outcome : s.state}${s.outcome !== null && s.outcome !== s.state && /^[A-Z_]+$/.test(s.outcome) ? ` (${s.outcome})` : ""}${s.stage ? `, ${s.stage}` : ""}`,
    ...(note ? [`  ${note}`] : []), // under the label, never part of it
    ...(r ? fourLines(r).map(([name, text]) => `  ${name}: ${text}`) : []),
    `  ${s.ref ?? "text task"}, ${formatDuration(s.elapsed_s ?? 0)} elapsed, ${cost}`,
    `  PR: ${s.pr_url ?? "none"}, receipt: ${s.receipt_path ?? (r?.label === "UNCHECKED" ? "missing" : "not sealed yet")}`,
  ];
  if (!r && s.last_event_seq !== null && s.last_event_ago_s !== null) lines.push(`  last event ${s.last_event_ago_s}s ago (seq ${s.last_event_seq})`);
  if (!r && s.blockers.length) lines.push(`  Blockers: ${s.blockers.join("; ")}`);
  if (toProve.length) lines.push("  To prove:", ...toProve.map((l) => `    ${l.status === "met" ? "proven" : l.status === "unmet" ? "not met" : "open"}  ${plainLine(l.line, 300)}`));
  if (decided.length) lines.push("  Decisions:", ...decided.map((l) => `    ${plainLine(l, 300)}`));
  if (s.control_plane_url) lines.push(`  Control Plane: ${s.control_plane_url}`);
  if (s.control_plane_run_url) lines.push(`  Control Plane run: ${s.control_plane_run_url}`);
  return lines.join("\n");
}

/** What the issue asks for, line by line, each with how the run found it once it did. [] when the request has no list of its own. */
export function toProveOf(events: readonly EventEnvelope[]): { line: string; status?: string }[] {
  const at = (st: string): Record<string, unknown> | undefined => events.findLast((e) => e.type === "stage.completed" && e.stage === st)?.data, rows = at("seal")?.["issue_acceptance"];
  return Array.isArray(rows) && rows.length ? (rows as { line?: unknown; status?: unknown }[]).map((x) => ({ line: String(x.line ?? ""), status: String(x.status ?? "") })) : issueAcceptanceOf(at("intake")).map((line) => ({ line }));
}
/** What the run did after each check that did not pass, and each move to a stronger model, one line each: the newest ones. */
export const decisionsOf = (events: readonly EventEnvelope[], max = 12): string[] => events.flatMap((e) => decisionLine(e) ?? []).slice(-max);
const CONTROL_DEFAULT_PORT = 47821; // mirrors commands/control.ts DEFAULT_PORT (and its LOKI_CONTROL_DEFAULT_PORT test knob, below)

/** Fallback when instance.json is missing or stale (a CP started outside `loki control serve`): probe the configured loopback port and accept it only if /health says loki-control. */
async function probeConfiguredControl(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.LOKI_CONTROL === "0") return null;
  const port = env.LOKI_CONTROL_PORT || env.LOKI_CONTROL_DEFAULT_PORT || String(CONTROL_DEFAULT_PORT);
  if (!/^\d+$/.test(port)) return null;
  const url = `http://127.0.0.1:${port}`;
  try {
    const h = (await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(300) })).json()) as { service?: string };
    return h.service === "loki-control" ? url : null;
  } catch { return null; }
}

interface FollowLine { type: "stage" | "test" | "cost" | "next" | "run"; seq: number; ts: string; text: string; json: Record<string, unknown> }

/** Pure: the follow line for one event, or null for event types follow does not show. cost carries usd_so_far, the sum of measured cost events up to and including this one. */
function followLine(e: EventEnvelope, usdSoFar: number, label?: string): FollowLine | null {
  const base = { seq: e.seq, ts: e.ts };
  if (e.type.startsWith("stage.") && e.stage !== null) {
    const what = e.type.slice(6);
    return { type: "stage", ...base, text: `stage ${e.stage} ${what}`, json: { type: "stage", ...base, stage: e.stage, event: what } };
  }
  if (e.type === "test.result") {
    const name = String(e.data.name ?? "test"), result = String(e.data.result ?? "unknown");
    return { type: "test", ...base, text: `test ${name}: ${result}`, json: { type: "test", ...base, name, result } };
  }
  if (e.type === "cost") {
    const usd = typeof e.data.usd === "number" && e.data.source !== "cli-invoker-unmetered" ? e.data.usd : null;
    return { type: "cost", ...base, text: usd === null ? `cost not recorded${usdSoFar > 0 ? `, $${usdSoFar.toFixed(2)} so far` : ""}` : `cost +$${usd.toFixed(2)}, $${usdSoFar.toFixed(2)} so far`, json: { type: "cost", ...base, usd, usd_so_far: usdSoFar } };
  }
  const next = decisionLine(e);
  if (next) return { type: "next", ...base, text: next, json: { type: "next", ...base, event: e.type, ...e.data } };
  if (e.type === "run.completed") {
    const verdict = label ?? (typeof e.data.verdict === "string" ? e.data.verdict : "completed");
    return { type: "run", ...base, text: `run completed: ${verdict}`, json: { type: "run", ...base, verdict } };
  }
  return null;
}

/** `loki status --follow`: print one line per new event until the run is finished or the signal aborts. Read-only: it never signals or writes the run, so detaching leaves the run untouched. */
export async function followRun(path: string, json: boolean, signal: AbortSignal, write: (s: string) => void = (s) => { process.stdout.write(s); }, pollMs = 500): Promise<number> {
  let last = 0, usd = 0;
  const runDir = dirname(path);
  while (!signal.aborted) {
    // Sample liveness before reading events so an owner that finishes between the two is not misreported as dead.
    const rec = readRunPid(runDir);
    const ownerDead = rec !== null && !runOwnerAlive(runDir);
    let ended = false;
    const all = readEvents(path), end = runFinished(all) ? all.findLast((e) => e.type === "run.completed") : undefined;
    for (const e of all) {
      if (e.seq <= last) continue;
      last = e.seq;
      if (e.type === "cost" && typeof e.data.usd === "number") usd += e.data.usd;
      const l = followLine(e, usd, e === end ? resultOfRun(runDir, basename(runDir))?.label : undefined); // the run's own end is said in the label every surface says
      if (l) write(json ? `${JSON.stringify(l.json)}\n` : `${l.text}\n`);
      if (e.type === "run.completed") ended = true;
      else if (reopens(e)) ended = false;
    }
    if (ended) return 0;
    if (ownerDead && rec) {
      const msg = `run owner process ${rec.pid} is no longer running and the run never completed; stopped following`;
      write(json ? `${JSON.stringify({ type: "owner_dead", pid: rec.pid })}\n` : `${msg}\n`);
      return 1;
    }
    await new Promise<void>((r) => { const t = setTimeout(r, pollMs); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
  }
  return 0;
}

/** The repository record's live runs of this repository in other folders (commands/status.ts otherFoldersLine), one line, or "" when none. */
const otherFolders = async (repoDir: string): Promise<string> => { try { const l = (await import("./status.ts")).otherFoldersLine(repoDir); return l ? `${l}\n` : ""; } catch { return ""; } };
/** The source the Hub holds this run under: a run's own worktree (also one that is gone) or a handover keeps another than this folder's, and a link under this folder's opens nothing. */
function hubSource(repoDir: string, root: string, id: string, env: NodeJS.ProcessEnv): string {
  const dir = join(root, id);
  return (existsSync(join(dir, "events.jsonl")) ? worktreeRuns(repoDir, env).find((r) => r.dir === dir)?.source : undefined) ?? runSource(dir, repoDir);
}
export async function runModernStatus(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv.includes("--compare")) return compareStatus(argv, runsRoot(env, env.LOKI_E10_REPO_DIR ?? process.cwd()));
  if (argv.includes("--badge")) return (await import("./status.ts")).runStatus(["--badge"]);
  if (argv.includes("--probe")) return (await import("./status.ts")).runStatus(["--probe"]);
  let json = false;
  let follow = false;
  let wanted: string | null = null;
  const usage = "Usage: loki status [run-id] [--json|--badge|--probe|--follow]\n";
  for (const a of argv) {
    if (a === "--json") json = true;
    else if (a === "--follow") follow = true;
    else if (!a.startsWith("-") && wanted === null) wanted = a;
    else if (!a.startsWith("-")) { process.stderr.write(`loki status: too many arguments: expected one run id\n${usage}`); return 1; }
    else if (a === "--help" || a === "-h") { process.stdout.write(`${usage}  Shows the current or latest Loki 10 run.\n  --follow  Print one line per event (stage, test, cost, what next) until the run ends; Ctrl-C detaches and never stops the run.\n  --compare <first-run-id> <second-run-id> [--json]  Find the first recorded difference in local stage outcomes and test results. Exit 1 if incomplete. This does not verify either run.\n`); return 0; }
    else { process.stderr.write(`loki status: unknown flag ${a}\n${usage}`); return 1; }
  }
  const repoDir = env.LOKI_E10_REPO_DIR ?? process.cwd();
  const root = runsRoot(env, repoDir);
  const now = Date.now();
  let hit = pickRun(root, now);
  if (wanted !== null) {
    if (!isRunId(wanted)) { process.stderr.write(`loki status: invalid run id '${wanted}'\n`); return 2; }
    const events = readEvents(eventsPath(root, wanted));
    if (events.length === 0) { process.stderr.write(`loki status: no events for run ${wanted}\n`); return 1; }
    hit = { id: wanted, events };
  }
  if (follow && hit) {
    const ac = new AbortController();
    const onInt = (): void => ac.abort();
    process.once("SIGINT", onInt);
    try { return await followRun(eventsPath(root, hit.id), json, ac.signal); } finally { process.off("SIGINT", onInt); }
  }
  let cp: string | null = null;
  try { cp = await discoverControlUrl(env); } catch { cp = null; }
  if (cp === null) cp = await probeConfiguredControl(env);
  const prog = await (await import("./status.ts")).programStatus(repoDir, env, now), killed = (await import("../runner/attempts.ts")).stoppedAttempts(env.LOKI_DIR ?? join(repoDir, ".loki")), progText = [...(prog ? [prog.text] : []), ...killed].map((l) => `${l}\n`).join(""), withProg = <T extends object>(o: T): T => ({ ...o, ...(prog ? { program: prog.status } : {}), ...(killed.length ? { stopped_attempts: killed } : {}) }); // a long goal run as a program; none: output unchanged
  if (!hit) {
    process.stdout.write(json
      ? `${JSON.stringify(withProg({ engine: "loki10", run_id: null, run_dir: null, ref: null, state: null, stage: null, elapsed_s: null, cost_usd: null, usd_so_far: null, usd_projected: null, outcome: null, pr_url: null, receipt_path: null, control_plane_url: cp, last_event_ago_s: null, last_event_seq: null, control_plane_run_url: null, hint: NO_RUN_HINT }))}\n`
      : `${progText || `${NO_RUN_HINT}\n`}${cp ? `  Control Plane: ${cp}\n` : ""}${[...runsOfFolders(knownFolders(env).map((p) => p.path).filter((p) => realDir(p) !== realDir(repoDir)), env).values()].some((l) => l.length) ? "Work in other folders of this machine: loki runs\n" : ""}${await otherFolders(repoDir)}`);
    return 0;
  }
  const s: ModernStatus = { ...summarize(hit.id, hit.events, root, now), control_plane_url: cp, control_plane_run_url: controlRunLink(cp, repoDir, hit.id, hubSource(repoDir, root, hit.id, env)) };
  const result = runFinished(hit.events) && !runOwnerAlive(join(root, hit.id)) ? resultOfRun(join(root, hit.id), hit.id) : null; // how it ended, as every surface says it
  if (result && s.state !== "cancelled") s.outcome = result.label; // the events' verdict may have been lowered since: it is not repeated
  const next = json || result ? null : statusNextStep(repoDir, root, hit.id, hit.events); // SB-12: says what the next `loki start` will do with an interrupted or cancelled run
  // C2: the run's Change's deploys from .loki/delivery/events.jsonl, read only when the delivery settings file is present and valid
  const deploys = await (async () => {
    try {
      const cid = hit.events.find((e) => e.type === "run.started")?.data["change_id"];
      if (typeof cid !== "string" || !existsSync(join(repoDir, ".loki", "delivery", "events.jsonl"))) return [];
      const dl = await import("../integrations/delivery.ts");
      // S1: no valid settings file, no reader
      return dl.loadDeliverySettings(env).settings ? dl.deployLines(repoDir, cid) : [];
    } catch { return []; }
  })();
  const withDeploys = deploys.length === 0 ? null : json ? { ...s, deploys: deploys.map((l) => l.trim()) } : `\n  Deploys:\n${deploys.map((l) => `  ${l}`).join("\n")}`;
  const answered = json ? null : await answeredNote(env, join(root, hit.id), hit.id, result);
  const ck = json ? null : await (await import("./status.ts")).checkpointStatusLine(join(root, hit.id), env); // the run's newest checkpoint, when it has one
  // The agreement the run was started under, read from its folder so it is there after a restart. Shown when the request stated a term.
  const agreed = await (async (): Promise<{ terms: unknown; lines: string[] } | null> => {
    try {
      const a = JSON.parse(readFileSync(join(root, hit.id, "agreement.json"), "utf8")) as import("../plan/record.ts").Agreement;
      if (!(await import("../plan/agreement.ts")).agreementPrLines(a).length) return null;
      return { terms: a, lines: (await import("../plan/record.ts")).agreementLines(a) };
    } catch { return null; }
  })();
  process.stdout.write(json ? `${JSON.stringify(withProg({ ...((withDeploys ?? s) as object), ...(result ? { result } : {}), ...(agreed ? { agreement: agreed.terms } : {}) }))}\n` : `${progText}${render(s, result, result?.label === "UNCHECKED" ? [] : toProveOf(hit.events), decisionsOf(hit.events), [result ? withdrawnNote(usedWithdrawn(repoDir, hit.id).length) : null, answered].filter(Boolean).join("\n  ") || null)}${next ? `\n  ${next}` : ""}${withDeploys ?? ""}\n${ck ? `  ${ck}\n` : ""}${await otherFolders(repoDir)}`);
  if (agreed && !json) process.stdout.write(`Agreement of run ${hit.id}:\n${agreed.lines.map((l) => `  ${plainLine(l, 300)}`).join("\n")}\n`);
  return 0;
}

/** What a person already answered about this run (on the Hub or here), so status does not read as still waiting for it. */
async function answeredNote(env: NodeJS.ProcessEnv, runDir: string, runId: string, result: RunResult | null): Promise<string | null> {
  if (!result) return null;
  try {
    const b = await import("../features/blocked_answer.ts");
    if (result.verdict === "SPEC_CONFLICT") return b.answerWaits(env, resolve(runDir, "../../.."), runId) ? `An answer to this was already given on the Hub. To go on with it: loki answer ${runId}` : null;
    const a = await b.reviewAnswered(runId, runDir, result.left);
    return a ? (a.said ? `Already answered: ${plainLine(a.said, 240)}. The next start works on that.` : "Already answered: what was asked is accepted.") : null;
  } catch { return null; }
}

/** `loki intent show <run>`: read-only view of a past run's intent card and the user's answer. */
export async function runIntentShow(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [sub, id] = argv;
  if (sub !== "show" || !id) { process.stderr.write("Usage: loki intent show <run-id>\n"); return 1; }
  if (!isRunId(id)) { process.stderr.write(`loki intent: invalid run id '${id}'\n`); return 2; }
  const root = runsRoot(env, env.LOKI_E10_REPO_DIR ?? process.cwd());
  const events = readEvents(eventsPath(root, id));
  if (events.length === 0) { process.stderr.write(`loki intent: no such run ${id}\n`); return 1; }
  const plan = [...events].reverse().find((e) => (e.type === "stage.completed" || e.type === "stage.skipped") && e.stage === "plan"); // RELEASE A: a small or normal task skips the plan session, and its skipped event carries the understand card
  const raw = plan?.data.intent_card;
  const card = Array.isArray(raw) ? raw.map(String) : null;
  const intake = [...events].reverse().find((e) => e.type === "stage.completed" && e.stage === "intake");
  const lines = [renderIntent(cardWithIssueLines(card, issueAcceptanceOf(intake?.data)))]; // Q1 ISSUE-ACCEPTANCE: the issue's own lines, as the run printed them
  const und = plan?.data.understand as { outcome?: unknown; failure?: unknown } | undefined;
  if (und?.outcome === "failed") lines.push(`understand: failed (${String(und.failure ?? "no answer")}); the run worked from the request's own words`);
  if (card) {
    try {
      const ans = readFileSync(join(root, id, INTENT_ANSWER_FILE), "utf8").trim();
      if (ans) lines.push(`answered: ${ans}`);
    } catch { /* no answer recorded */ }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** `loki pause|resume|cancel`: writes the request into the newest run dir; the engine acts at the next stage boundary (P12-10).
 * A finished run takes no request, and resume needs a pending pause, so the bash CLI can fall through to the legacy session verbs. */
export function runControlVerb(verb: RunControlAction, env: NodeJS.ProcessEnv = process.env, repoDir: string = env.LOKI_E10_REPO_DIR ?? process.cwd(), requested?: string): number {
  const root = runsRoot(env, repoDir), latest = latestRunId(root);
  if (latest === null) { process.stderr.write(`loki ${verb}: ${NO_RUN_HINT}\n`); return 1; }
  // Prefer the newest run whose recorded supervisor is alive; a recorded but dead owner cannot act on a request.
  const ids = listRunIds(root);
  if (requested !== undefined && (!ids.includes(requested) || !existsSync(eventsPath(root, requested)) ||
      readRunControl(join(root, requested), {}) !== "pause")) return 1;
  const live = (requested ? [requested] : ids.reverse()).find((r) => runOwnerAlive(join(root, r)));
  const id = requested ?? live ?? latest;
  if (live === undefined && readRunPid(join(root, id)) !== null) { process.stderr.write(`loki ${verb}: no live run (supervisor of ${id} is gone)\n`); return 1; }
  if (runFinished(readEvents(eventsPath(root, id)))) { process.stderr.write(`loki ${verb}: run ${id} already finished; nothing to ${verb}\n`); return 1; }
  if (verb === "resume" && readRunControl(join(root, id)) !== "pause") { process.stderr.write(`loki resume: run ${id} is not paused\n`); return 1; }
  writeRunControl(join(root, id), verb);
  process.stdout.write(`${verb} requested for run ${id}; it takes effect at the next stage boundary\n`);
  return 0;
}

/** The folders `loki stop --all` looks in for live Loki 10 runs: this folder, every registered checkout (util/repo_record.ts registeredCheckouts), every
 *  registered project (~/.loki/dashboard/projects.json), and Loki's own clones and repository records (~/.loki/checkouts, ~/.loki/repos), down to
 *  MANAGED_DEPTH levels. Only folders holding .loki/runs count. */
const MANAGED_DEPTH = 4;
export function stopAllRoots(env: NodeJS.ProcessEnv, cwd: string): string[] {
  const out = new Set<string>(), add = (repo: string): void => { const r = join(repo, ".loki", "runs"); try { if (statSync(r).isDirectory()) out.add(realpathSync(r)); } catch { /* none */ } };
  add(cwd);
  for (const c of registeredCheckouts(env)) add(c);
  for (const p of registeredProjects(env)) add(p.path);
  const walk = (dir: string, depth: number): void => {
    add(dir);
    if (depth >= MANAGED_DEPTH) return;
    let kids: string[] = [];
    try { kids = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink() && d.name !== ".loki" && d.name !== ".git" && d.name !== "node_modules").map((d) => d.name); } catch { return; }
    for (const k of kids) walk(join(dir, k), depth + 1);
  };
  const home = env.HOME ?? "";
  if (home) for (const m of ["checkouts", "repos"]) { const d = join(home, ".loki", m); if (existsSync(d)) walk(d, 0); }
  return [...out];
}

/** The run half of the one kill switch (`loki stop --all` = `loki control stop --all`, commands/control.ts killSwitch): stops every live Loki 10 run in stopAllRoots now, each through its verified run.pid (stopRunNow); never by name or pattern. */
export function runStopAllVerb(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): number {
  let stopped = 0, failed = 0;
  for (const root of stopAllRoots(env, cwd)) for (const r of liveRuns(root)) {
    const res = stopRunNow(r.dir, r.id);
    if (res.ok) { stopped++; process.stdout.write(`Stopped run ${r.id} (SIGTERM to pid ${res.pid}) in ${dirname(dirname(root))}\n`); }
    else { failed++; process.stderr.write(`loki stop --all: run ${r.id}: ${res.reason}\n`); }
  }
  if (stopped === 0 && failed === 0) process.stdout.write("No live Loki 10 run found in this folder, the registered projects or Loki's own checkouts\n");
  return failed > 0 ? 1 : 0;
}

/** `loki stop` (no --graceful) on a Loki 10 run: stops this folder's live run now (run_control.ts stopRunNow). 1 when no run is live or the signal failed. */
export async function runStopVerb(env: NodeJS.ProcessEnv = process.env, repoDir: string = env.LOKI_E10_REPO_DIR ?? process.cwd(), named?: string): Promise<number> {
  const rn = await import("./runner.ts"), order = await rn.commandLinePerson(repoDir, env);
  if (named !== undefined) { // #958: `loki stop <run id>`: this folder's run by name, else the same run on the runner it is on
    const dir = join(runsRoot(env, repoDir), named), here = isRunId(named) && runOwnerAlive(dir) ? stopRunNow(dir, named, order) : null;
    const r = here?.ok ? { ok: true, say: `Stopped run ${named} (SIGTERM to pid ${here.pid})` } : await rn.stopElsewhere(named, order, env);
    (r.ok ? process.stdout : process.stderr).write(`${r.ok ? "" : "loki stop: "}${r.say}\n`);
    return r.ok ? 0 : 1;
  }
  try { // #827: an open program here is marked stopped first, so the unattended helper never resumes it; its driver then stops its own part runs
    const rg = await import("../plan/record.ts"), p = rg.openProgramFor(env.LOKI_FOLLOWED_FROM ?? repoDir); // cli.ts followRun moved a stop typed in the checkout into the run's worktree; the program is the checkout's
    if (p && (await import("./control.ts")).setProgramFields(p.path, p.rec.spec_sha256, { wanted: "stopped", stop_reason: "stopped by loki stop" })) process.stdout.write(`Program ${p.rec.spec_sha256.slice(0, 16)} marked stopped\n`);
  } catch { /* an unreadable record never blocks a stop */ }
  const live = liveRun(runsRoot(env, repoDir));
  if (live === null) { process.stderr.write("loki stop: no live Loki 10 run in this folder\n"); return 1; }
  const r = stopRunNow(live.dir, live.id, order);
  if (!r.ok) { process.stderr.write(`loki stop: run ${live.id}: ${r.reason}\n`); return 1; }
  const pr = /^answer-(\d+)$/.exec(live.id)?.[1]; process.stdout.write(pr ? `Stopped the work on pull request #${pr}. Next: start again; it goes on with what is open there\n` : `Stopped run ${live.id} (SIGTERM to pid ${r.pid})\n`);
  return 0;
}

export interface RunRow { id: string; repo: string; state: WorkItemState; usd: number | null; verdict: string | null }

/** Registered project dirs from ~/.loki/dashboard/projects.json (the `loki projects` registry), deduplicated by path; unreadable entries are skipped (a missing dir has no runs). */
export function registeredProjects(env: NodeJS.ProcessEnv): Array<{ name: string; path: string }> {
  const home = env.HOME ?? "";
  if (!home) return [];
  let data: { projects?: Record<string, { name?: unknown; path?: unknown }> };
  try { data = JSON.parse(readFileSync(join(home, ".loki", "dashboard", "projects.json"), "utf8")); } catch { return []; }
  const seen = new Set<string>();
  const out: Array<{ name: string; path: string }> = [];
  for (const p of Object.values(data.projects ?? {})) {
    if (typeof p?.path !== "string" || !p.path || seen.has(p.path)) continue;
    seen.add(p.path);
    out.push({ name: typeof p.name === "string" && p.name ? p.name : basename(p.path), path: p.path });
  }
  return out;
}

const realDir = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Every folder with work on this machine: the registered projects, and the checkouts Loki recorded when it ran in them. A run's own worktree is not one: its run counts with its repository. */
export function knownFolders(env: NodeJS.ProcessEnv): Array<{ name: string; path: string }> {
  const out = registeredProjects(env), seen = new Set(out.map((p) => realDir(p.path)));
  if (!env.HOME) return out;
  const trees = `${realDir(join(env.HOME, ".loki", "repos"))}/`;
  for (const path of registeredCheckouts(env)) if (!seen.has(path) && !path.startsWith(trees)) { seen.add(path); out.push({ name: basename(path), path }); }
  return out;
}

/** One row per run in every known folder, those that worked in a worktree of their own included, newest first (run ids embed a sortable UTC timestamp). */
export function collectRuns(env: NodeJS.ProcessEnv, nowMs: number): RunRow[] {
  const rows: RunRow[] = [];
  const projects = knownFolders(env);
  const found = runsOfFolders(projects.map((p) => p.path), env); // never LOKI_DIR: one env path cannot name N projects
  for (const proj of projects) {
    for (const { id, dir } of found.get(proj.path) ?? []) {
      const root = dirname(dir);
      const events = readEvents(eventsPath(root, id));
      if (events.length === 0) continue;
      const s = summarize(id, events, root, nowMs);
      const label = runFinished(events) && !runOwnerAlive(dir) ? resultOfRun(dir, id)?.label : undefined; // a finished run reads as `loki status` reads it
      rows.push({ id, repo: proj.name, state: s.state, usd: s.cost_usd, verdict: label ?? fold(events).run.verdict ?? null });
    }
  }
  return rows.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** `loki runs [--json]`: every run across this machine's known folders. */
export function runRunsList(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): number | Promise<number> {
  const usage = "Usage: loki runs [--json] [--remote | --outcomes [--no-refresh] | --compare knowledge|outcomes|lessons]\n       loki runs --export <file> | --import <file> [--pubkey <file>] | --imported [--pubkey <file>] [--json]\n";
  let json = false, remote = false, outcomes = false, refresh = true, compareArg: string | null = null;
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--compare") { compareArg = argv[i + 1] ?? ""; argv = [...argv.slice(0, i), ...argv.slice(i + 2)]; break; } // #773: --compare takes one value
  if (argv.some((a) => ["--export", "--import", "--imported", "--pubkey"].includes(a))) return recordFileVerb(argv, usage, env);
  for (const a of argv) {
    if (a === "--json") json = true;
    else if (a === "--outcomes") outcomes = true; // #772: what happened to this repository's Loki pull requests after delivery
    else if (a === "--no-refresh") refresh = false;
    else if (a === "--remote") remote = true; // ADR-0007: this repository's Loki pull requests and their receipts, read from GitHub
    else if (a === "--help" || a === "-h") { process.stdout.write(`${usage}  Lists runs across the folders Loki worked in on this machine and those registered with: loki projects add <path>\n  --remote lists this repository's Loki pull requests on GitHub with each receipt's verdict and whether it is verified, unchecked or unverified, and adds them to this machine's run record\n  --outcomes shows what happened to this repository's Loki pull requests after delivery: merged as delivered or edited (files and line counts), closed, reverted, check results; it reads GitHub first (reads only, only when gh is signed in) unless --no-refresh\n  --compare knowledge|outcomes|lessons compares this repository's recorded runs with and without shared knowledge (.loki-knowledge/), the earlier-outcomes block or lessons in the brief: finish rate, cost, time, fix rounds, merged as delivered; it says plainly when there are too few runs (LOKI_COMPARE_ID pairs two runs of one issue)\n  --export <file> writes this repository's record (runs, results, reasons, cost, signed receipts) to one new file; secrets and home folder paths never leave\n  --import <file> loads such a file inside a checkout of the same repository on another machine; a changed or cut file is refused whole\n  --imported lists what was imported; a signature reads as checked only against --pubkey <file>, loki.yaml receipts.trusted_keys or this machine's own key\n`); return 0; }
    else { process.stderr.write(`loki runs: unknown argument ${a}\n${usage}`); return 1; }
  }
  if (compareArg !== null) { if (outcomes || remote) { process.stderr.write(`loki runs: --compare is its own view\n${usage}`); return 1; } return import("../metrics/compare_arms.ts").then((m) => m.runCompare(compareArg!, json, { env })); }
  if (outcomes && remote) { process.stderr.write(`loki runs: --outcomes and --remote are separate views\n${usage}`); return 1; }
  if (outcomes) return import("../util/receipt_record.ts").then((m) => m.runOutcomes(json, refresh, { env }));
  if (remote) return import("../util/receipt_record.ts").then((m) => m.runRemoteRuns(json, { env }));
  const rows = collectRuns(env, Date.now());
  if (json) { process.stdout.write(`${JSON.stringify(rows)}\n`); return 0; }
  if (rows.length === 0) process.stdout.write("No runs found in the folders known on this machine. Add one with: loki projects add <path>\n");
  for (const r of rows) process.stdout.write(`${r.id}  ${r.repo}  ${r.state}  ${r.usd === null ? "cost not recorded" : `$${r.usd.toFixed(2)}`}  ${r.verdict ?? "-"}\n`);
  const imported = countImported(env);
  if (imported) process.stdout.write(`${imported} imported run record${imported === 1 ? "" : "s"} in this repository, not counted above: loki runs --imported\n`);
  return 0;
}

const countImported = (env: NodeJS.ProcessEnv): number => { try { return readdirSync(join(recordDir(repoId(process.cwd()), env), "imported")).filter((n) => n.endsWith(".json")).length; } catch { return 0; } };

async function recordFileVerb(argv: readonly string[], usage: string, env: NodeJS.ProcessEnv): Promise<number> {
  const bad = (why: string): number => { process.stderr.write(`loki runs: ${why}\n${usage}`); return 1; };
  let v: { export?: string; import?: string; imported?: boolean; pubkey?: string; json?: boolean };
  try { v = parseArgs({ args: [...argv], options: { export: { type: "string" }, import: { type: "string" }, imported: { type: "boolean" }, pubkey: { type: "string" }, json: { type: "boolean" } } }).values; }
  catch (e) { return bad((e as Error).message.split("\n")[0]!); }
  const verbs = (["export", "import", "imported"] as const).filter((k) => v[k] !== undefined);
  if (verbs.length !== 1) return bad("name one of --export, --import or --imported");
  let pubkey;
  if (v.pubkey !== undefined) {
    const k = (await import("../engine10/keys_cmd.ts")).takePubkey(["--pubkey", v.pubkey]);
    if (!k.pubkey) return bad(k.error ?? "cannot read that public key");
    pubkey = k.pubkey;
  }
  const verb = verbs[0]!;
  return (await import("../util/receipt_record.ts")).runRecordFile(verb, { ...(verb === "imported" ? {} : { file: v[verb]! }), ...(pubkey ? { pubkey } : {}), json: v.json === true, env });
}
