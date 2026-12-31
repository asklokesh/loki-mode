// `loki queue`: an overnight queue of GitHub issue refs.
//   loki queue add <issue...>   append refs to .loki/issue-queue.json
//   loki queue list [--json]    show what is queued (--json: the refs as a JSON array)
//   loki queue remove <issue...> take refs out of the queue (missing ref: "not queued", exit 0)
//   loki queue clear            empty the queue
//   loki queue run [--no-pr] [--max-total-cost <usd>]  process one at a time through issue-mode `loki start`,
//                               consulting the usage governor before each item, then
//                               write and print a morning digest. --max-total-cost stops
//                               before the next item once cumulative recorded spend reaches the cap.
// The runner and the governor are injectable so tests never call claude.
import { recordJobIsolation } from "../runner/box/open.ts";
import { inOwnFolder } from "../runner/providers.ts";
import { leaseCredentialsFor, type LeaseCredentialUse } from "../runner/github_token.ts";
import { instructionProblem } from "../util/redact.ts";
import { mintRunToken } from "../../../packages/control-plane/src/db/tenancy.ts";
import { closeSync, constants, fstatSync, openSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { request as postLocal } from "node:http";
import { request as postSecure } from "node:https";
import { agentSeated } from "../util/agent_identity.ts";
import { createHash, randomUUID } from "node:crypto";
import { feedbackTestPin } from "../integrations/signal.ts";
import { setTimeout as delay } from "node:timers/promises";
import { hostname } from "node:os";
import { pidGone, processStartTime } from "../util/run_pid.ts";
import { rawHostId, takeLockFile } from "../util/outbox.ts";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWriteText, withFileLockSync } from "../util/atomic.ts";
import { envCredential, ghHost, GITHUB, hostUrl, pageRe, tokenVars } from "../util/code_host.ts";
import { HANDED_FD_ENV, hubHeaders, namedHub, splitForHandOver } from "../util/credential_env.ts";
import { withheldKey } from "../util/withheld.ts";
import { installRoot, REPO_ROOT } from "../util/paths.ts";
import { suggestWord } from "../cli/registry.ts";
import { headOfListing, startRevision, startRevisionText, targetMoved, type TargetHead } from "../../../packages/control-plane/src/server/start_revision.ts";
import { partialCostText } from "../engine10/output.ts";
import { receiptDollars } from "../util/child_ledger.ts";
import { armTimer } from "../engine10/types.ts";
import { printForecast, readingFromGovernorJson, recordWindowDelta, type UsageReading } from "../contrib/forecast.ts";
import { runnerIdentity, runnerReportsOn, startWorkerReports } from "../e10ext/runner_report.ts";
import * as work from "../util/runner_work.ts";
import { toolDoorFor } from "../mcp/door_proxy.ts";
import { ENDING_PLAIN, endingOf, spreadMs } from "../runner/endings.ts";
import { providerCause, sdkAuthCause } from "../runner/retry_class.ts";
import { openIntents } from "../engine10/publisher.ts";
import { deliverNote, isNote } from "../util/steer_inbox.ts";
import { RUN_CONTROL_ENV, STOP_HEAR_S, STOP_STEP_S, stopOrderOf, stopWords, writeControlFile, type StopOrder } from "../util/run_control.ts";

export interface QueueItem {
  ref: string;
  added_at: string;
}

export interface RunResult {
  rc: number;
  output: string;
  verdict?: string | null;
  costUsd?: number | null;
  partial?: { usd: number; measured: number; total: number } | null; // receipt cost.usd is null but some sessions priced (E-69): the known dollars, never dropped
  didWork?: boolean | null; // the sealed receipt's head_sha differs from its base_sha: the run committed a change; null when no receipt says
  runId?: string | null; // the engine10 run id (.loki/runs/<id>), so `loki issues run` can stack on loki/<id> (MASS-2)
}

export interface GovernorReading {
  ok: boolean; // false when the governor could not be read
  hold: boolean;
  reason: string;
  usage?: UsageReading | null; // measured window reading, when the governor had one (advisory forecast only)
}

export interface QueueDeps {
  lokiDir: string;
  runner: (ref: string, opts: RunOpts) => Promise<RunResult>;
  governor: () => Promise<GovernorReading>;
  now: () => Date;
  out: (s: string) => void;
  err: (s: string) => void;
  parallel?: number; // items in flight at once (default 1; a user value is used as given); `loki issues run --parallel`
  draft?: boolean; // every PR opened as a draft; passed to the runner, which hands it to the existing PR path
  onResult?: (r: ItemResult) => void; // called as each item finishes (live progress lines)
}

export interface RunOpts {
  pr: boolean;
  draft?: boolean;
  cwd?: string; // run in this checkout (a per-issue worktree) with its own .loki
  env?: NodeJS.ProcessEnv;
  prBase?: string; // MASS-2: the PR targets this branch (a stacked slice's parent), via LOKI_PR_BASE to the run's PR stage
  prRefs?: string; // MASS-2: owner/repo#N the PR body refers to (the epic), via LOKI_PR_REFS
  logName?: string; // queue-logs file name when the ref is long task text
  signal?: AbortSignal; // B1: the work queue worker aborts the run (its lease was lost or the worker was stopped); the default runner kills its child
  startFlags?: string[]; // HUB-QUEUE: `loki start` options a Hub start item carries (--provider, --budget, --<role>-model), checked by the Hub's runFlags
  started?: (pid: number) => void; // #955: the run's process group, for the record that outlives this worker
  argv?: string[]; // HUB-QUEUE: the whole loki argv after the binary (an answer item runs `loki answer <run> ...`); replaces the start argv
  live?: boolean; // stream the child's output as it runs and set no per-item time limit (a PRD milestone run: the user watches it, and only the user's own limits bound it)
}

export interface ItemResult {
  ref: string;
  res: RunResult;
  row: DigestRow;
  seconds: number;
}

/** The default width where a caller picks one (loki issues run); never a ceiling on a number the user gave. */
export const MAX_PARALLEL = 4;

const REF_RE = /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|#?\d+)$/;
const prIn = (text: string): string | null => pageRe("pull", false).exec(text)?.[0] ?? null;

export function normalizeRef(raw: string): string | null {
  const m = pageRe("issues", true).exec(raw);
  if (m) return /^0+$/.test(m[2]!) ? null : `${m[1]}#${m[2]}`;
  if (!REF_RE.test(raw)) return null;
  // issue numbers start at 1; #0, 0 and o/r#00 are unrunnable
  return /^0+$/.test(raw.replace(/^.*#/, "")) ? null : raw;
}

function queuePath(lokiDir: string): string {
  return join(lokiDir, "issue-queue.json");
}

export function readQueue(lokiDir: string): QueueItem[] {
  try {
    const d = JSON.parse(readFileSync(queuePath(lokiDir), "utf8")) as { items?: QueueItem[] };
    return Array.isArray(d.items) ? d.items.filter((i) => typeof i?.ref === "string") : [];
  } catch {
    return [];
  }
}

// A queue file that exists but does not parse (a crash left it truncated) must not be overwritten by
// the next add: move it aside for inspection and warn once. Same pattern as util/outbox.ts.
function quarantineCorruptQueue(lokiDir: string, now: Date, warn: (s: string) => void): void {
  const p = queuePath(lokiDir);
  if (!existsSync(p)) return;
  try {
    const d = JSON.parse(readFileSync(p, "utf8")) as { items?: unknown } | null;
    if (d !== null && typeof d === "object" && Array.isArray(d.items)) return;
  } catch { /* fall through to quarantine */ }
  const q = `${p}.corrupt-${now.getTime()}`;
  try {
    renameSync(p, q);
    warn(`warn: queue file ${p} is corrupt; quarantined as ${q}\n`);
  } catch { /* best effort */ }
}

function writeQueue(lokiDir: string, items: QueueItem[]): void {
  mkdirSync(lokiDir, { recursive: true });
  const p = queuePath(lokiDir);
  atomicWriteText(p, JSON.stringify({ version: 1, items }, null, 2) + "\n");
}

/** Every read, change, write of the queue file: `queue run`, add, remove and clear can run at the same time. Never held across an await. */
function lockedQueue<T>(lokiDir: string, fn: () => T): T {
  mkdirSync(lokiDir, { recursive: true });
  return withFileLockSync(queuePath(lokiDir), fn);
}

/** Take exactly these entries (ref and the moment each was added) out of the queue file as it is now. */
function dropQueued(d: QueueDeps, gone: readonly QueueItem[]): number {
  return lockedQueue(d.lokiDir, () => {
    quarantineCorruptQueue(d.lokiDir, d.now(), d.err);
    const items = readQueue(d.lokiDir);
    const left = items.filter((i) => !gone.some((g) => g.ref === i.ref && g.added_at === i.added_at));
    if (left.length !== items.length) writeQueue(d.lokiDir, left);
    return left.length;
  });
}

export function queueAdd(refs: readonly string[], d: QueueDeps): number {
  if (refs.length === 0) {
    d.err("usage: loki queue add <issue...>   (owner/repo#N, #N, N or a GitHub issue URL)\n");
    return 2;
  }
  const norm: string[] = [];
  for (const r of refs) {
    const n = normalizeRef(r);
    if (!n) {
      d.err(`loki queue add: not an issue reference: ${r}\n`);
      return 2;
    }
    norm.push(n);
  }
  return lockedQueue(d.lokiDir, () => {
  quarantineCorruptQueue(d.lokiDir, d.now(), d.err);
  const items = readQueue(d.lokiDir);
  const have = new Set(items.map((i) => i.ref));
  let added = 0;
  for (const ref of norm) {
    if (have.has(ref)) {
      d.out(`already queued: ${ref}\n`);
      continue;
    }
    have.add(ref);
    items.push({ ref, added_at: d.now().toISOString() });
    added++;
    d.out(`queued: ${ref}\n`);
  }
  writeQueue(d.lokiDir, items);
  d.out(`${added} added, ${items.length} in queue\n`);
  return 0;
  });
}

export function queueRemove(refs: readonly string[], d: QueueDeps): number {
  if (refs.length === 0) {
    d.err("usage: loki queue remove <issue...>   (owner/repo#N, #N, N or a GitHub issue URL)\n");
    return 2;
  }
  const norm: string[] = [];
  for (const r of refs) {
    const n = normalizeRef(r);
    if (!n) {
      d.err(`loki queue remove: not an issue reference: ${r}\n`);
      return 2;
    }
    norm.push(n);
  }
  return lockedQueue(d.lokiDir, () => {
  quarantineCorruptQueue(d.lokiDir, d.now(), d.err);
  let items = readQueue(d.lokiDir);
  let removed = 0;
  for (const ref of new Set(norm)) {
    if (!items.some((i) => i.ref === ref)) {
      d.out(`not queued: ${ref}\n`);
      continue;
    }
    items = items.filter((i) => i.ref !== ref);
    removed++;
    d.out(`removed: ${ref}\n`);
  }
  if (removed > 0) writeQueue(d.lokiDir, items);
  d.out(`${removed} removed, ${items.length} left\n`);
  return 0;
  });
}

export function queueClear(d: QueueDeps): number {
  return lockedQueue(d.lokiDir, () => {
    quarantineCorruptQueue(d.lokiDir, d.now(), d.err);
    const n = readQueue(d.lokiDir).length;
    if (n > 0) writeQueue(d.lokiDir, []);
    d.out(`${n} removed, 0 left\n`);
    return 0;
  });
}

export function formatAge(addedAt: string, now: Date): string {
  const t = Date.parse(addedAt);
  if (!Number.isFinite(t)) return "unknown";
  const sec = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

export function queueList(d: QueueDeps, json = false): number {
  const items = readQueue(d.lokiDir);
  if (json) {
    d.out(JSON.stringify(items.map((it) => it.ref)) + "\n");
    return 0;
  }
  if (items.length === 0) {
    d.out("queue is empty\nnext: loki queue add <issue...>  (owner/repo#N, #N or an issue URL)\n");
    return 0;
  }
  const rows = items.map((it) => ({ id: it.ref, age: formatAge(it.added_at, d.now()), status: "queued" }));
  const w = Math.max(2, ...rows.map((r) => r.id.length));
  const aw = Math.max(3, ...rows.map((r) => r.age.length));
  d.out(`${"ID".padEnd(w)}  ${"AGE".padEnd(aw)}  STATUS\n`);
  for (const r of rows) d.out(`${r.id.padEnd(w)}  ${r.age.padEnd(aw)}  ${r.status}\n`);
  d.out(`${rows.length} queued\n`);
  return 0;
}

export interface DigestRow {
  ref: string;
  verdict: string;
  pr: string | null;
  cost: string;
  note: string;
  position?: string; // "n/m" place in this run, shown in the digest next to the ref
}

export interface Skipped {
  ref: string;
  reason: string;
}

export function renderDigest(started: Date, finished: Date, rows: DigestRow[], skipped: Skipped[], stopReason: string | null): string {
  const L: string[] = [];
  L.push("Loki overnight queue digest");
  L.push(`Started:  ${started.toISOString()}`);
  L.push(`Finished: ${finished.toISOString()}`);
  L.push(`Processed: ${rows.length}   Skipped: ${skipped.length}`);
  if (stopReason) L.push(`Stopped early: ${stopReason}`);
  L.push("");
  L.push("Results");
  if (rows.length === 0) L.push("  (none)");
  for (const r of rows) {
    L.push(r.position ? `  [${r.position}] ${r.ref}` : `  ${r.ref}`);
    L.push(`    verdict: ${r.verdict}`);
    L.push(`    pr:      ${r.pr ?? "none"}`);
    L.push(`    cost:    ${r.cost}`);
    if (r.note) L.push(`    note:    ${r.note}`);
  }
  L.push("");
  L.push("Skipped (still queued)");
  if (skipped.length === 0) L.push("  (none)");
  for (const s of skipped) L.push(`  ${s.ref}: ${s.reason}`);
  return L.join("\n") + "\n";
}

// --max-total-cost <usd> or --max-total-cost=<usd>: null when absent, NaN when present but not a positive number.
export function parseMaxTotalCost(args: readonly string[]): number | null {
  let raw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--max-total-cost") raw = args[i + 1] ?? "";
    else if (a.startsWith("--max-total-cost=")) raw = a.slice("--max-total-cost=".length);
  }
  if (raw === undefined) return null;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  return n > 0 ? n : Number.NaN;
}

const QUEUE_SUBCOMMANDS = ["add", "list", "remove", "rm", "clear", "run"] as const;
const QUEUE_RUN_FLAGS = ["--no-pr", "--max-total-cost"] as const;
const QUEUE_USAGE = "usage: loki queue <add <issue...> | list [--json] | remove <issue...> | clear | run [--no-pr] [--max-total-cost <usd>]>\n" +
  "       loki queue worker-identity [--expect-token-id ID] [--expect-org ORG] [--expect-region REGION] [--json]\n" +
  "       loki queue work-pinned --expect-token-id ID --expect-org ORG --expect-region REGION [--any-repo] [--once]\n";

// First argument queue run does not understand (so a mistyped --no-pr cannot open PRs), or null when all are valid.
function unknownRunArg(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--no-pr" || a.startsWith("--max-total-cost=")) continue;
    if (a === "--max-total-cost") {
      i++;
      continue;
    }
    return a;
  }
  return null;
}

export async function queueRun(args: readonly string[], d: QueueDeps): Promise<number> {
  const bad = unknownRunArg(args);
  if (bad !== null) {
    const flagPart = bad.split("=")[0] as string;
    const guess = suggestWord(flagPart, QUEUE_RUN_FLAGS);
    d.err(`loki queue run: unknown argument '${bad}'${guess ? ` (did you mean '${guess}'?)` : ""}\n${QUEUE_USAGE}`);
    return 2;
  }
  const pr = !args.includes("--no-pr");
  const cap = parseMaxTotalCost(args);
  if (cap !== null && Number.isNaN(cap)) {
    d.err("loki queue run: --max-total-cost needs a positive USD amount, e.g. --max-total-cost 5\n");
    return 2;
  }
  let spent = 0;
  const started = d.now();
  const rows: DigestRow[] = [];
  const skipped: Skipped[] = [];
  let stopReason: string | null = null;
  let remaining = readQueue(d.lokiDir);
  if (remaining.length === 0) {
    d.out("queue is empty\n");
    return 0;
  }
  let forecastShown = false;
  const pending = [...remaining];
  const total = pending.length;
  let begun = 0;
  const p0 = Math.floor(d.parallel ?? 1), width = Number.isFinite(p0) && p0 >= 1 ? p0 : 1; // the user's number as given
  const lane = async (): Promise<void> => {
    while (stopReason === null) {
      if (cap !== null && spent >= cap) {
        stopReason = `total cost cap $${cap.toFixed(2)} reached (spent $${spent.toFixed(2)})`;
        return;
      }
      const item = pending.shift();
      if (!item) return;
      const g = await d.governor();
      if (g.hold) {
        stopReason = `governor hold: ${g.reason}`;
        return;
      }
      if (!forecastShown) {
        forecastShown = true;
        await printForecast(d.lokiDir, async () => g.usage ?? null, d.err);
      }
      const position = `${++begun}/${total}`;
      d.err(`[${position}] ${item.ref}\n`);
      const t0 = Date.now();
      let res: RunResult;
      try {
        res = await d.runner(item.ref, { pr, ...(d.draft ? { draft: true } : {}) });
      } catch (e) {
        res = { rc: 1, output: `runner threw: ${e instanceof Error ? e.message : String(e)}` };
      }
      const prUrl = prIn(res.output);
      const verdict = res.verdict || (res.rc === 0 ? "COMPLETED (no proof verdict)" : `FAILED (exit ${res.rc})`);
      const row: DigestRow = {
        ref: item.ref,
        position,
        verdict,
        pr: prUrl,
        cost: typeof res.costUsd === "number" ? `$${res.costUsd.toFixed(2)}` : res.partial ? partialCostText(res.partial.usd, res.partial.measured, res.partial.total, 2) : "NOT RECORDED", // spent (below) stays the measured figure only
        note: g.ok ? "" : `governor unreadable (${g.reason}); proceeded`,
      };
      rows.push(row);
      if (typeof res.costUsd === "number") spent += res.costUsd;
      // Advisory history: window consumed by this item, from two cached governor readings (best effort).
      if (g.usage) {
        try {
          recordWindowDelta(d.lokiDir, g.usage, (await d.governor()).usage ?? null);
        } catch {
          /* forecast history is best effort */
        }
      }
      // Processed items leave the queue whether they passed or failed; the digest keeps the record.
      remaining = remaining.filter((r) => r.ref !== item.ref);
      dropQueued(d, [item]); // the file as it is now, so an add, remove or clear made during the run stands
      d.onResult?.({ ref: item.ref, res, row, seconds: (Date.now() - t0) / 1000 });
    }
  };
  await Promise.all(Array.from({ length: width }, lane));
  for (const r of remaining) skipped.push({ ref: r.ref, reason: stopReason ?? "not reached" });
  const finished = d.now();
  const text = renderDigest(started, finished, rows, skipped, stopReason);
  try {
    mkdirSync(d.lokiDir, { recursive: true });
    const stamp = finished.toISOString().replace(/[:.]/g, "-");
    writeFileSync(join(d.lokiDir, `queue-digest-${stamp}.txt`), text);
    writeFileSync(join(d.lokiDir, "queue-digest-latest.txt"), text);
  } catch (e) {
    d.err(`loki queue: could not write digest: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  d.out(text);
  return 0;
}

// Governor: reuse scripts/usage-governor.py (cached 15 min `claude -p /usage` read).
async function governorReport(timeoutMs: number): Promise<unknown> {
  const proc = Bun.spawn(["python3", resolve(REPO_ROOT, "scripts", "usage-governor.py"), "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(timer);
  return JSON.parse(text);
}

// Same cached script read, bounded shorter, for the advisory forecast (QF-2). Null when unreadable.
export async function defaultUsageReading(): Promise<UsageReading | null> {
  try {
    return readingFromGovernorJson(await governorReport(20_000));
  } catch {
    return null;
  }
}

type GovernorReport = {
  governor?: { max_engineers_reason?: string; cap_basis?: string };
  measured?: { status?: string; session_pct?: number; week_pct?: number } | null;
};

// Pure mapping from the usage-governor `--json` report to a queue reading (kept separate so it is testable without a spawn).
export function governorReadingFromReport(rep: GovernorReport): GovernorReading {
  const usage = readingFromGovernorJson(rep);
  const reason = rep.governor?.max_engineers_reason ?? "";
  const m = rep.measured;
  const sess = m?.status === "ok" && typeof m.session_pct === "number" ? `${m.session_pct}% session` : "session unmeasured";
  if (reason === "hold_above_70_session" || reason === "over_ceiling") {
    return { ok: true, hold: true, reason: `${reason} (${sess})`, usage };
  }
  return { ok: rep.governor?.cap_basis === "measured", hold: false, reason: `${reason || "ok"} (${sess})`, usage };
}

export async function defaultGovernor(): Promise<GovernorReading> {
  try {
    return governorReadingFromReport((await governorReport(90_000)) as GovernorReport);
  } catch (e) {
    return { ok: false, hold: false, reason: e instanceof Error ? e.message : "unreadable" };
  }
}

// Engine10 writes .loki/runs/<id>/receipt.json; the removed legacy loop wrote .loki/proofs/<id>/proof.json (older runs).
// Both carry a top-level verdict and cost.usd. Newest file modified since `since` wins; runs/ first.
export function newestRecord(lokiDir: string, since: number): { verdict: string | null; costUsd: number | null; partial?: { usd: number; measured: number; total: number } | null; runId?: string | null; didWork?: boolean | null } {
  for (const [sub, file] of [["runs", "receipt.json"], ["proofs", "proof.json"]] as const) {
    const dir = join(lokiDir, sub);
    let best: { t: number; p: string; name: string } | null = null;
    try {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name, file);
        if (!existsSync(p)) continue;
        const t = statSync(p).mtimeMs;
        if (t >= since && (!best || t > best.t)) best = { t, p, name };
      }
      if (!best) continue;
      const d = JSON.parse(readFileSync(best.p, "utf8")) as { verdict?: unknown; base_sha?: unknown; head_sha?: unknown; cost?: { usd?: unknown; source?: unknown; partial_usd?: unknown; measured_sessions?: unknown; total_sessions?: unknown } };
      const { costUsd, partial } = receiptDollars(d.cost);
      return {
        verdict: typeof d.verdict === "string" ? d.verdict : null,
        costUsd,
        ...(partial ? { partial } : {}),
        ...(sub === "runs" ? { runId: best.name, didWork: typeof d.base_sha === "string" && typeof d.head_sha === "string" ? d.base_sha !== d.head_sha : null } : {}),
      };
    } catch {
      continue;
    }
  }
  return { verdict: null, costUsd: null };
}

/** RUN TOKEN (#792): the Hub env of a run a queue worker starts. The worker's own LOKI_CONTROL_TOKEN (the owner token) is never passed on; in its place
 *  the run gets a run token for this item (db/tenancy.ts mintRunToken: scope runs:ingest, so it can only ship events, report the run and read budget
 *  usage), by environment only: valid for the user's item time limit plus an hour, or RUN_TOKEN_LIFE_MS when there is none (or the limit is past
 *  what the token's 10-digit expiry holds), so a token always expires. The run reads it once at start: a run that outlives it ships nothing live
 *  after that (its events stay spooled and are retried, nothing is lost, and `loki control backfill` sends them). A worker with no Hub token
 *  passes none, as before. The value never reaches a model: engine10/session.ts childEnv removes LOKI_CONTROL_TOKEN from every session's environment. */
export const RUN_TOKEN_LIFE_MS = 7 * 24 * 3600_000;
export function runHubEnv(base: NodeJS.ProcessEnv, itemId: string, now: Date = new Date()): NodeJS.ProcessEnv {
  const { LOKI_CONTROL_TOKEN: own, ...rest } = base;
  const min = itemTimeoutMin(base.LOKI_QUEUE_ITEM_TIMEOUT_MIN, () => {}), byLimit = now.getTime() + (min + 60) * 60_000;
  const tok = mintRunToken(own, itemId, new Date(Number.isFinite(byLimit) && byLimit < 1e13 ? byLimit : now.getTime() + RUN_TOKEN_LIFE_MS));
  return tok ? { ...rest, LOKI_CONTROL_TOKEN: tok } : rest;
}

/** Whether this start builds a program: nobody is at its terminal, so its plan waits for a change or a go before the build starts (plan/driver.ts planWait). */
const program = (opts: RunOpts): boolean => (opts.argv ?? opts.startFlags ?? []).includes("--program");
/** The child `loki start` env: the run's own .loki for a worktree, and the PR asks (draft, stacked base, epic ref). A queue worker's env reaches it
 *  through runHubEnv, so the Hub token in it is the run token, never the worker's own. */
export function runnerEnv(opts: RunOpts, runLoki: string): NodeJS.ProcessEnv {
  const env = opts.env ?? process.env;
  return { ...env, ...(program(opts) ? { LOKI_PLAN_WAIT: env["LOKI_PLAN_WAIT"] ?? "10m" } : {}), LOKI_NO_BROWSER: "1", LOKI_ISOLATION: inOwnFolder(env), ...(opts.cwd ? { LOKI_DIR: runLoki } : {}), ...(opts.draft ? { LOKI_PR_DRAFT: "1" } : {}), ...(opts.prBase ? { LOKI_PR_BASE: opts.prBase } : {}), ...(opts.prRefs ? { LOKI_PR_REFS: opts.prRefs } : {}) };
}

/** Per-item time limit in minutes (LOKI_QUEUE_ITEM_TIMEOUT_MIN): the user's positive value of any size (armed through armTimer, so a delay past
 *  2^31-1 ms is re-armed in steps). Unset means no limit (Infinity, no timer); an invalid value is ignored with one stderr note, also no limit. */
export function itemTimeoutMin(raw: string | undefined, warn: (s: string) => void = (s) => void process.stderr.write(s)): number {
  if (raw === undefined || raw.trim() === "") return Infinity;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  warn(`loki queue: ignoring invalid LOKI_QUEUE_ITEM_TIMEOUT_MIN=${JSON.stringify(raw)} (need a positive number of minutes); no time limit\n`);
  return Infinity;
}

/** Seconds between SIGTERM and SIGKILL for a worker's run group (LOKI_QUEUE_KILL_GRACE_SEC): 0.1 to 600, else 20: the engine gives its own sessions 10 before it writes the end of the run. */
export function queueKillGraceMs(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n >= 0.1 && n <= 600 ? Math.round(n * 1000) : 20_000;
}

/** The `loki start` argv for one queue item: engine10 opens a PR by default, so PR-off passes --no-pr and PR-on passes the accepted no-op --pr. */
export function queueStartArgs(ref: string, pr: boolean): string[] {
  return ["start", ref, pr ? "--pr" : "--no-pr"];
}

/** Writes what a child reads once: one line, whose end tells the child that it has everything. The descriptor stays Bun's, which closes it with the child: closed here as
 *  well, its number may by then belong to another file or connection of this worker, and closing that ended the whole worker. A child that is gone already reads
 *  nothing. The pipe takes 8 KiB at a time on macOS and says EAGAIN when it is full, so the rest is written as the child reads. */
export async function handTo(fd: unknown, handed: Record<string, string>, gone: () => boolean): Promise<void> {
  if (typeof fd !== "number") return;
  const all = Buffer.from(`${JSON.stringify(handed)}\n`);
  for (let at = 0; at < all.length;) {
    try {
      at += writeSync(fd, all, at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN" || gone()) break; // the child ended before it read them; its own exit says why
      await Bun.sleep(5);
    }
  }
}
export function makeDefaultRunner(lokiDir: string, bin: string = resolve(REPO_ROOT, "bin", "loki")): QueueDeps["runner"] {
  return async (ref, opts) => {
    if (opts.signal?.aborted) return { rc: 130, output: "Stopped before starting the queued work.", didWork: false };
    const since = Date.now();
    const argv = [bin, ...(opts.argv ?? [...queueStartArgs(ref, !!opts.pr), ...(opts.startFlags ?? [])])];
    // A per-issue worktree gets its own .loki so parallel runs never share run state (autonomy/loki refuses that).
    const runLoki = opts.cwd ? join(opts.cwd, ".loki") : lokiDir;
    const env = runnerEnv(opts, runLoki);
    // review S4: a worker's run (opts.signal set) starts in its own process group and an abort stops the whole group, so nothing it started keeps
    // running; without a signal (loki queue run on the file queue, loki issues run) the spawn is as before.
    const { open, handed } = opts.signal ? splitForHandOver(env) : { open: env, handed: {} }, over = Object.keys(handed).length > 0; // #955: a session of the run could read what the run was started with, so its secrets come over a pipe
    const proc = Bun.spawn(argv, { stdio: ["ignore", "pipe", "pipe", over ? "pipe" : "ignore"], env: over ? { ...open, [HANDED_FD_ENV]: "3" } : open, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.signal ? { detached: true } : {}) });
    if (over) void handTo(proc.stdio[3], handed, () => proc.exitCode !== null || proc.signalCode !== null);
    opts.started?.(proc.pid);
    // review 2 item 3: the group gets SIGTERM, then SIGKILL after a grace (LOKI_QUEUE_KILL_GRACE_SEC, default 20 s); after the SIGKILL the runner
    // stops waiting on the pipes (a process that left the group, or holds them in another session, cannot keep the worker), and the item timeout
    // stops the group as well. A process that started its own session (setsid) is outside the group and is not stopped.
    let escalationDue = 0;
    let escalation: ReturnType<typeof setTimeout> | undefined, releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let gaveUp: Promise<void> = new Promise(() => {}), stopGroup = (): void => { proc.kill(); };
    if (opts.signal) {
      const graceMs = queueKillGraceMs((opts.env ?? process.env).LOKI_QUEUE_KILL_GRACE_SEC);
      let release: () => void = () => {};
      gaveUp = new Promise<void>((r) => { release = r; });
      let stopping = false;
      stopGroup = () => {
        if (stopping) return;
        stopping = true;
        try { process.kill(-proc.pid, "SIGTERM"); } catch { proc.kill(); }
        escalationDue = performance.now() + graceMs + 1000;
        escalation = setTimeout(() => {
          try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
          releaseTimer = setTimeout(release, 1000);
        }, graceMs);
      };
      if (opts.signal.aborted) stopGroup(); else opts.signal.addEventListener("abort", stopGroup, { once: true });
    }
    const timer = opts.live ? null : armTimer(() => stopGroup(), itemTimeoutMin(process.env["LOKI_QUEUE_ITEM_TIMEOUT_MIN"]) * 60_000); // no limit unless the user set one
    const got = { so: "", se: "" };
    const read = async (s: ReadableStream<Uint8Array>, w: NodeJS.WriteStream, k: "so" | "se"): Promise<string> => {
      if (!opts.live && !opts.signal) return new Response(s).text();
      const dec = new TextDecoder();
      for await (const c of s) { if (opts.live) w.write(c); got[k] += dec.decode(c, { stream: true }); }
      return (got[k] += dec.decode());
    };
    const done = Promise.all([read(proc.stdout, process.stdout, "so"), read(proc.stderr, process.stderr, "se")]).then(async ([a, b]) => ({ so: a, se: b, rc: await proc.exited }));
    const r0 = await Promise.race([done, gaveUp.then(() => ({ so: got.so, se: got.se, rc: proc.exitCode ?? 137 }))]).finally(async () => {
      timer?.clear();
      opts.signal?.removeEventListener("abort", stopGroup);
      // A child can ignore TERM and close both pipes. Its leader ending is not proof the group stopped.
      // Drain that group through the same bounded escalation, cancelling the timer as soon as it is gone.
      while (escalation && performance.now() < escalationDue) {
        try { process.kill(-proc.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") break; }
        await new Promise(r => setTimeout(r, 50));
      }
      clearTimeout(escalation);
      clearTimeout(releaseTimer);
    });
    const { so, se } = r0, rc = r0.rc;
    const output = so + se;
    try {
      const logDir = join(lokiDir, "queue-logs");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, `${(opts.logName ?? ref).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120)}.log`), output);
    } catch {
      /* log is best effort */
    }
    const proof = newestRecord(runLoki, since);
    return { rc, output, verdict: proof.verdict, costUsd: proof.costUsd, partial: proof.partial ?? null, runId: proof.runId ?? null, didWork: proof.didWork ?? null };
  };
}

// ---- B1: the Control Plane work queue. Dark: only with LOKI_QUEUE=control does any line below run; with it unset `loki queue` makes no request,
// reads no new file and prints nothing new (runQueue returns to the file queue before this code is reached). With the switch on and a Control
// Plane whose /v1/queue answers, add, list, remove, clear and run use the store, and `loki queue work` is a worker; with no such Control Plane the
// command says so on stderr and uses the file queue, so no item is lost (the switch is a new component that fails open). Items are scoped to this
// checkout's repository (its origin owner/repo), because the store is shared and a bare #12 means a different issue in another checkout.
export const queueControlOn = (env: NodeJS.ProcessEnv): boolean => (env.LOKI_QUEUE ?? "").trim().toLowerCase() === "control";

export interface ControlInject {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  cwd?: string;
  sleep?: (ms: number) => Promise<void>;
  stopStepMs?: number; // tests: how long a stopped run may take to reach the end of its step (STOP_STEP_S)
  stop?: AbortSignal; // tests: stands in for SIGINT and SIGTERM
  owner?: string;
  loginAnswer?: () => { loggedIn: string; method?: string; expiresAt?: string }; // tests: stands in for the provider command line's own sign-in answer
}
type CpItem = { id: string; kind: string; repo: string | null; ref: string; change_id: string | null; trace_id?: string | null; state: string; created_at: string; lease_expires_at: string | null; request: ({ pr?: boolean } & Record<string, unknown>) | null; attempts: number; held_reason?: string | null; provider_reconciliation?: boolean; provider_review?: boolean; not_before?: string | null; ending?: string | null };

const goalOnlyItem = (item: CpItem): boolean => item.kind === "goal" ||
  (item.request !== null && item.request !== undefined && Object.hasOwn(item.request, "local_goal"));
// An older Hub can retain a goal hold on a start row without a local_goal field.
const goalRecoveryHold = (item: CpItem): boolean => goalOnlyItem(item) ||
  item.held_reason === "Review the original goal assignment before dispatching any replacement.";
const reviewGoalItem = "Review the original assignment in the Hub before requesting a replacement.";
export type LookSaid = { answer: string | null; why: string | null; usd: number | null };
/** The one read-only reader of a look, for the Hub (routes/looks.ts) and for a runner: it leads its own process group, so ending the group ends it. */
export function readLook(argv: string[], dir: string, env: Record<string, string | undefined>): { pid: number; done: Promise<LookSaid> } {
  const child = spawn(argv[0]!, argv.slice(1), { cwd: dir, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out: Buffer[] = [];
  child.stdout.on("data", (b: Buffer) => out.push(b));
  child.stderr.resume();
  const done = new Promise<LookSaid>((end) => {
    child.on("error", () => end({ answer: null, why: "The claude command line could not be started on this machine.", usd: null }));
    child.on("close", (code) => {
      type Said = { result?: unknown; total_cost_usd?: unknown; is_error?: unknown } | null;
      let said = null as Said;
      try { said = JSON.parse(Buffer.concat(out).toString("utf8")) as Said; } catch { /* no result */ }
      const usd = typeof said?.total_cost_usd === "number" ? said.total_cost_usd : null;
      if (code !== 0) return end({ answer: null, why: `The reader ended with an error (exit ${code ?? "by signal"}) and gave no answer.`, usd });
      if (said?.is_error === true || typeof said?.result !== "string" || said.result.trim() === "") return end({ answer: null, why: "The reader ended without an answer.", usd });
      end({ answer: said.result, why: null, usd });
    });
  });
  return { pid: child.pid ?? 0, done };
}

/** A look a Hub with no checkout queued: the same reader, held to this runner's checkout or to a copy made for this look. A look that could not be made is an answer too, so it is not paid for twice. */
async function lookItem(request: Record<string, unknown> | null, dir: string, base: NodeJS.ProcessEnv, signal: AbortSignal): Promise<LookSaid & { commit: string | null }> {
  const { modelEndpoint, reviewArgv } = await import("../runner/providers.ts");
  const { endpointRefusal, setPolicy } = await import("../util/company_endpoints.ts");
  const { commitOf, repoProblem } = await import("../transform/tree.ts");
  const no = (why: string) => ({ answer: null, why, usd: null, commit: null });
  if (typeof request?.text !== "string") return no("The item carries no text to look into.");
  const problem = repoProblem(dir);
  if (problem) return no(problem);
  const env: NodeJS.ProcessEnv = { ...base };
  setPolicy(env, (request.policy ?? null) as Parameters<typeof setPolicy>[1]);
  const refused = endpointRefusal(modelEndpoint("claude", env), env);
  if (refused !== null) return no(refused);
  await (await import("../providers/claude_flags.ts")).ensureClaudeHelpCache();
  Object.assign(env, await (await import("../util/credential_env.ts")).claudeCallOverlay()); // the reader gets no project secret
  if (signal.aborted) return no("It was stopped before it was finished.");
  const reader = readLook(reviewArgv(request.text, env, undefined, dir), dir, env);
  const kill = (): void => { if (reader.pid > 1) { try { process.kill(-reader.pid, "SIGTERM"); } catch { /* already gone */ } } };
  signal.addEventListener("abort", kill, { once: true });
  const said = await reader.done;
  signal.removeEventListener("abort", kill);
  return { ...said, commit: commitOf(dir, "HEAD") };
}

/** HUB-QUEUE: the `loki start` flags and env a Hub start item carries (provider, model, budget, roles, tries, split), checked by the Hub's own runFlags. Only
 *  what the user set is in the item, so a cap is passed only when the user gave one. A value runFlags refuses fails the item (never dropped). */
export async function itemStartFlags(request: Record<string, unknown> | null): Promise<{ flags: string[]; env: Record<string, string> } | { error: string }> {
  const r = request ?? {}, by: Record<string, string> = typeof r.by === "string" && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/.test(r.by) ? { LOKI_ACTOR: r.by } : {}; // #862: who asked, as the Hub says
  if (r.provider === undefined && r.model === undefined && r.budget === undefined && r.roles === undefined && r.tries === undefined && r.split === undefined) return { flags: [], env: by };
  try {
    const { runFlags } = await import("../../../packages/control-plane/src/server/spawn.ts");
    const fl = runFlags({ provider: r.provider, model: r.model, budget: r.budget, roles: r.roles, tries: r.tries, split: r.split });
    return fl.ok ? { flags: fl.flags, env: { ...fl.env, ...by } } : { error: `the item's options were refused: ${fl.error}` };
  } catch (e) { return { error: `could not read the item's options: ${e instanceof Error ? e.message : String(e)}` }; }
}

/** HUB-QUEUE: the `loki answer` argv for an answer item, or why it cannot run here. The run must be in this worker's checkout (its .loki/runs). */
export function answerArgv(item: { ref: string; request: Record<string, unknown> | null }, lokiDir: string, elsewhere: string | null = null): { argv: string[]; run: string } | { release: string } | { fail: string } {
  const m = /^answer:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(item.ref), r = item.request ?? {};
  if (!m || r.run !== m[1]) return { fail: "not an answer item (answer:<run id>); not run" };
  const run = m[1]!;
  if (elsewhere === null && !existsSync(join(lokiDir, "runs", run))) return { release: `run ${run} is not in this worker's checkout` };
  if (r.decide === true) return { argv: ["answer", run, "--decide"], run };
  if (typeof r.answer !== "string" || r.answer.trim() === "") return { fail: "the answer item carries no answer; not run" };
  return { argv: ["answer", run, "--text", r.answer], run };
}
export interface Cp { url: string; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }> }

const QUEUE_WORK_FLAGS = ["--no-pr", "--max-total-cost", "--once", "--any-repo"] as const;
type WorkerIdentity = { token_id: string; org: string; region: string };
const workerPins = { "--expect-token-id": "token_id", "--expect-org": "org", "--expect-region": "region" } as const;
const workerSlug = /^[a-z0-9][a-z0-9-]{0,39}$/;
const workerId = /^[a-f0-9]{12}$/;

async function pinnedWorkerCommand(sub: "worker-identity" | "work-pinned", args: readonly string[], d: QueueDeps, ci: ControlInject): Promise<number> {
  const work = sub === "work-pinned", pins: Partial<WorkerIdentity> = {}, rest: string[] = [];
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { d.out(QUEUE_USAGE); return 0; }
  let json = false;
  const bad = (): number => { d.err(`loki queue ${sub}: invalid or incomplete identity options\n${QUEUE_USAGE}`); return 2; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (Object.hasOwn(workerPins, arg)) {
      const key = workerPins[arg as keyof typeof workerPins], value = args[++i];
      if (!value || pins[key] !== undefined || !(key === "token_id" ? workerId : workerSlug).test(value)) return bad();
      pins[key] = value;
    } else if (!work && arg === "--json" && !json) json = true;
    else if (work && (QUEUE_WORK_FLAGS as readonly string[]).includes(arg)) {
      rest.push(arg);
      if (arg === "--max-total-cost") {
        const value = args[++i];
        if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return bad();
        rest.push(value);
      }
    } else return bad();
  }
  if (work && Object.keys(pins).length !== 3) return bad();
  const cap = parseMaxTotalCost(rest);
  if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) return bad();
  const env = ci.env ?? process.env, send = ci.fetchImpl ?? fetch;
  const refuse = () => { d.err(`loki queue ${sub}: the configured Hub did not confirm the enrolled worker identity or the supplied pins\n`); return 1; };
  try {
    const hub = namedHub(env);
    if (!hub) return refuse();
    const url = new URL(hub);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== hub || url.username || url.password) return refuse();
    const headers = hubHeaders(env, hub);
    const tokenId = /^Bearer lkt_([a-f0-9]{12})_[A-Za-z0-9_-]{43}$/.exec(headers.authorization ?? "")?.[1];
    if (!tokenId || (pins.token_id !== undefined && pins.token_id !== tokenId)) return refuse();
    const response = await send(`${hub}/v1/queue/worker-identity`, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (response.status !== 200 || response.redirected) return refuse();
    const text = await response.text();
    if (Buffer.byteLength(text) > 1024) return refuse();
    const { parseOnce } = await import("../util/receipt_signer.ts");
    const supplied = parseOnce(text, "worker identity") as Partial<WorkerIdentity> | null;
    if (!supplied || Object.keys(supplied).sort().join(",") !== "org,region,token_id" || supplied.token_id !== tokenId ||
        typeof supplied.org !== "string" || !workerSlug.test(supplied.org) ||
        typeof supplied.region !== "string" || !workerSlug.test(supplied.region) ||
        Object.entries(pins).some(([key,v]) => supplied[key as keyof WorkerIdentity] !== v)) return refuse();
    const identity = { token_id: tokenId, org: supplied.org, region: supplied.region };
    if (!work) {
      d.out(json ? JSON.stringify(identity) + "\n" : `Worker identity confirmed for ${identity.org} in ${identity.region}.\n`);
      return 0;
    }
    const cp = await controlPlane(env, send, hub);
    if (typeof cp === "string") return refuse();
    const repo = await checkoutRepo(ci.cwd ?? process.cwd(), env);
    return await controlWork(cp, rest, d, repo, { drain: false, ci, env, workerPin: identity });
  } catch { return refuse(); }
}

/** The Control Plane to use, or the reason there is none. LOKI_CONTROL_URL is the operator's choice, else the shared Hub this computer is connected to; else the running instance this install
 *  recorded (never started or replaced from here). The queue answers only on a server started with LOKI_QUEUE=control. */
export async function controlPlane(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, pinned?: string): Promise<Cp | string> {
  let url: string | null = namedHub(env);
  if (pinned && url !== pinned) return "the configured Hub differs from the approved Hub";
  if (!url) {
    if (env.LOKI_CONTROL === "0") return "LOKI_CONTROL=0 and no LOKI_CONTROL_URL is set";
    try {
      const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
      url = (await discoverControlUrl(env, { fetchImpl }))?.replace(/\/+$/, "") ?? null;
    } catch { url = null; }
    if (!url) return "no Control Plane is running (set LOKI_CONTROL_URL or run `loki control serve`)";
  }
  const base = url;
  const headers = (json: boolean): Record<string, string> => ({ ...hubHeaders(env, base), ...(json ? { "content-type": "application/json" } : {}) });
  const call: Cp["call"] = async (method, path, body) => {
    const r = await fetchImpl(`${base}${path}`, { method, ...(pinned ? { redirect: "error" as const } : {}), headers: headers(body !== undefined), ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
    let b: Record<string, unknown> = {};
    try { b = (await r.json()) as Record<string, unknown>; } catch { /* a non-JSON answer reads as an empty body */ }
    return { status: r.status, body: b };
  };
  try {
    const r = await call("GET", "/v1/queue/stats");
    if (r.status === 200) return { url: base, call };
    if (r.status === 404) return `the Control Plane at ${base} has no work queue (start it with LOKI_QUEUE=control)`;
    if (r.status === 401 || r.status === 403) return `the Control Plane at ${base} refused the request (HTTP ${r.status}; the work queue needs the owner token in LOKI_CONTROL_TOKEN)`;
    return `the Control Plane at ${base} answered HTTP ${r.status}${typeof r.body.error === "string" ? `: ${r.body.error}` : ""}`;
  } catch (e) {
    return `nothing answered at ${base} (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** review S2: the queue's repository for a checkout with no GitHub origin: checkout.local/<sha256 of this host and the checkout's real path>. GitHub
 *  owners have no dots, so no GitHub repository can have this name, and no other checkout shares it. */
export const LOCAL_REPO_OWNER = "checkout.local";
const isLocalRepo = (repo: string | null): boolean => !!repo && repo.startsWith(`${LOCAL_REPO_OWNER}/`);

/** owner/repo of the checkout's GitHub origin, lower case; with none, this checkout's own checkout.local/<hash> (review S2). */
export async function checkoutRepo(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { gitOrigin } = await import("../../../packages/control-plane/src/shipper/discover.ts");
    const { githubRepoFromUrl } = await import("../util/engine_origin.ts");
    const gh = githubRepoFromUrl(gitOrigin(cwd, env))?.toLowerCase().replace(/\.git$/, "");
    if (gh) return gh;
  } catch { /* no origin read: a checkout of its own */ }
  const { realpathSync } = await import("node:fs");
  let real = cwd; try { real = realpathSync(cwd); } catch { /* as given */ }
  return `${LOCAL_REPO_OWNER}/${createHash("sha256").update(`${hostname()}:${real}`).digest("hex").slice(0, 24)}`;
}

/** review S1: the repository an owner/repo#N ref names when it is not this checkout's (compared without case and a .git suffix), else null. */
function foreignRepo(ref: string, repo: string | null): string | null {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#\d+$/.exec(ref);
  if (!m) return null;
  const named = m[1]!.toLowerCase().replace(/\.git$/, "");
  return named === repo ? null : named;
}

/** A normalized ref qualified with the checkout's repository (#12 in acme/api is acme/api#12), and the repository it belongs to. */
function qualify(ref: string, repo: string | null): { ref: string; repo: string | null } {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(ref);
  if (m) { const r = m[1]!.toLowerCase().replace(/\.git$/, ""); return { ref: `${r}#${m[2]}`, repo: r }; } // review S3: as the store spells it
  const n = ref.replace(/^#/, "");
  return repo && !isLocalRepo(repo) ? { ref: `${repo}#${n}`, repo } : { ref: `#${n}`, repo };
}
/** review M3: the idempotency key of one queued item: its repository, ref and the moment it was added. A file queue entry keeps that moment
 *  (added_at), so the add that wrote it and every later move of it send the same key, and the store answers a replay with the item it already
 *  has (open or finished) instead of a second one. */
// review 2 item 6: a sha256, so a long repository name never cuts the moment (or the issue number) off the key.
const itemKey = (q: { ref: string; repo: string | null }, addedAt: string): string => `q:${createHash("sha256").update(`${q.repo ?? "-"}\n${q.ref}\n${addedAt}`).digest("hex")}`;

async function enqueueRef(cp: Cp, q: { ref: string; repo: string | null }, addedAt: string, pr?: boolean, head: TargetHead | null = null): Promise<{ status: number; body: Record<string, unknown> }> {
  return cp.call("POST", "/v1/queue/items", { kind: "start", ref: q.ref, repo: q.repo, request: { ...(pr === undefined ? {} : { pr }), ...(head ? { start_revision: head } : {}) }, dedupe_key: itemKey(q, addedAt) });
}

/** The default branch of a remote (a URL, or "origin" of the checkout at cwd) and its head, asked of the remote itself; null when it cannot be read. */
export async function remoteHead(cwd: string, remote: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<TargetHead | null> {
  const cred = envCredential(env), helper = remote === "origin" ? [] : ["-c", "credential.helper=", "-c", `${cred.key}=${cred.value}`];
  try {
    const p = Bun.spawn(["git", "-C", cwd, ...helper, "ls-remote", "--symref", remote, "HEAD"], { stdout: "pipe", stderr: "ignore", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, ...(signal ? { signal } : {}) });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? headOfListing(out) : null;
  } catch { return null; }
}

/** Read both (plan decision 2): items left in .loki/issue-queue.json (added while the Control Plane was away, or before the switch) move into the
 *  store, each removed from the file only after the store took it (2xx; an enqueue is idempotent on its key, so a retry never doubles it). */
async function moveFileItems(cp: Cp, d: QueueDeps, repo: string | null): Promise<void> {
  const items = readQueue(d.lokiDir);
  if (items.length === 0) return;
  const head = repo && !isLocalRepo(repo) ? await remoteHead(join(d.lokiDir, ".."), "origin", process.env) : null;
  const gone: QueueItem[] = [];
  let foreign = 0;
  for (const it of items) {
    if (foreignRepo(it.ref, repo)) { foreign++; continue; } // review S1: never moved where no worker of this checkout would see it
    try {
      const r = await enqueueRef(cp, qualify(it.ref, repo), it.added_at, undefined, head);
      if (r.status !== 200 && r.status !== 201) continue;
    } catch { continue; }
    gone.push(it);
  }
  const moved = gone.length;
  if (moved > 0) {
    const left = dropQueued(d, gone);
    d.err(`loki queue: moved ${moved} item${moved === 1 ? "" : "s"} from ${queuePath(d.lokiDir)} into the Control Plane work queue${left ? ` (${left} left in the file)` : ""}\n`);
  }
  if (foreign > 0) d.err(`loki queue: ${foreign} item${foreign === 1 ? "" : "s"} in ${queuePath(d.lokiDir)} belong to another repository than this checkout's (${isLocalRepo(repo) ? "none: no GitHub origin" : repo}); left in the file\n`);
}

// review 2 item 5: a `loki queue run` on the file queue while the switch is on but the store did not answer records, per item it ran, the key the
// store would hold it under (an add whose answer was lost may have stored it). On the next command that reaches the store, any such item still
// open there is cancelled, so it does not run a second time. Bounded: the newest 1000 entries, each dropped after the store's retention (30 days).
const offlinePath = (lokiDir: string): string => join(lokiDir, "queue-ran-offline.json");
type OfflineRun = { key: string; ref: string; ran_at: string };
function readOffline(lokiDir: string): OfflineRun[] {
  try { const d = JSON.parse(readFileSync(offlinePath(lokiDir), "utf8")) as { items?: OfflineRun[] }; return Array.isArray(d.items) ? d.items.filter((x) => typeof x?.key === "string") : []; } catch { return []; }
}
function writeOffline(lokiDir: string, items: OfflineRun[]): void {
  try { mkdirSync(lokiDir, { recursive: true }); atomicWriteText(offlinePath(lokiDir), JSON.stringify({ version: 1, items: items.slice(-1000) }, null, 2) + "\n"); } catch { /* best effort: the store may run the item again */ }
}
/** Read, change, write of the ran-offline record under its lock. Best effort, as the write is. */
function updateOffline(lokiDir: string, change: (items: OfflineRun[]) => OfflineRun[]): void {
  try { mkdirSync(lokiDir, { recursive: true }); withFileLockSync(offlinePath(lokiDir), () => writeOffline(lokiDir, change(readOffline(lokiDir)))); } catch { /* best effort: the store may run the item again */ }
}
async function cancelRanOffline(cp: Cp, d: QueueDeps): Promise<void> {
  const items = readOffline(d.lokiDir);
  if (items.length === 0) return;
  const cutoff = d.now().getTime() - 30 * 86_400_000, keep: OfflineRun[] = [];
  for (const it of items) {
    if (Date.parse(it.ran_at) < cutoff) continue;
    try {
      const r = await cp.call("GET", `/v1/queue/items?${new URLSearchParams({ kind: "start", dedupe_key: it.key, limit: "1" })}`);
      if (r.status !== 200) { keep.push(it); continue; }
      const found = ((r.body.items as CpItem[] | undefined) ?? [])[0];
      if (found && goalOnlyItem(found)) { keep.push(it); continue; }
      if (found?.state === "leased") d.err(`loki queue: ${found.ref} (${found.id}) already ran from the file queue while the Control Plane was away and is running in the store too; it was not stopped\n`);
      if (found?.state === "queued") {
        const c = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(found.id)}/cancel`, {});
        if (c.status === 200) d.err(`loki queue: cancelled ${found.ref} (${found.id}) in the Control Plane work queue: it already ran from the file queue while the Control Plane was away\n`);
        else { keep.push(it); continue; }
      }
    } catch { keep.push(it); }
  }
  // only the entries dealt with here leave; one recorded while the store was being asked stays
  const id = (x: OfflineRun): string => `${x.key}\n${x.ran_at}`, kept = new Set(keep.map(id)), done = new Set(items.map(id).filter((k) => !kept.has(k)));
  updateOffline(d.lokiDir, (now) => now.filter((x) => !done.has(id(x))));
}

/** Every open item of this repository, oldest first. One page is 200; the store holds at most LOKI_QUEUE_MAX_OPEN open items. */
async function openItems(cp: Cp, repo: string | null, state = "queued,leased", kind: "start" | "goal" = "start"): Promise<CpItem[] | string> {
  const out: CpItem[] = [];
  let cursor: string | null = "0";
  while (cursor !== null) {
    const qs = new URLSearchParams({ state, kind, limit: "200", cursor, ...(repo ? { repo } : {}) });
    const r = await cp.call("GET", `/v1/queue/items?${qs}`);
    if (r.status !== 200) throw new Error(`HTTP ${r.status}${typeof r.body.error === "string" ? `: ${r.body.error}` : ""} listing the queue`);
    for (const it of (r.body.items as CpItem[]) ?? []) if (repo !== null || it.repo === null) out.push(it);
    cursor = typeof r.body.next_cursor === "string" ? r.body.next_cursor : null;
  }
  return out.reverse();
}

async function controlAdd(cp: Cp, refs: readonly string[], d: QueueDeps, repo: string | null): Promise<number> {
  if (refs.length === 0) { d.err("usage: loki queue add <issue...>   (owner/repo#N, #N, N or a GitHub issue URL)\n"); return 2; }
  const qs: { ref: string; repo: string | null; raw: string; at: string }[] = [];
  for (const r of refs) {
    const n = normalizeRef(r);
    if (!n) { d.err(`loki queue add: not an issue reference: ${r}\n`); return 2; }
    const other = foreignRepo(n, repo);
    if (other) { d.err(`loki queue add: ${n} belongs to ${other}, not this checkout's repository (${isLocalRepo(repo) ? "none: no GitHub origin" : repo}); a worker here would never run it. Add it from a checkout of ${other}.\n`); return 2; }
    qs.push({ ...qualify(n, repo), raw: n, at: d.now().toISOString() });
  }
  let added = 0;
  // The target as it is when the items are added. Unreadable: the Hub records it at the first lease instead.
  const head = repo && !isLocalRepo(repo) ? await remoteHead(join(d.lokiDir, ".."), "origin", process.env) : null;
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!;
    let r: { status: number; body: Record<string, unknown> };
    try { r = await enqueueRef(cp, q, q.at, undefined, head); }
    catch (e) { r = { status: 0, body: { error: e instanceof Error ? e.message : String(e) } }; }
    if (r.status === 201) {
      added++;
      // review 2 item 6: an issue that already ran is queued again on purpose (a new item, it runs again); say so when the store still has that run
      let ran = "";
      try {
        const f = await cp.call("GET", `/v1/queue/items?${new URLSearchParams({ kind: "start", ref: q.ref, ...(q.repo ? { repo: q.repo } : {}), state: "done,failed", limit: "1" })}`);
        const prev = ((f.body.items as CpItem[] | undefined) ?? [])[0] as (CpItem & { finished_at?: string | null }) | undefined;
        if (f.status === 200 && prev?.finished_at) ran = ` (it ran ${formatAge(prev.finished_at, d.now())} ago; this queues it again)`;
      } catch { /* the note is optional */ }
      d.out(`queued: ${q.ref}${ran}\n`);
      continue;
    }
    if (r.status === 200) { d.out(`already queued: ${q.ref}\n`); continue; }
    if (r.status === 400 || r.status === 409) { d.err(`loki queue add: the Control Plane refused ${q.ref}: HTTP ${r.status}${typeof r.body.error === "string" ? ` ${r.body.error}` : ""}\n`); return 1; }
    // review M3: 429, 5xx or no answer. Only the refs the store did not take go to the file queue, each with the moment used in its key, so if the
    // store did take one (it committed, then the answer was lost) the next command's move is answered with that item and nothing runs twice.
    const rest = qs.slice(i);
    const items = lockedQueue(d.lokiDir, () => {
      quarantineCorruptQueue(d.lokiDir, d.now(), d.err);
      const items = readQueue(d.lokiDir), have = new Set(items.map((x) => x.ref));
      for (const x of rest) if (!have.has(x.raw)) { items.push({ ref: x.raw, added_at: x.at }); have.add(x.raw); d.out(`queued: ${x.raw}\n`); }
      writeQueue(d.lokiDir, items);
      return items;
    });
    d.err(`loki queue: the Control Plane work queue did not take ${rest.map((x) => x.ref).join(", ")} (${r.status === 0 ? `no answer: ${String(r.body.error)}` : `HTTP ${r.status}${typeof r.body.error === "string" ? ` ${r.body.error}` : ""}`}); added to the file queue (${queuePath(d.lokiDir)})\n`);
    d.out(`${added + rest.length} added, ${items.length} in the file queue\n`);
    return 0;
  }
  const open = await openItems(cp, repo);
  d.out(`${added} added, ${typeof open === "string" ? "?" : open.length} in queue (Control Plane ${cp.url})\n`);
  return 0;
}

/** Goals another person held that are now this person's to start. A Hub without this list ignores the question, so only a marked answer is read. */
async function handedLines(cp: Cp, d: QueueDeps): Promise<void> {
  const r = await cp.call("GET", "/v1/queue/items?handed_to=me").catch(() => null);
  if (r?.status !== 200 || r.body.handed_to !== "me") return;
  for (const it of (r.body.items as (CpItem & { handover: { from: string; by: string; reason?: string } })[]) ?? [])
    d.out(`Handed to you: ${it.repo} (${it.id}), from ${it.handover.from} by ${it.handover.by}${it.handover.reason ? `: ${it.handover.reason}` : ""}. Start it from the Hub and approve it again.\n`);
}

async function controlList(cp: Cp, d: QueueDeps, json: boolean, repo: string | null): Promise<number> {
  const starts = await openItems(cp, repo);
  if (typeof starts === "string") { d.err(`loki queue list: the Control Plane work queue answered ${starts}\n`); return 1; }
  if (json) { d.out(JSON.stringify(starts.map((it) => it.ref)) + "\n"); return 0; }
  await handedLines(cp, d);
  const goals = await openItems(cp, repo, "queued,leased", "goal");
  if (typeof goals === "string") { d.err(`loki queue list: the Control Plane goal queue answered ${goals}\n`); return 1; }
  const items = goals.length ? [...starts, ...goals].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)) : starts;
  if (items.length === 0) { d.out(`queue is empty (Control Plane ${cp.url})\nnext: loki queue add <issue...>  (owner/repo#N, #N or an issue URL)\n`); return 0; }
  const now = d.now();
  const expired = (item: CpItem) => item.state === "leased" && goalRecoveryHold(item) &&
    !!item.lease_expires_at && Date.parse(item.lease_expires_at) <= now.getTime();
  const rows = items.map((it) => ({ id: it.ref, age: formatAge(it.created_at, now), status: expired(it) ? "expired" :
    it.state === "leased" ? "running" : it.ending === "held" ? "held" : it.state, item: it.id }));
  const w = Math.max(2, ...rows.map((r) => r.id.length)), aw = Math.max(3, ...rows.map((r) => r.age.length)), sw = Math.max(6, ...rows.map((r) => r.status.length));
  d.out(`${"ID".padEnd(w)}  ${"AGE".padEnd(aw)}  ${"STATUS".padEnd(sw)}  ITEM\n`);
  for (const r of rows) d.out(`${r.id.padEnd(w)}  ${r.age.padEnd(aw)}  ${r.status.padEnd(sw)}  ${r.item}\n`);
  for (const it of items) {
    if (expired(it)) d.out(`${it.ref}: original worker lease expired; completion is unconfirmed. ${reviewGoalItem}\n`);
    else if (goalRecoveryHold(it) && it.ending === "held") d.out(`${it.ref}: held for original-worker review. ${reviewGoalItem}\n`);
    else if (it.provider_review && it.state === "leased") d.out(`${it.ref}: lease expired, review the provider receipt (loki queue unhold ${it.id} --reconcile)\n`);
    else if (it.ending === "held" && it.held_reason) d.out(`${it.ref}: held: ${it.held_reason}  (loki queue unhold ${it.id}${it.provider_reconciliation ? " --reconcile" : ""})\n`);
    else if (it.ending === "not_now" && it.not_before) d.out(`${it.ref}: not now; back about ${it.not_before}\n`);
  }
  const running = rows.filter((r) => r.status === "running").length;
  const expiredCount = rows.filter(r => r.status === "expired").length;
  d.out(`${rows.length - running - expiredCount} queued, ${running} running${expiredCount ? `, ${expiredCount} expired worker leases` : ""} (Control Plane ${cp.url})\n`);
  return 0;
}

/** `loki queue unhold <item id>`: a person puts a held item back in the queue (the Hub clears its hold, its not-now time and its losses, and records who). */
async function controlUnhold(cp: Cp, rest: readonly string[], d: QueueDeps): Promise<number> {
  const id = rest[0];
  const reconcile = rest[1] === "--reconcile";
  if (!id || rest.length !== (reconcile ? 2 : 1) || id.startsWith("-")) { d.err("usage: loki queue unhold <item id> [--reconcile]   (the id is the last column of loki queue list)\n"); return 2; }
  const shown = await cp.call("GET", `/v1/queue/items/${encodeURIComponent(id)}`).catch(() => null);
  const item = shown?.body.item as CpItem | undefined;
  if (shown?.status !== 200 || item?.id !== id) {
    d.err("The Hub did not confirm the requested queue item. No release requested.\n");
    return 1;
  }
  if (goalRecoveryHold(item)) {
    d.err(`${id}: goal assignment held. ${reviewGoalItem} No release requested.\n`);
    return 1;
  }
  if (reconcile) {
    if (item.provider_reconciliation !== true || (item.ending !== "held" && item.provider_review !== true)) {
      d.err("The Hub did not confirm a held provider operation. No reconciliation requested.\n");
      return 1;
    }
  }
  const r = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(id)}/unhold`, reconcile ? { reconcile: true } : {}).catch((e) => ({ status: 0, body: { error: e instanceof Error ? e.message : String(e) } as Record<string, unknown> }));
  if (r.status === 409) {
    const why = r.body.code === "reconciliation_required" ? "requires review of the original work. No item was released." : "is not held";
    d.err(`loki queue unhold: ${id} ${why}\n`);
    return 1;
  }
  if (r.status !== 200) { d.err(`loki queue unhold: the Control Plane answered ${r.status === 0 ? "nothing" : `HTTP ${r.status}`}${typeof r.body.error === "string" ? `: ${r.body.error}` : ""}\n`); return 1; }
  const it = r.body.item as { id?: string; ref?: string; state?: string; result?: { outcome?: string } } | undefined;
  if (reconcile && it?.id === id && it.state === "cancelled" && it.result?.outcome === "permanently_voided") {
    d.out(`${it.ref ?? id}: provider confirmed permanent void. No settlement. Operation reserved. Do not retry.\n`);
    return 3;
  }
  if (reconcile && (it?.id !== id || it.state !== "done")) {
    d.err("The Hub did not confirm a settled provider receipt. Check the held item.\n");
    return 1;
  }
  d.out(`${it?.ref ?? id}: ${reconcile ? "provider receipt confirmed, operation closed" : "back in the queue"}\n`);
  return 0;
}

/** remove and clear cancel queued items only; a running item is named and left to its worker. */
async function controlRemove(cp: Cp, refs: readonly string[] | null, d: QueueDeps, repo: string | null): Promise<number> {
  const want: string[] = [];
  if (refs !== null) {
    if (refs.length === 0) { d.err("usage: loki queue remove <issue...>   (owner/repo#N, #N, N or a GitHub issue URL)\n"); return 2; }
    for (const r of refs) {
      const n = normalizeRef(r);
      if (!n) { d.err(`loki queue remove: not an issue reference: ${r}\n`); return 2; }
      want.push(qualify(n, repo).ref);
    }
  }
  const items = await openItems(cp, repo);
  if (typeof items === "string") { d.err(`loki queue: the Control Plane work queue answered ${items}\n`); return 1; }
  let removed = 0;
  const targets = refs === null ? items : items.filter((it) => want.includes(it.ref));
  for (const ref of refs === null ? [] : [...new Set(want)]) if (!items.some((it) => it.ref === ref)) d.out(`not queued: ${ref}\n`);
  for (const it of targets) {
    if (it.state === "leased") { d.out(`running, not removed: ${it.ref} (${it.id})\n`); continue; }
    const r = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(it.id)}/cancel`, {});
    if (r.status === 200) { removed++; if (refs !== null) d.out(`removed: ${it.ref}\n`); }
    else d.out(`not removed: ${it.ref} (HTTP ${r.status})\n`);
  }
  const left = await openItems(cp, repo);
  d.out(`${removed} removed, ${typeof left === "string" ? "?" : left.length} left\n`);
  return 0;
}

/** GAP-PODS: whether a `loki queue work` worker takes start items of every repository (--any-repo, or LOKI_QUEUE_ANY_REPO=1). Never for
 *  `loki queue run` (it drains this checkout's items) or a campaign worker (it already takes every repository's task items). */
export function anyRepoOn(args: readonly string[], o: { drain: boolean; task?: boolean; env: NodeJS.ProcessEnv }): boolean {
  if (o.drain || o.task) return false;
  return args.includes("--any-repo") || /^(1|on|true|yes)$/i.test((o.env.LOKI_QUEUE_ANY_REPO ?? "").trim());
}

/** GAP-PODS: the brief text of a brief start item (ref brief:<hash>, request.brief), checked as the store checks it; null for any other item. */
export function queueBrief(item: { kind: string; ref: string; request: Record<string, unknown> | null }): string | null {
  if (item.kind !== "start" || !/^brief:[0-9a-f]{16}$/.test(item.ref)) return null;
  const b = item.request?.brief;
  return typeof b === "string" && b.trim() !== "" && b.length <= 8000 && !b.trim().startsWith("-") && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(b) ? b.trim() : null;
}

/** Only the Hub's current lease response can opt this exact brief into extra evidence collection. */
export function feedbackTestEnv(item: CpItem, pin: unknown): NodeJS.ProcessEnv {
  return typeof pin === "string" && queueBrief(item) && feedbackTestPin(item) === pin ? { LOKI_RECORD_PRIOR_TEST: "1" } : {};
}

/** GAP-PODS: the folder another repository's item runs from: <lokiDir>/queue-items/<item id>, empty for an issue (the run then works in Loki's own
 *  copy of the repository), a clone of the item's repository for a brief. The clone keeps the environment credential helper so the run can push. */
export function itemPlace(lokiDir: string, item: { id: string; repo: string | null }, brief: string | null, env: NodeJS.ProcessEnv, spawn: typeof Bun.spawnSync = Bun.spawnSync): { cwd: string } | { fail: string } {
  if (!item.repo || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(item.repo)) return { fail: "the item names no GitHub repository; not run" };
  const cwd = join(lokiDir, "queue-items", item.id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120));
  try { mkdirSync(cwd, { recursive: true }); } catch (e) { return { fail: `could not make the folder ${cwd}: ${e instanceof Error ? e.message : String(e)}` }; }
  if (brief === null) return { cwd };
  if (existsSync(join(cwd, ".git"))) return { cwd }; // a retried item: the clone from its earlier attempt
  if (readdirSync(cwd).length > 0) return { fail: `the folder ${cwd} is not empty and is not a clone; not run` };
  const cred = envCredential(env), helper = ["-c", "credential.helper=", "-c", `${cred.key}=${cred.value}`];
  const r = spawn(["git", ...helper, "clone", "--quiet", hostUrl(`${item.repo}.git`, env), cwd], { stdout: "pipe", stderr: "pipe", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 15 * 60_000 });
  if (r.exitCode !== 0) return { fail: `could not clone ${item.repo} (git said: ${String(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 300) || `exit ${r.exitCode}`}); give the worker a git credential that can read it (${tokenVars(ghHost(env) ?? GITHUB, env)[1] ?? "GITHUB_TOKEN"})` };
  spawn(["git", "-C", cwd, "config", cred.key, cred.value], { stdout: "pipe", stderr: "pipe", env });
  return { cwd };
}

/** Fleet lane 5: a leased part item made ready to run exactly as the driver runs a local part. The worker keeps one clone per origin under
 *  <lokiDir>/parts/<16 hex of the origin URL> (made once, fetched each time), fetches the attempt branch, and cuts a managed worktree from the tip it
 *  fetched (that tip is what the push later compares against). The part's issue file goes beside the record; the env is the driver's (partRunEnv). */
export interface PartPrep { wt: string; runId: string; fetched: string; slice: string; logName: string; env: NodeJS.ProcessEnv; origin: string; names: { key: string; branch: string; evidence: string }; ident: string[]; record: string; git: string }
export async function preparePart(item: { id: string; ref: string; request: Record<string, unknown> | null }, lokiDir: string, env: NodeJS.ProcessEnv): Promise<PartPrep | { fail: string }> {
  const { PART_REF_RE, partOriginOk } = await import("../../../packages/control-plane/src/server/routes/queue.ts");
  const ir = await import("./issues_run.ts"), gi = await import("../util/group_integrate.ts"), { partRunEnv } = await import("../plan/driver.ts"), rq = item.request ?? {}, m = PART_REF_RE.exec(item.ref);
  const { validOrderContext } = await import("../util/context_pack.ts");
  const issue = rq.issue as { title?: unknown; body?: unknown; order_context?: unknown } | undefined, runId = rq.run_id, origin = rq.origin;
  if (!m || !partOriginOk(origin) || typeof runId !== "string" || !/^e10-[A-Za-z0-9-]{1,80}$/.test(runId) || typeof rq.slice !== "string" || typeof issue?.title !== "string" || typeof issue.body !== "string" || (issue.order_context !== undefined && !validOrderContext(issue.order_context, issue.title, m[2])) || typeof rq.provider !== "string") return { fail: "not a part item this worker can run (its ref or request is malformed); not run" };
  const bc = await import("../e10ext/budget_cap.ts"), limit = bc.parseCapUsd(rq.budget), ownLimit = bc.parseCapUsd(env.LOKI_BUDGET_LIMIT);
  if (rq.budget !== undefined && limit === null) return { fail: "the part's cost limit cannot be read; not run" };
  const names = gi.attemptNames(m[1]!, m[2]!, Number(m[3])), clone = join(lokiDir, "parts", createHash("sha256").update(origin).digest("hex").slice(0, 16));
  const cred = envCredential(env), github = origin.startsWith(hostUrl("", env)), helper = github ? ["-c", "credential.helper=", "-c", `${cred.key}=${cred.value}`] : [];
  const git = (args: string[], cwd?: string) => Bun.spawnSync(["git", ...(cwd ? ["-C", cwd] : []), ...helper, ...args], { stdout: "pipe", stderr: "pipe", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 15 * 60_000 });
  const why = (r: ReturnType<typeof git>): string => String(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 300) || `exit ${r.exitCode}`;
  if (!existsSync(join(clone, ".git"))) {
    try { mkdirSync(join(lokiDir, "parts"), { recursive: true }); } catch (e) { return { fail: `could not make ${join(lokiDir, "parts")}: ${e instanceof Error ? e.message : String(e)}` }; }
    const c = git(["clone", "--quiet", "--no-checkout", "--", origin, clone]);
    if (c.exitCode !== 0) return { fail: `could not clone the part's origin (git said: ${why(c)}); give the worker a git credential that can read and push it` };
    if (github) git(["config", cred.key, cred.value], clone);
  }
  const local = `refs/loki/parts/${names.branch.replace(/^loki\//, "")}`, f = git(["fetch", "--quiet", "--no-tags", "--", origin, `+refs/heads/${names.branch}:${local}`], clone);
  if (f.exitCode !== 0) return { fail: `could not fetch the attempt branch ${names.branch} (git said: ${why(f)})` };
  const fetched = String(git(["rev-parse", "--verify", "-q", `${local}^{commit}`], clone).stdout ?? "").trim();
  if (!/^[0-9a-f]{40,64}$/.test(fetched)) return { fail: `the attempt branch ${names.branch} names no commit` };
  const mb = ir.checkoutBase(clone, env), idn = ir.managedIdentity(mb);
  if (!idn.ok) return { fail: idn.error };
  let wt: string; try { wt = ir.makeWorktrees(clone, { managed: mb }).create(runId, fetched); } catch (e) { return { fail: `could not make the part's worktree: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}` }; }
  const file = join(mb.record, "parts", `${runId}.json`);
  try { mkdirSync(join(mb.record, "parts"), { recursive: true }); writeFileSync(file, JSON.stringify({ title: issue.title, body: issue.body, order_context: issue.order_context }, null, 2) + "\n"); } catch (e) { return { fail: `could not write the part's issue file: ${e instanceof Error ? e.message : String(e)}` }; }
  // what is left of the goal's cost limit, or this worker's own limit when that is lower
  const partEnv = { ...partRunEnv(bc.groupEnv({ ...idn.env }, limit === null ? 0 : Math.min(limit, ownLimit ?? limit)), { progId: `prog-${m[1]}`, key: m[1]!, provider: rq.provider }), [ir.PRESET_RUN_ENV]: runId, LOKI_E10_ISSUE_JSON: file };
  return { wt, runId, fetched, slice: rq.slice, logName: `program-${m[1]}-${m[2]}-${m[3]}`, env: partEnv, origin, names, ident: ["-c", `user.name=${idn.name}`, "-c", `user.email=${idn.email}`], record: mb.record, git: mb.git };
}
/** Fleet lane 5: whether a part's run is waiting on its provider so that the part should be handed back, read from the run's own event log: it waits
 *  out a usage limit now (with the reset time the provider gave), or it lost the provider and the try after the wait did not reach it either (one short
 *  loss is waited out in place, in the same session). The try is measured as machine.ts does: one longer than the wait before it reached the provider. */
export async function providerWaitOf(wt: string, runId: string): Promise<{ waiting: boolean; resetsAt: string | null; kind: "usage_limit" | "provider_away" }> {
  const evs = (await import("../engine10/events.ts")).readEvents(join(wt, ".loki", "runs", runId, "events.jsonl"));
  const isWait = (e: (typeof evs)[number] | undefined, reason: string): boolean => (e?.type as string) === "session.waiting" && e?.data?.["reason"] === reason;
  const real = evs.filter((e) => !(isWait(e, "provider_away") && e.data?.["heartbeat"] === true)), now = real.at(-1);
  if (isWait(now, "provider_away")) {
    const before = real.slice(0, -1).findLast((e) => (e.type as string) === "session.waiting");
    const tried = Date.parse(String(now?.ts)) - Date.parse(String(before?.data?.["tries_again_at"]));
    return { waiting: isWait(before, "provider_away") && !(tried > Number(before?.data?.["wait_s"]) * 1000), resetsAt: null, kind: "provider_away" };
  }
  const w = evs.findLast((e) => isWait(e, "usage_limit")), at = w?.data?.["resets_at"];
  return { waiting: !!w && evs.at(-1) === w, resetsAt: typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : null, kind: "usage_limit" };
}
/** Fleet lane 5: after a part's run on this worker: its run folder as an evidence commit on the work, both pushed by compare-and-swap (at least once,
 *  safe to repeat), and the copy of the run kept in this worker's record. The worker never merges into the program branch and never labels the program:
 *  the driver reads the receipt from what was pushed. lost: another holder moved the attempt branch, so this worker must not complete the item. */
export async function pushPart(pp: PartPrep, env: NodeJS.ProcessEnv, token?: string /* the Hub's */): Promise<{ ok: true; head: string; evidence: string } | { ok: false; lost: boolean; why: string }> {
  const gi = await import("../util/group_integrate.ts"), ir = await import("./issues_run.ts");
  const runDir = join(pp.wt, ".loki", "runs", pp.runId);
  if (!existsSync(join(runDir, "events.jsonl"))) return { ok: false, lost: false, why: "the part's run did not start (no event log); nothing to push" };
  const head = String(Bun.spawnSync(["git", "-C", pp.wt, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" }).stdout ?? "").trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) return { ok: false, lost: false, why: "the part's worktree has no commit" };
  const pr = await import("../engine10/stages/pr.ts"), scan = await pr.scanBeforePush({ repoDir: pp.wt, base: pp.fetched, ref: head, branch: pp.names.branch }); // PUSH-SCAN: the part's work against the tip this worker fetched
  if (scan.refusal) return { ok: false, lost: false, why: (await import("../engine10/stages/seal.ts")).secretPushLine({ ...scan.refusal, command: `git push origin ${head}:refs/heads/${pp.names.branch}` }) };
  if (scan.note) process.stderr.write(pr.pushScanNoteLine(scan.note, pp.names.branch));
  const ev = await gi.evidenceCommit(pp.wt, pp.runId, head, pp.ident, withheldKey(token, pp.runId));
  if ("why" in ev) return { ok: false, lost: false, why: ev.why };
  let last: Awaited<ReturnType<typeof gi.pushAttemptResult>> = { ok: false, lost: false, why: "not pushed" };
  for (let k = 0; k < 3 && !last.ok && !last.lost; k++) last = await gi.pushAttemptResult(pp.wt, pp.origin, pp.names, pp.fetched, head, ev.sha, env);
  if (!last.ok) return last;
  ir.copyRun(pp.record, runDir, pp.runId); // this worker's own trail; the evidence on origin is what the driver reads
  return { ok: true, head, evidence: ev.sha };
}

/** #1030: the directions people gave in the Hub for the run this item is, put where the run reads them. What it could not place yet comes again. */
async function notesIn(said: unknown, itemLoki: string, env: NodeJS.ProcessEnv): Promise<{ id: string; why?: string }[]> {
  const done: { id: string; why?: string }[] = [];
  for (const n of (Array.isArray(said) ? said : []).filter(isNote)) {
    const at = existsSync(join(itemLoki, "runs", n.run)) ? itemLoki : await work.folderOfRun(itemLoki, n.run, env).then((f) => (f === null ? null : join(f, ".loki")));
    const r = at === null ? "later" : deliverNote(at, n);
    if (r === "later") continue;
    done.push(r === "done" ? { id: n.id } : { id: n.id, why: r.why });
  }
  return done;
}
/** #956: who answered, for the run's own record (util/run_outputs.ts ANSWERED_BY_ENV). */
function answeredByEnv(item: { kind: string; request: Record<string, unknown> | null }): NodeJS.ProcessEnv {
  const who = item.kind === "answer" ? stopOrderOf(item.request) : null;
  return who ? { LOKI_ANSWERED_BY: JSON.stringify(who) } : {};
}

/** Writes the end of a held item's run that was stopped while no process of it was left, and marks it to be sent to the Hub. */
async function closeStopped(d: QueueDeps, item: CpItem, stop: StopOrder, env: NodeJS.ProcessEnv): Promise<void> {
  const named = /^(?:run|answer):(e10-[A-Za-z0-9-]+)$/.exec(item.ref)?.[1];
  const at = named ? await work.folderOfRun(d.lokiDir, named, env) : null;
  const ran = named ? (at ? { runId: named, repoDir: at } : null) : await work.runOfItem(d.lokiDir, item.id, env).catch(() => null);
  if (!ran) return;
  const runDir = join(ran.repoDir, ".loki", "runs", ran.runId);
  try {
    if (work.endStopped(runDir, ran.runId, stop)) d.err(`loki queue work: ${item.ref} (${item.id}): ${stopWords(stop)} while this runner was not there; its record says so\n`);
  } catch (e) { d.err(`loki queue work: could not write the end of run ${ran.runId}: ${e instanceof Error ? e.message : String(e)}\n`); }
  work.noteToShip(d.lokiDir, ran.runId, runDir, ran.repoDir);
}

/** #955: the items a worker of this folder held when it was killed, for as long as their leases are still this runner's: whatever it left running is ended in
 *  order first, so the run is never worked on twice. An item whose lease is gone is forgotten; the queue gives it out again. */
/** Section 4: the one place a body that names a lease is built: the token, and the epoch the lease answer gave when it gave one. */
export const leased = (token: string, epoch: number | undefined, more: Record<string, unknown> = {}): Record<string, unknown> => ({ lease_token: token, ...(epoch === undefined ? {} : { lease_epoch: epoch }), ...more });

/** Whether the Hub answered about the item itself. No answer, a server error, a refused token or a rate limit says nothing about it, so
 *  what this runner holds or still has to tell is kept. */
const aboutItem = (status: number): boolean => status !== 0 && status < 500 && status !== 401 && status !== 403 && status !== 429;
/** Names one lease's finish, so the same end sent again after a lost reply is confirmed by the Hub and not refused. */
const finishId = (itemId: string, epoch: number | undefined): Record<string, string> =>
  epoch === undefined ? {} : { operation_id: createHash("sha256").update(JSON.stringify(["loki.queue.finish/1", itemId, epoch])).digest("hex") };

/** The Hub's own sentence when the start check refused a run under a cap that also has money set aside (control-plane db/caps.ts): tried again, not this
 *  item's failure. It stays the item's reason, since the cap may be spent for good and may need an admin: a run that only has to wait (wait: true) never
 *  ends this way, it waits inside the start check (e10ext/budget_cap.ts holdSpend). */
const CAP_PROMISED = /^(?:loki: )?run not started: (.*set aside for runs that have not reported.*)$/m;

async function takeBack(cp: Cp, d: QueueDeps, leaseSec: number, graceMs: number, env: NodeJS.ProcessEnv) {
  const out: { item: CpItem; lease_token: string; lease_epoch?: number; prior_test_request?: unknown }[] = [];
  for (const h of work.abandoned<CpItem>(d.lokiDir)) {
    if (goalOnlyItem(h.item)) continue;
    if (h.end) { // finished before the restart: only its end was still to be told
      const r = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(h.item.id)}/${h.end.how}`, h.end.body).catch(() => ({ status: 0 }));
      if (aboutItem(r.status)) work.dropHeld(d.lokiDir, h.item.id);
      continue;
    }
    let r: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
    try { r = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(h.item.id)}/heartbeat`, leased(h.lease_token, h.lease_epoch, { lease_seconds: leaseSec })); } catch { /* the Hub did not answer: kept for the next start */ }
    const stopped = r.status === 409 && r.body.state === "cancelled" ? stopOrderOf(r.body.stop) : null; // #958: stopped while this runner was down: its run still ends with who stopped it
    if (stopped) try { writeControlFile(work.stopFile(d.lokiDir, h.item.id), "cancel", stopped); } catch { /* a run left alive is ended all the same; its end then names no one */ }
    if (await work.endLeftover(h, graceMs)) d.err(`loki queue work: ended the run the last worker left running for ${h.item.ref} (${h.item.id})\n`);
    if (stopped) await closeStopped(d, h.item, stopped, env);
    if (r.status === 200) {
      d.err(`loki queue work: going on with ${h.item.ref} (${h.item.id}), which this runner held when it stopped\n`);
      out.push({ item: h.item, lease_token: h.lease_token, prior_test_request: r.body.prior_test_request, ...(h.lease_epoch === undefined ? {} : { lease_epoch: h.lease_epoch }) });
    } else if (aboutItem(r.status)) work.dropHeld(d.lokiDir, h.item.id);
  }
  return out;
}

/** `loki queue work` (and `loki queue run` with the switch on): lease an item of this repository, run it with the same runner `loki queue run`
 *  uses, heartbeat while it runs, then complete it (exit 0) or fail it. drain: stop when nothing is left (run); once: at most one item (the Helm
 *  serverless consumer); else poll until SIGINT or SIGTERM. A signal stops the run's child and leaves the item leased: its lease expires and the
 *  item returns to the queue (attempts + 1), so it is never lost and never run twice at once. A lease lost while running (cancelled, or expired
 *  and taken) stops the child the same way. The store's caps (overall and per repository) decide how many run at once across every worker. */
async function controlWork(cp: Cp, args: readonly string[], d: QueueDeps, repo: string | null, o: { drain: boolean; ci: ControlInject; env: NodeJS.ProcessEnv; task?: boolean; workerPin?: WorkerIdentity }): Promise<number> {
  // B2 task mode (`loki queue campaign work`): leases campaign task items of any repository; each item's checkout lock is taken after the lease,
  // in that checkout, and a held lock hands the item back. Every other line below is the B1 worker unchanged.
  const name = o.task ? "campaign work" : o.drain ? "run" : "work", leaseKind = o.task ? "task" : "start";
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--no-pr" || a.startsWith("--max-total-cost=") || (!o.drain && a === "--once") || (!o.drain && !o.task && a === "--any-repo")) continue;
    if (a === "--max-total-cost") { i++; continue; }
    const guess = suggestWord(a.split("=")[0] as string, o.drain ? QUEUE_RUN_FLAGS : QUEUE_WORK_FLAGS);
    d.err(`loki queue ${name}: unknown argument '${a}'${guess ? ` (did you mean '${guess}'?)` : ""}\n`);
    return 2;
  }
  const pr = !args.includes("--no-pr"), once = !o.drain && args.includes("--once");
  // GAP-PODS: --any-repo (or LOKI_QUEUE_ANY_REPO=1) makes a `loki queue work` worker take start items of every repository, not only its checkout's.
  // An item of another repository runs from an empty folder of its own (an issue: Loki's own copy of that repository, as any `loki start owner/repo#N`
  // outside a checkout does) or from a fresh clone (a brief); one of this checkout's repository runs here as before.
  const anyRepo = anyRepoOn(args, o);
  const cap = parseMaxTotalCost(args);
  if (cap !== null && Number.isNaN(cap)) { d.err(`loki queue ${name}: --max-total-cost needs a positive USD amount, e.g. --max-total-cost 5\n`); return 2; }
  const leaseSec = itemLeaseSec(o.env.LOKI_QUEUE_LEASE_SEC, d.err);
  const pollMs = itemPollMs(o.env.LOKI_QUEUE_POLL_SEC);
  const sleep = o.ci.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const owner = (o.ci.owner ?? `${hostname()}:${process.pid}:loki-queue-${name}`).slice(0, 200);
  // A signal stops leasing and stops the current run; the item stays leased until its lease expires.
  const stop = new AbortController();
  let stopReason: string | null = null;
  const onSig = (sig: string) => () => { if (!stop.signal.aborted) { stopReason = sig; stop.abort(); } };
  const sigs: [NodeJS.Signals, () => void][] = o.ci.stop ? [] : [["SIGINT", onSig("SIGINT")], ["SIGTERM", onSig("SIGTERM")]];
  for (const [s, f] of sigs) process.on(s, f);
  o.ci.stop?.addEventListener("abort", onSig("stop"), { once: true });
  const started = d.now(), rows: DigestRow[] = [];
  let spent = 0, last = 0, held: string | null = null, end: string | null = null, busy = 0;
  const lockId = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  // HUB-QUEUE: a start worker leases start and answer items; a Hub older than answer items refuses that list (400), and the worker then leases start only
  let leaseKinds: string[] = o.task ? ["task"] : ["start", "answer", "part", "scan", "look", "proof"]; // fleet lane 5: part items too (one attempt of a program part whose driver runs elsewhere); known holes: scan items, which only a worker of this release asks for by name
  const pick = (body: object) => o.workerPin
    ? cp.call("POST", "/v1/queue/lease-pinned", { ...body, worker_identity: o.workerPin })
    : cp.call("POST", "/v1/queue/lease", body);
  let lastHolder: string | null = null, taskLoki: string | null = null;
  // Runner registry: with LOKI_CONTROL_URL set, or a discovered Hub on a loopback address (RELEASE C), the worker reports itself (capacity 1, the item it holds) on its own timer, idle included; else nothing
  const discovered = runnerReportsOn(o.env) ? null : await import("../../../packages/control-plane/src/shipper/discover.ts").then((m) => m.discoverControlUrl(o.env)).catch(() => null);
  // A lost sign-in to the model provider: while set, the worker leases nothing and asks the provider's command line at every poll. `cleared` is the
  // answer that ended the last wait; a try that fails the same way on it, with nothing closed between, is not believed a second time (no circle).
  let signIn: { since: string } | null = null, cleared: string | null = null, distrusted: string | null = null;
  const lostSignIn = (): void => {
    distrusted = cleared;
    signIn = { since: d.now().toISOString() };
    if (!o.drain) d.err("loki queue work: this runner lost its sign-in to the model provider; it takes no work until it is signed in again (it asks every poll)\n");
  };
  const askable = (provider: unknown): boolean => String(provider || o.env.LOKI_PROVIDER || "claude") === "claude"; // the one command line that can say whether it is signed in
  const reportsOn = !!runnerReportsOn(o.env, discovered), stopReports = reportsOn ? startWorkerReports({ env: o.env, holding: () => (held ? 1 : 0), waits: () => (signIn ? "sign_in" : null), discovered, fetchImpl: o.ci.fetchImpl }) : null;
  let endBeat: (() => void) | null = null; // stops the beat of the item in hand: its timer, its stop-step timer and its abort listener
  let cred: LeaseCredentialUse | null = null; // the credentials of the lease in hand (runner/github_token.ts)
  const revoked: Promise<void>[] = [];
  const dropCred = (): void => { if (cred) revoked.push(cred.end()); cred = null; };
  const free = (): void => { // this item is not ours any more: finished, handed back or lost
    dropCred();
    endBeat?.();
    endBeat = null;
    if (held !== null && !o.task) work.dropHeld(d.lokiDir, held);
    held = null;
  };
  const hubToken = hubHeaders(o.env, cp.url).authorization?.replace(/^Bearer /, "");
  const ship = (): Promise<string[]> => work.shipPending(d.lokiDir, cp.url, hubToken, o.ci.fetchImpl).catch(() => []);
  const authEnv = { ...(await import("../runner/providers.ts")).userAuthSettings(o.env).env, ...o.env };
  const back = o.task || o.drain ? [] : await takeBack(cp, d, leaseSec, queueKillGraceMs(o.env.LOKI_QUEUE_KILL_GRACE_SEC), o.ci.env ?? process.env);
  if (!o.task) await ship();
  try {
    while (!stop.signal.aborted) {
      if (signIn && o.drain) { end = "this runner lost its sign-in to the model provider; sign in, then run it again"; break; } // a run that ends by itself never waits for a person
      if (signIn) {
        const a = o.ci.loginAnswer ? o.ci.loginAnswer() : (await import("./doctor.ts")).claudeAuthStatusAnswer("claude", work.runEnvOf(o.ci.env ?? process.env, authEnv));
        const mark = `${a.loggedIn} ${a.method ?? ""} ${a.expiresAt ?? ""}`;
        if (a.loggedIn !== "yes") distrusted = null;
        if (a.loggedIn !== "yes" || mark === distrusted) {
          await Promise.race([sleep(pollMs), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
          continue;
        }
        signIn = null; cleared = mark;
        d.err("loki queue work: signed in again; taking work\n");
      }
      const again = back.shift() ?? null; // #955: an item this runner held before it was restarted, its lease still ours
      if (cap !== null && spent >= cap) { end = `total cost cap $${cap.toFixed(2)} reached (spent $${spent.toFixed(2)})`; break; }
      // Ask the store whether anything of this repository waits before asking the usage governor, so an idle worker never reads usage.
      let waiting = true;
      if (!again) try {
        // queued items, or a lease that has expired (a lease call sweeps it back to the queue); a page of 50 covers the leased ones (the caps)
        // HUB-QUEUE: a start worker also takes answer items, so it asks for every kind of its repository and counts start and answer
        const qs = new URLSearchParams({ state: "queued,leased", ...(o.task ? { kind: leaseKind } : {}), limit: "50", ...(repo && !anyRepo ? { repo } : {}) });
        const w = await cp.call("GET", `/v1/queue/items?${qs}`);
        const nowIso = new Date().toISOString();
        if (w.status === 200) waiting = ((w.body.items as CpItem[]) ?? []).some((it) => leaseKinds.includes(it.kind) && !goalOnlyItem(it) && !it.held_reason && (it.state === "queued" || (it.lease_expires_at !== null && it.lease_expires_at <= nowIso))) || Number(w.body.total) > 50;
      } catch { /* the lease below reports a store that does not answer */ }
      if (!waiting) {
        if (o.drain || once) break;
        if (!o.task) await ship();
        // An enrolled worker with nothing to take still says it is ready, so the Hub can count it as free. Nothing is leased.
        if (o.workerPin || hubToken?.startsWith("lkt_")) await pick({ owner, kinds: [...leaseKinds, "idle"], can: ["tries", "split"], ...(anyRepo ? {} : { repo }), lease_seconds: leaseSec }).catch(() => null);
        await Promise.race([sleep(pollMs), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      const g = await d.governor();
      if (g.hold && !again) {
        if (o.drain || once) { end = `governor hold: ${g.reason}`; break; }
        d.err(`loki queue work: governor hold (${g.reason}); waiting\n`);
        await Promise.race([sleep(pollMs * 6), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      // review S4: take this checkout's lock before leasing; while another worker holds it, wait (never lease, never fail an item)
      // GAP-PODS: an any-repository worker takes no checkout lock (pods sharing one /workspace would otherwise run one item at a time); its items run
      // in folders of their own
      const holder = o.task || anyRepo || again ? null : takeCheckoutLock(d.lokiDir, lockId, d.now());
      if (holder !== null) {
        if (holder !== lastHolder) { d.err(`loki queue ${name}: waiting: this checkout's queue lock is held by ${holder}\n`); lastHolder = holder; }
        if (o.drain || once) { end = `another queue worker holds this checkout (${holder})`; if (once) last = 75; break; }
        await Promise.race([sleep(backoffMs(pollMs, ++busy)), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      lastHolder = null;
      let lr: { status: number; body: Record<string, unknown> };
      if (again) lr = { status: 200, body: again };
      else try {
        lr = await pick(o.task ? { owner, kinds: ["task"], lease_seconds: leaseSec } : { owner, kinds: leaseKinds, can: ["tries", "split"], ...(anyRepo ? {} : { repo }), lease_seconds: leaseSec });
        while (!o.workerPin && !o.task && lr.status === 400 && leaseKinds.length > 1) { leaseKinds = leaseKinds.includes("proof") ? leaseKinds.filter((k) => k !== "proof") : leaseKinds.includes("look") ? leaseKinds.filter((k) => k !== "look") : leaseKinds.includes("scan") ? leaseKinds.filter((k) => k !== "scan") : leaseKinds.length > 2 ? leaseKinds.slice(0, -1) : ["start"]; lr = await pick({ owner, kinds: leaseKinds, can: ["tries", "split"], ...(anyRepo ? {} : { repo }), lease_seconds: leaseSec }); }
      }
      catch (e) { lr = { status: 0, body: { error: e instanceof Error ? e.message : String(e) } }; }
      if (lr.status !== 200 || !(lr.body.item && lr.body.lease_token)) dropCheckoutLock(d.lokiDir, lockId);
      if (lr.status !== 200) {
        if (o.workerPin) { d.err("loki queue work-pinned: the pinned worker lease could not be confirmed\n"); return 1; }
        d.err(`loki queue ${name}: lease failed (${lr.status === 0 ? "no answer" : `HTTP ${lr.status}`}${typeof lr.body.error === "string" ? `: ${lr.body.error}` : ""})\n`);
        if (o.drain || once) { last = 1; break; }
        await Promise.race([sleep(pollMs), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      const item = lr.body.item as CpItem | null, token = lr.body.lease_token as string | undefined;
      const epoch = typeof lr.body.lease_epoch === "number" ? lr.body.lease_epoch : undefined;
      if (!item || !token) {
        const why = String(lr.body.reason ?? "empty");
        if (!o.task) await ship();
        if (o.drain || once) { if (why !== "empty") end = `nothing leased (${why})`; break; }
        await Promise.race([sleep(pollMs), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      // This runner has no provider connector. A mismatched Hub must never
      // turn a single-use operation into an ordinary retriable build.
      if (goalOnlyItem(item)) {
        dropCheckoutLock(d.lokiDir, lockId);
        d.err(`loki queue ${name}: the Hub returned a goal that requires work-goal. No work started.\n`);
        last = 1;
        break;
      }
      if (item.provider_reconciliation || item.request?.provider_operation_id !== undefined || item.request?.provider_payment !== undefined) {
        dropCheckoutLock(d.lokiDir, lockId);
        d.err(`loki queue ${name}: ${item.id} requires provider reconciliation. No work started.\n`);
        last = 1;
        break;
      }
      held = item.id;
      // Kept in the held record with the item, so a restart tells this lease's runs from an earlier lease's. A record from before this has none.
      const lease = item as typeof item & { lease_taken_at?: number };
      if (!again) lease.lease_taken_at = Date.now();
      if (!o.task) work.writeHeld(d.lokiDir, { item, lease_token: token, lease_epoch: epoch });
      const runAbort = new AbortController();
      let lost = false;
      const onStop = () => runAbort.abort();
      stop.signal.addEventListener("abort", onStop, { once: true });
      // review S5: a beat every third of the lease. A beat that is not answered is retried at the next one, but once the lease would run out
      // before the next beat with none answered since the last good one, the run is stopped: a worker cut off from the store never runs on past
      // its lease while another worker may already hold the item.
      const beatMs = Math.min(STOP_HEAR_S * 1000, Math.max(1000, Math.floor((leaseSec * 1000) / 3))); // #958: a stop is heard within STOP_HEAR_S
      let lastOk = Date.now(), cutOff = false;
      let stopped: StopOrder | null = null, stepEnd: ReturnType<typeof setTimeout> | null = null;
      /** #958: the item was stopped. The run is told who did it and may reach the end of its current step; then its processes are ended. */
      const stopRun = (order: StopOrder): void => {
        lost = true;
        stopped = order;
        clearInterval(hb);
        try { writeControlFile(work.stopFile(d.lokiDir, item.id), "cancel", order); } catch { /* the run is ended all the same; its record then names no one */ }
        stepEnd = setTimeout(() => runAbort.abort(), o.ci.stopStepMs ?? STOP_STEP_S * 1000);
      };
      let itemLoki = d.lokiDir, part: PartPrep | null = null, runFolder: string | null = null;
      let notesDone: { id: string; why?: string }[] = []; // #1030: the directions of the last heartbeat that are where the run reads them, said with the next one
      let waitSeen = null as Awaited<ReturnType<typeof providerWaitOf>> | null; // fleet lane 5: a part run that is waiting on its provider is stopped and handed back (A0.6), never held here
      // section 4: the count of checkpoint rows of the run's folder and the commit of the last one, when the file can be read (plain JSON lines; nothing imported from runner/ckpt)
      const checkpointOf = async (): Promise<{ checkpoint?: string; checkpoint_n?: number }> => {
        try {
          if (runFolder === null) {
            if (part) runFolder = join(part.wt, ".loki", "runs", part.runId);
            else { const ran = await work.runOfItem(d.lokiDir, item.id, o.ci.env ?? process.env); if (ran) runFolder = join(ran.repoDir, ".loki", "runs", ran.runId); }
          }
          if (runFolder === null) return {};
          const lines = readFileSync(join(runFolder, "checkpoints.jsonl"), "utf8").split("\n").filter((l) => l.trim());
          const c = (JSON.parse(lines[lines.length - 1] ?? "{}") as { commit?: unknown }).commit;
          return { checkpoint_n: lines.length, ...(typeof c === "string" && c ? { checkpoint: c } : {}) };
        } catch { return {}; }
      };
      const beat = async (): Promise<void> => {
        refreshCheckoutLock(itemLoki, lockId);
        if (!o.task) work.touchHeld(d.lokiDir, item.id);
        if (part && !waitSeen) { const w = await providerWaitOf(part.wt, part.runId); if (w.waiting) { waitSeen = w; runAbort.abort(); return; } }
        let okBeat = false;
        try {
          const h = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/heartbeat`, leased(token, epoch, { lease_seconds: leaseSec, ...(part ? { stage: "running" } : {}), ...(notesDone.length ? { notes_done: notesDone } : {}), ...(await checkpointOf()) }));
          if (h.status === 200 && !o.task && !part) notesDone = await notesIn(h.body.notes, itemLoki, o.ci.env ?? process.env).catch(() => []);
          if (h.status === 409 && h.body.state === "cancelled" && !o.task && !part && item.kind !== "proof") { stopRun(stopOrderOf(h.body.stop) ?? { by: "the Hub", from: "hub" }); return; }
          if (h.status === 409 || h.status === 404) { lost = true; runAbort.abort(); void cred?.end(); return; }
          okBeat = h.status === 200;
        } catch { /* unanswered */ }
        if (okBeat) { lastOk = Date.now(); return; }
        if (Date.now() - lastOk + beatMs > leaseSec * 1000) { cutOff = true; lost = true; runAbort.abort(); }
      };
      const hb = setInterval(() => { void beat(); }, beatMs);
      endBeat = () => { clearInterval(hb); if (stepEnd) clearTimeout(stepEnd); stop.signal.removeEventListener("abort", onStop); };
      runAbort.signal.addEventListener("abort", () => clearInterval(hb), { once: true }); // review 2 item 3: no beat once the run is being stopped
      void beat(); // the first beat goes out before any clone or fetch: the lease is not left to run down while the work is placed
      cred = await leaseCredentialsFor(cp.call, item.id, { lease_token: token, ...(epoch === undefined ? {} : { lease_epoch: epoch }) });
      d.err(`loki queue ${name}: ${item.id}: ${cred.note}\n`);
      if (cred.unknown) { // not known whether the Hub issues one: nothing is worked, and no attempt is counted
        try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/release`, leased(token, epoch, { ending: "not_now", reason: "the Hub did not answer for the lease's credentials" })); } catch { /* the lease expires */ }
        free(); dropCheckoutLock(d.lokiDir, lockId);
        if (once) { last = 75; break; }
        await Promise.race([sleep(backoffMs(pollMs, ++busy)), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
        continue;
      }
      const gitEnv = cred.apply(o.ci.env ?? process.env); // clones, fetches and pushes of this item only; never for a call to the Hub
      // known holes: a scan item reads the dependency files of this checkout, sends the result to the Hub and completes; no run, no clone
      if (!o.task && item.kind === "scan") {
        const sc = await (await import("./holes.ts")).scanItem({ url: cp.url, call: cp.call }, join(d.lokiDir, ".."), item.repo, gitEnv).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e), kind: "network" }));
        const end = sc.ok ? "complete" : "fail";
        if (!lost) { try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/${end}`, leased(token, epoch, sc.ok ? { result: sc.result } : { error: sc.error, failure_kind: sc.kind })); } catch { /* the lease expires */ } }
        d.err(`loki queue ${name}: ${item.id}: scan ${sc.ok ? "done" : `failed (${sc.kind}): ${sc.error}`}\n`);
        free(); dropCheckoutLock(d.lokiDir, lockId); last = sc.ok ? 0 : 1;
        if (once) break;
        continue;
      }
      // a check of a built run's app that a person asked for in the Hub: `loki app-proof run` in the run's folder. It is paid for, so it starts once.
      if (!o.task && item.kind === "proof") {
        const env = o.ci.env ?? process.env, run = String(item.request?.run ?? "");
        const place = await work.folderOfRun(d.lokiDir, run, env);
        const { modelEndpoint } = await import("../runner/providers.ts");
        const { endpointRefusal, setPolicy } = await import("../util/company_endpoints.ts");
        const { readRecord } = await import("../features/app_proof.ts");
        const checkEnv: NodeJS.ProcessEnv = work.runEnvOf(env, authEnv);
        setPolicy(checkEnv, (item.request?.policy ?? null) as Parameters<typeof setPolicy>[1]);
        let why: string | null = endpointRefusal(modelEndpoint("claude", checkEnv), checkEnv);
        if (why !== null) { /* the organisation does not send its code there */ }
        else if (place === null) why = "The runner that took this check does not hold the run's folder, so it could not check the app.";
        else if (again) why = "The runner restarted while this check ran, so it was not started again.";
        else await beat(); // a stop or a lost lease is heard before anything is paid for
        if (why === null && place !== null && !lost && !runAbort.signal.aborted) {
          const runDir = join(place, ".loki", "runs", run), startedAt = new Date().toISOString();
          const child = spawn(resolve(REPO_ROOT, "bin", "loki"), ["app-proof", "run", run], { cwd: place, env: cred.apply({ ...checkEnv, LOKI_DIR: join(place, ".loki") }), shell: false, detached: true, stdio: "ignore" });
          const kill = (): void => { if (child.pid && child.pid > 1) { try { process.kill(-child.pid, "SIGINT"); /* the signal app-proof answers by stopping the app it started */ } catch { /* already gone */ } } };
          runAbort.signal.addEventListener("abort", kill, { once: true });
          const code = await new Promise<number | null>((done) => { child.once("error", () => done(null)); child.once("exit", (c) => done(c)); });
          runAbort.signal.removeEventListener("abort", kill);
          if (runAbort.signal.aborted) why = "It was stopped before it was finished.";
          else if ((code === 0 || code === 1) && (readRecord(runDir)?.made_at ?? "") >= startedAt) { // a crash ends with 1 too, and leaves no new record
            work.noteToShip(d.lokiDir, run, runDir, place);
            await ship();
          } else why = code === null ? "The check could not be started on the runner." : "The check on the runner made no record.";
        }
        why ??= runAbort.signal.aborted ? "It was stopped before it was finished." : null;
        const how = why === null ? "complete" : "fail";
        if (!lost) { try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/${how}`, leased(token, epoch, why === null ? { result: { state: "done", why: null } } : { error: why })); } catch { /* the lease expires */ } }
        d.err(`loki queue ${name}: ${item.id}: app check ${why === null ? "done" : `not done: ${why}`}\n`);
        free(); dropCheckoutLock(d.lokiDir, lockId); last = why === null ? 0 : 1;
        if (once) break;
        continue;
      }
      if (!o.task && item.kind === "look") {
        // a look of another repository is read in a clone of its own (the brief argument only makes itemPlace clone), removed once the reader has answered
        const copy = !again && anyRepo && item.repo && item.repo !== repo && !isLocalRepo(item.repo) ? itemPlace(d.lokiDir, item, "look", gitEnv) : null;
        if (copy) await beat(); // no beat went out while git copied: a stop or a lost lease is heard before the paid read
        const said = again ? { answer: null, why: "The runner restarted while this look ran, so it was not run again.", usd: null, commit: null }
          : copy && "fail" in copy
          ? { answer: null, why: `The look could not get a copy of this repository: ${copy.fail.replace(/\.$/, "")}.`, usd: null, commit: null }
          : copy && lost ? { answer: null, why: "It was stopped before it was finished.", usd: null, commit: null }
          : await lookItem(item.request, copy ? copy.cwd : join(d.lokiDir, ".."), o.ci.env ?? process.env, runAbort.signal).catch((e: unknown) => ({ answer: null, why: `The reader could not be started: ${e instanceof Error ? e.message : String(e)}`, usd: null, commit: null }));
        if (copy && "cwd" in copy) {
          try { rmSync(copy.cwd, { recursive: true, force: true }); } catch { /* a paid answer is sent all the same */ }
        }
        // also when this runner is being stopped: the item ends here with its cost, so no other runner pays for the same look
        if (!lost) { try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/complete`, leased(token, epoch, { result: said })); } catch { /* the lease expires */ } }
        d.err(`loki queue ${name}: ${item.id}: look ${said.why === null ? "done" : `gave no answer: ${said.why}`}\n`);
        free(); dropCheckoutLock(d.lokiDir, lockId); last = said.why === null ? 0 : 1;
        if (once) break;
        continue;
      }
      // review M2: the store only takes issue refs for start items; the worker checks again before anything reaches `loki start`, and fails an
      // item whose ref is not an issue reference (owner/repo#N or #N, never dash-leading) instead of running it.
      // HUB-QUEUE: an answer item runs `loki answer <run>` in this checkout; a run that is not here is handed back for another worker
      let answerIn: string | null = null;
      let itemArgv: string[] | undefined, itemFlags: { flags: string[]; env: Record<string, string> } = { flags: [], env: {} };
      if (!o.task && item.kind === "answer") {
        const id = item.ref.slice("answer:".length); // #956: the run is in this checkout, or in the folder this runner gave its item
        const at = existsSync(join(d.lokiDir, "runs", id)) ? null : await work.folderOfRun(d.lokiDir, id, o.ci.env ?? process.env);
        const a = answerArgv(item, d.lokiDir, at);
        answerIn = at;
        if (!("argv" in a)) {
          const how = "release" in a ? "release" : "fail";
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/${how}`, how === "release" ? leased(token, epoch, { reason: (a as { release: string }).release }) : leased(token, epoch, { error: (a as { fail: string }).fail })); } catch { /* the lease expires */ }
          d.err(`loki queue ${name}: ${item.id}: ${"release" in a ? `${a.release}; handed back to the queue` : a.fail}\n`);
          free();
          dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = "release" in a ? 75 : 2; break; }
          if ("release" in a) await Promise.race([sleep(backoffMs(pollMs, ++busy)), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
          continue;
        }
        // #956: killed while it worked on with this very answer: the run has it already, so it goes on as any stopped run does
        itemArgv = work.hasAnswer(join(at ?? join(d.lokiDir, ".."), ".loki", "runs", a.run)) ? ["start", "--resume", a.run, ...(pr ? [] : ["--no-pr"])] : a.argv;
      } else if (!o.task && item.kind !== "part") {
        const f = await itemStartFlags(item.request);
        if ("error" in f) {
          d.err(`loki queue ${name}: ${item.id}: ${f.error}; failed, not run\n`);
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: f.error })); } catch { /* the lease expires */ }
          free();
          dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = 2; break; }
          continue;
        }
        itemFlags = f;
      }
      const given = !o.task && item.kind === "start" ? work.resumeOf(item) : null; // #955: a run another machine handed over
      const brief = !o.task && !itemArgv ? queueBrief(item) : null; // GAP-PODS: a brief (text) start from the Hub
      if (!o.task && !itemArgv && !given && brief === null && item.kind !== "part" && (normalizeRef(item.ref) !== item.ref || item.ref.startsWith("-"))) {
        d.err(`loki queue ${name}: ${item.id} is not an issue reference; failed, not run\n`);
        try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: "not an issue reference (owner/repo#N or #N); not run" })); } catch { /* the lease expires */ }
        free();
        dropCheckoutLock(d.lokiDir, lockId);
        if (once) { last = 2; break; }
        continue;
      }
      let runRef = brief ?? item.ref, taskRun: { cwd: string; logName: string } | null = null;
      let givenEnv: NodeJS.ProcessEnv = {};
      if (answerIn !== null) {
        taskRun = { cwd: answerIn, logName: `answer-${item.id}` };
        itemLoki = join(answerIn, ".loki");
      }
      if (given) {
        const over = await work.takeOver(d.lokiDir, given, gitEnv, hubToken).catch((e) => ({ fail: `could not take the run over: ${e instanceof Error ? e.message : String(e)}` }));
        if ("fail" in over) {
          d.err(`loki queue ${name}: ${item.id} (${item.ref}): ${over.fail}\n`);
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: over.fail })); } catch { /* the lease expires */ }
          free();
          dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = 1; break; }
          continue;
        }
        givenEnv = over.env;
        taskRun = { cwd: over.cwd, logName: `run-${given.run_id}` };
        itemLoki = join(over.cwd, ".loki");
        itemArgv = ["start", "--resume", given.run_id, ...(given.no_pr ? ["--no-pr"] : [])];
      }
      if (!o.task && !itemArgv && item.kind !== "part" && (brief !== null || anyRepo) && item.repo && item.repo !== repo && !isLocalRepo(item.repo)) {
        // GAP-PODS: another repository's item runs from a folder of its own under this worker's .loki
        const place = itemPlace(d.lokiDir, item, brief, gitEnv);
        if ("fail" in place) {
          d.err(`loki queue ${name}: ${item.id} (${item.repo}): ${place.fail}\n`);
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: place.fail })); } catch { /* the lease expires */ }
          free();
          dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = 1; break; }
          continue;
        }
        taskRun = { cwd: place.cwd, logName: `item-${item.id}` };
      }
      // fleet lane 5: a part item runs in a managed worktree of this worker's clone of the program's origin
      if (!o.task && item.kind === "part") {
        let pp: PartPrep | { fail: string };
        try { pp = await preparePart(item, d.lokiDir, gitEnv); } catch (e) { pp = { fail: `could not prepare the part: ${e instanceof Error ? e.message : String(e)}` }; }
        if ("fail" in pp) {
          d.err(`loki queue ${name}: ${item.id} (${item.ref}): ${pp.fail}\n`);
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: pp.fail })); } catch { /* the lease expires */ }
          free();
          dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = 1; break; }
          continue;
        }
        part = pp; runRef = pp.slice; taskRun = { cwd: pp.wt, logName: pp.logName };
        // The result and its evidence go out in one atomic push, so evidence on origin means this attempt already ran: a runner died before saying so.
        const sent = await (await import("../util/group_integrate.ts")).remoteTip(pp.wt, pp.origin, pp.names.evidence, gitEnv);
        if (sent) {
          const result = { rc: 0, verdict: "PUSHED BEFORE", cost_usd: null, run_id: pp.runId, head: pp.fetched, evidence: sent, branch: pp.names.branch };
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/complete`, leased(token, epoch, { ...finishId(item.id, epoch), result })); } catch { /* the lease expires; the next holder finds the evidence too */ }
          d.err(`loki queue ${name}: ${item.id}: this attempt was already pushed; it was not run again\n`);
          Bun.spawnSync(["git", "-C", pp.git, "worktree", "remove", pp.wt], { stdout: "pipe", stderr: "pipe" });
          free(); dropCheckoutLock(d.lokiDir, lockId);
          if (once) { last = 0; break; }
          continue;
        }
      }
      if (o.task) {
        let prep: Awaited<ReturnType<typeof prepareTask>>;
        try { prep = await prepareTask(cp, item, gitEnv); } catch (e) { prep = { fail: `could not prepare: ${e instanceof Error ? e.message : String(e)}` }; }
        if ("fail" in prep) {
          d.err(`loki queue ${name}: ${item.id} (${item.repo ?? "?"}): ${prep.fail}\n`);
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { error: prep.fail })); } catch { /* the lease expires */ }
          free();
          if (once) { last = 1; break; }
          continue;
        }
        const h2 = takeCheckoutLock(prep.lokiDir, lockId, d.now());
        if (h2 !== null) {
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/release`, leased(token, epoch, { reason: `the checkout's queue lock is held by ${h2}` })); } catch { /* the lease expires */ }
          free();
          d.err(`loki queue ${name}: ${prep.cwd} is held by ${h2}; ${item.id} handed back to the queue\n`);
          if (once) { end = `another queue worker holds ${prep.cwd} (${h2})`; last = 75; break; }
          await Promise.race([sleep(backoffMs(pollMs, ++busy)), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
          continue;
        }
        runRef = prep.ref; itemLoki = prep.lokiDir; taskLoki = prep.lokiDir; taskRun = { cwd: prep.cwd, logName: prep.logName };
      }
      // A runner killed between a run's end and telling the Hub finds that run here: its end is told and the work is not done again. A brief has no
      // issue for a new run to find its pull request by, so an unfinished one is resumed rather than started a second time.
      let ended: RunResult | null = null, unsettled: string | null = null;
      if (again && !o.task && item.kind === "start" && !given) {
        const ran = await work.runOfItem(d.lokiDir, item.id, o.ci.env ?? process.env, lease.lease_taken_at).catch(() => null);
        const runDir = ran ? join(ran.repoDir, ".loki", "runs", ran.runId) : "";
        const evs = ran ? (await import("../engine10/events.ts")).readEvents(join(runDir, "events.jsonl")) : [];
        const ev = evs.findLast((e) => e.type === "run.completed" || e.type === "run.resumed");
        if (ran && ev?.type === "run.completed" && ev.data["cancelled"] !== true) {
          // The ending is worked out as the run itself does (engine10/supervisor.ts): the verdict run.completed recorded, lowered by the run's settled result.
          const out = await import("../engine10/output.ts");
          let r: import("../engine10/hold_labels.ts").RunResult | null = null;
          try { r = (await import("../util/run_outputs.ts")).resultOfRun(runDir, ran.runId); } catch { /* held below */ }
          let outcome: import("../engine10/output.ts").Outcome | null = null;
          if (lease.lease_taken_at !== undefined && r && r.label !== "UNCHECKED") {
            const stop = out.currentAttempt(evs).findLast((e) => e.type === "escalated")?.data["stop"];
            outcome = out.shownOutcome(r, out.outcomeOf((ev.data["verdict"] ?? "FAILED") as import("../engine10/types.ts").Verdict, evs.some((e) => e.type === "cap.hit"), typeof stop === "string" ? stop : null, evs.some((e) => e.type === "tamper.detected"), evs.some((e) => e.type === "receipt.sealed")));
            if (evs.some((e) => e.type === "tamper.detected")) outcome = "FAILED";
            else if (out.EXIT[outcome] === 0 && r.label !== outcome) outcome = "NOT_PROVEN";
          }
          if (outcome === null) unsettled = `This runner restarted and cannot read a settled result of run ${ran.runId} for this lease. Someone needs to read that run before the item goes on.`;
          const url = ev.data["pr_url"];
          ended = { rc: outcome === null ? 1 : out.EXIT[outcome], output: typeof url === "string" ? url : "", runId: ran.runId, verdict: outcome };
        } else if (ran && brief !== null) {
          taskRun = { cwd: ran.repoDir, logName: `item-${item.id}` };
          itemLoki = join(ran.repoDir, ".loki");
          itemArgv = ["start", "--resume", ran.runId, ...(pr ? [] : ["--no-pr"])];
        }
      }
      d.err(`[${item.id}] ${o.task ? `${item.repo} (${taskRun!.cwd})` : item.ref}\n`);
      // A new run of a start item begins at the recorded target commit, and only while the target is still there. A resumed run keeps its own base.
      let startSha: string | undefined;
      if (!o.task && item.kind === "start" && !given && !itemArgv && ended === null && item.repo && !isLocalRepo(item.repo)) {
        const env = gitEnv;
        let head = item.repo === repo ? await remoteHead(join(d.lokiDir, ".."), "origin", env, runAbort.signal) : null;
        head ??= await remoteHead(d.lokiDir, hostUrl(`${item.repo}.git`, env), env, runAbort.signal);
        let said = { status: 0, body: {} as Record<string, unknown> };
        for (let k = 0; k < 3 && said.status !== 200 && said.status !== 409 && said.status !== 404; k++) {
          if (k) await sleep(1000);
          said = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/heartbeat`, leased(token, epoch, { lease_seconds: leaseSec, start_revision: head })).catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
        }
        const recorded = said.status === 200 ? startRevision(said.body.start_revision) : null;
        const moved = said.status === 200 ? targetMoved(recorded, head) : null;
        const gone = said.status === 409 || said.status === 404;
        if (gone || moved !== null) { // any other failed answer: the run goes on, as after a missed periodic beat
          const held = moved !== null && (await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/hold`, leased(token, epoch, { cause: "target_moved", reason: moved })).catch(() => ({ status: 0 }))).status === 200;
          d.err(`loki queue ${name}: ${item.id} (${item.ref}): not run: ${moved ?? "the lease was lost before the run"}${held ? " The item is held." : " It returns to the queue when its lease expires."}\n`);
          free();
          dropCheckoutLock(itemLoki, lockId);
          if (once) { last = 1; break; }
          continue;
        }
        startSha = recorded?.sha ?? "";
        d.err(`[${item.id}] start commit: ${said.status === 200 ? startRevisionText(recorded) : "the Hub did not answer, so none was compared"}\n`);
      }
      const t0 = Date.now();
      let res: RunResult;
      let door: { stop(): Promise<void> } | null = null;
      try {
        const hubEnv = runHubEnv(o.task ? o.ci.env ?? process.env : work.runEnvOf(o.ci.env ?? process.env, authEnv), item.id);
        if (!o.task && !given && !itemArgv) Object.assign(hubEnv, feedbackTestEnv(item, lr.body.prior_test_request));
        door = await toolDoorFor(hubEnv, cp.url, item.id);
        const itemPr = part ? false : typeof item.request?.pr === "boolean" ? item.request.pr : pr; // a part never opens a pull request: the driver's program does
        res = ended ?? await d.runner(runRef, { pr: itemPr, ...((d.draft || item.request?.draft === true) && !part ? { draft: true } : {}), ...(taskRun ?? {}), ...(brief !== null && !taskRun ? { logName: `brief-${item.id}` } : {}), ...(itemArgv ? { argv: itemArgv, logName: given ? `run-${given.run_id}` : `${item.kind === "answer" ? "answer" : "item"}-${item.id}` } : itemFlags.flags.length ? { startFlags: itemFlags.flags } : {}), signal: runAbort.signal,
          ...(o.task ? {} : { started: (pid: number) => work.writeHeld(d.lokiDir, { item, lease_token: token, lease_epoch: epoch, group: pid }) }),
          env: cred.apply({ ...hubEnv, ...itemFlags.env, ...givenEnv, ...(o.task ? {} : { [RUN_CONTROL_ENV]: work.stopFile(d.lokiDir, item.id) }), ...answeredByEnv(item), ...(item.change_id && !itemArgv ? { LOKI_CHANGE_ID: item.change_id } : {}), ...(startSha === undefined ? {} : { LOKI_START_SHA: startSha }), ...(!part && /^[0-9a-f]{32}$/.test(item.trace_id ?? "") ? { LOKI_TRACE_ID: item.trace_id! } : {}) /* a goal's part takes its goal's trace instead */, ...(reportsOn ? { LOKI_RUNNER_KIND: "queue" } : {}), LOKI_STARTED_BY: `queue:${item.id}`, ...(part ? part.env : {}) }) });
      } catch (e) {
        res = { rc: 1, output: `runner threw: ${e instanceof Error ? e.message : String(e)}` };
      } finally {
        clearInterval(hb);
        if (stepEnd) clearTimeout(stepEnd);
        stop.signal.removeEventListener("abort", onStop);
        await door?.stop();
      }
      dropCheckoutLock(itemLoki, lockId);
      let endRunDir: string | null = part ? join(part.wt, ".loki", "runs", part.runId) : null;
      if (!o.task && !part) { // the run's last events go to the Hub from here: its own live shipping ended with its process
        const ran = given ? { runId: given.run_id, repoDir: taskRun!.cwd } : answerIn !== null || item.kind === "answer" ? { runId: item.ref.slice("answer:".length), repoDir: answerIn ?? join(d.lokiDir, "..") } : await work.runOfItem(d.lokiDir, item.id, o.ci.env ?? process.env, lease.lease_taken_at).catch(() => null);
        if (ran) {
          const runDir = join(ran.repoDir, ".loki", "runs", ran.runId), end = work.endOfRun(runDir, t0);
          endRunDir = runDir;
          try { d.err(`[${item.id}] ${recordJobIsolation(runDir, (await import("../engine10/events.ts")).readEvents(join(runDir, "events.jsonl")), o.ci.env ?? process.env)}\n`); }
          catch (e) { d.err(`[${item.id}] isolation ran: not recorded (${e instanceof Error ? e.message : String(e)})\n`); }
          work.noteToShip(d.lokiDir, ran.runId, runDir, ran.repoDir);
          await ship();
          res = { ...res, runId: res.runId ?? ran.runId, verdict: res.verdict ?? end?.verdict ?? null };
          if (end?.pr && prIn(res.output) === null) res = { ...res, output: `${res.output}\n${end.pr}\n` };
        }
      }
      taskLoki = null;
      if (stop.signal.aborted) {
        d.err(`loki queue ${name}: stopped by ${stopReason}; ${item.ref} (${item.id}) stays leased until its lease expires, then returns to the queue\n`);
        break;
      }
      if (stopped) {
        d.err(`loki queue ${name}: ${item.ref} (${item.id}): ${stopWords(stopped)}; its work is kept on its branch\n`);
        free();
        if (once) { last = 130; break; }
        continue;
      }
      if (lost) { d.err(cutOff ? `loki queue ${name}: no heartbeat for ${item.ref} (${item.id}) was answered for a whole lease; its run was stopped (the item returns to the queue when its lease expires)\n` : `loki queue ${name}: the lease on ${item.ref} (${item.id}) was lost (cancelled, or expired and taken); its run was stopped\n`); free(); continue; }
      busy = 0;
      if (part) { // fleet lane 5: fence, push, complete; the completion carries a summary only, the driver labels from the pushed receipt
        await cred.refresh();
        const pe = cred.apply(o.ci.env ?? process.env), verdict = res.verdict || (res.rc === 0 ? "COMPLETED (no proof verdict)" : `FAILED (exit ${res.rc})`);
        // A usage limit or an expired login is not a result: the lease goes back as a non-counting event with the reset time (A0.6), so the item, and
        // other tenants' work, is not pinned to this worker while it waits; the driver keeps waiting on the item and counts nothing as failed.
        const away = waitSeen?.kind === "provider_away";
        const promised = res.rc !== 0 ? CAP_PROMISED.exec(res.output)?.[1] : undefined;
        const ps = promised ? { kind: "wait" as const, held: false, line: promised } : waitSeen !== null ? { kind: "wait" as const, held: false, line: away ? "The runner could not reach the model provider. Another runner can go on with it." : "the provider usage limit was reached during the run" } : await (await import("../plan/driver.ts")).partStop(part.wt, res, t0);
        if (ps?.kind === "wait") {
          const resetsAt = away || !!promised ? new Date(d.now().getTime() + spreadMs(item.attempts)).toISOString() : waitSeen?.resetsAt || (await providerWaitOf(part.wt, part.runId)).resetsAt;
          try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/release`, leased(token, epoch, { provider_wait: true, ending: "not_now", reason: ps.line, ...(resetsAt ? { not_before: resetsAt } : {}) })); } catch { /* the lease expires */ }
          d.err(`loki queue ${name}: ${item.id}: ${away ? "the model provider could not be reached from this runner; handed back to the queue" : `${ps.line}; handed back to the queue${resetsAt ? ` until ${resetsAt}` : ""}`}, not counted as an attempt\n`);
          free();
          const login = ps.held && ps.line.startsWith("waiting for login"); // partStop's own line
          if (ps.held && !login) { end = `${ps.line} (this worker stops leasing)`; if (once) last = 75; break; } // spent credit needs a person: this worker takes nothing more
          if (once) { last = 75; break; }
          if (login && askable(item.request?.provider)) { lostSignIn(); continue; }
          const ms = resetsAt && !login ? Math.max(pollMs, Date.parse(resetsAt) - Date.now()) : pollMs * 6;
          await Promise.race([sleep(ms), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
          continue;
        }
        let beat = { status: 0, body: {} as Record<string, unknown> };
        for (let k = 0; k < 3 && beat.status !== 200 && beat.status !== 409 && beat.status !== 404; k++) { try { beat = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/heartbeat`, leased(token, epoch, { lease_seconds: leaseSec, stage: "pushing" })); } catch { await sleep(1000); } }
        if (beat.status !== 200) { d.err(`loki queue ${name}: ${item.id}: ${beat.status === 409 || beat.status === 404 ? "the lease was lost before the push" : "the Hub did not confirm the lease before the push"}; nothing was pushed or completed\n`); free(); if (once) { last = 1; break; } continue; }
        const pushed = await pushPart(part, pe, hubToken);
        if (!pushed.ok) {
          d.err(`loki queue ${name}: ${item.id}: ${pushed.why}${pushed.lost ? "; not completed" : "; failed"}\n`);
          if (!pushed.lost) { try { await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/fail`, leased(token, epoch, { ...finishId(item.id, epoch), error: pushed.why })); } catch { /* the lease expires */ } }
          free(); if (once) { last = 1; break; } continue;
        }
        const result = { rc: res.rc, verdict, cost_usd: typeof res.costUsd === "number" ? res.costUsd : null, run_id: part.runId, head: pushed.head, evidence: pushed.evidence, branch: part.names.branch };
        let fin = { status: 0, body: {} as Record<string, unknown> };
        for (let k = 0; k < 3 && fin.status !== 200 && fin.status !== 409; k++) { try { fin = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/complete`, leased(token, epoch, { ...finishId(item.id, epoch), result })); } catch { await sleep(1000); } }
        cleared = null; distrusted = null;
        d.err(`loki queue ${name}: ${item.id}: part ${verdict}, pushed ${part.names.branch} at ${pushed.head.slice(0, 12)}${fin.status === 200 ? "" : fin.status === 409 ? "; the lease was lost before the completion, so the driver does not take it from this worker" : "; the completion was not recorded, its lease will expire"}\n`);
        const rmw = Bun.spawnSync(["git", "-C", part.git, "worktree", "remove", part.wt], { stdout: "pipe", stderr: "pipe" }); // never --force: a worktree git calls unclean stays for a look
        if (rmw.exitCode !== 0) d.err(`loki queue ${name}: ${item.id}: its worktree stays at ${part.wt}\n`);
        free(); last = res.rc; if (typeof res.costUsd === "number") spent += res.costUsd;
        const row: DigestRow = { ref: item.ref, verdict, pr: null, cost: typeof res.costUsd === "number" ? `$${res.costUsd.toFixed(2)}` : "NOT RECORDED", note: "" };
        rows.push(row); d.onResult?.({ ref: item.ref, res, row, seconds: (Date.now() - t0) / 1000 });
        if (once) break;
        continue;
      }
      const prUrl = prIn(res.output);
      const verdict = res.verdict || (res.rc === 0 ? "COMPLETED (no proof verdict)" : `FAILED (exit ${res.rc})`);
      const result = { rc: res.rc, verdict, pr: prUrl, cost_usd: typeof res.costUsd === "number" ? res.costUsd : null, run_id: res.runId ?? null };
      let fin = { status: 0, body: {} as Record<string, unknown> };
      const why = res.output.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").pop() ?? "";
      // section 3 and 4: the end of an item is decided by rule from what the run left: a run that is done completes, one that failed fails, one that
      // could not go on for now is handed back with a time, one a person must look at is held. Only a failed one counts against the three tries.
      const tail = res.output.replace(ANSI_RE, "").trim().split("\n").slice(-12).join("\n").slice(-2000);
      const capped = res.rc !== 0 ? CAP_PROMISED.exec(res.output)?.[1] : undefined;
      const dec = unsettled !== null ? { ending: "held" as const, reason: unsettled, cause: "unknown_act" as const, not_before: undefined } : capped ? { ending: "not_now" as const, reason: capped, cause: undefined, not_before: new Date(d.now().getTime() + spreadMs(item.attempts)).toISOString() } : endingOf({ rc: res.rc, verdict: res.verdict ?? null, text: tail, openIntents: endRunDir ? openIntents(endRunDir).filter((i) => i.kind !== "repeat_safe").length : 0 }, d.now(), item.attempts);
      // only the model provider's own sign-in stops the worker: a refused code host login is that item's question, which the command line cannot answer. A run
      // that left its log says so there; what its checks or git printed never stops a worker, or one item could keep it from all work.
      const lostLogin = async (): Promise<boolean> => {
        if (sdkAuthCause(tail) !== null) return true;
        if (endRunDir === null) return providerCause(tail.replace(/^.*fatal: Authentication failed.*$/gim, ""))?.startsWith("auth:") === true;
        const evs = (await import("../engine10/events.ts")).readEvents(join(endRunDir, "events.jsonl"));
        return evs.findLast((e) => e.type === "escalated" && Date.parse(e.ts) >= t0)?.data?.["stop"] === "fatal:auth";
      };
      if (dec.cause === "login_expired" && askable(item.request?.provider) && (await lostLogin())) {
        if (!once) lostSignIn();
        const runner = runnerIdentity(o.env, "queue", {}, undefined, cp.url)?.name;
        if (runner) dec.reason = `${dec.reason} It happened on the runner ${runner}.${once || o.drain || distrusted ? " Sign in there." : " Sign in there; the runner takes work again by itself."}`;
      } else if (dec.ending === "done" || dec.ending === "failed") { cleared = null; distrusted = null; }
      const how = dec.ending === "done" ? "complete" : dec.ending === "failed" ? "fail" : dec.ending === "not_now" ? "release" : "hold";
      const ending = how === "complete" ? leased(token, epoch, { ...finishId(item.id, epoch), result })
        : how === "fail" ? leased(token, epoch, { ...finishId(item.id, epoch), result, error: res.verdict ? verdict : `${verdict}: ${why}` })
        : how === "release" ? leased(token, epoch, { ending: "not_now", reason: dec.reason, ...(dec.not_before ? { not_before: dec.not_before } : {}) })
        : leased(token, epoch, { reason: dec.reason, cause: dec.cause ?? "unknown_act" });
      if (dec.ending !== "done" && dec.ending !== "failed") d.err(`loki queue ${name}: ${item.ref} (${item.id}): ${ENDING_PLAIN[dec.ending]} ${dec.reason}\n`);
      // #828: a Hub that is away when the work ends is told when it is back, however long that takes; until then the end is kept beside the item, so a restart
      // tells it too and the finished work is never done a second time. `--once` and the older queue modes stop asking after three times, as before.
      const keep = !o.task && !o.drain, patient = keep && !once;
      if (keep) work.writeHeld(d.lokiDir, { item, lease_token: token, lease_epoch: epoch, end: { how, body: ending } });
      const settled = (): boolean => aboutItem(fin.status);
      for (let k = 0; !settled() && (k < 3 || patient) && !stop.signal.aborted; k++) {
        try { fin = await cp.call("POST", `/v1/queue/items/${encodeURIComponent(item.id)}/${how}`, ending); } catch { /* no answer yet */ }
        if (k === 3) d.err(`loki queue ${name}: the Hub does not ${fin.status === 0 ? "answer" : `accept it yet (HTTP ${fin.status})`}; the end of ${item.ref} is kept and sent when it does\n`);
        if (!settled()) await Promise.race([sleep(k < 3 ? 1000 : backoffMs(1000, k - 2)), new Promise((r) => stop.signal.addEventListener("abort", r, { once: true }))]);
      }
      if (keep && !settled()) { // the kept end goes out at the next start
        if (once) { d.err(`loki queue ${name}: the end of ${item.ref} (${item.id}) is not recorded yet; the next start of this runner sends it\n`); last = res.rc || 75; }
        break;
      }
      if (fin.status === 409 && fin.body.code === "stale_epoch") d.err(`loki queue ${name}: the lease on ${item.ref} (${item.id}) was taken by a newer one; its end was not recorded\n`);
      else if (fin.status === 409 && fin.body.code === "lease_lost") d.err(`loki queue ${name}: the end of ${item.ref} (${item.id}) was not recorded: ${String(fin.body.error ?? "this lease is no longer held")}\n`);
      else if (fin.status !== 200) d.err(`loki queue ${name}: could not record the end of ${item.ref} (${item.id}): ${fin.status === 0 ? "no answer" : `HTTP ${fin.status}`}; its lease will expire and the item may run again\n`);
      free();
      last = dec.ending === "not_now" ? 75 : dec.ending === "held" || dec.ending === "unknown" ? 77 : res.rc;
      if (typeof res.costUsd === "number") spent += res.costUsd;
      const row: DigestRow = { ref: item.ref, verdict, pr: prUrl, cost: typeof res.costUsd === "number" ? `$${res.costUsd.toFixed(2)}` : res.partial ? partialCostText(res.partial.usd, res.partial.measured, res.partial.total, 2) : "NOT RECORDED", note: g.ok ? "" : `governor unreadable (${g.reason}); proceeded` };
      rows.push(row);
      d.onResult?.({ ref: item.ref, res, row, seconds: (Date.now() - t0) / 1000 });
      if (once) break;
    }
  } finally {
    dropCred();
    await Promise.all(revoked);
    stopReports?.();
    for (const [s, f] of sigs) process.off(s, f);
    dropCheckoutLock(d.lokiDir, lockId);
    if (taskLoki) dropCheckoutLock(taskLoki, lockId);
  }
  if (stop.signal.aborted) return held ? (stopReason === "SIGINT" ? 130 : 143) : 0;
  if (o.drain) {
    const left = await openItems(cp, repo, "queued").catch(() => "unreadable");
    const skipped: Skipped[] = typeof left === "string" ? [] : left.map((it) => ({ ref: it.ref, reason: end ?? "not reached" }));
    const text = renderDigest(started, d.now(), rows, skipped, end);
    try {
      mkdirSync(d.lokiDir, { recursive: true });
      const stamp = d.now().toISOString().replace(/[:.]/g, "-");
      writeFileSync(join(d.lokiDir, `queue-digest-${stamp}.txt`), text);
      writeFileSync(join(d.lokiDir, "queue-digest-latest.txt"), text);
    } catch (e) { d.err(`loki queue: could not write digest: ${e instanceof Error ? e.message : String(e)}\n`); }
    d.out(text);
    return last === 1 && rows.length === 0 && end === null ? 1 : 0;
  }
  if (end) d.err(`loki queue work: ${end}\n`);
  return once ? last : 0;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
/** review S4 and review 2 item 2: one queue worker runs an item in a checkout at a time, through <lokiDir>/queue-work.lock. The rules follow lane A3's
 *  spool lock, through its code (util/outbox.ts takeLockFile): the file is written whole (a temp file hard-linked into place, which fails when one exists) and holds
 *  the owner's pid, the pid's start time, the host and a per-worker id. A lock is taken over (stale) when it is: a symlink (never written here);
 *  empty or unreadable and older than LOCK_GRACE_MS; from another host and not refreshed for LOCK_TTL_MS (its holder refreshes it while it
 *  works); from this host with a pid that is gone or whose start time differs (pid reuse, or this worker's own pid after a container restart).
 *  A takeover moves the file aside by rename and deletes it only when it is still the file that was judged; a fresh one moved by mistake is put
 *  back. Null when taken, else who holds it. */
export const LOCK_TTL_MS = 10 * 60_000;
const LOCK_GRACE_MS = 5_000;
type LockRead = { text: string; rec: { pid?: unknown; start?: unknown; zone?: unknown; host?: unknown; id?: unknown; at?: unknown } | null; mtimeMs: number; link: boolean };
function readLock(p: string): LockRead | null {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) { let t = ""; try { t = readlinkSync(p); } catch { /* gone */ } return { text: `symlink:${t}`, rec: null, mtimeMs: st.mtimeMs, link: true }; }
    const text = readFileSync(p, "utf8");
    let rec: LockRead["rec"] = null;
    try { const v = JSON.parse(text); if (v && typeof v === "object" && !Array.isArray(v)) rec = v; } catch { /* unreadable */ }
    return { text, rec, mtimeMs: st.mtimeMs, link: false };
  } catch { return null; }
}
const lockText = (p: string): string | null => { try { return lstatSync(p).isSymbolicLink() ? `symlink:${readlinkSync(p)}` : readFileSync(p, "utf8"); } catch { return null; } };
function lockHolder(l: LockRead, now: number, startOf: (pid: number) => string | null): { stale: boolean; who: string } {
  const age = Math.round((now - l.mtimeMs) / 1000);
  if (l.link) return { stale: true, who: "a symlink" };
  const r = l.rec;
  if (!r || typeof r.pid !== "number" || !Number.isSafeInteger(r.pid) || r.pid < 1 || r.pid > 0x7fffffff || typeof r.host !== "string") return { stale: now - l.mtimeMs > LOCK_GRACE_MS, who: `an unreadable lock file (${age} s old; taken over after ${LOCK_GRACE_MS / 1000} s)` };
  const who = `pid ${r.pid} on ${r.host.split("/")[0]} (last refreshed ${age} s ago)`;
  if (r.host !== rawHostId()) return { stale: now - l.mtimeMs > LOCK_TTL_MS, who };
  const start = startOf(r.pid);
  // A restricted worker may be unable to read either start time. Only a
  // confirmed exit or two different known start times free a local checkout.
  // Old locks used the writer's local clock, so their timestamps cannot
  // establish reuse when another worker runs in a different time zone.
  if (r.zone !== "UTC" || !start || typeof r.start !== "string" || !r.start || r.start === "unknown") {
    return { stale: pidGone(r.pid), who: `${who} (start time cannot be compared)` };
  }
  return { stale: start !== r.start, who };
}
export function takeCheckoutLock(lokiDir: string, id: string, now: Date = new Date(), startOf: (pid: number) => string | null = pid => processStartTime(pid, "UTC")): string | null {
  const p = join(lokiDir, "queue-work.lock");
  try { mkdirSync(lokiDir, { recursive: true }); } catch (e) { return `cannot write ${p}: ${e instanceof Error ? e.message : String(e)}`; }
  const r = takeLockFile(p, {
    tries: 3, token: () => JSON.stringify({ pid: process.pid, start: startOf(process.pid), zone: "UTC", host: rawHostId(), id, at: now.toISOString() }) + "\n",
    tmpPath: () => `${p}.${id}.tmp`, asidePath: () => `${p}.stale.${id}`, read: readLock, judge: (l) => lockHolder(l, now.getTime(), startOf), readText: lockText,
  });
  if (r.taken) return null;
  return r.error !== undefined ? `cannot write ${p}: ${r.error}` : (r.who ?? "another queue worker");
}
/** The holder refreshes its lock while it works, so a worker on another host sharing the volume never takes it over (LOCK_TTL_MS). */
export function refreshCheckoutLock(lokiDir: string, id: string): void {
  const p = join(lokiDir, "queue-work.lock");
  try { const l = readLock(p); if (l?.rec?.id === id) { const t = new Date(); utimesSync(p, t, t); } } catch { /* the next refresh retries */ }
}
export function dropCheckoutLock(lokiDir: string, id: string): void {
  const p = join(lokiDir, "queue-work.lock");
  try { const l = readLock(p); if (l?.rec?.id === id) unlinkSync(p); } catch { /* not ours or gone */ }
}

/** Lease length in seconds (LOKI_QUEUE_LEASE_SEC): 10 to 3600, else 300 with one stderr note. A heartbeat renews it every third of it. */
export function itemLeaseSec(raw: string | undefined, warn: (s: string) => void): number {
  if (raw === undefined || raw.trim() === "") return 300;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 10 && n <= 3600) return n;
  warn(`loki queue: ignoring invalid LOKI_QUEUE_LEASE_SEC=${JSON.stringify(raw)} (need whole seconds from 10 to 3600); using 300\n`);
  return 300;
}
const backoffMs = (pollMs: number, n: number): number => Math.min(60_000, pollMs * 2 ** Math.min(n, 10));
export const itemPollMs = (raw: string | undefined): number => { const n = Number(raw); return Number.isFinite(n) && n >= 0.05 && n <= 3600 ? Math.round(n * 1000) : 5000; };

type PaymentOrder = { account: string; item: string; repo: string; operation: string; amount_minor: number; currency: string };
type PaymentApproval = PaymentOrder & { hub: string; public_key: string; socket: string; expires_at: string };

// Local operator input only. Neither the queue nor the checkout chooses an adapter
// or supplies provider credentials. The adapter independently authorizes each order.
function paymentApproval(file: string, env: NodeJS.ProcessEnv, now: number): PaymentApproval | null {
  if (agentSeated(env) || !process.getuid || !constants.O_NOFOLLOW || !isAbsolute(file)) return null;
  const uid = process.getuid();
  const privateParent = (path: string) => {
    const dir = lstatSync(dirname(path));
    return dir.isDirectory() && dir.uid === uid && !(dir.mode & 0o077);
  };
  if (!privateParent(file)) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 4096) return null;
    const a = JSON.parse(readFileSync(fd, "utf8")) as PaymentApproval;
    if (!a || Object.keys(a).length !== 10 || typeof a.hub !== "string" || a.hub !== env.LOKI_CONTROL_URL ||
        typeof a.public_key !== "string" || !/^[a-f0-9]{64}$/.test(a.public_key) ||
        typeof a.account !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(a.account) ||
        typeof a.item !== "string" || !/^q-[a-f0-9-]{36}$/.test(a.item) ||
        typeof a.repo !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(a.repo) ||
        typeof a.operation !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(a.operation) ||
        !Number.isSafeInteger(a.amount_minor) || a.amount_minor <= 0 || typeof a.currency !== "string" || !/^[A-Z]{3}$/.test(a.currency) ||
        typeof a.expires_at !== "string" || !(Date.parse(a.expires_at) > now) || new Date(a.expires_at).toISOString() !== a.expires_at ||
        typeof a.socket !== "string" || !isAbsolute(a.socket) || !privateParent(a.socket)) return null;
    const hub = new URL(a.hub), socket = lstatSync(a.socket);
    if (hub.origin !== a.hub || !(hub.protocol === "https:" || (hub.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(hub.hostname))) ||
        !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077)) return null;
    return a;
  } finally { closeSync(fd); }
}

function submitPayment(socketPath: string, order: PaymentOrder, stop?: AbortSignal): Promise<boolean> {
  const payload = JSON.stringify(order);
  const timeout = AbortSignal.timeout(10_000);
  return new Promise((done) => {
    const req = postLocal({ socketPath, method: "POST", path: "/v1/payments", agent: false,
      signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "Idempotency-Key": order.operation } },
    (res) => { done(res.statusCode === 202); res.destroy(); });
    req.once("error", () => done(false));
    req.end(payload);
  });
}

// Never enters the ordinary runner's retry, fallback or checkout recovery paths.
async function workPayment(rest: readonly string[], d: QueueDeps, ci: ControlInject, env: NodeJS.ProcessEnv): Promise<number> {
  const file = rest[2];
  if (rest.length !== 3 || rest[0] !== "--once" || rest[1] !== "--payment" || !file) {
    d.err("usage: LOKI_QUEUE=control loki queue work --once --payment /absolute/approval.json\n");
    return 2;
  }
  const readApproval = () => {
    try { return paymentApproval(file, env, d.now().getTime()); } catch { return null; }
  };
  const a = readApproval();
  if (!a || ci.stop?.aborted) { d.err("Payment requires a valid private approval, matching LOKI_CONTROL_URL and private local adapter. No work started.\n"); return 1; }
  const { account, item, repo, operation, amount_minor, currency } = a;
  const pin = createHash("sha256").update(JSON.stringify([account, a.public_key])).digest("hex");
  const approved = () => !ci.stop?.aborted && JSON.stringify(readApproval()) === JSON.stringify(a);
  const matches = (q: CpItem | undefined) => {
    const amount = q?.request?.provider_payment as Partial<PaymentOrder> | undefined;
    return q?.id === item && q.kind === "start" && q.repo === repo && q.provider_reconciliation === true &&
      q.request?.provider_operation_id === operation && q.request.settlement_pin === pin &&
      amount?.amount_minor === amount_minor && amount.currency === currency;
  };
  try {
    const cp = await controlPlane(env, ci.fetchImpl ?? fetch, a.hub);
    if (typeof cp === "string" || !approved()) { d.err("Payment Hub unavailable or approval changed. No lease requested.\n"); return 1; }
    const pick = await cp.call("POST", "/v1/queue/lease", {
      owner: "payment-worker", kinds: ["payment"], can: ["provider_operation", "provider_payment_v1"], repo, lease_seconds: 60,
      payment: { item, operation, amount_minor, currency, pin },
    });
    const q = pick.body.item as CpItem | undefined, token = pick.body.lease_token;
    if (pick.status !== 200 || !matches(q) || q?.state !== "leased" || q.attempts !== 0 || pick.body.lease_epoch !== 1 ||
        typeof token !== "string" || !token || !approved()) {
      d.err(`No eligible payment lease confirmed for ${item}. Check its queue status. No adapter call.\n`);
      return 1;
    }
    const hold = await cp.call("POST", `/v1/queue/items/${item}/release`, leased(token, 1, { payment_pin: pin }));
    const review = hold.body.item as CpItem | undefined;
    if (hold.status !== 200 || hold.body.dispatch_reserved !== true || !matches(review) || review?.state !== "queued" ||
        review.attempts !== 1 || !review.provider_review || !approved()) {
      d.err(`Could not confirm payment reservation for ${item}. Check its queue status. No adapter call.\n`);
      return 1;
    }
    if (await submitPayment(a.socket, { account, item, repo, operation, amount_minor, currency }, ci.stop)) {
      d.out(`${item} submitted to the adapter. Held for signed settlement. Do not resubmit.\n`);
      return 0;
    }
  } catch { /* An interrupted response is never permission to replay. */ }
  d.err(`${item} submission unconfirmed. Check the queue and independent provider evidence. Do not resubmit.\n`);
  return 1;
}

const GOAL_WORK_USAGE = "usage: LOKI_QUEUE=control loki queue work-goal --item q-<uuid> --repo owner/name\n";
const GOAL_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const goalDigest = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s) && !/^0+$/.test(s);
const goalObject = (x: unknown): Record<string, unknown> | null =>
  x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : null;

function givenGoalOutput(value: unknown, assignment: string) {
  const r = goalObject(value);
  const receiver = r?.receiver_sha256;
  const writers = r?.workspace_sha256 !== undefined || r?.heads_sha256 !== undefined;
  if (!r || Object.keys(r).length !== (writers ? 9 : receiver === undefined ? 7 : 8) || r.assignment_sha256 !== assignment ||
      (receiver !== undefined && (!goalDigest(receiver) || writers)) ||
      (writers && (!goalDigest(r.workspace_sha256) || !goalDigest(r.heads_sha256))) ||
      typeof r.watch_id !== "string" || !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(r.watch_id) ||
      typeof r.integrated_head !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(r.integrated_head) ||
      /^0+$/.test(r.integrated_head) || !goalDigest(r.claim_sha256) || !goalDigest(r.plan_revision) ||
      !goalDigest(r.hub_plan_sha256) || !goalDigest(r.composite_sha256)) return null;
  return { assignment_sha256: assignment, watch_id: r.watch_id, claim_sha256: r.claim_sha256,
    plan_revision: r.plan_revision, hub_plan_sha256: r.hub_plan_sha256, integrated_head: r.integrated_head,
    composite_sha256: r.composite_sha256, ...(receiver === undefined ? {} : { receiver_sha256: receiver }),
    ...(writers ? { workspace_sha256: r.workspace_sha256, heads_sha256: r.heads_sha256 } : {}) };
}

/** The owner drives the assigned goal on the Hub. This client only keeps
 * its one lease current and confirms exact output. No ordinary queue path
 * may start, replay or close it. */
async function workGoal(args: readonly string[], d: QueueDeps, ci: ControlInject): Promise<number> {
  const env = ci.env ?? process.env;
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) { d.out(GOAL_WORK_USAGE); return 0; }
  const item = args[args.indexOf("--item") + 1], repo = args[args.indexOf("--repo") + 1]?.toLowerCase();
  if (args.length !== 4 || ![args[0], args[2]].includes("--item") || ![args[0], args[2]].includes("--repo") ||
      !item?.startsWith("q-") || !GOAL_UUID.test(item.slice(2)) || !repo ||
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo) || repo.length > 201) {
    d.err(GOAL_WORK_USAGE);
    return 2;
  }
  const raw = env.LOKI_CONTROL_URL?.trim() ?? "", token = env.LOKI_CONTROL_TOKEN?.trim() ?? "";
  if (!queueControlOn(env) || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\/?$/i.test(raw) ||
      !/^lkt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/.test(token)) {
    d.err("loki queue work-goal needs LOKI_QUEUE=control, an explicit loopback LOKI_CONTROL_URL and a worker token in LOKI_CONTROL_TOKEN.\n");
    return 2;
  }
  let url: URL;
  try { url = new URL(raw); } catch { d.err(GOAL_WORK_USAGE); return 2; }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  const { repeatedName } = await import("../util/receipt_signer.ts");
  const stop = new AbortController(), stopped = () => stop.abort();
  const quitting = ci.stop ? AbortSignal.any([stop.signal, ci.stop]) : stop.signal;
  const signal = AbortSignal.any([quitting, AbortSignal.timeout(15 * 60_000)]);
  const lifetime = signal.aborted ? Promise.resolve() :
    new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
  const pause = () => ci.sleep ? Promise.race([ci.sleep(2000), lifetime]) : delay(2000, undefined, { signal });
  const post = async (path: string, body: object) => {
    try {
      const target = new URL(path, url), bytes = JSON.stringify(body);
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json",
        "content-length": String(Buffer.byteLength(bytes)) };
      const parse = (text: string) => Buffer.byteLength(text) <= 65_536 && repeatedName(text) === null
        ? goalObject(JSON.parse(text)) : null;
      if (ci.fetchImpl) {
        const r = await ci.fetchImpl(target.href, {
          method: "POST", redirect: "error", signal: requestSignal, headers, body: bytes,
        });
        if (r.redirected || (r.url && r.url !== target.href)) return { status: 403, value: null };
        return { status: r.status, value: r.status === 200 ? parse(await r.text()) : null };
      }
      // Use a direct connection so a global agent or proxy setting cannot forward the worker token.
      const request = target.protocol === "https:" ? postSecure : postLocal;
      return await new Promise<{ status: number; value: Record<string, unknown> | null }>((resolve) => {
        const req = request(target, { method: "POST", agent: false, signal: requestSignal, headers }, async (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            resolve({ status, value: null });
            res.destroy();
            return;
          }
          try {
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of res) {
              size += chunk.length;
              if (size > 65_536) { resolve({ status, value: null }); return; }
              chunks.push(chunk);
            }
            resolve({ status, value: parse(Buffer.concat(chunks).toString("utf8")) });
          } catch { resolve({ status: 0, value: null }); }
        });
        req.once("error", () => resolve({ status: 0, value: null }));
        req.end(bytes);
      });
    } catch { return { status: 0, value: null }; }
  };
  const held = (reason: string) => {
    d.err(`loki queue work-goal: ${reason} Check the original assignment in Hub.\n`);
    return quitting.aborted ? 130 : 1;
  };
  if (signal.aborted) return held("Stopped before leasing.");
  process.once("SIGINT", stopped);
  process.once("SIGTERM", stopped);
  try {
    const path = `/v1/queue/items/${item}`;
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const receipt = (phase: "lease" | "finish") => digest(["loki.local-goal/1", phase, repo, item]);
    const statusBody = { repo, lease_operation_id: receipt("lease"), finish_operation_id: receipt("finish") };
    const status = async () => {
      const reply = await post(path + "/goal/status", statusBody), value = reply.value;
      if (signal.aborted || reply.status !== 200 || !value || value.item_id !== item || value.repo !== repo ||
          value.lease_operation_id !== statusBody.lease_operation_id || value.finish_operation_id !== statusBody.finish_operation_id)
        return null;
      const receiver = value.receiver_sha256;
      if (receiver !== undefined && !goalDigest(receiver)) return null;
      if (value.state === "ready" && value.lease_epoch === 0 && value.assignment_sha256 === undefined &&
          value.output === undefined && value.result_sha256 === undefined) return { state: "ready" as const, receiver };
      if (value.state === "reconcile") return { state: "reconcile" as const };
      if (value.state === "active" && value.lease_epoch === 1 && goalDigest(value.continuation) &&
          value.output === undefined && value.result_sha256 === undefined && value.lease_token === undefined &&
          (value.phase === "leased" ? value.assignment_sha256 === undefined :
            ["claimed", "accepted", "planning", "approved", "resuming", "output"].includes(String(value.phase)) &&
            goalDigest(value.assignment_sha256)))
        return { state: "active" as const, continuation: value.continuation, assignment: value.assignment_sha256, receiver };
      if ((value.state !== "committed" && value.state !== "settled") || value.lease_epoch !== 1 ||
          (value.state === "settled" && !goalDigest(value.review_sha256)) || !goalDigest(value.assignment_sha256)) return null;
      const output = givenGoalOutput(value.output, value.assignment_sha256);
      return output && output.receiver_sha256 === receiver &&
        (receiver === undefined || JSON.stringify(output) === JSON.stringify(value.output)) &&
        digest(value.output) === value.result_sha256 ? { state: "committed" as const, output, owner: value.state === "settled" } : null;
    };
    const completed = (owner = false) => {
      d.out(owner ? `loki queue work-goal: the owner recorded existing output for ${item}. No work was repeated.\n` :
        `loki queue work-goal: ${item} completed with confirmed goal output.\n`);
      return 0;
    };
    const initial = await status();
    if (initial?.state === "committed") return completed(initial.owner);
    if (initial?.state === "reconcile") return held("The assignment needs reconciliation. No lease was requested.");
    if (!initial) return held("The exact goal status could not be confirmed. No lease was requested.");
    // Rejoin only this worker's original live assignment. No attempted
    // continuation may fall through to the queue's new-lease endpoint.
    const leasedGoal = initial.state === "active"
      ? await post(path + "/goal/continue", { ...statusBody, continuation: initial.continuation })
      : await post("/v1/queue/lease", {
      kinds: ["goal"], goal: { item }, repo, operation_id: statusBody.lease_operation_id, owner: "local-goal-worker", lease_seconds: 120,
    });
    if (initial.state === "active" && (leasedGoal.value?.continuation !== initial.continuation ||
        leasedGoal.value?.assignment_sha256 !== initial.assignment))
      return held("The original assignment changed before this worker could reconnect.");
    const picked = goalObject(leasedGoal.value?.item), request = goalObject(picked?.request);
    const local = goalObject(request?.local_goal), agreement = goalObject(local?.agreement);
    const receiver = local?.receiver_sha256;
    const leaseToken = leasedGoal.value?.lease_token, epoch = leasedGoal.value?.lease_epoch;
    const expires = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;
    let leaseUntil = expires(leasedGoal.value?.lease_expires_at);
    if (signal.aborted || leasedGoal.status !== 200 || picked?.id !== item || picked.repo !== repo ||
        picked.kind !== "goal" || picked.state !== "leased" || typeof leaseToken !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(leaseToken) ||
        epoch !== 1 || picked.lease_expires_at !== leasedGoal.value?.lease_expires_at || !(leaseUntil > d.now().getTime()) ||
        !local || Object.keys(local).length !== (local.workspace_sha256 === undefined && receiver === undefined ? 3 : 4) ||
        receiver !== initial.receiver || (receiver !== undefined && (!goalDigest(receiver) || local.workspace_sha256 !== undefined)) ||
        (local.workspace_sha256 !== undefined && !goalDigest(local.workspace_sha256)) || typeof local.project !== "string" ||
        !local.project || local.project.length > 128 || /[\x00-\x1f\x7f]/.test(local.project) ||
        typeof local.invocation !== "string" || !GOAL_UUID.test(local.invocation) ||
        !agreement || agreement.request_ref !== `req-${local.invocation}` || !goalDigest(agreement.goal_sha256) ||
        typeof request?.brief !== "string" || typeof request.by !== "string" || request.by === "owner" || agreement.owner !== request.by)
      return held("The exact goal lease could not be confirmed.");
    const { outcomeInput, programKey } = await import("../plan/record.ts");
    if (!outcomeInput(agreement, programKey(request.brief))) return held("The queued agreement could not be confirmed.");
    const pin = leased(leaseToken, epoch);
    let assignment = initial.state === "active" && goalDigest(initial.assignment) ? initial.assignment : undefined;
    let progress: string | undefined, lastBeat = -Infinity, polls = 0;
    while (!signal.aborted) {
      if (!(leaseUntil > d.now().getTime())) return held("The goal lease expired.");
      if (performance.now() - lastBeat >= 20_000 || polls >= 10) {
        const heartbeat = await post(path + "/heartbeat", { ...pin, lease_seconds: 120,
          ...(lastBeat === -Infinity ? { stage: "local goal claim" } : {}) });
        const renewedUntil = expires(heartbeat.value?.lease_expires_at);
        if (signal.aborted || heartbeat.status !== 200 || heartbeat.value?.id !== item ||
            !(renewedUntil > d.now().getTime()) || renewedUntil < leaseUntil)
          return held("The goal lease could not be renewed.");
        leaseUntil = renewedUntil;
        lastBeat = performance.now();
        polls = 0;
      }
      const reply = await post(path + "/goal", pin);
      const state = reply.value?.state, digest = reply.value?.assignment_sha256;
      if (signal.aborted || reply.status !== 200 || reply.value?.item_id !== item ||
          reply.value.lease_epoch !== epoch || !goalDigest(digest) || (assignment !== undefined && assignment !== digest))
        return held("The goal assignment could not be confirmed.");
      assignment = digest;
      if (state === "reconcile") return held("The assignment needs reconciliation.");
      if (state === "output") {
        const output = givenGoalOutput(reply.value.output, assignment);
        if (!output || output.receiver_sha256 !== receiver || output.workspace_sha256 !== local.workspace_sha256 ||
            (receiver !== undefined && JSON.stringify(output) !== JSON.stringify(reply.value.output)))
          return held("The exact goal output could not be confirmed.");
        if (!(leaseUntil > d.now().getTime())) return held("The goal lease expired before completion.");
        const answer = await post(path + "/complete", { operation_id: statusBody.finish_operation_id, ...pin, result: output });
        // A transport acknowledgement alone cannot establish a durable
        // completion. Reopen the scoped receipt even on a normal reply.
        if (!signal.aborted && (answer.status === 0 || answer.status === 200 || answer.status >= 500)) {
          const readback = await status();
          if (readback?.state === "committed" && JSON.stringify(readback.output) === JSON.stringify(output)) return completed(readback.owner);
        }
        return held("Completion could not be confirmed. Do not resubmit the goal.");
      }
      if ((state !== "waiting" && state !== "running") || reply.value.output !== undefined)
        return held("The goal state could not be confirmed.");
      if (state !== progress) {
        progress = state;
        d.out(state === "waiting" ? "Waiting for the owner action in Hub.\n" : "Hub reports the assigned goal is running.\n");
      }
      polls++;
      await pause();
    }
    return held("The worker stopped waiting.");
  } catch { return held("The worker stopped waiting."); }
  finally {
    process.removeListener("SIGINT", stopped);
    process.removeListener("SIGTERM", stopped);
  }
}

/** The control-mode `loki queue`, or null to fall through to the file queue (the Control Plane queue did not answer; the reason is printed). */
async function controlQueue(sub: string | undefined, rest: readonly string[], d: QueueDeps, ci: ControlInject): Promise<number | null> {
  const env = ci.env ?? process.env;
  if (sub === "work" && rest.includes("--payment")) return workPayment(rest, d, ci, env);
  const cp = await controlPlane(env, ci.fetchImpl ?? fetch);
  if (typeof cp === "string") {
    if (sub === "work") { d.err(`loki queue work: LOKI_QUEUE=control but ${cp}; no worker started\n`); return 1; }
    if (sub === "unhold") { d.err(`loki queue unhold: ${cp}. No release requested.\n`); return 1; }
    d.err(`loki queue: LOKI_QUEUE=control but ${cp}; using the file queue (${queuePath(d.lokiDir)})\n`);
    if (sub === "run") {
      // review 2 item 5: remember the key of each item this run takes from the file, so the store's copy (if any) is cancelled on next contact
      const repo = await checkoutRepo(ci.cwd ?? process.cwd(), env), at = new Map(readQueue(d.lokiDir).map((i) => [i.ref, i.added_at]));
      const prev = d.onResult;
      d.onResult = (r) => {
        prev?.(r);
        const added = at.get(r.ref);
        if (added) { const q = qualify(r.ref, repo); updateOffline(d.lokiDir, (now) => [...now, { key: itemKey(q, added), ref: q.ref, ran_at: d.now().toISOString() }]); }
      };
    }
    return null;
  }
  const repo = await checkoutRepo(ci.cwd ?? process.cwd(), env);
  try {
    return await controlSub(cp, sub, rest, d, ci, env, repo);
  } catch (e) {
    // The store answered the probe and then failed (dropped, 429, 5xx): say so once and run the same command on the file queue, so nothing is lost.
    // An add that reached the store for some refs before failing is added to the file as well; the next control command moves the file items back
    // into the store, where the dedupe key makes the repeat a no-op.
    if (sub === "work") { d.err(`loki queue work: the Control Plane work queue failed (${e instanceof Error ? e.message : String(e)}); stopping\n`); return 1; }
    d.err(`loki queue: the Control Plane work queue failed (${e instanceof Error ? e.message : String(e)}); using the file queue (${queuePath(d.lokiDir)})\n`);
    return null;
  }
}

async function controlSub(cp: Cp, sub: string | undefined, rest: readonly string[], d: QueueDeps, ci: ControlInject, env: NodeJS.ProcessEnv, repo: string | null): Promise<number | null> {
  if (sub === "unhold") return controlUnhold(cp, rest, d);
  await cancelRanOffline(cp, d);
  if (sub === "add" || sub === "list" || sub === "run" || sub === "work") await moveFileItems(cp, d, repo);
  switch (sub) {
    case "add": return controlAdd(cp, rest, d, repo);
    case "list": {
      const extra = rest.find((a) => a !== "--json");
      if (extra !== undefined) { d.err(`loki queue list: unexpected argument '${extra}'\n${QUEUE_USAGE}`); return 2; }
      return controlList(cp, d, rest.includes("--json"), repo);
    }
    case "remove": case "rm": return controlRemove(cp, rest, d, repo);
    case "clear":
      if (rest.length > 0) { d.err(`loki queue clear: unexpected argument '${rest[0]}'\n${QUEUE_USAGE}`); return 2; }
      return controlRemove(cp, null, d, repo);
    case "run": return controlWork(cp, rest, d, repo, { drain: true, ci, env });
    case "work": return controlWork(cp, rest, d, repo, { drain: false, ci, env });
    default: return null; // usage and unknown words: the file path prints them, byte for byte
  }
}

// ---- B2: campaigns (`loki queue campaign ...`). Dark: with LOKI_QUEUE unset the word is refused with one usage line (exit 2, as the unknown
// subcommand it was) and no request is made; it is kept out of QUEUE_SUBCOMMANDS and QUEUE_USAGE so every other output is unchanged. With the
// switch on it needs a Control Plane whose /v1/queue answers; with none it says so and exits 2. The server does the work (routes/campaigns.ts):
// this client validates the list, sends it in batches and asks for transitions and status.
export const CAMPAIGN_USAGE = "usage: loki queue campaign <create <name> [<issue...>] [--file <list>] [--concurrency N] [--stop-after-failures N] [--max-runs N] [--no-pr] [--dry-run] | create <name> --instruction-file <text> --repos <list> --map <owner/repo path list> [the same options] | work [--once] [--no-pr] | start <name> | pause <name> | resume <name> | stop <name> [--cancel-running] | status [<name>] [--json]>\n";
/** Caps on a campaign list (untrusted input): the file at most 1 MiB, at most 5000 items, one line at most 2000 characters. */
export const CAMPAIGN_FILE_MAX_BYTES = 1024 * 1024;
export const CAMPAIGN_MAX_ITEMS = 5000;
const CAMPAIGN_BATCH = 200;

/** Parse campaign items from argv refs and a list file: one issue per line (owner/repo#N or a GitHub issue URL); blank lines and lines that start
 *  with "# " or "//" are comments. Every refused line is returned with its reason, so nothing is dropped silently; a duplicate names both lines. */
export function parseCampaignItems(lines: readonly { text: string; where: string }[]): { refs: string[]; refused: string[] } {
  const refs: string[] = [], refused: string[] = [], seen = new Map<string, string>();
  for (const { text, where } of lines) {
    const t = text.trim();
    if (t === "" || t === "#" || t.startsWith("# ") || t.startsWith("//")) continue;
    if (t.length > 2000) { refused.push(`${where}: longer than 2000 characters`); continue; }
    const n = normalizeRef(t);
    const m = n ? /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(n) : null;
    if (!n || !m) { refused.push(`${where}: not an issue of a named repository (owner/repo#N or a GitHub issue URL): ${JSON.stringify(t.slice(0, 120))}`); continue; }
    const repo = m[1]!.toLowerCase().replace(/\.git$/, ""), ref = `${repo}#${m[2]}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(repo) || repo.split("/")[1] === "." || repo.split("/")[1] === "..") { refused.push(`${where}: not a repository name: ${JSON.stringify(t.slice(0, 120))}`); continue; }
    const first = seen.get(ref);
    if (first) { refused.push(`${where}: ${ref} is a duplicate of ${first}`); continue; }
    seen.set(ref, where);
    refs.push(ref);
  }
  if (refs.length > CAMPAIGN_MAX_ITEMS) refused.push(`${refs.length} items: a campaign holds at most ${CAMPAIGN_MAX_ITEMS}`);
  return { refs, refused };
}

type CampOpts = { name: string | null; refs: string[]; file: string | null; instructionFile: string | null; reposFile: string | null; mapFile: string | null; once: boolean; concurrency?: number; stopAfterFailures?: number; maxRuns?: number; pr?: boolean; dryRun: boolean; cancelRunning: boolean; json: boolean };
function parseCampaignArgs(args: readonly string[]): CampOpts | string {
  const o: CampOpts = { name: null, refs: [], file: null, instructionFile: null, reposFile: null, mapFile: null, once: false, dryRun: false, cancelRunning: false, json: false };
  const num = (flag: string, v: string | undefined, lo: number, hi: number): number | string => { const n = Number(v); return v !== undefined && /^\d+$/.test(v) && n >= lo && n <= hi ? n : `${flag} needs a whole number from ${lo} to ${hi}`; };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const val = (): string | undefined => inline ?? args[++i];
    if (flag === "--file") { const v = val(); if (!v) return "--file needs a path"; o.file = v; continue; }
    if (flag === "--instruction-file") { const v = val(); if (!v) return "--instruction-file needs a path"; o.instructionFile = v; continue; }
    if (flag === "--repos") { const v = val(); if (!v) return "--repos needs a path"; o.reposFile = v; continue; }
    if (flag === "--map") { const v = val(); if (!v) return "--map needs a path"; o.mapFile = v; continue; }
    if (a === "--once") { o.once = true; continue; }
    if (flag === "--concurrency") { const n = num(flag, val(), 1, 100); if (typeof n === "string") return n; o.concurrency = n; continue; }
    if (flag === "--stop-after-failures") { const n = num(flag, val(), 1, CAMPAIGN_MAX_ITEMS); if (typeof n === "string") return n; o.stopAfterFailures = n; continue; }
    if (flag === "--max-runs") { const n = num(flag, val(), 1, CAMPAIGN_MAX_ITEMS * 10); if (typeof n === "string") return n; o.maxRuns = n; continue; }
    if (a === "--no-pr") { o.pr = false; continue; }
    if (a === "--dry-run") { o.dryRun = true; continue; }
    if (a === "--cancel-running") { o.cancelRunning = true; continue; }
    if (a === "--json") { o.json = true; continue; }
    if (a.startsWith("-")) { const guess = suggestWord(flag, ["--file", "--instruction-file", "--repos", "--map", "--once", "--concurrency", "--stop-after-failures", "--max-runs", "--no-pr", "--dry-run", "--cancel-running", "--json"]); return `unknown argument '${a}'${guess ? ` (did you mean '${guess}'?)` : ""}`; }
    if (o.name === null) o.name = a; else o.refs.push(a);
  }
  return o;
}

const campLine = (c: Record<string, unknown>): string => `${String(c.name)}  ${String(c.state)}${c.sealed ? "" : " (not sealed)"}  ${String(c.items_expected)} items  concurrency ${String(c.concurrency)}  ${String(c.id)}`;

async function campaignByName(cp: Cp, name: string): Promise<Record<string, unknown> | string> {
  const r = await cp.call("GET", `/v1/campaigns?${new URLSearchParams({ name, limit: "1" })}`);
  if (r.status !== 200) return `the Control Plane answered HTTP ${r.status}${typeof r.body.error === "string" ? `: ${r.body.error}` : ""}`;
  const c = ((r.body.campaigns as Record<string, unknown>[]) ?? [])[0];
  return c ?? `no campaign named ${name}`;
}

function printStatus(d: QueueDeps, b: Record<string, unknown>): void {
  const c = b.campaign as Record<string, unknown>, k = b.counts as Record<string, number>, ch = b.changes as Record<string, unknown>, lim = b.limits as Record<string, number>;
  d.out(`campaign ${String(c.name)} (${String(c.id)}): ${String(c.state)}${c.stop_reason ? ` (${String(c.stop_reason)})` : ""}\n`);
  d.out(`items: ${String(b.total)}  pending ${k.pending}  in queue ${k.queued}  done ${k.done}  failed ${k.failed}  cancelled ${k.cancelled}  skipped ${k.skipped}\n`);
  const running = b.running as { ref: string; worker: string | null; since: string | null }[];
  d.out(`running now: ${running.length === 0 ? "none" : running.map((r) => `${r.ref} (${r.worker ?? "?"}${r.since ? `, ${formatAge(r.since, d.now())}` : ""})`).join(", ")}\n`);
  if (running.length > 0 && (c.state === "paused" || c.state === "stopped")) d.out(`still running after ${c.state === "paused" ? "the pause" : "the stop"}: ${running.length} (left to finish; stop --cancel-running stops them)\n`);
  d.out(`waiting in the queue: ${String(b.waiting_in_queue)}\n`);
  const f = b.failed as { items: { ref: string; why: string }[]; total: number };
  if (f.total > 0) { d.out(`failed (${f.total}${f.total > f.items.length ? `, first ${f.items.length}` : ""}):\n`); for (const x of f.items) d.out(`  ${x.ref}: ${x.why}\n`); }
  const w = b.waiting_on_person as { items: { ref: string; verdict: string }[]; total: number };
  if (w.total > 0) { d.out(`waiting on a person (${w.total}${w.total > w.items.length ? `, first ${w.items.length}` : ""}):\n`); for (const x of w.items) d.out(`  ${x.ref}: ${x.verdict} (the run asked a question; answer it, then resume the run)\n`); }
  const v = Object.entries(ch.verdicts as Record<string, number>).map(([k2, n]) => `${k2} ${n}`).join(", ");
  d.out(`changes: ${String(ch.finished)} finished, ${String(ch.with_change)} with a recorded Change${v ? `; ${v}` : ""}; pull requests ${String(ch.pull_requests)}${ch.tampered ? `; tampered ${String(ch.tampered)}` : ""}\n`);
  d.out(typeof ch.cost_usd === "number" ? `cost: $${ch.cost_usd.toFixed(2)} (every finished item priced)\n` : Number(ch.finished) === 0 ? "cost: nothing finished yet\n" : `cost: unknown (${String(ch.cost_unknown_items)} of ${String(ch.finished)} finished items have no known cost; known so far $${Number(ch.known_usd).toFixed(2)})\n`);
  d.out(`concurrency ${lim.concurrency} (the work queue runs at most ${lim.queue_max_active} at once and ${lim.queue_max_active_per_repo} per repository)\n`);
}

/** A campaign input file (untrusted): at most CAMPAIGN_FILE_MAX_BYTES, read as UTF-8; the refusal, or the text. */
async function readCampaignFile(path: string, what: string): Promise<{ text: string } | { refused: string }> {
  try {
    const size = statSync(path).size;
    if (size > CAMPAIGN_FILE_MAX_BYTES) return { refused: `${what} ${path} is ${size} bytes; at most ${CAMPAIGN_FILE_MAX_BYTES}` };
    return { text: readFileSync(path, "utf8") };
  } catch (e) { return { refused: `cannot read ${what} ${path}: ${e instanceof Error ? e.message : String(e)}` }; }
}
/** Why a mapped checkout cannot run an item of repo, or null with its real path: it must be an existing directory that is the top of a git checkout
 *  whose GitHub origin is repo (compared in lower case without .git). Used at create and by the worker before each run; the path is only ever a
 *  working directory. */
export async function checkoutProblem(path: string, repo: string, env: NodeJS.ProcessEnv): Promise<{ real: string } | { problem: string }> {
  const { realpathSync, existsSync: ex } = await import("node:fs");
  let real: string;
  try { real = realpathSync(path); if (!statSync(real).isDirectory()) return { problem: `${path} is not a directory` }; } catch { return { problem: `${path} does not exist` }; }
  const top = Bun.spawnSync(["git", "-C", real, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe", env: { PATH: env.PATH ?? process.env.PATH ?? "", HOME: env.HOME ?? process.env.HOME ?? "" } });
  let topReal = "";
  try { topReal = top.exitCode === 0 ? realpathSync(top.stdout.toString().trim()) : ""; } catch { topReal = ""; }
  if (topReal !== real || !ex(join(real, ".git"))) return { problem: `${path} is not the top of a git checkout` };
  const origin = await checkoutRepo(real, env);
  if (origin !== repo) return { problem: `${path} is a checkout of ${origin.startsWith(`${LOCAL_REPO_OWNER}/`) ? "no GitHub repository (no origin)" : origin}, not ${repo}` };
  return { real };
}

/** `loki queue campaign create <name> --instruction-file F --repos R --map M`: one instruction applied in each listed repository's checkout. */
async function createInstructionCampaign(o: CampOpts, d: QueueDeps, ci: ControlInject, env: NodeJS.ProcessEnv): Promise<number> {
  const name = `loki queue campaign create`;
  if (!o.instructionFile || !o.reposFile || !o.mapFile) { d.err(`${name}: an instruction campaign needs --instruction-file, --repos and --map\n${CAMPAIGN_USAGE}`); return 2; }
  if (o.refs.length || o.file) { d.err(`${name}: an instruction campaign takes its repositories from --repos only\n${CAMPAIGN_USAGE}`); return 2; }
  const files = await Promise.all([readCampaignFile(o.instructionFile, "instruction file"), readCampaignFile(o.reposFile, "repository list"), readCampaignFile(o.mapFile, "path map")]);
  for (const f of files) if ("refused" in f) { d.err(`${name}: ${f.refused}\n`); return 2; }
  const [ins, reposText, mapText] = files.map((f) => (f as { text: string }).text) as [string, string, string];
  const instruction = ins.replace(/\n+$/, "");
  const refused: string[] = [];
  const why = instructionProblem(instruction);
  if (why) refused.push(`${o.instructionFile}: ${why}`);
  const comment = (t: string) => t === "" || t === "#" || t.startsWith("# ") || t.startsWith("//");
  const map = new Map<string, { path: string; where: string }>();
  mapText.split("\n").forEach((line, i) => {
    const t = line.trim(), where = `${o.mapFile}:${i + 1}`;
    if (comment(t)) return;
    const m = /^(\S+)\s+(.+)$/.exec(t);
    const repo = m ? m[1]!.toLowerCase().replace(/\.git$/, "") : "";
    if (!m || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9_.][a-z0-9_.-]*$/.test(repo)) { refused.push(`${where}: a map line is owner/repo then the checkout path: ${JSON.stringify(t.slice(0, 120))}`); return; }
    if (map.has(repo)) { refused.push(`${where}: ${repo} is mapped twice (first at ${map.get(repo)!.where})`); return; }
    map.set(repo, { path: resolve(m[2]!.trim()), where });
  });
  const items: { repo: string; path: string }[] = [], seen = new Map<string, string>();
  const lines = reposText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim(), where = `${o.reposFile}:${i + 1}`;
    if (comment(t)) continue;
    const repo = t.toLowerCase().replace(/\.git$/, "");
    if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9_.][a-z0-9_.-]*$/.test(repo) || /\/\.\.?$/.test(repo)) { refused.push(`${where}: not a repository (owner/repo): ${JSON.stringify(t.slice(0, 120))}`); continue; }
    if (seen.has(repo)) { refused.push(`${where}: ${repo} is a duplicate of ${seen.get(repo)} (a campaign runs one item per repository)`); continue; }
    seen.set(repo, where);
    const m = map.get(repo);
    if (!m) { refused.push(`${where}: ${repo} is not in the path map ${o.mapFile}`); continue; }
    const c = await checkoutProblem(m.path, repo, env);
    if ("problem" in c) { refused.push(`${where}: ${repo}: ${c.problem} (${m.where})`); continue; }
    items.push({ repo, path: c.real });
  }
  if (items.length > CAMPAIGN_MAX_ITEMS) refused.push(`${items.length} repositories: a campaign holds at most ${CAMPAIGN_MAX_ITEMS}`);
  if (items.length === 0 && refused.length === 0) { d.err(`${name}: ${o.reposFile} lists no repositories\n`); return 2; }
  const cp = await controlPlane(env, ci.fetchImpl ?? fetch);
  if (typeof cp === "string") { d.err(`loki queue campaign: LOKI_QUEUE=control but ${cp}\n`); return 2; }
  if (o.dryRun) {
    const st = await cp.call("GET", "/v1/queue/stats").catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
    const lim = (st.body.limits ?? {}) as Record<string, number>, conc = o.concurrency ?? 2;
    const eff = Math.min(conc, lim.max_active ?? conc, (lim.max_active_per_repo ?? conc) * Math.max(items.length, 1));
    const first = instruction.split("\n")[0] ?? "";
    d.out(`dry run: campaign ${o.name}: one instruction in ${items.length} repositor${items.length === 1 ? "y" : "ies"}; nothing is sent\n`);
    d.out(`instruction (${instruction.length} characters, ${instruction.split("\n").length} line${instruction.includes("\n") ? "s" : ""}), first line: ${first.length > 160 ? `${first.slice(0, 157)}...` : first}\n`);
    d.out(`concurrency ${conc}, effective ${eff} (work queue: at most ${lim.max_active ?? "?"} at once, ${lim.max_active_per_repo ?? "?"} per repository)\n`);
    d.out(`stop after ${o.stopAfterFailures ? `${o.stopAfterFailures} failed items` : "no number of failures"}; run cap ${o.maxRuns ?? "none"}; pull requests ${o.pr === false ? "no (--no-pr)" : "as each worker is set"}\n`);
    d.out("would queue, in this order (run by: loki queue campaign work, in each checkout below):\n");
    items.forEach((it, i) => d.out(`  ${String(i + 1).padStart(String(items.length).length)}  ${it.repo}  ${it.path}\n`));
    for (const r of refused) d.out(`refused: ${r}\n`);
    return refused.length ? 2 : 0;
  }
  if (refused.length) { for (const r of refused) d.err(`${name}: refused ${r}\n`); d.err(`${name}: nothing was created (${refused.length} refused line${refused.length === 1 ? "" : "s"}); fix them or remove them\n`); return 2; }
  const { createHash: ch } = await import("node:crypto");
  const spec = ch("sha256").update(`${instruction}\u0000${items.map((it) => `${it.repo}\t${it.path}`).join("\n")}`).digest("hex");
  const c = await cp.call("POST", "/v1/campaigns", { name: o.name, kind: "instruction", instruction, spec_sha256: spec, items_expected: items.length, ...(o.concurrency ? { concurrency: o.concurrency } : {}), ...(o.stopAfterFailures ? { stop_after_failures: o.stopAfterFailures } : {}), ...(o.maxRuns ? { max_runs: o.maxRuns } : {}), ...(o.pr === false ? { pr: false } : {}) });
  if (c.status !== 201 && c.status !== 200) { d.err(`${name}: the Control Plane refused it: HTTP ${c.status}${typeof c.body.error === "string" ? ` ${c.body.error}` : ""}\n`); return 1; }
  const camp = c.body.campaign as Record<string, unknown>, id = String(camp.id);
  if (camp.sealed) { d.out(`campaign ${o.name} already exists with this instruction and these repositories (${String(camp.state)}): ${id}\n`); return 0; }
  for (let i = 0; i < items.length; i += CAMPAIGN_BATCH) {
    const r = await cp.call("POST", `/v1/campaigns/${encodeURIComponent(id)}/items`, { items: items.slice(i, i + CAMPAIGN_BATCH).map((it, k) => ({ seq: i + k, ref: it.repo, path: it.path })) });
    if (r.status !== 200) { d.err(`${name}: items ${i + 1} to ${Math.min(i + CAMPAIGN_BATCH, items.length)} were refused: HTTP ${r.status}${typeof r.body.error === "string" ? ` ${r.body.error}` : ""}; run the same command again to finish\n`); return 1; }
  }
  const sl = await cp.call("POST", `/v1/campaigns/${encodeURIComponent(id)}/seal`, {});
  if (sl.status !== 200) { d.err(`${name}: not sealed: HTTP ${sl.status}${typeof sl.body.error === "string" ? ` ${sl.body.error}` : ""}; run the same command again to finish\n`); return 1; }
  d.out(`created campaign ${o.name} (${id}): one instruction in ${items.length} repositories, not started\nnext: loki queue campaign start ${o.name}, then loki queue campaign work on this machine\n`);
  return 0;
}

/** B2 task mode of controlWork: what to run for a leased task item, or why it fails. The instruction is read from its campaign (stored once there),
 *  checked again with the create rule (a secret-looking or control-character text planted in the store fails and the runner is never called), and passed
 *  as the one argv element --brief=TEXT (route.sh takes the value after the first "=" verbatim). The checkout is checked again and is only the
 *  run's working directory. */
async function prepareTask(cp: Cp, item: CpItem, env: NodeJS.ProcessEnv): Promise<{ ref: string; cwd: string; lokiDir: string; logName: string } | { fail: string }> {
  const req = (item.request ?? {}) as { path?: unknown; campaign?: unknown };
  const m = /^task:(cmp-[0-9a-f-]{36}):([0-9]{1,5})$/.exec(item.ref);
  if (!m || req.campaign !== m[1] || typeof req.path !== "string" || !item.repo) return { fail: "not a campaign task item; not run" };
  const r = await cp.call("GET", `/v1/campaigns/${encodeURIComponent(m[1]!)}`);
  const camp = (r.body.campaign ?? null) as { kind?: unknown; instruction?: unknown } | null;
  if (r.status !== 200 || !camp || camp.kind !== "instruction") return { fail: `its campaign ${m[1]} could not be read (HTTP ${r.status}); not run` };
  const why = instructionProblem(camp.instruction);
  if (why) return { fail: `${why}; not run` };
  const c = await checkoutProblem(req.path, item.repo, env);
  if ("problem" in c) return { fail: `${c.problem}; not run` };
  return { ref: `--brief=${camp.instruction as string}`, cwd: c.real, lokiDir: join(c.real, ".loki"), logName: `campaign-${m[1]!.slice(4, 12)}-${m[2]}` };
}

async function campaignCommand(args: readonly string[], d: QueueDeps, ci: ControlInject): Promise<number> {
  const env = ci.env ?? process.env, sub = args[0];
  if (!queueControlOn(env)) { d.err(`loki queue campaign: campaigns need the Control Plane work queue (LOKI_QUEUE=control, and a Control Plane started with it)\n${CAMPAIGN_USAGE}`); return 2; }
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") { d.err(CAMPAIGN_USAGE); return 2; }
  const subs = ["create", "start", "pause", "resume", "stop", "status", "work"];
  if (!subs.includes(sub)) { const guess = suggestWord(sub, subs); d.err(`loki queue campaign: unknown subcommand '${sub}'${guess ? ` (did you mean '${guess}'?)` : ""}\n${CAMPAIGN_USAGE}`); return 2; }
  const o = parseCampaignArgs(args.slice(1));
  if (typeof o === "string") { d.err(`loki queue campaign ${sub}: ${o}\n${CAMPAIGN_USAGE}`); return 2; }
  if (sub === "work") {
    if (o.name !== null || o.refs.length || o.file || o.instructionFile || o.reposFile || o.mapFile || o.dryRun || o.concurrency || o.stopAfterFailures || o.maxRuns || o.cancelRunning || o.json) { d.err(`loki queue campaign work: takes only --once and --no-pr\n${CAMPAIGN_USAGE}`); return 2; }
    const cp = await controlPlane(env, ci.fetchImpl ?? fetch);
    if (typeof cp === "string") { d.err(`loki queue campaign: LOKI_QUEUE=control but ${cp}\n`); return 2; }
    return controlWork(cp, [...(o.once ? ["--once"] : []), ...(o.pr === false ? ["--no-pr"] : [])], d, null, { drain: false, ci, env, task: true });
  }
  if (sub !== "create" && (o.refs.length > 0 || o.file || o.instructionFile || o.reposFile || o.mapFile || o.once || o.dryRun || o.concurrency || o.stopAfterFailures || o.maxRuns || o.pr === false)) { d.err(`loki queue campaign ${sub}: takes only a campaign name${sub === "stop" ? " and --cancel-running" : sub === "status" ? " and --json" : ""}\n${CAMPAIGN_USAGE}`); return 2; }
  if ((sub !== "status" && o.name === null) || (o.name !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.name))) { d.err(`loki queue campaign ${sub}: ${o.name === null ? "needs a campaign name" : `a name is 1 to 64 of A-Z a-z 0-9 . _ - (got ${JSON.stringify(o.name.slice(0, 80))})`}\n${CAMPAIGN_USAGE}`); return 2; }
  if (sub === "create" && (o.instructionFile || o.reposFile || o.mapFile)) return createInstructionCampaign(o, d, ci, env);
  if (sub === "create") {
    const lines = o.refs.map((text, i) => ({ text, where: `argument ${i + 1}` }));
    if (o.file) {
      let text: string;
      try {
        const { statSync: st } = await import("node:fs");
        const size = st(o.file).size;
        if (size > CAMPAIGN_FILE_MAX_BYTES) { d.err(`loki queue campaign create: ${o.file} is ${size} bytes; a campaign list is at most ${CAMPAIGN_FILE_MAX_BYTES}\n`); return 2; }
        text = readFileSync(o.file, "utf8");
      } catch (e) { d.err(`loki queue campaign create: cannot read ${o.file}: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
      text.split("\n").forEach((t, i) => lines.push({ text: t, where: `${o.file}:${i + 1}` }));
    }
    const { refs, refused } = parseCampaignItems(lines);
    if (refs.length === 0 && refused.length === 0) { d.err(`loki queue campaign create: no items (give issue refs or --file <list>)\n${CAMPAIGN_USAGE}`); return 2; }
    const cp = await controlPlane(env, ci.fetchImpl ?? fetch);
    if (typeof cp === "string") { d.err(`loki queue campaign: LOKI_QUEUE=control but ${cp}\n`); return 2; }
    if (o.dryRun) {
      const st = await cp.call("GET", "/v1/queue/stats").catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
      const lim = (st.body.limits ?? {}) as Record<string, number>, conc = o.concurrency ?? 2, repos = new Set(refs.map((r) => r.split("#")[0])).size;
      const eff = Math.min(conc, lim.max_active ?? conc, (lim.max_active_per_repo ?? conc) * Math.max(repos, 1));
      const have = await campaignByName(cp, o.name!);
      d.out(`dry run: campaign ${o.name}: ${refs.length} item${refs.length === 1 ? "" : "s"} in ${repos} repositor${repos === 1 ? "y" : "ies"}; nothing is sent\n`);
      if (typeof have !== "string") d.out(`a campaign named ${o.name} already exists (${String(have.state)}); create answers with it only when its items are these, else it is refused\n`);
      d.out(`concurrency ${conc}, effective ${eff} (work queue: at most ${lim.max_active ?? "?"} at once, ${lim.max_active_per_repo ?? "?"} per repository)\n`);
      d.out(`stop after ${o.stopAfterFailures ? `${o.stopAfterFailures} failed items` : "no number of failures"}; run cap ${o.maxRuns ?? "none"}; pull requests ${o.pr === false ? "no (--no-pr)" : "as each worker is set"}\n`);
      d.out("would queue, in this order (a worker in a checkout of each repository runs it: loki queue work):\n");
      refs.forEach((r, i) => d.out(`  ${String(i + 1).padStart(String(refs.length).length)}  ${r}\n`));
      for (const r of refused) d.out(`refused: ${r}\n`);
      return refused.length ? 2 : 0;
    }
    if (refused.length) { for (const r of refused) d.err(`loki queue campaign create: refused ${r}\n`); d.err(`loki queue campaign create: nothing was created (${refused.length} refused line${refused.length === 1 ? "" : "s"}); fix them or remove them\n`); return 2; }
    const { createHash: ch } = await import("node:crypto");
    const spec = ch("sha256").update(refs.join("\n")).digest("hex");
    const c = await cp.call("POST", "/v1/campaigns", { name: o.name, spec_sha256: spec, items_expected: refs.length, ...(o.concurrency ? { concurrency: o.concurrency } : {}), ...(o.stopAfterFailures ? { stop_after_failures: o.stopAfterFailures } : {}), ...(o.maxRuns ? { max_runs: o.maxRuns } : {}), ...(o.pr === false ? { pr: false } : {}) });
    if (c.status !== 201 && c.status !== 200) { d.err(`loki queue campaign create: the Control Plane refused it: HTTP ${c.status}${typeof c.body.error === "string" ? ` ${c.body.error}` : ""}\n`); return 1; }
    const camp = c.body.campaign as Record<string, unknown>, id = String(camp.id);
    if (camp.sealed) { d.out(`campaign ${o.name} already exists with these items (${String(camp.state)}): ${id}\n`); return 0; }
    // Every batch is sent again on a replay: the server stores what it does not have and compares the rest, so a create cut half way and run again
    // ends with exactly these items, and only a sealed campaign can start.
    for (let i = 0; i < refs.length; i += CAMPAIGN_BATCH) {
      const r = await cp.call("POST", `/v1/campaigns/${encodeURIComponent(id)}/items`, { items: refs.slice(i, i + CAMPAIGN_BATCH).map((ref, k) => ({ seq: i + k, ref })) });
      if (r.status !== 200) { d.err(`loki queue campaign create: items ${i + 1} to ${Math.min(i + CAMPAIGN_BATCH, refs.length)} were refused: HTTP ${r.status}${typeof r.body.error === "string" ? ` ${r.body.error}` : ""}; run the same command again to finish\n`); return 1; }
    }
    const s = await cp.call("POST", `/v1/campaigns/${encodeURIComponent(id)}/seal`, {});
    if (s.status !== 200) { d.err(`loki queue campaign create: not sealed: HTTP ${s.status}${typeof s.body.error === "string" ? ` ${s.body.error}` : ""}; run the same command again to finish\n`); return 1; }
    d.out(`created campaign ${o.name} (${id}): ${refs.length} items, not started\nnext: loki queue campaign start ${o.name}\n`);
    return 0;
  }
  const cp = await controlPlane(env, ci.fetchImpl ?? fetch);
  if (typeof cp === "string") { d.err(`loki queue campaign: LOKI_QUEUE=control but ${cp}\n`); return 2; }
  if (sub === "status" && o.name === null) {
    const r = await cp.call("GET", "/v1/campaigns?limit=200");
    if (r.status !== 200) { d.err(`loki queue campaign status: HTTP ${r.status}\n`); return 1; }
    if (o.json) { d.out(JSON.stringify(r.body) + "\n"); return 0; }
    const cs = (r.body.campaigns as Record<string, unknown>[]) ?? [];
    if (cs.length === 0) d.out("no campaigns\nnext: loki queue campaign create <name> --file <list>\n");
    for (const c of cs) d.out(`${campLine(c)}\n`);
    if (Number(r.body.total) > cs.length) d.out(`(newest ${cs.length} of ${String(r.body.total)})\n`);
    return 0;
  }
  const c = await campaignByName(cp, o.name!);
  if (typeof c === "string") { d.err(`loki queue campaign ${sub}: ${c}\n`); return 1; }
  const id = encodeURIComponent(String(c.id));
  if (sub === "status") {
    const r = await cp.call("GET", `/v1/campaigns/${id}`);
    if (r.status !== 200) { d.err(`loki queue campaign status: HTTP ${r.status}\n`); return 1; }
    if (o.json) d.out(JSON.stringify(r.body) + "\n"); else printStatus(d, r.body);
    return 0;
  }
  const r = await cp.call("POST", `/v1/campaigns/${id}/${sub}`, sub === "stop" && o.cancelRunning ? { cancel_running: true } : {});
  if (r.status !== 200) { d.err(`loki queue campaign ${sub}: ${typeof r.body.error === "string" ? r.body.error : `HTTP ${r.status}`}\n`); return 1; }
  const after = r.body.campaign as Record<string, unknown>;
  d.out(r.body.changed ? `campaign ${o.name}: ${String(after.state)}\n` : `campaign ${o.name} is already ${String(after.state)}\n`);
  if (sub === "start" || sub === "resume") d.out(`workers run its items: loki queue work in a checkout of each repository (LOKI_QUEUE=control)\n`);
  if (sub === "pause") d.out("items already running finish; nothing new starts until: loki queue campaign resume " + o.name + "\n");
  if (sub === "stop" && !o.cancelRunning) d.out("items already running finish (loki queue campaign status shows them); stop --cancel-running stops them too\n");
  return 0;
}

export async function runQueue(args: readonly string[], inject?: Partial<QueueDeps> & { control?: ControlInject }): Promise<number> {
  const lokiDir = inject?.lokiDir ?? process.env["LOKI_DIR"] ?? resolve(process.cwd(), ".loki");
  const d: QueueDeps = {
    lokiDir,
    runner: inject?.runner ?? makeDefaultRunner(lokiDir, resolve(installRoot(), "bin", "loki")), // each run from the install, never from the copy this worker works from
    governor: inject?.governor ?? defaultGovernor,
    now: inject?.now ?? (() => new Date()),
    out: inject?.out ?? ((s) => void process.stdout.write(s)),
    err: inject?.err ?? ((s) => void process.stderr.write(s)),
  };
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "work-goal") return workGoal(rest, d, inject?.control ?? {});
  if (sub === "worker-identity" || sub === "work-pinned") return pinnedWorkerCommand(sub, rest, d, inject?.control ?? {});
  if (sub === "campaign") {
    return campaignCommand(rest, d, inject?.control ?? {}).catch((e: unknown) => {
      d.err(`loki queue campaign: the Control Plane stopped answering (${e instanceof Error ? e.message : String(e)}); run the same command again to finish\n`);
      return 1;
    });
  }
  if (queueControlOn(inject?.control?.env ?? process.env) && (sub === "work" || sub === "unhold" || (sub !== undefined && (QUEUE_SUBCOMMANDS as readonly string[]).includes(sub)))) {
    const r = await controlQueue(sub, rest, d, inject?.control ?? {});
    if (r !== null) return r;
  }
  switch (sub) {
    case "add":
      return queueAdd(rest, d);
    case "list":
    {
      const extra = rest.find((a) => a !== "--json");
      if (extra !== undefined) {
        d.err(`loki queue list: unexpected argument '${extra}'\n${QUEUE_USAGE}`);
        return 2;
      }
      return queueList(d, rest.includes("--json"));
    }
    case "remove":
    case "rm":
      return queueRemove(rest, d);
    case "clear":
      if (rest.length > 0) {
        d.err(`loki queue clear: unexpected argument '${rest[0]}'\n${QUEUE_USAGE}`);
        return 2;
      }
      return queueClear(d);
    case "run":
      return queueRun(rest, d);
    default: {
      if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
        d.err(QUEUE_USAGE);
        return 2;
      }
      const guess = suggestWord(sub, [...QUEUE_SUBCOMMANDS, "worker-identity", "work-pinned"]);
      d.err(`loki queue: unknown subcommand '${sub}'${guess ? ` (did you mean '${guess}'?)` : ""}\n${QUEUE_USAGE}`);
      return 2;
    }
  }
}
