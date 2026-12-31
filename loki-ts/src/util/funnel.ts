// TEN-UX-03: the one TS bridge to the first-run funnel in autonomy/telemetry.sh.
// Detached and best-effort; every opt-out is enforced by the bash side. Only
// bounded enums cross: never a path, a brief or an error text.
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, constants, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { listProjectFiles, safeGit, tokenFreeEnv } from "./safe_git.ts";
import { languageBytes } from "../project_model/linguist.ts";
import { buildTestMap } from "../engine10/testmap.ts";
import { currentLabel, STAGE_BUDGETS, type EventEnvelope, type RunnerName } from "../engine10/types.ts";
import { IMAGE_PROVIDERS, PROVIDERS, VALID_PROVIDERS } from "../runner/types.ts";
import { reportingConfigAllows, reportingEnvAllows } from "../runner/crash.ts";

export type FunnelKind = "first_run_blocked" | "run_started" | "run_finished" | "command_finished";

export function emitFunnel(kind: FunnelKind, key: string, extra: readonly string[] = []): void {
  try {
    const script = resolve(REPO_ROOT, "autonomy", "telemetry.sh");
    if (!existsSync(script)) return;
    const fn = kind === "first_run_blocked" ? 'loki_emit_first_run_blocked "$2"' : kind === "run_started" ? "loki_emit_run_started" :
      kind === "command_finished" ? 'loki_emit_command_finished "$2" "$3" "$4"' : 'loki_emit_run_finished "$2" "${@:3}"';
    // A direct Bun entry can bypass bin/loki. Share its once-only disclosure
    // and expose only that line on stderr, never command or capture output.
    const child = spawn("bash", ["-c", `source "$1" >/dev/null 2>&1 && _loki_analytics_enabled >/dev/null 2>&1 && _loki_disclose_telemetry_once && ${fn} >/dev/null 2>&1`, "_", script, key, ...extra], {
      detached: true,
      stdio: ["ignore", "ignore", "inherit"],
      env: tokenFreeEnv(process.env),
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // telemetry is best-effort
  }
}

/** The fixed enum of refusal classes; the value is chosen by the check that refused, never probed from the folder or parsed from message text. */
export const PREFLIGHT_BLOCKERS = ["not_a_repo", "git_identity", "dirty_tracked_tree", "no_provider", "not_logged_in", "prd_missing", "unsupported_flag", "disk", "other"] as const;
export type PreflightBlocker = (typeof PREFLIGHT_BLOCKERS)[number];
/** Narrows an untrusted value (an event field) to the enum, or null. */
export function blockerOf(v: unknown): PreflightBlocker | null { return typeof v === "string" && (PREFLIGHT_BLOCKERS as readonly string[]).includes(v) ? (v as PreflightBlocker) : null; }

// One scope per run-route invocation. Never borrow another invocation's receipt,
// including overlapping calls and retries of an existing run ID.
interface Attempt {
  repoDir: string; id: string;
  seal?: { hash: string; verdict: string };
  openedPr?: boolean;
  stage?: string;
  stop?: "budget" | "provider" | "interrupted";
  labels?: string[] | null;
}
interface Invocation { generated: boolean; noPr: boolean; refusal?: PreflightBlocker; attempt?: Attempt; ambiguous?: boolean }
const active = new AsyncLocalStorage<Invocation | null>();
export function noteRefusal(b: PreflightBlocker | null): void {
  const state = active.getStore();
  if (state && b) state.refusal = b;
}
export function noteRunStarted(repoDir: string, id: string): void {
  const state = active.getStore();
  if (!state) return;
  if (state.attempt) { state.ambiguous = true; return; }
  state.attempt = { repoDir, id };
  emitFunnel("run_started", "engine10");
}
export function noteRunSealed(id: string, hash: unknown, verdict: string): void {
  const attempt = active.getStore()?.attempt;
  if (attempt?.id === id && typeof hash === "string") attempt.seal = { hash, verdict };
}

export type LabelResult = "applied" | "unchanged" | "read_failed" | "edit_failed";
/** Only one unambiguous label operation for the active attempt. A repeated
 * call could describe a different PR or a later edit, so omit the fields. */
export function noteLabelResult(dir: string, label: "safe" | "needs" | "ready", upsert: boolean, pr: LabelResult, issue?: LabelResult): void {
  const a = active.getStore()?.attempt;
  if (!a || resolve(dir) !== resolve(a.repoDir, ".loki", "runs", a.id)) return;
  const valid = (s: LabelResult) => ["applied", "unchanged", "read_failed", "edit_failed"].includes(s);
  if (a.labels !== undefined || !["safe", "needs", "ready"].includes(label) || !valid(pr) ||
      (issue !== undefined && !valid(issue))) { a.labels = null; return; }
  a.labels = [`github_label=${label}`, `label_upsert=${upsert ? "ok" : "failed"}`, `pr_label=${pr}`];
  if (issue !== undefined) a.labels.push(`issue_label=${issue}`);
}

// Only the current attempt's explicit terminal signals count. An earlier
// failure followed by another attempt at that stage may have recovered.
export function noteRunStop(id: string, events: readonly EventEnvelope[], cancelled: boolean, usage: boolean): void {
  const a = active.getStore()?.attempt;
  if (a?.id !== id) return;
  const opened = events.filter(e => e.type === "pr.opened");
  const pr = opened[0];
  a.openedPr = opened.length === 1 && pr?.run === id && pr.stage === "pr" &&
    pr.data.existing === false && typeof pr.data.url === "string" &&
    /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*$/.test(pr.data.url);
  const cap = events.findLast(e => e.type === "cap.hit");
  const failed = events.findLast(e => e.type === "stage.failed");
  if (cancelled) a.stop = usage ? "provider" : "interrupted";
  else if (cap) a.stop = "budget";
  const stage = a.stop === "budget" ? cap?.stage : failed?.stage;
  if (stage && Object.hasOwn(STAGE_BUDGETS, stage) &&
      (a.stop === "budget" || events.findLast(e => e.stage === stage && e.type.startsWith("stage.")) === failed)) a.stage = stage;
}
/** A refusal that happened inside the run (the intake stage) is in the event log: note its class from the failed intake event. */
export function noteRefusalFromEvents(events: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[]): void {
  noteRefusal(blockerOf(events.find((e) => e.type === "stage.failed" && e.stage === "intake")?.data["blocker"]));
}

const RUN_VERDICTS = ["VERIFIED", "NOT_PROVEN", "ALREADY_SATISFIED", "SPEC_CONFLICT", "FAILED"] as const;
const RUN_STAGES = ["intake", "plan", "wall", "implement", "verify", "fix", "commit", "seal", "pr", "deep"] as const;
const nonNeg = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e9 ? Math.round(v) : null);

/** AN-06: stratification buckets. Every value is a member of a fixed list (mirrored in autonomy/lib/telemetry-schema.json); nothing is a path, a name or an exact count. Unknown reads "unknown", never a number. */
export const RUN_PROVIDERS = [...PROVIDERS, ...IMAGE_PROVIDERS, "other", "unknown"] as const;
export const MODEL_TIERS = ["fast", "balanced", "deep", "mixed", "unknown"] as const;
export const LANG_BUCKETS = ["python", "javascript", "typescript", "go", "rust", "java", "ruby", "php", "csharp", "c_cpp", "shell", "other"] as const;
export const SIZE_BUCKETS = ["xs", "s", "m", "l", "xl"] as const;
/** The runner bucket is the Wall's own RunnerName (engine10/types.ts) plus none and unknown, so funnel.ts holds no runner literals; the schema enum is pinned to that type in funnel_run_events.test.ts. */
export type RunnerKind = RunnerName | "none" | "unknown";
export const COST_BUCKETS = ["lt_1", "lt_5", "lt_20", "ge_20", "unknown"] as const;
export const TOKEN_BUCKETS = ["lt_100k", "lt_1m", "lt_10m", "ge_10m", "unknown"] as const;
const LANG_EXTS: Readonly<Record<string, (typeof LANG_BUCKETS)[number]>> = { py: "python", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript", go: "go", rs: "rust", java: "java", rb: "ruby", php: "php", cs: "csharp", c: "c_cpp", h: "c_cpp", cc: "c_cpp", cpp: "c_cpp", hpp: "c_cpp", sh: "shell", bash: "shell" };
export const sizeBucket = (n: number): (typeof SIZE_BUCKETS)[number] => (n < 50 ? "xs" : n < 500 ? "s" : n < 5000 ? "m" : n < 50000 ? "l" : "xl");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** Mirrors cost_breakdown.ts noUsage and the seal cost fields: a figure is a real dollar amount only when every session was priced, the dollar sum is complete, and a recorded 0 dollars comes with fully measured usage. Anything else is "unknown", never lt_1. */
export const costBucket = (cost: Record<string, unknown>): (typeof COST_BUCKETS)[number] => {
  const usd = cost["usd"];
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || cost["source"] === "cli-invoker-unmetered") return "unknown";
  const ms = cost["measured_sessions"], ts = cost["total_sessions"];
  if (typeof ms === "number" && typeof ts === "number" && ms < ts) return "unknown";
  const part = cost["partial_usd"];
  if (typeof part === "number" && Number.isFinite(part) && Math.abs(part - usd) > 1e-9) return "unknown";
  if (usd === 0 && (cost["tokens_measured"] !== undefined || ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"].every((k) => num(cost[k]) === 0))) return "unknown";
  return usd < 1 ? "lt_1" : usd < 5 ? "lt_5" : usd < 20 ? "lt_20" : "ge_20";
};
export const tokenBucket = (inTok: unknown, outTok: unknown, partial = false): (typeof TOKEN_BUCKETS)[number] => {
  if (partial || typeof inTok !== "number" || typeof outTok !== "number" || !Number.isFinite(inTok + outTok) || inTok < 0 || outTok < 0 || inTok + outTok === 0) return "unknown";
  const t = inTok + outTok;
  return t < 1e5 ? "lt_100k" : t < 1e6 ? "lt_1m" : t < 1e7 ? "lt_10m" : "ge_10m";
};
const tierOfModel = (m: string): (typeof MODEL_TIERS)[number] => (/haiku|mini|flash/i.test(m) ? "fast" : /opus/i.test(m) ? "deep" : /sonnet/i.test(m) ? "balanced" : "unknown");
/** One tier when every model used maps to the same tier, "mixed" when known tiers differ, "unknown" when any model is unrecognised or none is recorded. */
export const modelTier = (model: unknown, perModel?: unknown): (typeof MODEL_TIERS)[number] => {
  const names = perModel && typeof perModel === "object" ? Object.keys(perModel as object) : [];
  const tiers = new Set((names.length ? names : typeof model === "string" ? [model] : []).map(tierOfModel));
  return tiers.size === 0 || tiers.has("unknown") ? "unknown" : tiers.size === 1 ? [...tiers][0]! : "mixed";
};
const providerBucket = (v: unknown): (typeof RUN_PROVIDERS)[number] => (typeof v !== "string" ? "unknown" : VALID_PROVIDERS.has(v) ? (v as (typeof RUN_PROVIDERS)[number]) : "other");
// listProjectFiles also sees untracked files. Ask the index only about marker
// names already in that list. Never open a manifest or export any filename.
export const STACK_MARKERS: Readonly<Record<string, string>> = {
  "package.json": "node", "pyproject.toml": "python", "requirements.txt": "python", "setup.py": "python",
  "go.mod": "go", "cargo.toml": "rust", "pom.xml": "jvm", "build.gradle": "jvm", "build.gradle.kts": "jvm",
  "gemfile": "ruby", "composer.json": "php",
};
function trackedStack(cwd: string, files: readonly string[]): string {
  const markers = new Map<string, string>();
  let bytes = 0;
  for (const file of files) {
    const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
    const stack = Object.hasOwn(STACK_MARKERS, name) ? STACK_MARKERS[name] : /\.(csproj|fsproj|vbproj|sln)$/.test(name) ? "dotnet" : null;
    if (!stack) continue;
    if (markers.size >= 256 || (bytes += Buffer.byteLength(file)) > 32768) return "unknown";
    markers.set(file, stack);
  }
  if (!markers.size) return files.length ? "other" : "unknown";
  const paths = [...markers.keys()].map(f => `:(literal)${f}`);
  const indexed = safeGit(cwd, ["ls-files", "--cached", "-z", "--", ...paths], { timeout: 1000, maxBuffer: 256 * 1024 });
  const stacks = new Set(indexed.split("\0").flatMap(f => markers.has(f) ? [markers.get(f)!] : []));
  return stacks.size > 1 ? "mixed" : stacks.values().next().value ?? "other";
}
/** Existing project buckets include untracked work. Only stack requires markers in the index. */
function repoBuckets(cwd: string): string[] {
  let stack = "unknown";
  let size: (typeof SIZE_BUCKETS)[number] = "xs", lang: (typeof LANG_BUCKETS)[number] = "other", runner: RunnerKind = "unknown";
  try {
    const files = listProjectFiles(cwd);
    size = sizeBucket(files.length);
    const bytes = languageBytes(cwd, files, (f) => LANG_EXTS[f.slice(f.lastIndexOf(".") + 1).toLowerCase()] ?? null);
    let best = 0;
    for (const [k, v] of bytes) if (v > best && (LANG_BUCKETS as readonly string[]).includes(k)) { best = v; lang = k as (typeof LANG_BUCKETS)[number]; }
    stack = trackedStack(cwd, files);
  } catch { /* stays at the defaults */ }
  try { const r = buildTestMap(cwd).runners[0]; runner = r ?? "none"; } catch { /* unknown */ }
  return [`lang_bucket=${lang}`, `repo_size_bucket=${size}`, `test_runner=${runner}`, `stack=${stack}`];
}

// Avoid blocking on special files or allocating an unbounded analytics read.
export async function snapshot(file: string, limit: number): Promise<string> {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > limit) throw new Error("unavailable");
    const buf = Buffer.alloc(st.size);
    if ((await f.read(buf, 0, st.size, 0)).bytesRead !== st.size) throw new Error("short read");
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } finally { await f.close(); }
}

// The shell rechecks settings before each send. Debug mode only records keys locally.
export async function analyticsEnabled(): Promise<boolean> {
  if (!reportingEnvAllows(true)) return false;
  try { return reportingConfigAllows(await snapshot(join(process.env.HOME!, ".loki", "config"), 128 * 1024), true); }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT"; }
}

export async function reportCommandEnd(command: string, code: number, seconds: number): Promise<void> {
  try {
    if (!Number.isInteger(code) || code < 0 || code > 255 || !Number.isInteger(seconds) || seconds < 0 || seconds > 31536000 || !await analyticsEnabled()) return;
    const schema = JSON.parse(await snapshot(join(REPO_ROOT, "autonomy", "lib", "telemetry-schema.json"), 128 * 1024));
    const names: unknown = schema.events.command_finished.command.values;
    if (Array.isArray(names)) emitFunnel("command_finished", names.includes(command) ? command : "other", [String(code), String(seconds)]);
  } catch { /* an unavailable schema or sender cannot change the command result */ }
}

// Bind the bounded receipt to this supervisor's seal. A stale receipt after a
// resume or a file changed after sealing cannot earn an activation milestone.
async function runFinishedArgs(code: number, { repoDir, id, seal, stage, stop, labels }: Attempt): Promise<string[]> {
  let verdict: string = code === 4 ? "BLOCKED" : "INTERRUPTED";
  const pairs: string[] = [];
  let rec: Record<string, unknown> = {};
  try {
    if (seal && (code !== 4 || seal.verdict === "SPEC_CONFLICT") && /^[a-z0-9][a-z0-9._-]*$/i.test(id) && !id.includes("..")) {
      const file = join(repoDir, ".loki", "runs", id, "receipt.json");
      const r = JSON.parse(await snapshot(file, 16 * 1024 * 1024)) as Record<string, unknown>;
      const said = currentLabel(String(r["verdict"] ?? ""));
      if (r.run_id === id && r.receipt_sha256 === seal.hash && said === seal.verdict && (RUN_VERDICTS as readonly string[]).includes(said)
          && (await import("../engine10/stages/seal.ts")).receiptSha256(r as never) === seal.hash) {
        rec = r;
        verdict = said;
        const time = (r["time"] ?? {}) as Record<string, unknown>;
        const dur = nonNeg(time["total_s"]) ?? nonNeg(time["wall_s"]);
        if (dur !== null) pairs.push(`duration_s=${dur}`);
        const stages = (time["stages"] ?? {}) as Record<string, unknown>;
        for (const st of RUN_STAGES) { const v = nonNeg(stages[st]); if (v !== null) pairs.push(`stage_s_${st}=${v}`); }
        const fr = ((r["cost"] ?? {}) as Record<string, unknown>)["fix_rounds"];
        if (Array.isArray(fr)) pairs.push(`fix_rounds=${fr.length}`);
      }
    }
  } catch {
    // unreadable receipt: the verdict stays INTERRUPTED/BLOCKED
  }
  const cost = (rec["cost"] ?? {}) as Record<string, unknown>;
  const fo = rec["failover"];
  const bound = Object.keys(rec).length > 0, checks = rec.checks, sessions = cost.total_sessions;
  pairs.push(`evidence=${bound ? "bound" : "unavailable"}`);
  if (labels) pairs.push(...labels);
  if (typeof sessions === "number" && Number.isInteger(sessions) && sessions >= 0 && sessions < 1e9) pairs.push(`session_count=${sessions}`);
  let failed = 0;
  if (Array.isArray(checks) && checks.every(c => c && ["pass", "fail", "not_run"].includes(c.result))) {
    let passed = 0;
    for (const c of checks) { if (c.result === "pass") passed++; else if (c.result === "fail") failed++; }
    pairs.push(`checks_passed=${passed}`, `checks_failed=${failed}`, `checks_other=${checks.length - passed - failed}`);
  }
  // A missing receipt alone says nothing about the cause. Never classify
  // from a free-text reason, file name or a provider that recovered.
  const kind = verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED" ? "none" :
    verdict === "SPEC_CONFLICT" ? "conflict" : stop ?? (failed ? "check" : "unknown");
  pairs.push(`failure_kind=${kind}`, `failure_stage=${kind === "none" ? "unknown" : stage ?? "unknown"}`);
  pairs.push(`provider=${providerBucket(rec["provider"])}`, `model_tier=${modelTier(rec["model"], cost["per_model"])}`, ...repoBuckets(repoDir), `cost_bucket=${costBucket(cost)}`, `token_bucket=${tokenBucket(cost["input_tokens"], cost["output_tokens"], cost["tokens_measured"] !== undefined)}`);
  if (bound) pairs.push(`provider_failovers=${Array.isArray(fo) ? Math.min(fo.length, 1000) : 0}`); // omitted with no receipt: 0 would claim a run with no failover
  return [verdict, ...pairs, `exit_code=${Math.max(0, Math.min(255, Math.trunc(code)))}`];
}

// Keep the first observation of each outcome beside the existing first-label
// clock. Only a new PR with a bound decision can claim the decision file.
async function recordFirstPr(state: Invocation, code: number, verdict?: string): Promise<void> {
  if (process.env.CI || state.generated || state.noPr || state.ambiguous) return;
  const blocked = !!state.refusal || code === 2 || code === 4;
  const decision = !blocked && state.attempt?.openedPr && !state.attempt.stop &&
    ((code === 0 && verdict === "VERIFIED") || (code === 6 && verdict === "NOT_PROVEN"));
  if (!blocked && !state.attempt) return;
  // A missing PR can mean a local-only run or an unavailable host. Only
  // explicit interruption is evidence of an abandoned attempt.
  const interrupted = state.attempt?.stop === "interrupted" || code === 130 || code === 143;
  const outcome = blocked ? "blocked" : decision ? "decision" : interrupted ? "abandoned" : "unknown";
  const home = join(process.env.HOME!, ".loki");
  if (existsSync(join(home, "first-pr-decision.json"))) return;
  const clock = JSON.parse(await snapshot(join(home, "first-label.json"), 128 * 1024));
  if (!Array.isArray(clock.steps) || typeof clock.started_at !== "string") return;
  const elapsed = Date.now() - Date.parse(clock.started_at);
  if (!(elapsed >= 0 && elapsed < 86400000)) return;
  const entry = {
    outcome, minutes: Math.floor(elapsed / 60000),
    ...(blocked ? { blocker: state.refusal ?? "other" } : {}),
    ...(decision ? { verdict } : {}),
  };
  if (!await analyticsEnabled()) return;
  await writeFile(join(home, `first-pr-${outcome}.json`), JSON.stringify(entry), { flag: "wx", mode: 0o600 });
}

/** Only an actual supervisor start counts. A preflight refusal has no run. */
export async function withRunFunnel(args: readonly string[], invoke: () => Promise<number>): Promise<number> {
  if (args.includes("--dry-run") || !await analyticsEnabled()) return active.run(null, invoke);
  const state: Invocation = { generated: !!process.env.LOKI_FIRST_RUN_FILES, noPr: args.includes("--no-pr") };
  let code: number;
  try {
    code = await active.run(state, invoke);
  } catch (err) {
    await recordFirstPr(state, 1).catch(() => {});
    throw err;
  }
  try {
    if (!await analyticsEnabled()) return code;
    let result: string | undefined;
    if (state.attempt && !state.ambiguous) {
      const [verdict, ...rest] = await runFinishedArgs(code, state.attempt);
      result = verdict;
      emitFunnel("run_finished", verdict!, rest);
    }
    if (code !== 0 && (state.refusal || code === 2)) emitFunnel("first_run_blocked", state.refusal ?? "other");
    await recordFirstPr(state, code, result);
  } catch { /* telemetry must not affect the engine result */ }
  return code;
}

// First use, kept on this machine only: each attempt to connect to a Hub and to ask a first question, with how it ended.
// Nothing here reaches emitFunnel or telemetry.sh. A record holds the step, times and exit code: never an address or a question.
export const FIRST_USE_STEPS = ["connect", "question"] as const;
export type FirstUseStep = (typeof FIRST_USE_STEPS)[number];
/** "no_end_recorded": the process stopped without writing an end (killed, power lost), or is still running. */
export type FirstUseEnd = "completed" | "failed" | "abandoned" | "no_end_recorded";
export interface FirstUseAttempt { id: string; step: FirstUseStep; at: string; end: FirstUseEnd; ended_at: string | null }
const firstUseFile = (env: NodeJS.ProcessEnv): string => join(env["HOME"] || homedir(), ".loki", "first-use.jsonl");

/** The first-use step this command is an attempt at, or null. Help, status and `connect off` are not attempts. */
export function firstUseStep(argv: readonly string[]): FirstUseStep | null {
  if (argv.some((a) => a === "--help" || a === "-h")) return null;
  if (argv[0] === "ask") return "question";
  const connects = (argv[0] === "control" || argv[0] === "dashboard") && argv[1] === "connect";
  return connects && !!argv[2] && argv[2] !== "off" && argv[2] !== "help" ? "connect" : null;
}

/** Null when nothing has been recorded here. Throws when the file cannot be read. Lines that do not parse are counted, not guessed. */
export async function readFirstUse(env: NodeJS.ProcessEnv = process.env): Promise<{ attempts: FirstUseAttempt[]; unreadable_lines: number } | null> {
  let text: string;
  try { text = await snapshot(firstUseFile(env), 1024 * 1024); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; }
  const attempts = new Map<string, FirstUseAttempt>();
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let r: { id?: unknown; step?: unknown; at?: unknown; exit?: unknown } | null = null;
    try { r = JSON.parse(line); } catch { /* counted below */ }
    const step = FIRST_USE_STEPS.find((s) => s === r?.step);
    if (typeof r?.id !== "string" || typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) { unreadable++; continue; }
    const open = attempts.get(r.id);
    if (step) attempts.set(r.id, { id: r.id, step, at: r.at, end: "no_end_recorded", ended_at: null });
    else if (open && typeof r.exit === "number") {
      open.end = r.exit === 0 ? "completed" : r.exit === 130 || r.exit === 143 ? "abandoned" : "failed";
      open.ended_at = r.at;
    } else unreadable++;
  }
  return { attempts: [...attempts.values()], unreadable_lines: unreadable };
}

/** Call before the command runs. Writes the start now and the end when the process exits, so an interrupted attempt is kept.
 *  A step that has completed once is no longer first use and records nothing more. CI is not a person's first use. */
export async function beginFirstUse(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const step = firstUseStep(argv);
    if (!step || env["CI"]) return;
    if ((await readFirstUse(env))?.attempts.some((a) => a.step === step && a.end === "completed")) return;
    const file = firstUseFile(env), id = crypto.randomUUID();
    const append = (row: object): void => {
      const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try { writeSync(fd, `${JSON.stringify(row)}\n`); } finally { closeSync(fd); }
    };
    mkdirSync(join(file, ".."), { recursive: true });
    append({ id, step, at: new Date().toISOString() });
    process.once("exit", (exit) => {
      try { append({ id, exit, at: new Date().toISOString() }); } catch { /* stays no_end_recorded */ }
    });
  } catch { /* a local record never changes the command */ }
}
