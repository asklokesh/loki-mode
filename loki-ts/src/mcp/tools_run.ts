// The tools that start, follow, verify and seal a Loki 10 run, and the deterministic fast check. They call the same bin/loki a person runs, with argument
// lists only (never a shell); every path is checked to sit inside the project the server was started in.
import { usdText } from "../measures/compute.ts";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { verifyFast as runFast } from "../verify/fast.ts";
import { ghHost, GITHUB, linkLocal } from "../util/code_host.ts";
import { parseRemote, isStrayRun, repoId, runHome } from "../util/repo_record.ts";
import { isVerifyRunId, latestVerifyRun } from "../verify/command.ts";
import { summarize } from "../commands/run_status.ts";
import { resultOfRun } from "../util/run_outputs.ts";
import { partialCost, readEvents as readEnvelopes } from "../engine10/events.ts";
import { onlyWallPublish } from "../util/seal_drift.ts";
import { safeGit, safeGitRun } from "../util/safe_git.ts";
import { maskForModel } from "../util/redact.ts";
import { MAX_ANSWER, readBlocked, type BlockedRun } from "../features/blocked_answer.ts";
import { lateReason, liveCheck, runDirEvents, writeDirective, type Ev } from "../util/steer_inbox.ts";
import { readIntentRevisions, STEER_MAX_BYTES, type IntentRevision } from "../util/steer.ts";
import { verifyRunPid } from "../util/run_pid.ts";
import { LokiToolError, validatePath, type ToolDef } from "./contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
let lokiBin: string | null = null;

/** A test hands the tools a stand-in for bin/loki (no run starts a model). */
export const setLokiBin = (p: string | null): void => { lokiBin = p; };
const LOKI_BIN = (): string => lokiBin ?? join(REPO_ROOT, "bin", "loki");
const RUNS_REL = join(".loki", "runs");
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_WAIT_MS = 2000;
const VERIFY_TIMEOUT_MS = 120000;
const DROPPED_ENV = ["LOKI_CONTROL_TOKEN", "LOKI_MCP_AUTH_TOKEN", "SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_WEBHOOK_URL"];
const TAIL_BYTES = 256 * 1024;
const KILL_AFTER_MS = 10000;
const TERMINAL = new Set(["stage.completed", "stage.failed", "stage.skipped"]);
const inProject = (p: string): string => validatePath(p, ["."]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** One bare word is a command of loki (stop, update, rollback), never a task: bin/loki would run it. A tracker key such as SHOP-12 is no such word. */
const loneWord = (s: string): boolean => /^[A-Za-z][\w-]*$/.test(s.trim()) && !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(s.trim());

/** The environment a started run sees: this server's, without tokens that belong to the Hub, this server or Slack, with the browser off. */
export function runEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!DROPPED_ENV.includes(k))
      env[k] = v;
  env["LOKI_NO_BROWSER"] = "1";
  return env;
}

/** A run started here gets no Hub token, so it cannot ask what an admin set for this person. The server asks first, as `loki start` would, about the model
 *  endpoint of the provider that run would use: a reached spend cap or a refused endpoint is returned with the Hub's sentence. The run's limit is the smaller
 *  of the person's own cap and what is left of the company's. A run in a clone does not have the person's saved provider or uncommitted loki.yaml, so both
 *  are handed to it. "nomodel" (verify-pr) spends nothing: only the refusal applies. The spend is read, never reserved: runs started together can together
 *  pass the cap. */
export async function companyRules(repo: string, child: "here" | "clone" | "nomodel" = "here", recorded?: string): Promise<{ refusal: string | null; env: NodeJS.ProcessEnv; left?: number | null }> {
  const env: NodeJS.ProcessEnv = {}, refuse = (refusal: string) => ({ refusal, env: {} });
  const { resolveRunProvider } = await import("../runner/state.ts");
  const saved = resolveRunProvider(undefined, process.env, repo);
  if (child === "clone" && saved.refusal)
    return refuse(saved.refusal.trim());
  if (child === "clone" && saved.source === "saved")
    env["LOKI_PROVIDER"] = saved.provider;
  let left: number | null = null;
  if (process.env["LOKI_CONTROL_TOKEN"]) { // without it the run reads this person's own sign-in itself
    const { holdToEndpoints } = await import("../e10ext/budget_cap.ts");
    const { inferProvider } = await import("../util/one_line_goal.ts");
    const provider = recorded ?? inferProvider(process.env, saved.source !== "default")?.provider ?? saved.provider; // a run that goes on keeps its own
    const { hub, refused } = await holdToEndpoints(repo, { ...process.env }, { provider });
    const refusal = hub.stop ?? refused;
    if (refusal !== null)
      return refuse(refusal);
    if (hub.left !== null)
      left = Math.max(Math.floor(hub.left * 100) / 100, 0.01);
  }
  if (child === "nomodel" || (child === "here" && left === null))
    return { refusal: null, env };
  const { resolveCap } = await import("../e10ext/budget_cap.ts");
  const own = resolveCap(null, repo, runEnv());
  if ("error" in own) // a run here reads the same bad value and refuses itself; a clone would not see it
    return child === "clone" ? refuse(own.error) : { refusal: null, env };
  const caps = [own.usd, left ?? 0].filter((usd) => usd > 0);
  if (caps.length)
    env["LOKI_BUDGET_LIMIT"] = String(Math.min(...caps));
  return { refusal: null, env, left };
}
const notStarted = (why: string): Rec => ({ error: `run not started: ${why}`, code: "company_rule" });

export interface LokiExit {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

const PR_PHASES = ["checkout", "setup", "checking", "finalizing"];
interface Verification {
  signal: AbortSignal;
  progress: (phase: string, step: number) => void;
  host: string;
}

/** Run bin/loki to its end without blocking the server: a seal takes minutes, and the client's other calls (and its pings) must still be answered. Only
 *  the tail is kept for logs. A PR verdict requires one complete JSON document, never a suffix. */
export function runLokiBin(args: readonly string[], o: { cwd?: string; timeoutMs: number; verification?: Verification; env?: NodeJS.ProcessEnv }): Promise<LokiExit> {
  return new Promise((done) => {
    const env = { ...runEnv(), ...o.env };
    if (args[0] === "verify") {
      delete env["LOKI_VERIFY_ALLOW_UNSIGNED"];
      delete env["LOKI_VERIFY_ALLOW_HEAD_DRIFT"];
    }
    const job = o.verification;
    if (job) {
      for (const key of Object.keys(env))
        if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*)$/.test(key))
          delete env[key];
      Object.assign(env, { TMPDIR: o.cwd, TMP: o.cwd, TEMP: o.cwd, GH_HOST: job.host,
        LOKI_CONTROL: "0", DO_NOT_TRACK: "1", LOKI_TELEMETRY_DISABLED: "1", LOKI_NO_UPDATE_CHECK: "1" });
    }
    const proc = spawn(LOKI_BIN(), [...args], { cwd: o.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const report: Buffer[] = [];
    let bytes = 0;
    const limit = 8 * 1024 * 1024;
    const kept: Record<"stdout" | "stderr", Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    for (const name of ["stdout", "stderr"] as const) {
      proc[name].on("data", (chunk: Buffer) => {
        if (job) {
          if (name === "stdout" && (bytes += chunk.length) <= limit)
            report.push(chunk);
          return;
        }
        const all = Buffer.concat([kept[name], chunk]);
        kept[name] = all.subarray(Math.max(0, all.length - TAIL_BYTES));
      });
    }
    // Allow the CLI to unwind its Docker services before removing the private workspace.
    const cancel = (): void => {
      try { writeFileSync(join(o.cwd!, "cancel"), "", { flag: "wx", mode: 0o600 }); }
      catch { /* duplicate cancellation, or the worker already exited */ }
    };
    let step = 0;
    const poll = job && setInterval(() => {
      if (job.signal.aborted) return;
      try {
        const next = PR_PHASES.findLastIndex(phase => existsSync(join(o.cwd!, "phase-" + phase))) + 1;
        if (next > step) {
          step = next;
          job.progress(PR_PHASES[step - 1]!, step);
        }
      } catch { /* the worker has not yet reported a phase */ }
    }, 150);
    job?.signal.addEventListener("abort", cancel, { once: true });
    if (job?.signal.aborted) cancel();
    let timedOut = false;
    let killer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      if (job) return cancel();
      proc.kill("SIGTERM");
      killer = setTimeout(() => proc.kill("SIGKILL"), KILL_AFTER_MS);
    }, o.timeoutMs);
    const finish = (status: number | null, error?: string): void => {
      clearTimeout(timer);
      clearTimeout(killer);
      clearInterval(poll);
      job?.signal.removeEventListener("abort", cancel);
      if (job) {
        if (bytes > limit) error = "report too large";
        else kept.stdout = Buffer.concat(report);
      }
      done({ status, stdout: kept.stdout.toString("utf8"), stderr: kept.stderr.toString("utf8"), timedOut, ...(error ? { error } : {}) });
    };
    proc.once("error", (e) => finish(null, e.message));
    proc.once("close", (code) => finish(code));
  });
}

const runIds = (repo: string): string[] => {
  const d = join(repo, RUNS_REL);
  try {
    return readdirSync(d).filter((n) => { try {
      return statSync(join(d, n)).isDirectory();
    }
    catch {
      return false;
    } }).sort();
  }
  catch {
    return [];
  }
};

const logTail = (path: string, lines = 20): string => {
  try {
    const b = readFileSync(path);
    return b.subarray(Math.max(0, b.length - 65536)).toString("utf8").split(/\r?\n/).slice(-lines).join("\n");
  }
  catch (e) {
    return `(log unreadable: ${(e as Error).message})`;
  }
};

const readEvents = (path: string): Rec[] => readFileSync(path, "utf8").split("\n").flatMap((l) => {
  const t = l.trim();
  if (!t)
    return [];
  try {
    const e = JSON.parse(t);
    return e && typeof e === "object" && !Array.isArray(e) ? [e] : [];
  }
  catch {
    return [];
  }
});

/** The id of a run that works in a worktree of its own (the default), from the start line that names it. */
export function runInWorktree(logPath: string): string | null {
  try {
    return /\/worktrees\/(e10-[A-Za-z0-9-]+)/.exec(readFileSync(logPath, "utf8").slice(0, 65536))?.[1] ?? null;
  }
  catch {
    return null;
  }
}
/** Where the run named, or the newest one, keeps its log: this folder, or the one it works in (util/repo_record.ts runHome). */
const runsRoot = (repo: string, id = ""): { root: string; newest: string | null } => {
  const here = join(repo, RUNS_REL);
  const at = id && existsSync(join(here, id, "events.jsonl")) ? null : runHome(repo, id || undefined);
  return at ? { root: join(at.loki, "runs"), newest: at.runId } : { root: here, newest: runIds(repo).at(-1) ?? null };
};

// ---- loki_v10_run ----
/** Runs this server started: a run has its id before its first event, and a poll in between must not read as an unknown run. */
const startedRuns = new Map<string, { repo: string; proc: ReturnType<typeof spawn>; log: string }>();
const startedAs = (id: string, proc: ReturnType<typeof spawn>, repo: string, log: string): Rec => {
  startedRuns.set(id, { repo, proc, log });
  return { run_id: id, pid: proc.pid, log_path: log };
};
/** What to say about a run with no events yet: still starting, or ended before it wrote one. null: not a run this server started here. */
const notYet = (id: string, repo: string): Rec | null => {
  const s = startedRuns.get(id);
  if (!s || s.repo !== repo)
    return null;
  return s.proc.exitCode === null && s.proc.signalCode === null
    ? { run_id: id, phase: "starting", done: false, verdict: null, cost_usd: null, events: 0, can_tell: null, why_not: "the run has not written its first event yet" }
    : { ok: false, error: `run ${id} ended before it wrote an event. Log tail:\n${maskForModel(logTail(s.log))}`, hint: `The full log is ${s.log}` };
};
export async function v10Run(ref: string, repoPath: string): Promise<Rec> {
  if (typeof ref !== "string" || !ref.trim() || ref.startsWith("-") || ref.includes("\0"))
    return { error: "invalid ref: must be a non-empty task or issue reference that does not start with '-'" };
  if (loneWord(ref))
    return { error: "invalid ref: one word is a loki command, not a task; describe the task in a sentence, or give an issue reference" };
  let repo: string;
  let logDir: string;
  try {
    repo = inProject(repoPath);
    logDir = inProject(join(repo, ".loki")); // a link here would put the log outside the project
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  if (!existsSync(repo) || !statSync(repo).isDirectory())
    return { error: `repo_path is not a directory: ${repoPath}` };
  const rules = await companyRules(repo);
  if (rules.refusal !== null)
    return notStarted(rules.refusal);
  const before = new Set(runIds(repo));
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `v10-mcp-${Date.now()}.log`);
  const fd = openSync(logPath, "a");
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn(LOKI_BIN(), [ref], { cwd: repo, env: { ...runEnv(), ...rules.env }, stdio: ["ignore", fd, fd], detached: true });
  }
  catch (e) {
    closeSync(fd);
    return { error: `could not start loki: ${(e as Error).message}` };
  }
  closeSync(fd);
  let spawnError: string | null = null;
  proc.on("error", (e) => { spawnError = e.message; });
  proc.unref();
  const deadline = Date.now() + RUN_ID_WAIT_MS;
  for (;;) {
    const fresh = runIds(repo).filter((r) => !before.has(r));
    if (fresh.length)
      return startedAs(fresh[fresh.length - 1]!, proc, repo, logPath);
    const elsewhere = runInWorktree(logPath);
    if (elsewhere)
      return startedAs(elsewhere, proc, repo, logPath);
    if (spawnError)
      return { error: `could not start loki: ${spawnError}` };
    if (typeof proc.exitCode === "number")
      return { error: `loki exited ${proc.exitCode} before a run started. Log tail:\n${logTail(logPath)}`, run_id: null, pid: proc.pid, log_path: logPath };
    if (Date.now() >= deadline)
      return { run_id: null, pid: proc.pid, log_path: logPath };
    await sleep(100);
  }
}

const PROVEN_WORDS = ["VERIFIED", "TESTED", "ALREADY_SATISFIED"];
/** What the terminal says about an ended run (util/run_outputs.ts resultOfRun): its label, what is left and whose turn it is. A proven verdict the run no
 *  longer reads as is replaced, and the word it ended with is kept as sealed_as. null: the folder holds no run that reader knows. */
export function asRead(runDir: string, runId: string, verdict: unknown): Rec | null {
  const r = resultOfRun(runDir, runId);
  if (!r)
    return null;
  const lowered = typeof verdict === "string" && PROVEN_WORDS.includes(verdict) && r.label !== verdict;
  return { label: r.label, left: r.left.map((i) => i.what), who: r.who, next: r.next.say, command: r.next.command, ...(lowered ? { verdict: r.label, sealed_as: verdict } : {}) };
}

/** The folder `runs` sits in is a .loki of a checkout or a worktree; its parent is what the readers of a run take. Null for the repository's record, where
 *  a run whose worktree is gone is kept: nothing can be answered or directed there. */
const checkoutOf = (lokiDir: string): string | null => (basename(lokiDir) === ".loki" ? dirname(lokiDir) : null);
/** Runs this server has started `loki answer` for and whose child has not ended: the run takes a while to say it goes on. */
const answering = new Set<string>();
/** What a person can still tell the run in `root`: answer its question, direct it, or neither and why. loki_v10_status shows what loki_v10_tell then does. */
function tellWay(root: string, id: string): { way: "answer" | "direct" | null; why: string | null; blocked: BlockedRun | null; ev: Ev[] } {
  const runDir = join(root, id), ev = runDirEvents(runDir), checkout = checkoutOf(dirname(root));
  const read = checkout ? readBlocked(checkout, id) : null, blocked = read && typeof read !== "string" ? read : null;
  const no = (why: string) => ({ way: null, why, blocked, ev });
  const done = ev.findLastIndex((e) => e.type === "run.completed"), resumed = ev.findLastIndex((e) => e.type === "run.resumed");
  if (resumed > done && done >= 0 && verifyRunPid(runDir, id).ok)
    return no("the run is going on again after an answer");
  if (answering.has(runDir))
    return no("an answer is on its way to the run");
  if (blocked && done > resumed)
    return verifyRunPid(runDir, id).ok ? no("the run is going on again already") : { way: "answer", why: null, blocked, ev };
  if (resumed > done && done >= 0)
    return no("the run went on after an answer and is not running now");
  const live = liveCheck(runDir, id, ev);
  if (!live.ok)
    return no(live.error);
  const late = lateReason(ev);
  return late ? no(late.error) : { way: "direct", why: null, blocked, ev };
}

// ---- loki_v10_tell ----
export async function v10Tell(runId: string, repoPath: string, text: string): Promise<Rec> {
  if (typeof text !== "string" || !text.trim() || text.includes("\0"))
    return { error: "invalid text: must be non-empty text without a NUL byte" };
  if (!repoPath)
    return { error: "repo_path is required" };
  let repo: string;
  try {
    repo = inProject(repoPath);
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  if (runId && !RUN_ID_RE.test(runId))
    return { error: "invalid run_id" };
  const at = runsRoot(repo, runId), id = runId || at.newest;
  if (!id)
    return { error: "no v10 runs found under .loki/runs" };
  const runDir = join(at.root, id);
  if (!existsSync(join(runDir, "events.jsonl"))) {
    const early = notYet(id, repo);
    return early ? { error: early["error"] ?? `${early["why_not"]}; try again in a few seconds` } : { error: `no events.jsonl for run ${id}` };
  }
  const told = tellWay(at.root, id);
  if (told.way === null)
    return { error: told.why };
  if (told.way === "direct") {
    if (/^(0|false)$/i.test(process.env["LOKI_PROMPT_INJECTION"] ?? ""))
      return { error: "LOKI_PROMPT_INJECTION is off, so the run would not read a direction; nothing was sent" };
    let name = "";
    try { name = safeGit(repo, ["config", "user.name"]).trim(); } catch { /* none set */ }
    // the inbox splits on directive header lines: a line of the text that looks like one is quoted, so it cannot name another author or source
    const body = text.replace(/\r\n?/g, "\n").replace(/^(?=## Operator directive)/gm, "> ");
    if (Buffer.byteLength(body) > STEER_MAX_BYTES - 512) // room for the header line: a larger inbox is never read and refuses the run
      return { error: `the direction is over ${STEER_MAX_BYTES - 512} bytes; nothing was sent` };
    const w = writeDirective(dirname(at.root), body, name || process.env["USER"] || "", `mcp@${id}`); // addressed: a later run drops it unread
    return w.ok ? { did: "directed", run_id: id, rev: w.rev } : { error: w.error, code: w.code };
  }
  if (text.trim().length > MAX_ANSWER)
    return { error: `the answer is over ${MAX_ANSWER} characters; nothing was sent` };
  // held from here: a second call while the rules are asked or the child prepares would answer twice
  answering.add(runDir);
  const release = (): void => { answering.delete(runDir); };
  let held = false;
  try {
    return await answerRun(repo, id, runDir, text, told.ev, (proc) => { held = true; proc.on("exit", release); proc.on("error", release); });
  }
  finally {
    if (!held)
      release();
  }
}

async function answerRun(repo: string, id: string, runDir: string, text: string, ev: readonly Ev[], started: (proc: ReturnType<typeof spawn>) => void): Promise<Rec> {
  let logDir: string;
  try {
    logDir = inProject(join(repo, ".loki")); // a link here would put the log outside the project
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  const first = ev.find((e) => e.type === "run.started")?.data as Rec | undefined, limit = Number(first?.["max_cost_usd"]);
  const rules = await companyRules(repo, "here", typeof first?.["provider"] === "string" ? first["provider"] : undefined);
  if (rules.refusal !== null)
    return notStarted(rules.refusal);
  // a run that goes on keeps the limit it started with, over LOKI_BUDGET_LIMIT, and one with none stays without: it is not started when what it may
  // still spend (its limit less what it has spent) is more than what is left of the company's cap, or has no bound
  if (typeof rules.left === "number") {
    if (!(limit > 0))
      return notStarted(`This run has no spend limit of its own and ${usdText(rules.left)} is left of the company's cap.`);
    const more = Math.round((limit - partialCost(readEnvelopes(join(runDir, "events.jsonl")), false, dirname(dirname(runDir))).usd) * 100) / 100;
    if (more > rules.left)
      return notStarted(`This run may still spend ${usdText(more)} and ${usdText(rules.left)} is left of the company's cap.`);
  }
  const resumes = (): number => runDirEvents(runDir).filter((e) => e.type === "run.resumed").length, before = resumes();
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `answer-mcp-${Date.now()}.log`);
  const fd = openSync(logPath, "a");
  let proc: ReturnType<typeof spawn>;
  try {
    // a text that starts with a dash is joined to its flag, so no part of the command line reads it as an option
    proc = spawn(LOKI_BIN(), ["answer", id, ...(text.startsWith("-") ? [`--text=${text}`] : ["--text", text])], { cwd: repo, env: { ...runEnv(), ...rules.env }, stdio: ["ignore", fd, fd], detached: true });
  }
  catch (e) {
    closeSync(fd);
    return { error: `could not start loki: ${(e as Error).message}` };
  }
  closeSync(fd);
  let spawnError: string | null = null;
  proc.on("error", (e) => { spawnError = e.message; });
  started(proc);
  proc.unref();
  const deadline = Date.now() + RUN_ID_WAIT_MS;
  while (resumes() === before && Date.now() < deadline) { // a refused answer exits at once: say so instead of "answered"
    if (spawnError)
      return { error: `could not start loki: ${spawnError}` };
    if (proc.exitCode === 0)
      break;
    if (proc.exitCode !== null || proc.signalCode !== null)
      return { error: `loki answer exited ${proc.exitCode ?? proc.signalCode} before the run went on. Log tail:\n${logTail(logPath)}`, log_path: logPath };
    await sleep(100);
  }
  // exit 0 with no resume: the answer was recorded for a program, or there was nothing left to go on with; the log says which
  if (resumes() === before && proc.exitCode === 0)
    return { did: "no_resume", run_id: id, resumed: false, log_path: logPath, message: `loki answer ended and the run did not go on. Log tail:\n${logTail(logPath)}` };
  // resumed false: loki answer was started and has not said yet that the run goes on; its log does
  return { did: "answered", run_id: id, pid: proc.pid, log_path: logPath, resumed: resumes() > before };
}

// ---- loki_v10_status ----
export function v10Status(runId: string, repoPath: string): Rec {
  if (!repoPath)
    return { error: "repo_path is required" };
  let repo: string;
  try {
    repo = inProject(repoPath);
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  if (runId && (runId.includes("/") || runId.includes("\\") || runId.startsWith(".") || runId.includes("\0")))
    return { error: "invalid run_id" };
  const at = runsRoot(repo, runId), id = runId || at.newest;
  if (!id)
    return { error: "no v10 runs found under .loki/runs" };
  const eventsPath = join(at.root, id, "events.jsonl");
  if (!existsSync(eventsPath) || !statSync(eventsPath).isFile())
    return notYet(id, repo) ?? { error: `no events.jsonl for run ${id}` };
  const events = readEvents(eventsPath);
  const open = new Set<string>();
  let verdict: string | null = null;
  let question: string | null = null;
  let done = false;
  let usd = 0;
  let sawCost = false;
  let unmeasured = false;
  for (const e of events) {
    const t = e["type"];
    const stage = e["stage"];
    const data: Rec = e["data"] && typeof e["data"] === "object" ? e["data"] : {};
    if (stage) {
      if (t === "stage.started")
        open.add(stage);
      else if (TERMINAL.has(t))
        open.delete(stage);
    }
    if (t === "stage.completed" && (stage === "implement" || stage === "fix") && typeof data["spec_conflict_reason"] === "string" && data["spec_conflict_reason"]) {
      question = data["spec_conflict_reason"].replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500); // a later fix reason overwrites implement's (conflictReasonOf in engine10/events.ts)
    }
    if (t === "run.completed") {
      done = true;
      verdict = typeof data["verdict"] === "string" ? data["verdict"] : null;
    }
    else if (t === "cost") {
      sawCost = true;
      if (typeof data["usd"] === "number")
        usd += data["usd"];
      else
        unmeasured = true;
    }
  }
  const result: Rec = { run_id: id, phase: done ? "done" : [...open].sort().join("+") || "starting", done, verdict, cost_usd: sawCost && !unmeasured ? usd : null, events: events.length };
  const told = tellWay(at.root, id), live = liveCheck(join(at.root, id), id, told.ev).ok, checkout = checkoutOf(dirname(at.root)), since = Date.parse(String(events[0]?.["ts"]));
  // directions are read from the folder's own record; a run kept in the repository record has none to read, which is unknown, not none
  Object.assign(result, { run_dir: join(at.root, id), can_tell: told.way, why_not: told.why, directions: checkout && Number.isFinite(since) ? readIntentRevisions(checkout, since).filter((r: IntentRevision) => live || r.at <= Date.parse(String(events.at(-1)?.["ts"]))) : null });
  if (told.way === "answer" || verdict === "SPEC_CONFLICT")
    result["blocked_question"] = told.blocked?.question || question || "see the receipt";
  const logged = readEnvelopes(eventsPath);
  if (logged.length) {
    const now = summarize(id, logged, at.root, Date.now());
    Object.assign(result, { state: now.state, outcome: now.outcome, blockers: now.blockers }); // a run whose process is gone is stalled, whatever stage its log ends in
  }
  if (done) {
    const read = asRead(join(at.root, id), id, verdict);
    Object.assign(result, read);
    if (read && PROVEN_WORDS.includes(result["outcome"]) && result["outcome"] !== read["label"])
      result["outcome"] = read["label"]; // the same lowering as verdict: no field but sealed_as keeps the proven word
  }
  return result;
}

// ---- loki_v10_verify ----
/** What a receipt reads as today beside the word it was sealed with (commands/proof.ts sealedRead). `why` can quote a reviewer, so it is masked. */
async function receiptWords(receipt: unknown): Promise<{ words: { verdict: string; sealed_as: string | null; why: string | null }; is_verified: boolean }> {
  const { verdict, sealed_as, why, is_verified } = (await import("../commands/proof.ts")).sealedRead(receipt as Rec);
  return { words: { verdict, sealed_as, why: why === null ? null : maskForModel(why) }, is_verified };
}
const unchecked = (output: string, exit_code = 2): Rec => ({ exit_code, verified: false, verdict: null, sealed_as: null, why: null, output });

/** Bare verify may grade a diff. Resolve a specific receipt instead, including a managed worktree or its archived copy. */
function newestReceipt(repo: string) {
  const here = join(repo, RUNS_REL);
  if (inProject(here) !== here)
    throw new Error("The repository's run directory is linked elsewhere");
  const at = runHome(repo), id = at?.runId ?? latestVerifyRun(here);
  if (!id || !isVerifyRunId(id))
    return null;
  const file = join(at ? join(at.loki, "runs") : here, id, "receipt.json");
  return { file, id, checkout: at?.dir ?? repo };
}

export async function v10Verify(receiptPath: string, repoPath: string): Promise<Rec> {
  let file: string, cwd: string, checkout: string | null, id: string | undefined, before: string;
  try {
    const repo = repoPath ? inProject(repoPath) : null;
    if (repo && (!existsSync(repo) || !statSync(repo).isDirectory()))
      return { error: `repo_path is not a directory: ${repoPath}` };
    if (receiptPath) {
      file = inProject(receiptPath);
      if (!existsSync(file) || !statSync(file).isFile())
        return { error: `receipt not found: ${receiptPath}` };
      if (basename(file) !== "receipt.json" || resolve(receiptPath) !== file)
        return unchecked("Supply a receipt.json file directly");
      // The CLI reads trusted_keys from its cwd. A nested file must not escape the enclosing checkout's policy.
      const root = inProject("."), dir = dirname(file), runs = dirname(dir);
      const owner = basename(runs) === "runs" && basename(dirname(runs)) === ".loki" ? dirname(dirname(runs)) : null;
      id = owner ? basename(dir) : undefined;
      cwd = dir;
      while (cwd !== root && !existsSync(join(cwd, ".git")))
        cwd = dirname(cwd);
      if ((owner && owner !== cwd) || (repo && repo !== cwd))
        return unchecked("Receipt and repository differ");
      checkout = (repo || existsSync(join(cwd, ".git"))) ? cwd : null;
    }
    else if (repo) {
      const at = newestReceipt(repo);
      if (!at || !existsSync(at.file) || !statSync(at.file).isFile())
        return unchecked("No receipt for the newest Loki 10 run", 66);
      ({ file, id, checkout } = at);
      cwd = repo;
    }
    else
      return { error: "receipt_path or repo_path is required" };
    if (realpathSync(file) !== file || isStrayRun(dirname(file)))
      return unchecked("Receipt is outside its run directory");
    before = readFileSync(file, "utf8");
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  const p = await runLokiBin(["verify", file, "--json"], { cwd, timeoutMs: VERIFY_TIMEOUT_MS });
  if (p.timedOut)
    return { error: `loki verify timed out after ${VERIFY_TIMEOUT_MS / 1000}s` };
  if (p.error)
    return { error: `could not run loki verify: ${p.error}` };
  const output = maskForModel(p.stderr.trim().slice(-2000));
  if (p.status !== 0 && p.status !== 4)
    return unchecked(output || "Receipt check failed", p.status ?? 2);
  try {
    // Bind the CLI's verified signature to the exact receipt we quote. Neither exit zero nor displayed text is evidence.
    const v = JSON.parse(p.stdout), r = JSON.parse(before);
    const { computeReceiptHash, receiptAgreement } = await import("../engine10/verify_cmd.ts");
    if (v.exit_code !== p.status || v.run_id !== file || !v.signing_kid || v.signing_kid !== r.verification?.kid ||
      !r.verification?.jwt || v.signed_run_id !== r.run_id || typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id) ||
      (id && r.run_id !== id) || v.receipt_verdict !== r.verdict || v.head_sha !== r.head_sha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.head_sha) ||
      v.signed_sha256 !== r.receipt_sha256 || v.signed_sha256 !== computeReceiptHash(r))
      return unchecked("The signed receipt identity could not be confirmed");
    const { words } = await receiptWords(r);
    const verified = receiptAgreement(v, words.verdict);
    if (verified === null)
      return unchecked("The signed run outcome could not be confirmed", p.status || 2);
    if (checkout) {
      const g = await safeGitRun(checkout, ["rev-parse", "--show-toplevel", "HEAD", `${r.head_sha}^{tree}`], { timeoutMs: 5000 });
      const [dir, head, tree] = g.stdout.trimEnd().split("\n");
      if (g.exitCode !== 0 || dir !== checkout || !head || (r.tree !== undefined && tree !== r.tree) ||
        (checkout !== cwd && repoId(checkout).key !== repoId(cwd).key) ||
        (head !== r.head_sha && !onlyWallPublish(checkout, r, r.head_sha, head)))
        return unchecked("The sealed commit does not match the requested checkout");
    }
    if ((!receiptPath && newestReceipt(cwd)?.file !== file) || realpathSync(file) !== file || readFileSync(file, "utf8") !== before)
      return unchecked("The selected receipt changed during verification");
    return { exit_code: p.status, verified, ...words, run_id: r.run_id, head_sha: r.head_sha,
      scope: !checkout ? "receipt" : checkout === cwd ? "head" : "managed_head", output };
  }
  catch {
    return unchecked("The signed receipt check was incomplete");
  }
}

// ---- loki_seal_diff ----
const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv): SpawnSyncReturns<Buffer> => spawnSync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 120000, maxBuffer: Infinity });
const tail = (b: Buffer | null | undefined, n: number): string => (b ? b.toString("utf8").trim().slice(-n) : "");

/** Seal changes already made in repo_path (CW-12): the engine runs on a scratch clone of HEAD with the working-tree diff handed to --seal-existing, so the
 *  Wall is written from the intent alone and the diff reaches the tree only at implement. The user's tree, index and branch are never touched; only the run
 *  directory is copied back. */
export async function sealDiff(repoPath: string, intent: string): Promise<Rec> {
  if (typeof intent !== "string" || !intent.trim() || intent.startsWith("-") || intent.includes("\0"))
    return { error: "invalid intent: must be a non-empty description that does not start with '-'" };
  if (loneWord(intent))
    return { error: "invalid intent: say in a sentence what the changes are meant to do" };
  let repo: string;
  let runsDir: string;
  try {
    repo = inProject(repoPath);
    runsDir = inProject(join(repo, RUNS_REL)); // the receipt is copied back here
  }
  catch (e) {
    return { error: (e as Error).message };
  }
  if (!existsSync(repo) || !statSync(repo).isDirectory())
    return { error: `repo_path is not a directory: ${repoPath}` };
  const sealTimeoutMs = (Number.parseInt(process.env["LOKI_SEAL_DIFF_TIMEOUT_S"] ?? "", 10) || 1800) * 1000;
  const work = mkdtempSync(join(tmpdir(), "loki-seal-"));
  try {
    if (git(repo, ["rev-parse", "--verify", "-q", "HEAD"]).status !== 0)
      return { error: "repo_path is not a git repository with a commit to diff against" };
    // Snapshot the working tree (tracked edits plus new files) with a private index so the user's index is untouched.
    const idx = { GIT_INDEX_FILE: join(work, "index") };
    for (const step of [["read-tree", "HEAD"], ["add", "-A"]]) {
      const r = git(repo, step, idx);
      if (r.status !== 0)
        return { error: `could not snapshot the working tree: ${tail(r.stderr, 300)}` };
    }
    const d = git(repo, ["diff", "--cached", "--binary", "HEAD"], idx);
    if (d.status !== 0)
      return { error: `could not read the working-tree diff: ${tail(d.stderr, 300) || d.error?.message || "git diff failed"}` };
    if (!d.stdout.length)
      return { error: "no changes to seal: the working tree matches HEAD" };
    const patch = join(work, "external.patch");
    writeFileSync(patch, d.stdout);
    const clone = join(work, "clone");
    const c = git(work, ["clone", "--quiet", "--no-hardlinks", repo, clone]);
    if (c.status !== 0)
      return { error: `could not clone the repository: ${tail(c.stderr, 300)}` };
    // an identity set only in this repository's config does not come with a clone, and the run refuses to commit without one
    for (const key of ["user.name", "user.email"]) {
      const v = git(repo, ["config", "--get", key]);
      if (v.status === 0)
        git(clone, ["config", key, v.stdout.toString("utf8").replace(/\n$/, "")]);
    }
    const rules = await companyRules(repo, "clone"); // asked of the person's repository: the clone's origin is a folder
    if (rules.refusal !== null)
      return notStarted(rules.refusal);
    const p = await runLokiBin([intent, "--seal-existing", patch], { cwd: clone, timeoutMs: sealTimeoutMs, env: rules.env });
    if (p.timedOut)
      return { error: `seal timed out after ${sealTimeoutMs / 1000}s` };
    if (p.error)
      return { error: `could not run loki: ${p.error}` };
    const out = `${p.stdout}${p.stderr}`.trim();
    let runId: unknown;
    let receipt: Rec;
    try {
      runId = JSON.parse(readFileSync(join(clone, ".loki", "engine.json"), "utf8"))["run_id"];
      if (typeof runId !== "string" || !RUN_ID_RE.test(runId) || runId.includes(".."))
        return { error: "refusing a run_id that is not a plain run id" }; // the clone is engine-written but agent-writable: never join it into a path unchecked
      receipt = JSON.parse(readFileSync(join(clone, RUNS_REL, runId, "receipt.json"), "utf8"));
    }
    catch {
      return { error: `loki exited ${p.status} without a receipt. Output tail:\n${out.slice(-1500)}` };
    }
    const src = join(clone, RUNS_REL, runId);
    const dest = join(runsDir, runId);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
    // Bring the sealed commit into the user repo under a non-branch ref so `loki verify <id>` resolves the sealed head without
    // LOKI_VERIFY_ALLOW_HEAD_DRIFT. Never a branch: HEAD, the index and tracked files stay untouched.
    const ref = `refs/loki/seal/${runId}`;
    let sealedRef: string | null = null;
    const head = receipt["head_sha"];
    if (typeof head === "string" && /^[0-9a-f]{40,64}$/.test(head) && git(clone, ["update-ref", ref, head]).status === 0 && git(repo, ["fetch", "--quiet", "--no-tags", clone, `${ref}:${ref}`]).status === 0)
      sealedRef = ref;
    const read = await receiptWords(receipt);
    return {
      run_id: runId, ...read.words, verdict_is_verified: read.is_verified,
      receipt_path: join(dest, "receipt.json"), sealed_ref: sealedRef, not_proven: receipt["not_proven"] ?? [], exit_code: p.status,
      note: "the new untracked .loki/ directory in the repo is expected (loki start creates it the same way); HEAD, the index and tracked files are unchanged",
    };
  }
  finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---- loki_verify_fast ----
export function verifyFast(path: string, diffBase: string): Rec {
  if (diffBase.startsWith("-")) // git diff would read it as an option, and --output=<file> writes that file
    throw new LokiToolError("invalid_argument", "diff_base must be a git ref", "Pass a branch, tag or commit.");
  const root = inProject(path || ".");
  const inconclusive = "Verification did not run; treat the verdict as INCONCLUSIVE and retry.";
  if (!existsSync(root) || !statSync(root).isDirectory())
    throw new LokiToolError("internal_error", `root not found: ${root}`, inconclusive);
  try {
    return { ...runFast(root, diffBase) };
  }
  catch (e) {
    throw new LokiToolError("internal_error", (e as Error).message.slice(0, 400), inconclusive);
  }
}

const v10Run_: ToolDef = {
  name: "loki_v10_run",
  description: "Start a Loki 10 run in the background (same engine as `loki <ref>`).\nUse it to start a Loki 10 run in the background for a task text or issue reference. Do not use it to follow a run that is already started (use loki_v10_status) or to check a finished receipt (use loki_v10_verify). Returns run_id (null if not yet created), pid and log_path. Never blocks. A company spend cap is read at start, not reserved: runs started together can together pass it.",
  params: [
    { name: "ref", type: "string", required: true, description: "Task text or issue reference (owner/repo#N or issue URL)" },
    { name: "repo_path", type: "string", required: true, description: "Repository directory (must be inside the project root)" },
  ],
  trusted: true,
  log: ["repo_path"],
  run: (a) => v10Run(String(a["ref"]), String(a["repo_path"])),
};

const v10Status_: ToolDef = {
  name: "loki_v10_status",
  description: "Read the state of a Loki 10 run from its events log.\nUse it to poll a Loki 10 run for its phase, verdict and cost after starting one. Do not use it to start a run (use loki_v10_run) or to check a receipt (use loki_v10_verify). Returns phase, done, state, outcome, verdict (once done) and cost_usd (null if unmeasured). An ended run also gets label, left, who and next, as `loki status` says them; report label as the run's word.",
  params: [
    { name: "repo_path", type: "string", required: true, description: "Repository directory containing .loki/runs" },
    { name: "run_id", type: "string", default: "", description: "Run id (e10-...); defaults to the newest run" },
  ],
  untrusted: ["error", "run_id", "phase", "verdict", "blocked_question", "outcome", "blockers", "label", "left", "next", "command", "directions"],
  readOnly: true,
  log: ["repo_path", "run_id"],
  run: (a) => v10Status(String(a["run_id"]), String(a["repo_path"])),
};

const v10Tell_: ToolDef = {
  name: "loki_v10_tell",
  description: "Answer or direct a Loki 10 run.\nA run that ended blocked on a question takes the text as its answer and goes on (loki answer). A live run that has not yet reached its last planning or implementing session takes it as one direction. Otherwise nothing changes and the reason comes back. loki_v10_status says which applies (can_tell, why_not).",
  params: [
    { name: "repo_path", type: "string", required: true, description: "Repository directory containing .loki/runs" },
    { name: "text", type: "string", required: true, description: "The answer to the run's question, or the direction for it" },
    { name: "run_id", type: "string", default: "", description: "Run id (e10-...); defaults to the newest run" },
  ],
  untrusted: ["error", "message"],
  log: ["repo_path", "run_id"],
  run: (a) => v10Tell(String(a["run_id"]), String(a["repo_path"]), String(a["text"])),
};

const v10Verify_: ToolDef = {
  name: "loki_v10_verify",
  description: "Recheck a signed Loki 10 run receipt. A passing result has verified=true and an explicit VERIFIED or ALREADY_SATISFIED verdict. The scope is head, managed_head or receipt alone. It grants no authority to merge or deploy. Use loki_v10_status to follow a run and loki_verify_fast to check files.",
  params: [
    { name: "receipt_path", type: "string", default: "", description: "Path to a receipt.json in the project" },
    { name: "repo_path", type: "string", default: "", description: "Repository directory. Without a receipt_path, checks its newest Loki 10 run." },
  ],
  untrusted: ["output", "why"],
  log: ["receipt_path", "repo_path"],
  run: (a) => v10Verify(String(a["receipt_path"]), String(a["repo_path"])),
};

const sealDiff_: ToolDef = {
  name: "loki_seal_diff",
  description: "Seal changes you already made in a repo into a signed Loki receipt.\nUse it after editing a repo yourself, to get the same Wall-verified receipt a Loki run gives. The Wall is written from the intent alone, without seeing the diff. Do not use it to build something (use loki_v10_run) or to re-check an existing receipt (use loki_v10_verify). Returns run_id, verdict (what the receipt reads as today), sealed_as (the word it was sealed with), why, verdict_is_verified (verdict is VERIFIED; not a signature check), receipt_path, sealed_ref and not_proven. A company spend cap is read at start, not reserved: runs started together can together pass it.",
  params: [
    { name: "repo_path", type: "string", required: true, description: "Git repository with uncommitted changes to seal" },
    { name: "intent", type: "string", required: true, description: "What the changes are meant to do, in plain words" },
  ],
  untrusted: ["not_proven", "why"],
  log: ["repo_path", "intent"],
  run: (a) => sealDiff(String(a["repo_path"]), String(a["intent"])),
};

const verifyFast_: ToolDef = {
  name: "loki_verify_fast",
  description: "Verify code deterministically in milliseconds. No model call, no network.\nUse it for an immediate, deterministic check of a repo or its diff against a git ref. Do not use it to verify a finished run's receipt (use loki_v10_verify) or to review code quality (use loki_quality_report). Everything it returns is reproducible by anyone with the same commit: walk the tree once through the git index, run every detector as a pure function in one process, cache findings by file content hash. Returns verdict (PASS, FAIL or INCONCLUSIVE), findings with rule, path, line, message and severity, files_scanned, files_from_cache, elapsed_ms.",
  params: [
    { name: "path", type: "string", default: ".", description: "Repository or directory to verify (default: current directory)" },
    { name: "diff_base", type: "string", default: "", description: "Optional git ref. When given, only files changed against it are verified, which is the normal case for a pull request and the fastest path." },
  ],
  untrusted: ["findings"],
  log: ["path", "diff_base"],
  run: (a) => verifyFast(String(a["path"]), String(a["diff_base"])),
};

export const VERIFY_PR = "loki_verify_pr";
const commit = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v) && !/^0+$/.test(v);
interface Pins { pr: string; head: string; base: string; host: string; request_id?: string }

/** Validate the original input before the generic MCP argument parser can coerce or discard fields. */
export function pinnedPull(input: unknown): Pins {
  const { pr, head, base, request_id } = (input ?? {}) as Record<string, unknown>;
  const host = ghHost();
  if (!host || linkLocal(host) || typeof pr !== "string" || pr.length > 215 || pr.includes("..") ||
    !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*#[1-9]\d*$/.test(pr) ||
    !Number.isSafeInteger(Number(pr.split("#")[1])) || !commit(head) || !commit(base) ||
    (request_id !== undefined && (typeof request_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(request_id))) ||
    Object.keys(input as object).length !== (request_id === undefined ? 3 : 4))
    throw new LokiToolError("invalid_argument", "Provide owner/repo#N, head and base commit IDs, and optionally a task request_id.");
  try {
    const url = safeGit(process.cwd(), ["remote", "get-url", "--all", "origin"], { timeout: 3000 }).replace(/\r?\n$/, "");
    const origin = parseRemote(url);
    // parseRemote normally drops ports for indexing. Here even a port change must not redirect a verification.
    const port = /^[a-z+]+:\/\/(?:[^/]*@)?[^/:]+(:\d+)\//i.exec(url)?.[1] ?? "";
    if (!/\s/.test(url) && origin && origin.host + port === host && origin.segments.join("/") === pr.split("#")[0]!.toLowerCase())
      return { pr, head, base, host, ...(request_id === undefined ? {} : { request_id }) };
  } catch { /* never echo a remote URL or git's stderr */ }
  throw new LokiToolError("invalid_argument", "The pull request must belong to this checkout's single origin on the configured GitHub host.");
}

export async function verifyPullRequest(pins: Pins, job: Verification): Promise<Rec> {
  const { pr, head, base, host } = pins;
  const invalid = new LokiToolError("verification_failed", "No valid check for this pair of commits.",
    "Refresh both revisions and check GitHub and Docker with loki verify-pr.");
  let cwd: string | undefined;
  try {
    const { pinnedSummary } = await import("../commands/verify_pr.ts");
    if (job.signal.aborted) throw invalid;
    const rules = await companyRules(process.cwd(), "nomodel");
    if (rules.refusal !== null) return notStarted(rules.refusal);
    cwd = mkdtempSync(join(tmpdir(), "loki-verify-pr-"));
    const nonce = randomBytes(16).toString("hex");
    writeFileSync(join(cwd, ".worker-" + nonce), "", { flag: "wx", mode: 0o600 });
    const run = await runLokiBin(["verify-pr", pr, "--json", "--expect-head", head, "--expect-base", base, "--mcp-worker=" + nonce],
      { cwd, timeoutMs: 30 * 60_000, verification: job });
    if (job.signal.aborted) throw invalid;
    if (run.timedOut) return { error: "Verification reached its time limit.", code: "verification_stalled", hint: "Inspect the last step and its timeout before retrying." };
    if (run.error) throw invalid;
    const summary = pinnedSummary(run.stdout, run.status, pins, { requireRequest: true });
    if (!summary) throw invalid;
    return summary;
  } catch {
    throw invalid;
  } finally {
    if (cwd) {
      try { rmSync(cwd, { recursive: true, force: true }); }
      catch { throw new LokiToolError("internal_error", "The verification workspace could not be removed."); }
    }
  }
}

const verifyPr_: ToolDef = {
  name: VERIFY_PR,
  description: "Check a GitHub pull request at a specific head and default branch tip using GitHub and Docker, including dependency setup. Available over writable stdio. Supports MCP tasks. Read decision.outcome, basis and follow_up. TESTED is not independent proof. No result permits a merge.",
  params: [
    { name: "pr", type: "string", required: true, description: "owner/repo#N on this checkout's origin" },
    { name: "head", type: "string", required: true, description: "PR head, 40 lowercase hex characters" },
    { name: "base", type: "string", required: true, description: "Default branch tip, 40 lowercase hex characters" },
    { name: "request_id", type: "string", description: "Tasks only. Retry with the same ID and revisions on this connection to retrieve the original task. Use 1-64 letters, digits, _ or -. Up to 64 IDs per connection." },
  ],
  trusted: true,
  run: () => { throw new LokiToolError("invalid_argument", "A writable stdio session is required."); },
};

export const RUN_TOOLS: readonly ToolDef[] = [v10Run_, v10Status_, v10Tell_, v10Verify_, sealDiff_, verifyFast_, verifyPr_];
