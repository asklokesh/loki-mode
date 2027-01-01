// Bun.$ wrapper with timeout, structured errors, exit-code propagation.
// Foundation for every command port that needs to call out to system tools
// (claude, opencode, jq, git, docker, curl, etc.).
import { descendantsOf, envWithPwd, hangGuard, killGroup, watchEnv, type HungInfo } from "../runner/worker_proc.ts";
import { armTimer, cmdSilenceS } from "../engine10/types.ts";

export type ShellResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean; // SUITE-TIMEOUT: set only when the timeoutMs timer stopped the process
  silent?: boolean; // NO-DEFAULT-BUDGET: set (with timedOut) when the silence guard stopped it: no output for silenceMs, or it hung (below)
  hung?: HungInfo; // HUNG-NOT-SLOW: the command stopped working (no output, no processor time, no child at work, nothing it waits on): the recorded group was stopped, and the command could not run; never a failed check
};

export type ShellOpts = {
  /** The command runs the repository's own code (a suite, a proof script, a build): it goes in a container when the run's sessions do. */
  check?: boolean;
  timeoutMs?: number;
  env?: Record<string, string>;
  cwd?: string;
  group?: boolean; // own process group: a timeout/abort kills the whole tree (wrapper scripts that do not exec), and strays are reaped on exit
  signal?: AbortSignal; // abort: SIGTERM, then SIGKILL after 2s (same as a timeout)
  onFirstStdout?: () => void; // fires once when the first stdout byte arrives (a throwing callback is ignored)
  onStdout?: (text: string) => void; // each decoded stdout chunk as it arrives (a throwing callback is ignored)
  onStderr?: (text: string) => void; // the same for stderr
  hangWatchS?: number; // HUNG-NOT-SLOW: how long the hang judge watches this command (default hangWatchS()); a caller whose command runs watched steps of its own (the proof script) gives the outer watch a longer one, so a step's own watch ends first
  silenceMs?: number; // NO-DEFAULT-BUDGET: the old silence limit, kept for an unsure reading only: a command that works is never stopped; a non-finite timeoutMs implies cmdSilenceS()
  input?: string; // #827: written to the child's stdin, then closed (no input: stdin is not connected, as before)
};

// v7.77.0 (W77-D LOW): cap how many bytes we slurp from a child's stdout.
// Children here are trusted + time-bounded, so this is a defensive ceiling
// against a runaway producer wedging the parent's heap, not a security
// boundary. 16MB is far above any real CLI output (claude/opencode verdicts,
// git/docker/jq output) we parse. Output beyond the cap is truncated.
export const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

type Capture = { text: string; cancel?: () => void };

// Read a ReadableStream of bytes into a UTF-8 string, stopping once
// MAX_STDOUT_BYTES have been accumulated. The stream is cancelled after the
// cap so the producer is not left blocked on a full pipe. Returns the decoded
// (possibly truncated) text.
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MAX_STDOUT_BYTES,
  onFirstChunk?: () => void,
  onChunk?: (text: string) => void,
  capture: Capture = { text: "" },
): Promise<string> {
  const reader = stream.getReader();
  let first = onFirstChunk;
  const decoder = new TextDecoder();
  capture.cancel = () => { void reader.cancel().catch(() => {}); };
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (first && value.byteLength > 0) {
        const cb = first;
        first = undefined;
        try { cb(); } catch { /* observer only: never break the read */ }
      }
      total += value.byteLength;
      if (total > maxBytes) {
        // Keep only the slice that fits under the cap, then stop.
        const keep = value.byteLength - (total - maxBytes);
        capture.text += decoder.decode(value.subarray(0, keep), { stream: true });
        break;
      }
      const text = decoder.decode(value, { stream: true });
      if (onChunk && value.byteLength > 0) { try { onChunk(text); } catch { /* observer only */ } }
      capture.text += text;
    }
    capture.text += decoder.decode();
  } finally {
    delete capture.cancel;
    try {
      await reader.cancel();
    } catch {
      // stream already closed -- ignore
    }
    reader.releaseLock();
  }
  return capture.text;
}

// Run a command and capture stdout/stderr without throwing on non-zero exit.
// Use this when you want to inspect exit codes (like `command -v` checks).
//
// v7.5.2 fixes (bug-hunt H6):
//   - SIGTERM -> SIGKILL escalation: a subprocess that ignores SIGTERM
//     (common with python wrappers, opencode/claude shells trapping signals)
//     used to deadlock the await Promise.all forever. Now SIGTERM first,
//     then SIGKILL after a 2s grace, so the timeout actually fires.
//   - Timer cleanup in finally: if `new Response(proc.stdout).text()`
//     rejected (closed stream, decode error), clearTimeout never ran
//     and the timer kept firing on a long-since-exited process. Wrapped
//     in try/finally so timers are always released.
export async function run(
  given: readonly string[],
  opts: ShellOpts = {},
): Promise<ShellResult> {
  const env = opts.env ? { ...process.env, ...opts.env } : process.env;
  const placed = opts.check ? (await import("../runner/container_check.ts")).checkArgv(given, { env, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.input !== undefined ? { stdin: true } : {}) }) : { argv: given, env };
  const argv = placed.argv;
  const proc = Bun.spawn({
    cmd: [...argv],
    stdout: "pipe",
    stderr: "pipe",
    env: envWithPwd(placed.env ?? env, opts.cwd),
    cwd: opts.cwd,
    ...(opts.input !== undefined ? { stdin: new Blob([opts.input]) } : {}),
    ...(opts.group ? { detached: true } : {}),
  });

  let timer: { clear: () => void } | undefined;
  let killTimer: Timer | undefined;
  // With no group of its own, a child of the command keeps the pipes open after the command is gone, so the read below would
  // wait for it: what hangs from the command is read before the parent dies (after that it is no longer under it) and signalled too.
  let under: number[] = [];
  const signal = (sig: NodeJS.Signals): void => {
    try {
      if (opts.group) return killGroup(proc.pid, sig);
      if (proc.exitCode === null) under = [...new Set([...under, ...descendantsOf(proc.pid)])];
      proc.kill(sig); // first, so it starts nothing new; what hung from it was read above
      for (const pid of under) { try { process.kill(pid, sig); } catch { /* already exited */ } }
    } catch {
      /* already exited */
    }
  };
  // Sending a signal cannot settle a missed exit notification or an unclosed pipe.
  // Only an explicit, finite deadline arms the fallback after the existing kill grace.
  let release: (() => void) | undefined;
  const timeout = opts.timeoutMs ?? 0;
  const deadline = timeout > 0 && Number.isFinite(timeout)
    ? new Promise<null>((resolve) => { release = () => resolve(null); }) : undefined;
  const stop = (): void => {
    // SIGTERM first; if the process ignores it, SIGKILL after 2s.
    signal("SIGTERM");
    killTimer ??= setTimeout(() => { signal("SIGKILL"); release?.(); }, 2000);
  };
  let timedOut = false; // SUITE-TIMEOUT: the caller learns the kill was the timer, not the program's own exit
  if (deadline) timer = armTimer(() => { timedOut = true; stop(); }, timeout);
  const silenceMs = opts.silenceMs ?? (opts.timeoutMs !== undefined && !Number.isFinite(opts.timeoutMs) ? cmdSilenceS() * 1000 : undefined);
  let lastByte = Date.now(), seen = 0, silent = false, hung: HungInfo | undefined; const touch = (n: number): void => { lastByte = Date.now(); seen += n; };
  // HUNG-NOT-SLOW: the judge reads the recorded group (opts.group). A hung command is stopped; an unsure reading (no recorded group, or a wait Loki cannot judge) is stopped only by the old silence limit; one that works is never stopped.
  const quiet = silenceMs !== undefined && Number.isFinite(silenceMs) && silenceMs > 0
    ? hangGuard({ pgid: opts.group ? proc.pid : undefined, bytes: () => seen, onHung: (v) => { hung = v; silent = true; timedOut = true; stop(); }, onUnsure: () => { if (Date.now() - lastByte >= silenceMs) { silent = true; timedOut = true; stop(); } }, env: watchEnv(silenceMs / 1000, opts.hangWatchS === undefined ? process.env : { ...process.env, LOKI_E10_HANG_WATCH_S: String(opts.hangWatchS) }) }) : undefined;
  if (opts.signal) { if (opts.signal.aborted) stop(); else opts.signal.addEventListener("abort", stop, { once: true }); }

  try {
    const out: Capture = { text: "" }, err: Capture = { text: "" };
    const done = Promise.all([
      // v7.77.0 (W77-D LOW): bounded read so a runaway child cannot OOM the
      // parent. Timeout behavior above is preserved -- the cap is independent.
      readStreamCapped(proc.stdout as ReadableStream<Uint8Array>, MAX_STDOUT_BYTES, opts.onFirstStdout, quiet || opts.onStdout ? (text) => { touch(text.length); opts.onStdout?.(text); } : undefined, out),
      readStreamCapped(proc.stderr as ReadableStream<Uint8Array>, quiet || opts.onStderr ? MAX_STDOUT_BYTES : Infinity, undefined,
        quiet || opts.onStderr ? (text) => { touch(text.length); opts.onStderr?.(text); } : undefined, err),
      proc.exited,
    ]);
    const result = await (deadline ? Promise.race([done, deadline]) : done);
    if (!result) {
      // Do not wait on cancel either. Preserve the output already received and never promote a partial run.
      out.cancel?.(); err.cancel?.(); proc.unref();
    }
    const exitCode = timedOut && !result?.[2] ? 124 : result?.[2] ?? 137;
    return { stdout: out.text, stderr: err.text, exitCode, ...(timedOut ? { timedOut: true } : {}), ...(silent ? { silent: true } : {}), ...(hung ? { hung } : {}) };
  } finally {
    timer?.clear(); quiet?.();
    if (killTimer) clearTimeout(killTimer);
    opts.signal?.removeEventListener("abort", stop);
    if (opts.group) killGroup(proc.pid, "SIGKILL");
  }
}

// Mirror of bash `command -v <name> &>/dev/null`.
// Returns the resolved path or null on missing command. Throws on suspicious
// input (anything outside [A-Za-z0-9._/-]) to keep callers from passing user
// data into a shell.
export async function commandExists(name: string): Promise<string | null> {
  const safe = shEscape(name); // throws on injection attempt -- intentional
  // v7.4.3 (BUG-14): cap at 5s. `command -v` is fast on healthy systems but
  // can stall if /etc/profile or shell init does heavy work; without a
  // timeout doctor's dependency probes could hang the CLI.
  const r = await run(["sh", "-c", `command -v ${safe}`], { timeoutMs: 5000 });
  if (r.exitCode === 0) {
    const path = r.stdout.trim();
    return path || null;
  }
  return null;
}

// Minimal shell escape for command names (allow words, hyphens, dots).
// Reject anything else to prevent injection in commandExists.
function shEscape(name: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) {
    throw new Error(`refused to shell-escape suspect token: ${name}`);
  }
  return name;
}

// Convenience: get command version via `<name> --version` (one common case).
// Returns null if command missing or version flag fails.
export async function commandVersion(
  name: string,
  flag = "--version",
): Promise<string | null> {
  const path = await commandExists(name);
  if (!path) return null;
  const r = await run([name, flag], { timeoutMs: 5000 });
  if (r.exitCode !== 0) return null;
  // Most CLIs print version on first line; some on stderr.
  const first = (r.stdout || r.stderr).split(/\r?\n/)[0]?.trim() ?? "";
  return first || null;
}

/** POSIX single-quote one word for a `bash -c` line. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
/** FC-SUITE-RUN-LINE-BREAKS-ON-SPACED-PATH: quote a word only when bash would split or expand it, so a plain command line (`ls -la dir`) stays byte-identical. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value);
}
