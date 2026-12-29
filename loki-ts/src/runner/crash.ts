// Crash-capture hook for the Bun runner (Crash Reporting Phase 0, local-only).
//
// Parity rule: there is exactly ONE scrubber implementation -- the standalone
// Python script at autonomy/lib/crash_capture.py (which imports the shared
// crash_redact / proof_redact chokepoint). Both routes call it:
//   - bash: autonomy/crash.sh loki_crash_capture()
//   - Bun:  this module (installCrashHandlers + captureCrash).
// This keeps the whitelist, redaction, and fingerprint in a single codepath so
// the two routes can never drift. See docs/CRASH-REPORTING-PLAN.md sections 5a,
// 5b, and Phase 0.
//
// FAIL CLOSED: if python3 cannot be resolved, NO local write happens. Only the
// Python module can scrub, and an unscrubbed local write would violate the
// no-leak guarantee (mirrors proof.ts:216-227 "never publish an unredacted
// artifact"). Phase 0 has ZERO network egress regardless.

import { resolve, join, isAbsolute } from "node:path";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "../util/paths.ts";
import { findPython3 } from "../util/python.ts";
import { run as shellRun } from "../util/shell.ts";
import { redactSecrets } from "../util/redact.ts";

// Short, hard cap so a hung python never blocks process exit on the crash path.
const CAPTURE_TIMEOUT_MS = 3000;

// Shared with the async CLI sender. An absent setting defaults on. Every
// explicit veto wins, including conflicting aliases and duplicate config rows.
const yes = /^(?:on|true|1)$/i, no = /^(?:off|false|0)$/i;
export function reportingEnvAllows(analytics: boolean): boolean {
  const e = process.env;
  const allowed = (v: string | undefined, re: RegExp) => v === undefined || re.test(v);
  if (!e.HOME || !isAbsolute(e.HOME) || !allowed(e.LOKI_TELEMETRY, yes) || !allowed(e.LOKI_ENTERPRISE, no) ||
      !allowed(e.LOKI_TELEMETRY_DISABLED, no) || !allowed(e.DO_NOT_TRACK, no)) return false;
  if (!allowed(e.LOKI_TELEMETRY_DEBUG, no) && !allowed(e.LOKI_TELEMETRY_DEBUG, yes)) return false;
  // A local crash file makes no network request, including under air gap.
  return !analytics || (allowed(e.LOKI_AIRGAP, no) && allowed(e.LOKI_ANALYTICS, yes) && allowed(e.LOKI_POSTHOG, yes));
}

export function reportingConfigAllows(config: string, analytics: boolean): boolean {
  if (config.includes("\0")) return false;
  for (const line of config.split(/\r?\n/)) {
    const key = /^\s*(?:export\s+)?((?:TELEMETRY|ANALYTICS)_(?:ENABLED|DISABLED))\b/i.exec(line)?.[1];
    if (!key || (!analytics && key.toUpperCase().startsWith("ANALYTICS_"))) continue;
    if (!line.startsWith(key.toUpperCase() + "=") ||
        !(key.endsWith("_DISABLED") ? no : yes).test(line.slice(key.length + 1))) return false;
  }
  return true;
}

// The exception handler is synchronous. Reject special files and cap reads.
function collectionEnabled(): boolean {
  if (!reportingEnvAllows(false)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(join(process.env.HOME!, ".loki", "config"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 128 * 1024) return false;
    const buf = Buffer.alloc(st.size);
    if (readSync(fd, buf, 0, st.size, 0) !== st.size) return false;
    return reportingConfigAllows(new TextDecoder("utf-8", { fatal: true }).decode(buf), false);
  } catch (err) {
    return fd === undefined && (err as NodeJS.ErrnoException).code === "ENOENT";
  } finally { if (fd !== undefined) closeSync(fd); }
}

// Guard so the same fatal error is never captured twice (uncaughtException then
// a downstream nonzero-exit wrapper would otherwise write two files).
let captured = false;

export type CrashOpts = {
  errorClass: string;
  message: string;
  stack?: string;
  rarvPhase?: string;
  exitCode?: number;
  frictionKind?: string;
  targetDir?: string;
};

// Resolve the standalone capture script relative to the repo root (matches
// proof.ts:27).
function capturePath(): string {
  return resolve(REPO_ROOT, "autonomy", "lib", "crash_capture.py");
}

// Build the crash_capture.py argv. Pure -- shared by the async and sync paths so
// the two can never diverge. Stack is passed as a single argv element (array
// form, no shell) so newlines and size are safe.
export function buildCrashArgs(script: string, opts: CrashOpts): string[] {
  const args: string[] = [
    script,
    "--error-class",
    opts.errorClass,
    "--message",
    opts.message,
  ];
  if (opts.stack !== undefined) {
    args.push("--stack", opts.stack);
  }
  if (opts.rarvPhase !== undefined) {
    args.push("--rarv-phase", opts.rarvPhase);
  }
  if (opts.exitCode !== undefined) {
    args.push("--exit-code", String(opts.exitCode));
  }
  if (opts.frictionKind !== undefined) {
    args.push("--friction-kind", opts.frictionKind);
  }
  args.push("--target-dir", opts.targetDir ?? process.cwd());
  return args;
}

// Synchronous python3 resolver mirroring util/python.ts findPython3() priority.
// findPython3() is async and cannot be awaited reliably inside an exit-path
// handler, so the handler uses this blocking variant. Returns null if none
// found (fail closed -- no write).
function findPython3Sync(): string | null {
  const homebrew = "/opt/homebrew/bin/python3.12";
  if (existsSync(homebrew)) {
    return homebrew;
  }
  for (const cand of ["python3.12", "python3"]) {
    try {
      const r = spawnSync("sh", ["-c", `command -v ${cand}`], {
        env: { ...process.env },
        timeout: CAPTURE_TIMEOUT_MS,
        encoding: "utf8",
      });
      if (r.status === 0) {
        const p = (r.stdout || "").trim();
        if (p) return p;
      }
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

// captureCrash: async, best-effort. Resolve python via findPython3 (FAIL CLOSED
// if null -- no local write without scrub), spawn crash_capture.py with the
// args, NEVER throw, swallow all errors. Used off the exit path (e.g. friction
// signals where the process keeps running).
export async function captureCrash(opts: CrashOpts): Promise<void> {
  try {
    if (!collectionEnabled()) {
      // Opt-out honored (PRIVACY.md promise): no local write when disabled.
      return;
    }
    const script = capturePath();
    if (!existsSync(script)) {
      return;
    }
    const py = await findPython3();
    if (!py) {
      // FAIL CLOSED: no scrubber, no local write.
      return;
    }
    const args = buildCrashArgs(script, opts);
    await shellRun([py, ...args], { timeoutMs: CAPTURE_TIMEOUT_MS });
  } catch {
    // Best-effort: capture must never disturb the caller.
  }
}

// captureCrashSync: blocking variant for the exit path (uncaughtException /
// unhandledRejection / nonzero terminal exit). spawnSync so the capture
// completes BEFORE the process dies. NEVER throws. FAIL CLOSED if no python3.
function captureCrashSync(opts: CrashOpts): string | null {
  try {
    if (!collectionEnabled()) {
      // Opt-out honored (PRIVACY.md promise): no local write when disabled.
      // installCrashHandlers still re-logs and exits 1; only the WRITE is skipped.
      return null;
    }
    const script = capturePath();
    if (!existsSync(script)) {
      return null;
    }
    const py = findPython3Sync();
    if (!py) {
      // FAIL CLOSED: no scrubber, no local write.
      return null;
    }
    const args = buildCrashArgs(script, opts);
    const r = spawnSync(py, args, {
      env: { ...process.env },
      timeout: CAPTURE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    return r.status === 0 ? (r.stdout || "").trim() || null : null; // the script prints the path it wrote
  } catch {
    // Best-effort: capture must never disturb the exit path.
    return null;
  }
}

// Note (conservative capture, plan section 9): there is deliberately NO
// terminal-exit wrapper. A plain nonzero exit from a command that returned a
// status cleanly (doctor failing a check, `loki crash show <bad-id>`, a usage
// error) is NOT a crash and must not write a crash report -- otherwise
// inspecting a crash would generate a crash and flood .loki/crash/ with benign
// usage errors. Capture is limited to genuine unhandled exceptions (the two
// handlers below, which already capture + exit 1) plus the explicit friction
// calls via captureCrash. This is the conservative posture the plan wants.

// Normalize an unknown thrown/rejected value into an error class + message +
// optional stack. unhandledRejection reasons are frequently NOT Error objects.
function classify(
  err: unknown,
  fallbackClass: string,
): { errorClass: string; message: string; stack?: string } {
  if (err instanceof Error) {
    const errorClass = err.name && err.name.length > 0 ? err.name : fallbackClass;
    const out: { errorClass: string; message: string; stack?: string } = {
      errorClass,
      message: err.message,
    };
    if (err.stack) {
      out.stack = err.stack;
    }
    return out;
  }
  return { errorClass: fallbackClass, message: String(err) };
}

// The one end for the unexpected (CRASH-FREE): one plain sentence on stderr, no stack (LOKI_DEBUG=1 shows it),
// a report file when local reporting is enabled, and always a non-zero exit code.
const INSTALL: Record<string, string> = {
  git: "install git (https://git-scm.com/downloads)",
  gh: "install the GitHub CLI (https://cli.github.com)",
  bun: "install bun (curl -fsSL https://bun.sh/install | bash)",
  python3: "install Python 3 (https://www.python.org/downloads)",
  claude: "install Claude Code (npm install -g @anthropic-ai/claude-code)",
};

export type Plain = { what: string; next: string };

/** What stopped and what to do next, in plain words, by the error's code. */
export function plainOf(err: unknown): Plain {
  const e = (err !== null && typeof err === "object" ? err : {}) as { code?: unknown; path?: unknown; syscall?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const at = typeof e.path === "string" && e.path ? e.path : "a file Loki needs";
  const message = String(e.message ?? err);
  const tool = /(?:not found in \$PATH: |^spawn(?:Sync)? )"?([A-Za-z0-9._\/-]+)"?/.exec(message)?.[1]?.split("/").pop() ?? (String(e.syscall ?? "").startsWith("spawn") ? at.split("/").pop() : undefined);
  const again = "then run the same command again";
  if ((code === "ENOENT" || /not found in \$PATH/.test(message)) && tool) return { what: `${tool} is not installed or not on PATH`, next: `${INSTALL[tool] ?? `install ${tool}`}, ${again}` };
  if (code === "ENOSPC" || code === "EDQUOT") return { what: `the disk is full${typeof e.path === "string" ? ` (writing ${at})` : ""}`, next: `free some space on that disk, ${again}` };
  if (code === "EACCES" || code === "EPERM") return { what: `no permission to use ${at}`, next: `check who owns it (ls -ld "${at}"), ${again}` };
  if (code === "EROFS") return { what: `${at} is on a read-only disk`, next: `use a folder you can write to, ${again}` };
  if (code === "ENOTDIR" || code === "EEXIST") return { what: `${at} cannot be used: a file is where a folder is needed`, next: `move that file away, ${again}` };
  if (code === "EISDIR") return { what: `${at} is a folder where a file is needed`, next: `move that folder away, ${again}` };
  if (code === "ENOENT") return { what: `${at} was not found`, next: `check that it exists, ${again}` };
  if (code === "EADDRINUSE") return { what: "that port is already in use", next: `stop what is using it or pick another with --port, ${again}` };
  if (code === "EMFILE" || code === "ENFILE") return { what: "too many files are open on this machine", next: `close other programs, ${again}` };
  const first = redactSecrets(message.split("\n")[0] ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200).trim();
  return { what: `something went wrong inside Loki (${err instanceof Error ? `${err.name}: ` : ""}${first || "no message"})`, next: "run the same command again; if it stops the same way, run: loki doctor" };
}

// A full disk stops the worker and then its supervisor's own writes: the sentence is said once. The worker leaves with this code, and the
// supervisor that read it (saidByWorker) keeps quiet about the same trouble.
const DISK_FULL_EXIT = 28, SAID = Symbol.for("loki.diskFullSaid");
const diskFull = (err: unknown): boolean => ["ENOSPC", "EDQUOT"].includes(String((err as { code?: unknown } | null)?.code ?? ""));
export const saidByWorker = (code: number | null): void => { if (code === DISK_FULL_EXIT) (globalThis as Record<symbol, unknown>)[SAID] = true; };

/** Says it, saves the report when one is wanted, and returns the exit code to leave with. Never 0, never throws. */
export function endPlainly(err: unknown, where = "Loki"): number {
  if (diskFull(err) && (globalThis as Record<symbol, unknown>)[SAID] === true) return 1;
  let report: string | null = null;
  if (!captured) {
    captured = true;
    const c = classify(err, where);
    report = captureCrashSync({ errorClass: c.errorClass, message: c.message, ...(c.stack !== undefined ? { stack: c.stack } : {}), exitCode: 1 });
  }
  try {
    const p = plainOf(err);
    process.stderr.write(`loki: ${where === "Loki" ? "" : `${where} stopped: `}${p.what}. Nothing already saved was removed.${report ? ` Report: ${report}.` : ""} Next: ${p.next}. To see the details, run it again with LOKI_DEBUG=1.\n`);
    if (process.env["LOKI_DEBUG"] === "1") process.stderr.write(`${(err instanceof Error && err.stack) || String(err)}\n`);
  } catch {
    /* logging must not throw on the exit path */
  }
  return diskFull(err) && process.argv.includes("engine10") && process.argv.includes("worker") ? DISK_FULL_EXIT : 1;
}

/** The reader of our output went away (a closed pipe or terminal): nothing to say and no one to say it to. */
export const outputGone = (err: unknown): boolean => {
  const e = err as { code?: unknown; syscall?: unknown } | null;
  return !!e && (e.code === "EPIPE" || (e.code === "EIO" && e.syscall === "write"));
};

let hangingUp = false;
/** Ends quietly with 141 (128 + SIGPIPE). A process that owns the stop of a live run takes it as a hang-up instead, so the run is stopped and recorded. */
export function endQuietly(): void {
  if ((globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] !== true) process.exit(141);
  if (!hangingUp) { hangingUp = true; process.kill(process.pid, "SIGHUP"); }
}

// installCrashHandlers: every uncaught exception and unhandled rejection ends through endPlainly (a report
// when enabled, then exit 1). We do NOT swallow the crash. Idempotent.
let installed = false;
export function installCrashHandlers(): void {
  if (installed) {
    return;
  }
  installed = true;

  const onFatal = (err: unknown): void => {
    if (outputGone(err)) { endQuietly(); return; }
    process.exit(endPlainly(err));
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
  for (const s of [process.stdout, process.stderr]) s.on("error", onFatal);
}
