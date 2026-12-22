// TEN-GATES-04: the TS-callable surface over autonomy/app-runner.sh. Boots the detected app in a bash child, probes its health,
// optionally runs the spec-derived functional harness, and ALWAYS stops the PID app-runner recorded. A missing runtime or no
// detectable app is not_run, never fail (a harness limit is not a code failure).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReceiptCheck } from "../engine10/types.ts";
import { plainTestEnv } from "./check_result.ts";
import { checkCommand, checksInContainer, SANDBOX_HOLD } from "../runner/container_check.ts";
import { findPython3 } from "./python.ts";
import { REPO_ROOT } from "./paths.ts";

/** "n/a": the repo has no app to boot (FC-SEAL-NA-AS-UNPROVEN); never a gap, never a pass. */
export interface AppProbeCheck extends Omit<ReceiptCheck, "result"> { result: ReceiptCheck["result"] | "n/a"; reason?: string }
export interface AppProbeOptions { specText?: string; timeoutMs?: number; env?: Record<string, string>; runnerPath?: string; verifyPath?: string; skipStop?: boolean; /** The folder is a throwaway copy: its containers run under this compose project name, made up for this one start, so nothing of it is ever the user's own. */ ownProject?: string }
export interface AppProbeResult { checks: AppProbeCheck[]; pid: number | null; url: string | null; /** What the app and its start command printed during this start, at most its last 64 KB. */ log?: string }

const PRELUDE = `set +e
log_info() { :; }; log_warn() { _W="$_W|$*"; }; log_error() { :; }; log_step() { :; }; register_pid() { :; }
export APP_RUNNER_ENABLED=true
export TARGET_DIR="$1"
source "$2" >/dev/null 2>&1 || exit 90
`;
const BOOT = `${PRELUDE}
_W=""
app_runner_init >/dev/null 2>&1; ir=$?
sr=-1; hr=-1
# What this start creates in Docker is written down, so the stop removes it, and never containers that were there before, running or stopped.
_own="$TARGET_DIR/.loki/app-runner/docker-owned"; rm -f "$_own"
if [ "$_APP_RUNNER_IS_DOCKER" = true ]; then
  if [ -n "\${_APP_RUNNER_DOCKER_CONTAINER:-}" ]; then printf 'container %s\\n' "$_APP_RUNNER_DOCKER_CONTAINER" > "$_own"
  elif [ -z "$(cd "$(_app_runner_compose_dir "$TARGET_DIR")" && docker compose ps -aq 2>/dev/null)" ]; then echo compose > "$_own"; fi
fi
if [ "$ir" -eq 0 ] && [ -s "$TARGET_DIR/.loki/app-runner/detection.json" ]; then
  app_runner_start >/dev/null 2>&1; sr=$?
  [ "$sr" -eq 0 ] && { app_runner_health_check >/dev/null 2>&1; hr=$?; }
fi
case "$_W" in *"not running"*) na=0 ;; *"no application detected"*) na=1 ;; *) na=0 ;; esac
printf '__APP_PROBE__ %s %s %s %s\\n' "$ir" "$sr" "$hr" "$na"
`;
const STOP = `${PRELUDE}
_app_runner_dir
_own="$TARGET_DIR/.loki/app-runner/docker-owned"
if [ -f "$_own" ]; then
  read -r _kind _name < "$_own"
  if [ "$_kind" = container ]; then docker rm -f "$_name" >/dev/null 2>&1; [ -z "$3" ] || docker rmi "$_name" >/dev/null 2>&1
  elif [ "$_kind" = compose ]; then
    # Volumes are kept: they can hold the user's data. Only those made under a project name of our own go, found by that name's label.
    (cd "$(_app_runner_compose_dir "$TARGET_DIR")" && docker compose down >/dev/null 2>&1)
    if [ -n "$3" ] && [ "\${COMPOSE_PROJECT_NAME:-}" = "$3" ]; then docker volume ls -q --filter "label=com.docker.compose.project=$3" 2>/dev/null | while IFS= read -r _v; do docker volume rm "$_v" >/dev/null 2>&1; done; fi
  fi
  rm -f "$_own"
fi
app_runner_stop >/dev/null 2>&1
`;

function readJson(p: string): Record<string, unknown> | null {
  try { const v: unknown = JSON.parse(readFileSync(p, "utf8")); return v && typeof v === "object" ? (v as Record<string, unknown>) : null; } catch { return null; }
}

const projectEnv = (p: string | undefined): Record<string, string> => (p ? { COMPOSE_PROJECT_NAME: p } : {});

/** Stops only what app-runner recorded under repoDir/.loki/app-runner: the PID, and the containers this start created (no-op when none). */
export function stopApp(repoDir: string, opts: Pick<AppProbeOptions, "runnerPath" | "timeoutMs" | "ownProject"> = {}): void {
  const runner = opts.runnerPath ?? join(REPO_ROOT, "autonomy", "app-runner.sh");
  if (!existsSync(runner) || !["app.pid", "docker-owned"].some((f) => existsSync(join(repoDir, ".loki", "app-runner", f)))) return;
  spawnSync("bash", ["-c", STOP, "app-probe", repoDir, runner, opts.ownProject ?? ""], { cwd: repoDir, env: { ...plainTestEnv(), ...projectEnv(opts.ownProject) }, timeout: opts.timeoutMs ?? 60_000, killSignal: "SIGKILL", stdio: "ignore" });
}

export async function appProbe(repoDir: string, lokiDir: string, opts: AppProbeOptions = {}): Promise<AppProbeResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000, runner = opts.runnerPath ?? join(REPO_ROOT, "autonomy", "app-runner.sh");
  const dir = join(repoDir, ".loki", "app-runner"), checks: AppProbeCheck[] = [];
  const t0 = Date.now();
  const mk = (name: string, result: AppProbeCheck["result"], reason: string): AppProbeCheck => ({ name, cmd: "autonomy/app-runner.sh", result, duration_s: (Date.now() - t0) / 1000, reason });
  const sh = (script: string): { out: string; status: number | null } => {
    const at = checkCommand("bash", ["-c", script, "app-probe", repoDir, runner], { cwd: repoDir, env: { ...plainTestEnv(), ...(opts.env ?? {}), ...projectEnv(opts.ownProject) }, timeoutMs });
    const r = spawnSync(at.cmd, at.args, { cwd: repoDir, env: at.env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    return { out: r.stdout ?? "", status: r.error ? null : r.status };
  };
  let pid: number | null = null, url: string | null = null;
  // The log is appended to, so only what this start added is its own.
  const logFile = join(dir, "app.log"), was = ((): number => { try { return statSync(logFile).size; } catch { return 0; } })();
  const log = (): string => { try { const b = readFileSync(logFile); return b.subarray(b.length >= was ? was : 0).subarray(-65_536).toString("utf8"); } catch { return ""; } };
  if (!existsSync(runner)) return { checks: [mk("app boot", "not_run", "app-runner.sh not found"), mk("http probe", "not_run", "app not booted")], pid, url };
  const boxed = checksInContainer(); // the app starts, is asked for its page and ends in one container with no network, so nothing of it is left to reach or to stop here
  if (boxed && existsSync(join(dir, "app.pid"))) rmSync(join(dir, "app.pid"));
  try {
    const b = sh(BOOT);
    if (boxed) rmSync(join(dir, "app.pid"), { force: true }); // a process number of the container names nothing on this machine
    const m = b.out.match(/__APP_PROBE__ (-?\d+) (-?\d+) (-?\d+) (\d)/);
    if (!m) {
      checks.push(mk("app boot", "not_run", b.status === null ? "bash unavailable or boot timed out" : "app-runner did not report"), mk("http probe", "not_run", "app not booted"));
      return { checks, pid, url };
    }
    const ir = Number(m[1]), sr = Number(m[2]), hr = Number(m[3]), noApp = m[4] === "1"; // noApp: app-runner itself said "no application detected" (a Docker project whose daemon is down is not that)
    const pidTxt = existsSync(join(dir, "app.pid")) ? readFileSync(join(dir, "app.pid"), "utf8").trim() : "";
    pid = /^\d+$/.test(pidTxt) && sr >= 0 ? Number(pidTxt) : null;
    const st = readJson(join(dir, "state.json"));
    url = typeof st?.["url"] === "string" ? st["url"] : null;
    if (sr < 0) {
      checks.push(noApp ? mk("app boot", "n/a", "app-runner detected no app") : mk("app boot", "not_run", ir === 0 ? "app-runner detected no app" : "no runnable app detected or runtime missing"), mk("http probe", noApp ? "n/a" : "not_run", "app not booted"));
      return { checks, pid, url };
    }
    if (sr !== 0) {
      checks.push(mk("app boot", "fail", "app start command failed or exited"), mk("http probe", "not_run", "app not booted"));
      return { checks, pid, url, log: log() };
    }
    checks.push(mk("app boot", "pass", "app process started"));
    const health = readJson(join(dir, "health.json"));
    checks.push(hr === 0 && health?.["ok"] === true ? mk("http probe", "pass", "health.json ok") : mk("http probe", "fail", "app-runner health check failed"));
    if (boxed && opts.specText !== undefined) checks.push(mk("functional verify", "not_run", `the app ran in ${SANDBOX_HOLD}, which has no network to ask it over`));
    else if (opts.specText !== undefined && checks[1]?.result === "pass" && url) checks.push(await functionalVerify(opts, url, dir, lokiDir, timeoutMs));
    return { checks, pid, url, log: log() };
  } finally {
    if (!opts.skipStop) stopApp(repoDir, { runnerPath: runner, timeoutMs, ownProject: opts.ownProject });
  }
}

async function functionalVerify(opts: AppProbeOptions, url: string, dir: string, lokiDir: string, timeoutMs: number): Promise<AppProbeCheck> {
  const t0 = Date.now();
  const res = (result: ReceiptCheck["result"], reason: string): AppProbeCheck => ({ name: "functional verify", cmd: "autonomy/lib/functional-verify.py", result, duration_s: (Date.now() - t0) / 1000, reason });
  const py = await findPython3(), script = opts.verifyPath ?? join(REPO_ROOT, "autonomy", "lib", "functional-verify.py");
  if (!py || !existsSync(script)) return res("not_run", "python3 or functional-verify.py unavailable");
  const specFile = join(dir, "spec.txt");
  writeFileSync(specFile, opts.specText ?? "");
  const r = spawnSync(py, ["-I", script, specFile, url], { env: plainTestEnv(), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
  let out: Record<string, unknown> | null = null;
  try { const v: unknown = JSON.parse(r.stdout ?? ""); out = v && typeof v === "object" ? (v as Record<string, unknown>) : null; } catch { out = null; }
  if (!out || r.status !== 0) return res("not_run", "functional harness produced no result");
  const q = join(lokiDir, "quality");
  mkdirSync(q, { recursive: true });
  const tmp = join(q, `functional-results.json.tmp.${process.pid}`);
  writeFileSync(tmp, JSON.stringify(out, null, 2));
  renameSync(tmp, join(q, "functional-results.json"));
  const s = String(out["functional_status"] ?? "inconclusive");
  return res(s === "verified" ? "pass" : s === "failed" ? "fail" : "not_run", `functional_status ${s}`);
}
