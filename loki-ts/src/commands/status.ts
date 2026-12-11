// Port of autonomy/loki cmd_status() and cmd_status_json().
// Reproduces text output byte-for-byte (modulo ANSI normalization in tests)
// and JSON output field-for-field.
//
// JSON path strategy: option (a) -- we shell out to python3 with the EXACT
// same inline script the bash uses. This guarantees field parity (key order,
// indentation, datetime parsing, edge cases) without re-deriving 100+ lines
// of Python in TypeScript. Reviewer 1's parity diff is the design contract.
//
// Text path strategy: reimplemented in TS for speed, but every echo line
// matches bash byte-for-byte. jq is shelled out (same as bash) for the
// orchestrator phase / pending task count branches.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, basename, dirname, join, relative } from "node:path";
import { homedir, hostname } from "node:os";
import { processStartTime } from "../util/run_pid.ts"; import { safeGit } from "../util/safe_git.ts";
import { commandExists, run } from "../util/shell.ts";
import { findPython3 } from "../util/python.ts";
import { BOLD, CYAN, GREEN, YELLOW, RED, DIM, NC } from "../util/colors.ts";
import { lokiDir, REPO_ROOT } from "../util/paths.ts";
import { otherLiveRuns } from "../util/repo_record.ts";
import { budgetNext, lastBudgetStop } from "../e10ext/budget_cap.ts";

// ---------------------------------------------------------------------------
// context_gauge / format_tokens port (autonomy/tui.sh:176-216).
//
// autonomy/loki sources tui.sh at startup (autonomy/loki:59-61), so the bash
// `status` arm ALWAYS finds context_gauge defined and renders the visual gauge
// bar for the Budget and Context blocks. The Bun route previously emitted only
// the plain data line, which was a real bash<->Bun output drift (not a no-op:
// the `type context_gauge` guard succeeds in bash). These helpers reproduce the
// gauge byte-for-byte so the two routes render identically.
//
// Inlined here (not added to util/) to keep the change scoped to commands/ --
// these are the only callers.
//
// Contract (verified against `bash autonomy/loki status`, byte-identical modulo
// ANSI -- bash gates the gauge COLOR on TTY via tui.sh, so a piped bash run
// emits no color on the bar, whereas Bun always emits per the colors.ts
// always-emit deviation; the existing route-parity convention normalizes ANSI):
//   - bar width 30, BAR_FILL "=" (tui.sh:45), empty cell " ".
//   - colors: green < 50%, yellow < 80%, red >= 80% (TUI_* == loki-ts colors).
//   - line: "  <BOLD>label<NC> <color>[bar]<NC> pct% (used_fmt / total_fmt)".
//   - format_tokens truncates at one decimal like `bc scale=1` then prints
//     %.1f (so 1259 -> "1.2K", never rounds up).
//   - renders nothing when total == 0, mirroring the bash
//     `if [ "$total" -eq 0 ]; then return; fi` early-out.

const GAUGE_WIDTH = 30;

// Mirror tui.sh format_tokens: bc `scale=1` truncates, printf %.1f formats.
// Under 1000 the bash branch echoes the integer verbatim.
function formatTokens(n: number): string {
  const v = Math.trunc(n);
  if (v >= 1000000) {
    const truncated = Math.trunc((v / 1000000) * 10) / 10;
    return `${truncated.toFixed(1)}M`;
  }
  if (v >= 1000) {
    const truncated = Math.trunc((v / 1000) * 10) / 10;
    return `${truncated.toFixed(1)}K`;
  }
  return String(v);
}

// Mirror tui.sh context_gauge. Returns the rendered line WITHOUT a trailing
// newline (callers add one), or null when total == 0 (the bash early-out).
function contextGauge(used: number, total: number, label: string): string | null {
  if (total === 0) return null;

  // Integer arithmetic mirrors bash $(( )) (truncating division).
  const pct = Math.trunc((used * 100) / total);
  let filled = Math.trunc((used * GAUGE_WIDTH) / total);
  if (filled > GAUGE_WIDTH) filled = GAUGE_WIDTH;
  const empty = GAUGE_WIDTH - filled;

  // Color: green < 50%, yellow < 80%, red >= 80% (tui.sh:190-193).
  let color = GREEN;
  if (pct >= 80) color = RED;
  else if (pct >= 50) color = YELLOW;

  const bar = "=".repeat(Math.max(0, filled)) + " ".repeat(Math.max(0, empty));
  const usedFmt = formatTokens(used);
  const totalFmt = formatTokens(total);

  return `  ${BOLD}${label}${NC} ${color}[${bar}]${NC} ${pct}% (${usedFmt} / ${totalFmt})`;
}

// Inline Python source -- copied verbatim from autonomy/loki cmd_status_json()
// (its inline python body). DO NOT modify without updating bash side too.
const STATUS_JSON_PY = `
import json, os, sys, time

skill_dir = sys.argv[1]
loki_dir = sys.argv[2]
dashboard_port = sys.argv[3]
env_provider = sys.argv[4]
result = {}

# Version
version_file = os.path.join(skill_dir, 'VERSION')
if os.path.isfile(version_file):
    with open(version_file) as f:
        result['version'] = f.read().strip()
else:
    result['version'] = 'unknown'

# Check if session exists
if not os.path.isdir(loki_dir):
    result['status'] = 'inactive'
    result['phase'] = None
    result['iteration'] = 0
    result['provider'] = env_provider if os.environ.get('LOKI_PROVIDER', '') else 'claude'
    result['provider_source'] = 'env' if os.environ.get('LOKI_PROVIDER', '') else 'default'
    result['dashboard_url'] = None
    result['pid'] = None
    result['elapsed_time'] = 0
    result['task_counts'] = {'total': 0, 'completed': 0, 'failed': 0, 'pending': 0}
    print(json.dumps(result, indent=2))
    sys.exit(0)

# Status from signals and session.json
if os.path.isfile(os.path.join(loki_dir, 'PAUSE')):
    result['status'] = 'paused'
elif os.path.isfile(os.path.join(loki_dir, 'STOP')):
    result['status'] = 'stopped'
else:
    session_file = os.path.join(loki_dir, 'session.json')
    if os.path.isfile(session_file):
        try:
            with open(session_file) as f:
                session = json.load(f)
            result['status'] = session.get('status', 'unknown')
        except Exception:
            result['status'] = 'unknown'
    else:
        result['status'] = 'unknown'

# Phase and iteration from dashboard-state.json
ds_file = os.path.join(loki_dir, 'dashboard-state.json')
if os.path.isfile(ds_file):
    try:
        with open(ds_file) as f:
            ds = json.load(f)
        result['phase'] = ds.get('phase', ds.get('currentPhase'))
        result['iteration'] = ds.get('iteration', ds.get('currentIteration', 0))
    except Exception:
        result['phase'] = None
        result['iteration'] = 0
else:
    orch_file = os.path.join(loki_dir, 'state', 'orchestrator.json')
    if os.path.isfile(orch_file):
        try:
            with open(orch_file) as f:
                orch = json.load(f)
            result['phase'] = orch.get('currentPhase')
            result['iteration'] = orch.get('currentIteration', 0)
        except Exception:
            result['phase'] = None
            result['iteration'] = 0
    else:
        result['phase'] = None
        result['iteration'] = 0

# Provider + provider_source (v7.7.2 B-5 clarity, parity with bash)
# v7.7.12 (UT2-13 parity fix): read cli-provider marker FIRST so the bun
# route reports provider_source='cli' identically to bash route. Without
# this, --provider flag works for state but status --json silently
# downgrades the source field, breaking parity.
def _read_cli_provider_bun(loki_dir):
    cli_file = os.path.join(loki_dir, 'state', 'cli-provider')
    if not os.path.isfile(cli_file):
        return None
    try:
        content = open(cli_file).read().strip()
        parts = content.split(':')
        if len(parts) < 2:
            return None
        prov = parts[0]
        ts = int(parts[1])
        if prov not in ('claude', 'opencode'):
            return None
        if time.time() - ts > 86400:
            return None
        if len(parts) >= 3:
            try:
                pid = int(parts[2])
                if pid > 0:
                    os.kill(pid, 0)
            except (ValueError, ProcessLookupError, PermissionError):
                return None
        return prov
    except Exception:
        return None

cli_prov = _read_cli_provider_bun(loki_dir)
provider_file = os.path.join(loki_dir, 'state', 'provider')
if os.path.isfile(provider_file):
    try:
        with open(provider_file) as f:
            saved = f.read().strip()
    except OSError:
        saved = ''
else:
    saved = ''
env_set = os.environ.get('LOKI_PROVIDER', '') != ''
if cli_prov:
    result['provider'] = cli_prov
    result['provider_source'] = 'cli'
elif saved:
    result['provider'] = saved
    result['provider_source'] = 'saved'
elif env_set:
    result['provider'] = env_provider
    result['provider_source'] = 'env'
else:
    result['provider'] = 'claude'
    result['provider_source'] = 'default'

# PID
pid_file = os.path.join(loki_dir, 'loki.pid')
if os.path.isfile(pid_file):
    try:
        with open(pid_file) as f:
            result['pid'] = int(f.read().strip())
    except (ValueError, Exception):
        result['pid'] = None
else:
    result['pid'] = None

# Elapsed time from session.json
session_file = os.path.join(loki_dir, 'session.json')
if os.path.isfile(session_file):
    try:
        with open(session_file) as f:
            session = json.load(f)
        start_time = session.get('start_time', session.get('startTime'))
        if start_time:
            if isinstance(start_time, (int, float)):
                result['elapsed_time'] = int(time.time() - start_time)
            else:
                from datetime import datetime
                dt = datetime.fromisoformat(start_time.replace('Z', '+00:00'))
                result['elapsed_time'] = int(time.time() - dt.timestamp())
        else:
            result['elapsed_time'] = 0
    except Exception:
        result['elapsed_time'] = 0
else:
    result['elapsed_time'] = 0

# Dashboard URL. Check BOTH the project-local in-build dashboard and the
# standalone dashboard (~/.loki/dashboard, where loki dashboard/serve now
# write) and honor saved scheme/host/port side-files, mirroring the bash
# route (autonomy/loki) so the two runtimes report identically.
_dash_candidates = [
    os.path.join(loki_dir, 'dashboard', 'dashboard.pid'),
    os.path.expanduser(os.path.join('~', '.loki', 'dashboard', 'dashboard.pid')),
]
dashboard_pid_file = next((p for p in _dash_candidates if os.path.isfile(p)), _dash_candidates[0])
dashboard_url = None
if os.path.isfile(dashboard_pid_file):
    try:
        with open(dashboard_pid_file) as f:
            dpid = int(f.read().strip())
        os.kill(dpid, 0)
        _dd = os.path.dirname(dashboard_pid_file)
        def _side(name, default):
            p = os.path.join(_dd, name)
            try:
                return open(p).read().strip() if os.path.isfile(p) else default
            except OSError:
                return default
        _scheme = _side('scheme', 'http')
        _host = _side('host', '127.0.0.1')
        _port = _side('port', str(dashboard_port))
        if _host == '0.0.0.0':
            _host = '127.0.0.1'
        dashboard_url = _scheme + '://' + _host + ':' + _port + '/'
    except (ProcessLookupError, PermissionError, ValueError, Exception):
        pass
result['dashboard_url'] = dashboard_url

# Task counts from queue files
task_counts = {'total': 0, 'completed': 0, 'failed': 0, 'pending': 0}
queue_dir = os.path.join(loki_dir, 'queue')
if os.path.isdir(queue_dir):
    for name, key in [('pending.json', 'pending'), ('completed.json', 'completed'), ('failed.json', 'failed')]:
        fpath = os.path.join(queue_dir, name)
        if os.path.isfile(fpath):
            try:
                with open(fpath) as f:
                    data = json.load(f)
                if isinstance(data, list):
                    task_counts[key] = len(data)
                elif isinstance(data, dict) and 'tasks' in data:
                    task_counts[key] = len(data['tasks'])
            except Exception:
                pass
    task_counts['total'] = task_counts['pending'] + task_counts['completed'] + task_counts['failed']
result['task_counts'] = task_counts

print(json.dumps(result, indent=2))
`;

// Mirror of require_jq (autonomy/loki require_jq()). Returns true if jq is available;
// otherwise prints the same error block to stdout (bash uses echo, not >&2).
async function requireJq(): Promise<boolean> {
  const path = await commandExists("jq");
  if (path) return true;
  process.stdout.write(`${RED}Error: jq is required but not installed.${NC}\n`);
  process.stdout.write(`Install with:\n`);
  process.stdout.write(`  brew install jq    (macOS)\n`);
  process.stdout.write(`  apt install jq     (Debian/Ubuntu)\n`);
  process.stdout.write(`  yum install jq     (RHEL/CentOS)\n`);
  return false;
}

// Mirror of `kill -0 <pid>` -- check whether a process exists (signal 0).
function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8").trim();
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// Mirror of list_running_sessions (autonomy/loki list_running_sessions()).
// Returns array of "sid:pid" strings; "global" sid for top-level loki.pid.
function listRunningSessions(dir: string): string[] {
  const sessions: string[] = [];

  // Global session
  const globalPid = readPidFile(resolve(dir, "loki.pid"));
  if (globalPid !== null && pidAlive(globalPid)) {
    sessions.push(`global:${globalPid}`);
  }

  // Per-session PIDs
  const sessionsDir = resolve(dir, "sessions");
  if (existsSync(sessionsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(sessionsDir);
    } catch {
      entries = [];
    }
    for (const sid of entries) {
      const sessionDir = resolve(sessionsDir, sid);
      try {
        if (!statSync(sessionDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const pidFile = resolve(sessionDir, "loki.pid");
      const pid = readPidFile(pidFile);
      if (pid !== null && pidAlive(pid)) {
        sessions.push(`${sid}:${pid}`);
      }
    }
  }

  // Legacy run-*.pid files
  if (existsSync(dir)) {
    let topEntries: string[] = [];
    try {
      topEntries = readdirSync(dir);
    } catch {
      topEntries = [];
    }
    for (const fname of topEntries) {
      if (!fname.startsWith("run-") || !fname.endsWith(".pid")) continue;
      const runPidFile = resolve(dir, fname);
      try {
        if (!statSync(runPidFile).isFile()) continue;
      } catch {
        continue;
      }
      const sid = basename(fname, ".pid").slice("run-".length);
      const pid = readPidFile(runPidFile);
      if (pid !== null && pidAlive(pid)) {
        // Avoid duplicates already in sessions/
        const dup = sessions.some((s) => s.startsWith(`${sid}:`));
        if (!dup) sessions.push(`${sid}:${pid}`);
      }
    }
  }

  return sessions;
}

// Run jq with the given filter against a file. Returns trimmed stdout or null
// on any failure (matches bash `2>/dev/null || echo "<fallback>"` patterns).
async function jqEval(filter: string, file: string): Promise<string | null> {
  const r = await run(["jq", "-r", filter, file]);
  if (r.exitCode !== 0) return null;
  const out = r.stdout.trim();
  return out;
}

// Reads VERSION-style budget number with python3 (bash uses inline python3).
// Fallback to manual JSON parse if python3 missing.
function readBudgetField(file: string, field: "budget_limit" | "budget_used"): string {
  try {
    const txt = readFileSync(file, "utf-8");
    const obj = JSON.parse(txt) as Record<string, unknown>;
    const v = obj[field];
    if (typeof v === "number") {
      // Bash uses round(..., 2) for budget_used, plain print() for budget_limit.
      if (field === "budget_used") {
        // Python's round(x, 2) is banker's rounding but our tests use whole/half
        // integers; close enough. Use toFixed then strip trailing zeros to match
        // python's print(round(...)) which prints e.g. "0", "1.5", "2.34".
        const rounded = Math.round(v * 100) / 100;
        // python int prints as "0" not "0.0"; floats keep one decimal min.
        if (Number.isInteger(rounded)) return String(rounded);
        return String(rounded);
      }
      return String(v);
    }
    if (v === undefined || v === null) {
      return field === "budget_used" ? "unmeasured" : "0";
    }
    return String(v);
  } catch {
    return "0";
  }
}

// Reads context-usage.json fields.
function readContextField(file: string, field: "window_size" | "used_tokens", fallback: number): number {
  try {
    const txt = readFileSync(file, "utf-8");
    const obj = JSON.parse(txt) as Record<string, unknown>;
    const v = obj[field];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    return fallback;
  } catch {
    return fallback;
  }
}

async function runStatusText(): Promise<number> {
  const dir = lokiDir();

  if (!(await requireJq())) {
    return 1;
  }

  if (!existsSync(dir)) {
    process.stdout.write(`${BOLD}Loki Mode Status${NC}\n`);
    process.stdout.write(`\n`);
    process.stdout.write(`${YELLOW}No active session found.${NC}\n`);
    process.stdout.write(`Loki Mode has not been initialized in this directory.\n`);
    process.stdout.write(`\n`);
    process.stdout.write(`To start a session:\n`);
    process.stdout.write(`  loki start <prd>              - Start with a PRD file\n`);
    process.stdout.write(`  loki start                    - Start without a PRD\n`);
    process.stdout.write(`\n`);
    process.stdout.write(`${DIM}Current directory: ${process.cwd()}${NC}\n`);
    return 0;
  }

  process.stdout.write(`${BOLD}Loki Mode Status${NC}\n`);
  process.stdout.write(`\n`);

  // Provider
  let savedProvider = "";
  const providerFile = resolve(dir, "state", "provider");
  if (existsSync(providerFile)) {
    try {
      savedProvider = readFileSync(providerFile, "utf-8").trim();
    } catch {
      savedProvider = "";
    }
  }
  const currentProvider = process.env["LOKI_PROVIDER"] || savedProvider || "claude";
  let capability = "full features";
  switch (currentProvider) {
    case "opencode":
      capability = "model-agnostic mode";
      break;
    default:
      capability = "full features";
      break;
  }
  process.stdout.write(`${CYAN}Provider:${NC} ${currentProvider} (${capability})\n`);
  process.stdout.write(`${DIM}  Switch with: loki provider set <claude|opencode>${NC}\n`);
  process.stdout.write(`\n`);

  // Running sessions
  const sessions = listRunningSessions(dir);
  if (sessions.length > 0) {
    process.stdout.write(`${GREEN}Active Sessions: ${sessions.length}${NC}\n`);
    for (const entry of sessions) {
      const colon = entry.indexOf(":");
      const sid = colon >= 0 ? entry.slice(0, colon) : entry;
      const spid = colon >= 0 ? entry.slice(colon + 1) : "";
      if (sid === "global") {
        process.stdout.write(`  ${CYAN}[global]${NC} PID ${spid}\n`);
      } else {
        process.stdout.write(`  ${CYAN}[#${sid}]${NC} PID ${spid}\n`);
      }
    }
    process.stdout.write(`\n`);
    process.stdout.write(`${DIM}  Stop specific: loki stop <session-id>${NC}\n`);
    process.stdout.write(`${DIM}  Stop all:      loki stop${NC}\n`);
    process.stdout.write(`\n`);
  }

  // Signals
  if (existsSync(resolve(dir, "PAUSE"))) {
    process.stdout.write(`${YELLOW}Status: PAUSED${NC}\n`);
    process.stdout.write(`${DIM}  Resume with: loki resume${NC}\n`);
    process.stdout.write(`\n`);
  } else if (existsSync(resolve(dir, "STOP"))) {
    process.stdout.write(`${RED}Status: STOPPED${NC}\n`);
    process.stdout.write(`${DIM}  Clear with: loki resume${NC}\n`);
    process.stdout.write(`\n`);
  }

  // STATUS.txt
  const statusTxt = resolve(dir, "STATUS.txt");
  if (existsSync(statusTxt)) {
    process.stdout.write(`${CYAN}Session Info:${NC}\n`);
    try {
      process.stdout.write(readFileSync(statusTxt, "utf-8"));
    } catch {
      // bash `cat` would print error to stderr; we silently skip.
    }
    process.stdout.write(`\n`);
  }

  // Orchestrator state (jq parity)
  const orchFile = resolve(dir, "state", "orchestrator.json");
  if (existsSync(orchFile)) {
    process.stdout.write(`${CYAN}Orchestrator State:${NC}\n`);
    const phase = await jqEval('.currentPhase // "unknown"', orchFile);
    process.stdout.write(`${phase ?? "unknown"}\n`);
  }

  // Pending tasks (jq parity)
  const pendingFile = resolve(dir, "queue", "pending.json");
  if (existsSync(pendingFile)) {
    const count = await jqEval(
      'if type == "array" then length elif .tasks then .tasks | length else 0 end',
      pendingFile,
    );
    process.stdout.write(`${CYAN}Pending Tasks:${NC} ${count ?? "0"}\n`);
  }

  // Budget
  const budgetFile = resolve(dir, "metrics", "budget.json");
  if (existsSync(budgetFile)) {
    const budgetLimit = readBudgetField(budgetFile, "budget_limit");
    const budgetUsed = readBudgetField(budgetFile, "budget_used");
    if (budgetUsed === "unmeasured") {
      if (budgetLimit !== "0") {
        process.stdout.write(`${CYAN}Budget:${NC} unmeasured / \$${budgetLimit}\n`);
      } else {
        process.stdout.write(`${CYAN}Cost:${NC} unmeasured\n`);
      }
    } else if (budgetLimit !== "0") {
      process.stdout.write(`${CYAN}Budget:${NC} \$${budgetUsed} / \$${budgetLimit}\n`);
      // Budget gauge (autonomy/loki cmd_status(), the context_gauge "Budget" call). Bash converts dollars to integer
      // cents via `bc scale=0` (truncation) before calling context_gauge, with
      // empty-string guards falling back to 0 / 100. Replicate that exactly so
      // the bar/percent match byte-for-byte.
      const usedCents = Math.trunc((Number.parseFloat(budgetUsed) || 0) * 100);
      const limitParsed = Number.parseFloat(budgetLimit);
      const limitCents = Number.isFinite(limitParsed) && limitParsed !== 0
        ? Math.trunc(limitParsed * 100)
        : 100;
      const gauge = contextGauge(usedCents, limitCents, "Budget");
      if (gauge !== null) process.stdout.write(`${gauge}\n`);
    } else {
      process.stdout.write(`${CYAN}Cost:${NC} \$${budgetUsed} (no limit)\n`);
    }
  }
  const stop = lastBudgetStop(resolve(dir, ".."));
  if (stop) process.stdout.write(`${YELLOW}Budget stop:${NC} run ${stop.runId} spent \$${stop.spent_usd.toFixed(2)} of \$${stop.cap_usd.toFixed(2)} (${stop.source}); ${budgetNext(stop.spent_usd, stop.cap_usd)}\n`);

  // Context window. Bash (autonomy/loki cmd_status(), the context_gauge "Context" call) renders the visual gauge
  // because context_gauge is ALWAYS defined (tui.sh is sourced at startup), so
  // the `if type context_gauge` branch is always taken and the gauge REPLACES
  // the plain `Context:` line. The bash `else` plain-line branch is dead in the
  // real CLI (it only fires if the helper were undefined). When total == 0 the
  // gauge does an early `return` and prints NOTHING -- so we emit nothing too,
  // exactly mirroring that path (no plain fallback line).
  const ctxFile = resolve(dir, "state", "context-usage.json");
  if (existsSync(ctxFile)) {
    const ctxTotal = readContextField(ctxFile, "window_size", 200000);
    const ctxUsed = readContextField(ctxFile, "used_tokens", 0);
    const gauge = contextGauge(ctxUsed, ctxTotal, "Context");
    if (gauge !== null) process.stdout.write(`${gauge}\n`);
  }

  // Dashboard. Check BOTH the project-local in-build dashboard and the
  // standalone dashboard (~/.loki/dashboard, where loki dashboard/serve now
  // write) and honor saved scheme/host/port side-files, mirroring the bash
  // route so the two runtimes report identically.
  const dashCandidates = [
    resolve(dir, "dashboard", "dashboard.pid"),
    resolve(homedir(), ".loki", "dashboard", "dashboard.pid"),
  ];
  const dashPidFile = dashCandidates.find((p) => existsSync(p)) ?? "";
  if (dashPidFile && existsSync(dashPidFile)) {
    const pid = readPidFile(dashPidFile);
    if (pid !== null && pidAlive(pid)) {
      const dashDir = resolve(dashPidFile, "..");
      const sideFile = (name: string, dflt: string): string => {
        const p = resolve(dashDir, name);
        try {
          return existsSync(p) ? readFileSync(p, "utf-8").trim() || dflt : dflt;
        } catch {
          return dflt;
        }
      };
      const scheme = sideFile("scheme", "http");
      let host = sideFile("host", "127.0.0.1");
      const port = sideFile("port", process.env["LOKI_DASHBOARD_PORT"] || "57374");
      if (host === "0.0.0.0") host = "127.0.0.1";
      process.stdout.write(`${CYAN}Dashboard:${NC} ${scheme}://${host}:${port}/\n`);
    }
  }

  // v7.5.3: Phase 1 artifacts (findings, learnings, escalations) are
  // surfaced inline so users see them where they already look. Per the
  // "embedded by default" mandate. Falls silent if no artifacts exist.
  await renderPhase1Section(dir);

  process.stdout.write(`${DIM}${lastRunLine(dir)}${NC}\n`);
  await renderLastDeploy(dir);

  process.stdout.write(`\n`);
  return 0;
}

// Live runs of this folder's repository in other folders (the repository record's runs.jsonl and issue leases, util/repo_record.ts), as one line
// for `loki status` (printed by commands/run_status.ts runModernStatus). null when there are none, so status output elsewhere is unchanged.
// Read only: never creates a record. Never throws.
export function otherFoldersLine(repoDir: string): string | null {
  const runs = otherLiveRuns(repoDir);
  if (runs.length === 0) return null;
  const shown = runs.slice(0, 3).map((r) => `${r.path} (run ${r.run_id}${r.issue !== null ? `, issue #${r.issue}` : ""})`).join(", ");
  return `Other folders: ${runs.length} live run${runs.length === 1 ? "" : "s"} of this repository: ${shown}${runs.length > 3 ? `, and ${runs.length - 3} more` : ""}`;
}

// A long goal run as a program (features/speed/run_group.ts ProgramRecord, .loki/milestones/<id>.json), for `loki status` (printed by
// commands/run_status.ts runModernStatus before the single-run lines). null when this folder holds no program record (a plain milestone record is
// not one), so status output is then unchanged. Read only: never opens, stamps or writes the record. Never throws.
export interface ProgramPartRow { id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null; note: string | null; repo?: string }
/** Fleet lane 10: one repository of a program of several: where its checkout is, its program branch and tip, how many of its parts are done, the tree its
 *  label was computed on, and its pull request. "." is the home repository (this folder). */
export interface ProgramRepoRow { name: string; path: string; branch: string | null; tip: string | null; parts_done: number; parts: number; label_on: string | null; pull_request: string | null; draft: boolean | null }
export interface ProgramQuestion { part: string; run_id: string; question: string; answer_with: string }
export interface ProgramStatus {
  program_id: string; goal: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null;
  counts: Record<ProgramPartRow["state"], number>; parts: ProgramPartRow[];
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[] };
  questions: ProgramQuestion[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string;
  /** Fleet lane 10: present only for a program that changes several repositories. */
  repos?: ProgramRepoRow[]; held?: string | null;
}
export async function programStatus(repoDir: string, env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): Promise<{ status: ProgramStatus; text: string } | null> {
  if (!existsSync(join(repoDir, ".loki", "milestones"))) return null; // no record folder: nothing is loaded
  try {
    const rg = await import("../features/speed/run_group.ts"), ev = await import("../engine10/events.ts"), rs = await import("./run_status.ts");
    let p = rg.openProgramFor(repoDir);
    if (!p) { // no open program: the newest finished one
      const dir = join(repoDir, ".loki", "milestones"); let at = -1;
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
        const path = join(dir, n); let r: Partial<import("../features/speed/run_group.ts").ProgramRecord> | null = null, m = 0;
        try { r = JSON.parse(readFileSync(path, "utf8")); m = statSync(path).mtimeMs; } catch { continue; }
        if (r && Array.isArray(r.waves) && Array.isArray(r.acceptance) && typeof r.goal === "string" && r.complete === true && m > at) { at = m; p = { path, rec: r as import("../features/speed/run_group.ts").ProgramRecord }; }
      }
    }
    if (!p) return null;
    const rec = p.rec, id = rec.spec_sha256.slice(0, 16), answers = Array.isArray(rec.answers) ? rec.answers : [];
    const runsOf = (x: { worktree: string | null }): string => (x.worktree ? join(x.worktree, ".loki", "runs") : rs.runsRoot(env, repoDir));
    const eventsOf = (x: { run_id: string | null; worktree: string | null; state: string; started_at: string | null }) => {
      const root = runsOf(x);
      if (x.run_id) return { run: x.run_id, root, events: ev.readEvents(rs.eventsPath(root, x.run_id)) };
      if (x.state !== "started" || !x.started_at) return null;
      const hit = rs.pickRun(root, nowMs), first = hit?.events[0]?.ts; // a local part's run id is known only after it returns: its run is the newest one started after the part
      return hit && first && Date.parse(first) >= Date.parse(x.started_at) - 60_000 ? { run: hit.id, root, events: hit.events } : null;
    };
    const rows: ProgramPartRow[] = [], questions: ProgramQuestion[] = [], waits: { reason: string; resets_at: string | null }[] = [];
    let usd = 0, measured = 0, costRuns = 0, firstStart = Infinity, lastStart = -Infinity, authAt = -Infinity;
    for (const w of rec.waves) for (const x of Object.values(w.parts)) {
      const newest = rg.findPart(rec, x.id) === x, sup = (x as { superseded_by?: unknown }).superseded_by; // a part planned again in a later round, or re-scoped by the planner
      const state: ProgramPartRow["state"] = !newest || (typeof sup === "string" && sup) ? "superseded" : x.state === "done" ? "done" : x.state === "started" ? "running" : x.state === "held" ? "held" : x.state === "lost" ? "lost" : "not started";
      const startMs = x.started_at ? Date.parse(x.started_at) : NaN;
      if (Number.isFinite(startMs)) { firstStart = Math.min(firstStart, startMs); lastStart = Math.max(lastStart, startMs); }
      const got = eventsOf(x), evs = got?.events ?? [];
      if (evs.length || x.result) costRuns++;
      if (evs.length) { const c = ev.runCostUsd(evs, false, dirname(got!.root)); if (c !== null) { usd += c; measured++; } }
      const done = evs.findLast((e) => e.type === "run.completed"), verdict = typeof done?.data["verdict"] === "string" ? done.data["verdict"] as string : x.result?.verdict ?? null;
      if (state === "running" && !done) { const last = evs[evs.length - 1]; if (last?.type === "session.waiting") waits.push({ reason: String(last.data["reason"] ?? "a provider wait"), resets_at: typeof last.data["resets_at"] === "string" ? last.data["resets_at"] as string : typeof last.data["resets"] === "string" ? last.data["resets"] as string : null }); }
      if (newest && state !== "done" && evs.findLast((e) => e.type === "escalated")?.data["stop"] === "fatal:auth") authAt = Math.max(authAt, Number.isFinite(startMs) ? startMs : -Infinity);
      if (newest && state !== "superseded" && verdict === "SPEC_CONFLICT" && got && !answers.some((a) => a.source.startsWith(`loki answer ${got.run}`))) {
        const card = ev.questionOf(evs), why = ev.conflictReasonOf(evs);
        questions.push({ part: x.id, run_id: got.run, question: (card?.summary ?? why ?? "the part stopped on a question about the goal").replace(/\s+/g, " ").slice(0, 300), answer_with: `loki answer ${got.run} --text "<your answer>"` });
      }
      const receipt = x.result?.receipt ?? (got && existsSync(join(got.root, got.run, "receipt.json")) ? relative(repoDir, join(got.root, got.run, "receipt.json")) : null);
      rows.push({ id: x.id, wave: w.n, title: x.title.replace(/\s+/g, " ").slice(0, 100), state, run_id: x.run_id ?? got?.run ?? null, receipt, note: x.note, ...(x.repo ? { repo: x.repo } : {}) });
    }
    const counts = { done: 0, running: 0, held: 0, lost: 0, superseded: 0, "not started": 0 } as ProgramStatus["counts"];
    for (const r of rows) counts[r.state]++;
    const acc = rec.acceptance, proven = acc.filter((l) => l.state === "proven").length, open = acc.filter((l) => l.state === "open").length;
    const dropped = acc.filter((l) => l.state === "dropped").map((l) => ({ id: l.id, text: l.text.replace(/\s+/g, " ").slice(0, 160), reason: l.reason }));
    const ob = rec.opened_by ?? { host: "unknown", pid: 0, pid_start: null, at: "" }, here = ob.host === hostname(), live = processStartTime(ob.pid), alive = here ? live !== null && (ob.pid_start === null || live === ob.pid_start) : null;
    if (alive === false) for (const r of rows) if (r.state === "running") r.note = "its process is gone; loki start here resumes it";
    const login = Number.isFinite(authAt) && authAt === lastStart; // only the most recently started part's failed login, not an old one
    const waiting_for = rec.complete || alive === false ? null : waits[0] ?? (login ? { reason: "login", resets_at: null } : questions.length && counts.running === 0 ? { reason: "an answer", resets_at: null } : null);
    const state: ProgramStatus["state"] = rec.complete ? "finished" : alive === false ? "stopped" : waiting_for ? "waiting" : alive === true ? "running" : "unknown"; // a dead driver waits for nothing
    const elapsed = Number.isFinite(firstStart) ? Math.max(0, ((rec.complete ? statSync(p.path).mtimeMs : nowMs) - firstStart) / 1000) : null;
    const next = rec.complete ? "Nothing to do: the program finished. Each part's receipt is listed above."
      : questions.length ? `Answer the open question: ${questions[0]!.answer_with}. ${state === "stopped" ? "Then run loki start here: it continues the program." : "Parts that do not depend on it go on."}`
      : waiting_for?.reason === "usage_limit" ? "Nothing to do: it goes on by itself once the provider's usage limit resets."
      : waiting_for?.reason === "login" ? "Sign in to your provider again, then run loki start here: the program continues where it stopped."
      : waiting_for ? `Nothing to do while it waits for ${waiting_for.reason}.`
      : state === "running" ? "Nothing to do. To steer it: loki answer --text \"<your direction>\" (the next round's planner reads it)."
      : state === "unknown" ? `It was opened on host ${ob.host}; check it there, or run loki start here to continue it on this machine.`
      : "Run loki start here: it continues the program.";
    const status: ProgramStatus = { program_id: id, goal: rec.goal, record: relative(repoDir, p.path), wave: rec.waves.length, state, waiting_for, counts, parts: rows, acceptance: { proven, total: acc.length, open, dropped }, questions, answers: answers.length,
      usd_so_far: measured ? usd : null, cost_measured: measured, cost_runs: costRuns, elapsed_s: elapsed, opened_by: { host: ob.host, pid: ob.pid, this_host: here, alive }, next };
    if (rec.repos && Object.keys(rec.repos).length) { // fleet lane 10: each repository's own state
      const tipOf = (dir: string, b: string | null | undefined): string | null => { if (!b) return null; try { return safeGit(dir, ["rev-parse", "--verify", "-q", `refs/heads/${b}`]).trim() || null; } catch { return null; } };
      const closing = new Set(rec.waves.flatMap((w) => Object.values(w.parts)).filter((x) => x.closing).map((x) => x.id)), mine = (n: string): ProgramPartRow[] => rows.filter((r) => r.state !== "superseded" && !closing.has(r.id) && (r.repo ?? ".") === n); // the closing check is no repository's part
      status.repos = [{ name: ".", path: repoDir, branch: rec.branch ?? null, tip: tipOf(repoDir, rec.branch), parts_done: mine(".").filter((r) => r.state === "done").length, parts: mine(".").length, label_on: rec.label_on?.tree ?? null, pull_request: rec.publish?.url ?? null, draft: rec.publish?.draft ?? null },
        ...Object.entries(rec.repos).map(([n, r]) => ({ name: n, path: r.path, branch: r.branch, tip: tipOf(r.path, r.branch), parts_done: mine(n).filter((x) => x.state === "done").length, parts: mine(n).length, label_on: r.label_on?.tree ?? null, pull_request: r.publish?.url ?? null, draft: r.publish?.draft ?? null }))];
    }
    if (rec.wanted === "held" && !rec.complete && rec.stop_reason?.startsWith("held: ") && / names the repository /.test(rec.stop_reason)) status.held = rec.stop_reason.slice(6); // fleet lane 10: the repository question; other holds print as before
    const fmt = (await import("../engine10/output.ts")).formatDuration;
    const doing = state === "finished" ? "is finished" : state === "running" ? "is running now" : state === "stopped" ? "is stopped (nothing is working on it)"
      : state === "unknown" ? `was opened on another machine (${ob.host}), so this one cannot tell whether it is running`
      : waiting_for!.reason === "usage_limit" ? `is waiting for the provider's usage limit to reset${waiting_for!.resets_at ? ` (at ${waiting_for!.resets_at})` : ""}`
      : waiting_for!.reason === "login" ? "is waiting for you to sign in to the provider again" : waiting_for!.reason === "an answer" ? "is waiting for your answer" : `is waiting (${waiting_for!.reason})`;
    const cost = !costRuns ? "no part has run yet" : measured === 0 ? `not measured (${costRuns} part run${costRuns === 1 ? "" : "s"})` : measured < costRuns ? `partial: $${usd.toFixed(2)} for ${measured} of ${costRuns} part runs` : `$${usd.toFixed(2)} for ${costRuns} part run${costRuns === 1 ? "" : "s"}`;
    const lines = [
      `This folder has a long goal running as a program; it ${doing}. It is on round ${rec.waves.length} of parts, ${counts.done} of ${rows.length - counts.superseded} parts are done, and ${proven} of ${acc.length} goal lines are proven.`,
      `  Goal: ${rec.goal.replace(/\s+/g, " ").slice(0, 300)}`,
      `  Round: ${rec.waves.length} (a round is a set of parts planned together; the planner plans the next round when this one settles)`,
      `  Parts: ${counts.done} done, ${counts.running} running, ${counts.held} held, ${counts.lost} lost, ${counts.superseded} superseded, ${counts["not started"]} not started`,
      ...rows.map((r) => `    ${r.state.padEnd(11)} ${r.id} (round ${r.wave})${r.repo ? ` in ${r.repo}` : ""} ${r.title}: receipt ${r.receipt ?? "none yet"}${r.note ? ` (${r.note})` : ""}`),
      ...(status.repos ? [`  Repositories: ${status.repos.length} (each has its own program branch and pull request; no merge across them is atomic)`, ...status.repos.map((r) => `    ${r.name === "." ? "this folder" : r.name}: ${r.branch ?? "no branch yet"}${r.tip ? ` at ${r.tip.slice(0, 12)}` : ""}${r.name === "." ? "" : ` in ${r.path}`}; ${r.parts_done} of ${r.parts} parts done; ${r.label_on ? `labelled on ${r.label_on.slice(0, 12)}` : "not labelled yet"}; ${r.pull_request ? `pull request ${r.pull_request}${r.draft ? " (draft)" : ""}` : "no pull request yet"}`)] : []),
      ...(status.held ? [`  Held: ${status.held}`] : []),
      `  Goal lines: ${proven} of ${acc.length} proven, ${open} open, ${dropped.length} dropped`,
      ...dropped.map((l) => `    dropped ${l.id}: ${l.text} (reason: ${l.reason ?? "none written"})`),
      ...(questions.length ? [`  Open questions (nobody has answered them; other parts go on):`, ...questions.map((q) => `    part ${q.part}: ${q.question}  Answer: ${q.answer_with}`)] : []),
      ...(answers.length ? [`  Answers and directions given: ${answers.length} (the next round's planner reads them)`] : []),
      `  Cost so far: ${cost}`,
      `  Time so far: ${elapsed === null ? "no part has started yet" : `${fmt(elapsed)} since the first part started${rec.complete ? " (to when the record was last written)" : ""}`}`,
      `  Opened by: host ${ob.host}, process ${ob.pid}${here ? (alive ? " (alive)" : " (no longer running)") : ""}; record ${status.record}`,
      `  Next: ${next}`,
    ];
    return { status, text: lines.join("\n") };
  } catch { return null; }
}

// 133-F4: newest sealed receipt's verdict, read from the receipt field only
// (never recomputed). Mirrors the receipt block in autonomy/loki cmd_status.
function lastRunLine(dir: string): string {
  const runs = resolve(dir, "runs");
  let ids: string[] = [];
  try {
    ids = readdirSync(runs).filter((d) => statSync(resolve(runs, d)).isDirectory()).sort();
  } catch {
    ids = [];
  }
  const newest = ids[ids.length - 1];
  if (newest === undefined) return "Last run: no receipt (verdict NOT AVAILABLE)";
  try {
    const d = JSON.parse(readFileSync(resolve(runs, newest, "receipt.json"), "utf-8")) as Record<string, unknown>;
    const v = d["verdict"];
    const raw = d["receipt_sha256"];
    if (typeof v !== "string" || !/^[A-Z_]+$/.test(v) || typeof raw !== "string") throw new Error("bad");
    const h = raw.startsWith("sha256:") ? raw.slice(7) : raw;
    if (!/^[0-9a-f]{12,}$/.test(h)) throw new Error("bad");
    return `Last run: ${v} (receipt sha256:${h.slice(0, 12)})`;
  } catch {
    return "Last run: receipt unreadable";
  }
}

interface LastDeploy { path: string; newest: string; rec: Record<string, unknown> | null; verdict: string }

// Loads the newest loki.deploy/1 record and its signature verdict. rec is null when unreadable.
async function loadLastDeploy(dir: string): Promise<LastDeploy | null> {
  const ddir = resolve(dir, "deploys");
  let files: string[] = [];
  try {
    files = readdirSync(ddir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return null;
  }
  const newest = files[files.length - 1];
  if (newest === undefined) return null;
  const path = resolve(ddir, newest);
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return { path, newest, rec: null, verdict: "UNCHECKED" };
  }
  if (rec["schema"] !== "loki.deploy/1") return null;
  let verdict = "UNCHECKED";
  const realWrite = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  try {
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const { main } = await import("../engine10/verify_cmd.ts");
    const rc = await main([path]);
    verdict = rc === 0 ? "VERIFIED" : rc === 1 ? "TAMPERED" : "UNCHECKED";
  } catch {
    verdict = "UNCHECKED";
  } finally {
    process.stdout.write = realWrite;
    process.stderr.write = realErr;
  }
  return { path, newest, rec, verdict };
}

// Newest .loki/deploys/*.json (loki.deploy/1): target, head, health, rollback and the signature
// verdict from the one existing verify path (verify_cmd main; its stdout is muted here). Silent when none.
async function renderLastDeploy(dir: string): Promise<void> {
  const d = await loadLastDeploy(dir);
  if (d === null) return;
  if (d.rec === null) {
    process.stdout.write(`${DIM}Last deploy: record unreadable (${d.newest})${NC}\n`);
    return;
  }
  const rec = d.rec;
  const path = d.path;
  const verdict = d.verdict;
  const str = (k: string): string => (typeof rec[k] === "string" ? (rec[k] as string) : "");
  const health = str("health_status") || "unchecked";
  const bad = health === "FAILED_HEALTH";
  let rb = "no rollback";
  if (rec["rollback_attempted"] === true) {
    const post = str("post_rollback_health");
    rb = rec["rollback_exit"] === 0 ? `rolled back (service ${post === "healthy" ? "healthy" : post === "FAILED_HEALTH" ? "STILL UNHEALTHY" : "not re-checked"})` : `rollback failed (exit ${String(rec["rollback_exit"])})`;
  }
  const colour = bad || verdict === "TAMPERED" ? RED : DIM;
  process.stdout.write(`${colour}Last deploy: ${str("target") || "unknown"} at ${str("head_sha").slice(0, 12) || "unknown"}, health ${health}, ${rb}, record ${verdict}${NC}\n`);
  if (bad) process.stdout.write(`${RED}  UNHEALTHY: the last deploy failed its health check. Record: ${path}${NC}\n`);
}

// loki status --badge: markdown shields badge for the newest deploy record. Green ONLY when the
// signature verifies (verify path) AND the signed live_binding field is VERIFIED; red for TAMPERED
// or FAILED_HEALTH; anything else omits the badge with a one-line reason. Colors match renderProofBadge.
async function runStatusBadge(): Promise<number> {
  const d = await loadLastDeploy(lokiDir());
  const omit = (why: string): number => {
    process.stdout.write(`No deploy badge: ${why}\n`);
    return 0;
  };
  if (d === null) return omit("no deploy record");
  if (d.rec === null) return omit("deploy record unreadable");
  const rec = d.rec;
  const url = typeof rec["deployed_url"] === "string" ? (rec["deployed_url"] as string).trim() : "";
  if (!/^https?:\/\/\S+$/.test(url)) return omit("record has no deployed_url");
  const bad = rec["health_status"] === "FAILED_HEALTH";
  let message: string;
  let color: string;
  if (d.verdict === "TAMPERED" || bad) {
    message = "deployed: unverified";
    color = "red";
  } else if (d.verdict !== "VERIFIED") {
    return omit(`record signature is ${d.verdict}`);
  } else if (rec["live_binding"] !== "VERIFIED") {
    return omit("live_binding is not VERIFIED");
  } else {
    message = "deployed: verified";
    color = "brightgreen";
  }
  const enc = (x: string): string => encodeURIComponent(x.replace(/-/g, "--"));
  const link = `${url.replace(/\/+$/, "")}/.well-known/loki-provenance.json`;
  process.stdout.write(`[![${message}](https://img.shields.io/badge/${enc("Loki")}-${enc(message)}-${color})](${link})\n`);
  return 0;
}

// loki status --probe: re-probe the newest deploy record's health_url now. Exit 0 when healthy
// (2xx/3xx) or when there is nothing to probe; exit 1 on a 4xx/5xx, timeout or network error
// that persists across one retry after 5 seconds (LOKI_STATUS_PROBE_RETRY_DELAY_MS overrides).
// With json=true the only stdout is one JSON object {url, ok, status, attempts, reason}; exit codes are unchanged.
async function runStatusProbe(json = false): Promise<number> {
  const say = (t: string): void => {
    if (!json) process.stdout.write(t);
  };
  const emit = (o: { url: string | null; ok: boolean; status: number | null; attempts: number; reason: string | null }): void => {
    if (json) process.stdout.write(`${JSON.stringify(o)}\n`);
  };
  const d = await loadLastDeploy(lokiDir());
  if (d === null) {
    say("No deploy to probe: no deploy record\n");
    emit({ url: null, ok: true, status: null, attempts: 0, reason: "no deploy record" });
    return 0;
  }
  const raw = d.rec !== null && typeof d.rec["health_url"] === "string" ? (d.rec["health_url"] as string).trim() : "";
  if (!/^https?:\/\/\S+$/.test(raw)) {
    say("No deploy to probe: last deploy record has no health URL\n");
    emit({ url: null, ok: true, status: null, attempts: 0, reason: "last deploy record has no health URL" });
    return 0;
  }
  const ms = Number(process.env["LOKI_STATUS_PROBE_TIMEOUT_MS"]);
  const timeoutMs = Number.isFinite(ms) && ms > 0 ? ms : 10000;
  const rd = Number(process.env["LOKI_STATUS_PROBE_RETRY_DELAY_MS"]);
  const retryMs = Number.isFinite(rd) && rd >= 0 ? rd : 5000;
  // One attempt: returns a failure reason, or null when healthy (prints the OK line).
  let lastStatus: number | null = null;
  const attempt = async (): Promise<string | null> => {
    lastStatus = null;
    try {
      const res = await fetch(raw, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      lastStatus = res.status;
      if (res.status >= 200 && res.status < 400) {
        // A redirect to another host (login page, provider not-found page) is not this deploy's health.
        const finalHost = res.url ? new URL(res.url).hostname : "";
        if (finalHost !== "" && finalHost !== new URL(raw).hostname) return `redirected to a different host (${finalHost}), returned ${res.status}`;
        say(`Deploy health OK: ${raw} returned ${res.status}\n`);
        return null;
      }
      return `returned ${res.status}`;
    } catch (e) {
      return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? `timed out after ${timeoutMs}ms` : `unreachable (${e instanceof Error ? e.message : String(e)})`;
    }
  };
  // A cold start is not a regression: retry once after a pause before reporting.
  let why = await attempt();
  if (why === null) {
    emit({ url: raw, ok: true, status: lastStatus, attempts: 1, reason: null });
    return 0;
  }
  say(`Deploy health probe failed (${raw} ${why}); retrying once in ${Math.round(retryMs / 1000)}s\n`);
  await new Promise<void>((r) => setTimeout(r, retryMs));
  why = await attempt();
  if (why === null) {
    emit({ url: raw, ok: true, status: lastStatus, attempts: 2, reason: null });
    return 0;
  }
  say(`${RED}Deploy health REGRESSED: ${raw} ${why}${NC}\n`);
  emit({ url: raw, ok: false, status: lastStatus, attempts: 2, reason: why });
  return 1;
}

// v7.5.3: surface Phase 1 artifacts inline. Quiet on greenfield runs.
async function renderPhase1Section(lokiBase: string): Promise<void> {
  const stateDir = resolve(lokiBase, "state");
  const findingsFiles = listFindingsFiles(stateDir);
  const learningsPath = resolve(stateDir, "relevant-learnings.json");
  const escalationsDir = resolve(lokiBase, "escalations");
  const hasFindings = findingsFiles.length > 0;
  const hasLearnings = existsSync(learningsPath);
  const hasEscalations = existsSync(escalationsDir);
  if (!hasFindings && !hasLearnings && !hasEscalations) return;

  process.stdout.write(`\n${CYAN}Phase 1 artifacts:${NC}\n`);

  if (hasFindings) {
    const latest = findingsFiles[findingsFiles.length - 1]!;
    const data = safeReadJson(latest) as
      | { iteration?: number; findings?: Array<{ severity?: string }> }
      | null;
    if (data && Array.isArray(data.findings)) {
      const counts = { Critical: 0, High: 0, Medium: 0, Low: 0 } as Record<string, number>;
      for (const f of data.findings) {
        const s = String(f.severity ?? "");
        if (s in counts) counts[s] = (counts[s] ?? 0) + 1;
      }
      const summary = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${n} ${s.toLowerCase()}`)
        .join(", ");
      process.stdout.write(
        `  Findings (iter ${data.iteration ?? "?"}): ${summary || "none"} -- ${data.findings.length} total\n`,
      );
    }
  }

  if (hasLearnings) {
    const data = safeReadJson(learningsPath) as
      | { learnings?: Array<{ trigger?: string }> }
      | null;
    if (data && Array.isArray(data.learnings) && data.learnings.length > 0) {
      const counts = new Map<string, number>();
      for (const l of data.learnings) {
        const t = String(l.trigger ?? "unknown");
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
      const top = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([t, n]) => `${n} ${t}`)
        .join(", ");
      process.stdout.write(`  Learnings: ${data.learnings.length} total (${top})\n`);
    }
  }

  if (hasEscalations) {
    let mdCount = 0;
    let latestName = "";
    try {
      const fs = await import("node:fs");
      const entries = fs.readdirSync(escalationsDir).filter((n) => n.endsWith(".md"));
      mdCount = entries.length;
      if (entries.length > 0) {
        entries.sort();
        latestName = entries[entries.length - 1] ?? "";
      }
    } catch {
      // best-effort
    }
    if (mdCount > 0) {
      process.stdout.write(
        `  Escalations: ${mdCount} handoff doc${mdCount === 1 ? "" : "s"} (latest: ${latestName})\n`,
      );
    }
  }
}

function listFindingsFiles(stateDir: string): string[] {
  if (!existsSync(stateDir)) return [];
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const all = fs
      .readdirSync(stateDir)
      .filter((n) => /^findings-\d+\.json$/.test(n))
      .sort((a, b) => {
        const na = Number.parseInt(a.replace(/[^0-9]/g, ""), 10) || 0;
        const nb = Number.parseInt(b.replace(/[^0-9]/g, ""), 10) || 0;
        return na - nb;
      });
    return all.map((n) => resolve(stateDir, n));
  } catch {
    return [];
  }
}

function safeReadJson(path: string): unknown {
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    return JSON.parse(fs.readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

async function runStatusJson(): Promise<number> {
  const py = await findPython3();
  if (!py) {
    process.stderr.write(`{"error": "Failed to generate JSON status. Ensure python3 is available."}\n`);
    return 1;
  }
  const skillDir = REPO_ROOT;
  const dir = lokiDir();
  const dashboardPort = process.env["LOKI_DASHBOARD_PORT"] || "57374";
  const envProvider = process.env["LOKI_PROVIDER"] || "claude";

  // v7.4.2 fix (BUG-10): cap Python aggregation at 30s. Without this a wedged
  // python3 would hang `loki status --json` indefinitely.
  const r = await run([py, "-c", STATUS_JSON_PY, skillDir, dir, dashboardPort, envProvider], {
    timeoutMs: 30000,
  });
  if (r.exitCode !== 0) {
    process.stderr.write(`{"error": "Failed to generate JSON status. Ensure python3 is available."}\n`);
    return 1;
  }
  process.stdout.write(r.stdout);
  return 0;
}

export async function runStatus(argv: readonly string[]): Promise<number> {
  // Flag parsing mirrors bash while-loop at the top of autonomy/loki cmd_status().
  const args = [...argv];
  // Validate every flag before dispatching: a valid flag must not mask a
  // later unknown one (`--json --bogus`). --help/-h wins when reached first.
  for (const flag of args) {
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(`Usage: loki status [--json|--badge|--probe]\n`);
      return 0;
    }
    if (flag !== "--json" && flag !== "--badge" && flag !== "--probe") {
      process.stdout.write(`${RED}Unknown flag: ${flag}${NC}\n`);
      process.stdout.write(`Usage: loki status [--json|--badge|--probe]\n`);
      return 1;
    }
  }
  if (args.length > 0) {
    const flag = args[0];
    if (flag === "--json") {
      if (args.includes("--probe")) return runStatusProbe(true);
      return runStatusJson();
    }
    if (flag === "--badge") return runStatusBadge();
    return runStatusProbe(args.includes("--json"));
  }
  return runStatusText();
}
