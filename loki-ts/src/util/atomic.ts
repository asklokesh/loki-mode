// v7.5.3: shared atomic-write + per-target append serialization util.
//
// Shared by the call sites that suffer from concurrent read-mutate-write
// races on .loki/ JSON files (bug-hunt H2 / honest-audit gap #5).
//
// Provides:
//   - atomicWriteJson(target, data): tmp+rename. Per-process counter
//     suffix on tmp paths so concurrent writes within one process do
//     not collide.
//   - withFileLockSync(target, fn): cross-process advisory lock on a
//     `<target>.lock` sentinel (below).

import {
  closeSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/** Read one bounded owner-only report without following links or accepting a replaced file. */
export function privateReport(path: string, limit: number): Buffer {
  const invalid = () => new Error("unsafe observation file");
  if (typeof process.getuid !== "function" || !fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK) throw invalid();
  const uid = process.getuid();
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== uid || entry.mode & 0o077 || entry.size > limit) throw invalid();
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const same = (s: typeof entry) => s.dev === entry.dev && s.ino === entry.ino && s.size === entry.size &&
      s.ctimeMs === entry.ctimeMs && s.mtimeMs === entry.mtimeMs && s.nlink === 1 && s.isFile();
    if (!same(fstatSync(fd))) throw invalid();
    const b = Buffer.alloc(entry.size + 1), n = readSync(fd, b, 0, b.length, 0);
    if (n !== entry.size || !same(fstatSync(fd)) || !same(lstatSync(path))) throw invalid();
    return b.subarray(0, n);
  } finally { closeSync(fd); }
}

let _tmpCounter = 0;

// writeFileSync, not writeSync: one writeSync may write only part of the body (a nearly full disk) with no error. A temp that could not be written is removed.
function writeAndClose(tmp: string, fd: number, body: string | Uint8Array): void {
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// v7.77.0 (W77-D MED): durable tmp+rename. The prior writeFileSync + renameSync
// pair gives rename ordering but NOT durability -- a crash in the post-rename
// window can surface a zero-length or lost-rename file because the page cache
// had not been flushed. We now write the body through an explicit fd, fsync
// that fd BEFORE the rename (so the data is on stable storage before the name
// points at it), then fsync the parent directory AFTER the rename (so the
// rename itself is durable). Directory fsync is best-effort: some platforms
// reject opening a directory for fsync, in which case we degrade to the prior
// rename-only durability rather than failing the write.
export function durableWriteThenRename(target: string, body: string | Uint8Array): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = tmpPathFor(target);
  writeAndClose(tmp, openSync(tmp, "w"), body);
  renameSync(tmp, target);
  fsyncParentDir(target);
}

// Best-effort fsync of the directory containing `target` so the rename entry is
// durable. Opening a directory for fsync is not portable (Windows rejects it),
// so any failure is swallowed -- the data fsync above already covers the file
// contents; this only hardens the rename metadata.
export function fsyncParentDir(target: string): void {
  let dfd: number | null = null;
  try {
    dfd = openSync(dirname(target), "r");
    fsyncSync(dfd);
  } catch {
    // directory fsync unsupported or failed -- rename-only durability stands
  } finally {
    if (dfd !== null) {
      try {
        closeSync(dfd);
      } catch {
        // ignore
      }
    }
  }
}

// Secret/config temp files: shared create + stale sweep. A writer killed
// between the temp write and the rename would otherwise leave the temp (and
// any secret in it) on disk forever. Mirrors dashboard/secure_tmp.py and
// _loki_mcp_sweep_stale_tmp in autonomy/lib/mcp-config.sh.
const STALE_TMP_MS = 60 * 60 * 1000;

/** Create `tmp` O_CREAT|O_EXCL|O_NOFOLLOW (never through a planted symlink), mode 0600, write body, fsync. */
export function writeExclusiveTmp(tmp: string, body: string | Uint8Array, mode = 0o600): void {
  try {
    unlinkSync(tmp); // our own name left over from a reused pid
  } catch {
    // absent
  }
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  writeAndClose(tmp, openSync(tmp, flags, mode), body);
}

/**
 * Remove temps in `dir` (not recursive) whose whole name matches `re`. Group 1,
 * when present, is the writer pid. Removed only when a regular file (not a
 * symlink), owned by this uid, not ours, and either its pid is dead or its
 * mtime is over 60 minutes (a name with no pid is judged by age alone). A live
 * pid's recent temp, EPERM included, is kept.
 */
export function sweepStaleTmp(dir: string, re: RegExp): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = re.exec(name);
    if (!m || m[0] !== name) continue;
    const pid = m[1] === undefined ? null : Number(m[1]);
    if (pid === process.pid) continue;
    const p = `${dir}/${name}`;
    try {
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (uid !== -1 && st.uid !== uid) continue;
      let alive = true;
      if (pid !== null) {
        try {
          process.kill(pid, 0);
        } catch (e) {
          alive = (e as NodeJS.ErrnoException).code === "EPERM";
        }
      }
      if (alive && Date.now() - st.mtimeMs <= STALE_TMP_MS) continue;
      unlinkSync(p);
    } catch {
      // raced with another sweeper or unreadable: skip
    }
  }
}

export function atomicWriteJson(target: string, data: unknown): void {
  durableWriteThenRename(target, `${JSON.stringify(data, null, 2)}\n`);
}

// Unique tmp path next to `target` (pid + per-process counter) so concurrent
// writes and copies within one process never collide.
export function tmpPathFor(target: string): string {
  return `${target}.tmp.${process.pid}.${++_tmpCounter}`;
}

// durable defaults to true (fsync file + parent dir). Pass { durable: false }
// for the plain writeFileSync + rename path (no fsync) used by the council and
// checkpoint writers, which keep their original lower write cost.
export function atomicWriteText(
  target: string,
  body: string,
  opts: { durable?: boolean } = {},
): void {
  if (opts.durable === false) {
    mkdirSync(dirname(target), { recursive: true });
    const tmp = tmpPathFor(target);
    writeFileSync(tmp, body);
    renameSync(tmp, target);
    return;
  }
  durableWriteThenRename(target, body);
}

// --- Cross-process advisory lock ------------------------------------------
//
// Parallel worktrees and dashboard writers can race on the same on-disk JSON file from separate processes. Plan
// item #201: add a POSIX advisory file lock using O_CREAT|O_EXCL on a
// `<target>.lock` sentinel file. Cross-process safe; stale-lock detection
// breaks deadlocks if a holder crashed.
//
// Why not flock(2)? Bun does not expose fcntl bindings; spawning flock(1)
// would add a per-call subprocess. The exclusive-create + stale-detect
// pattern is the same approach proper-lockfile uses on POSIX and is
// adequate for the low-frequency, low-contention gate-failure counter.

interface FileLockOptions {
  // Total wait budget before giving up. Default 10s.
  timeoutMs?: number;
  // Poll interval while waiting. Default 25ms with light backoff.
  pollMs?: number;
  // Stale-lock threshold. If the existing lock file is older than this
  // and its pid is gone, take it over. Default 30s.
  staleMs?: number;
}

// Upper bound on the exponential-backoff poll interval. A waiter starts at
// pollMs and doubles up to this cap. Was 200ms, which is genuinely coarse
// for hot in-process contention (e.g. parallel trackGateFailure callers):
// under heavy contention a backed-off waiter could idle ~200ms after a
// holder released, throttling real throughput. 50ms keeps the wakeup
// granularity tight while still bounding busy-poll cost for the
// low-frequency cross-process case this lock is designed for.
const BACKOFF_CAP_MS = 50;

function lockFilePath(target: string): string {
  return `${target}.lock`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // ESRCH = no such process. EPERM = exists but we can't signal it
    // (still alive, treat as held).
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

// v7.5.6 (council R1 #1): if writeSync throws (ENOSPC, EIO, EBADF), the fd
// would leak AND the sentinel would persist on disk, blocking every future
// acquirer until staleMs elapses. Wrap in try/catch and clean both up
// before propagating.
function tryAcquire(lockFile: string): number | null {
  let fd: number | null = null;
  try {
    mkdirSync(dirname(lockFile), { recursive: true });
    fd = openSync(lockFile, "wx");
    writeSync(fd, `${process.pid}\n`);
    return fd;
  } catch (err: unknown) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return null;
    throw err;
  }
}

// v7.5.6 (council R1 #2 + R4 #1): close the TOCTOU window between mtime
// check and pid read by opening the file once and using fstat on the open
// fd, so a same-inode swap by another process cannot fool us. Use lstat
// first to refuse a symlinked sentinel -- a malicious local user with
// write access to .loki/quality/ could otherwise plant a symlink to make
// the lock look stale and steal it.
function reapStaleLock(lockFile: string, staleMs: number): boolean {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(lockFile);
  } catch {
    // gone -> caller will retry tryAcquire and either succeed or race
    return true;
  }
  if (lst.isSymbolicLink()) {
    // Refuse to interpret a symlinked sentinel. Remove the symlink
    // (rmSync of a symlink removes the link, not the target) so the next
    // tryAcquire has a chance to create a real sentinel; if removal
    // fails (read-only parent), report not-stale so we keep waiting.
    try {
      unlinkSync(lockFile);
      return true;
    } catch {
      return false;
    }
  }
  let fd: number;
  try {
    fd = openSync(lockFile, "r");
  } catch {
    // raced with the holder releasing the file; treat as gone
    return true;
  }
  try {
    const fst = fstatSync(fd);
    const age = Date.now() - fst.mtimeMs;
    if (age < staleMs) return false;
    let pid = NaN;
    try {
      const buf = Buffer.alloc(64);
      const bytes = readSync(fd, buf, 0, 64, 0);
      pid = Number.parseInt(buf.subarray(0, bytes).toString("utf-8").trim(), 10);
    } catch {
      // unreadable -> stale
    }
    if (Number.isFinite(pid) && isProcessAlive(pid)) return false;
    // Holder is dead or pid was garbage. Re-stat by path; if mtime is
    // newer than what we read via fstat, a fresh holder took over
    // between our open and our stat -- back off without removing.
    try {
      const pathStat = statSync(lockFile);
      if (pathStat.mtimeMs > fst.mtimeMs) return false;
    } catch {
      return true;
    }
    try {
      rmSync(lockFile, { force: true });
    } catch {
      // another process may have just reaped it
    }
    return true;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

// Synchronous variant -- needed for code paths that cannot easily be made
// async (e.g. trackGateFailure is called from a sync gate-runner stack).
// Same semantics, busy-wait with setTimeout-equivalent pause via Atomics.
export function withFileLockSync<T>(
  target: string,
  fn: () => T,
  opts: FileLockOptions = {},
): T {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const pollMs = opts.pollMs ?? 25;
  const staleMs = opts.staleMs ?? 30_000;
  const lockFile = lockFilePath(target);
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  let attempt = 0;
  // Sync busy-wait via Atomics.wait on a throwaway SharedArrayBuffer.
  const sab = new Int32Array(new SharedArrayBuffer(4));
  while (fd === null) {
    fd = tryAcquire(lockFile);
    if (fd !== null) break;
    if (Date.now() > deadline) {
      throw new Error(
        `withFileLockSync: timed out after ${timeoutMs}ms acquiring ${lockFile}`,
      );
    }
    if (reapStaleLock(lockFile, staleMs)) continue;
    const wait = Math.min(pollMs * 2 ** Math.min(attempt, 4), BACKOFF_CAP_MS);
    attempt += 1;
    Atomics.wait(sab, 0, 0, wait);
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      rmSync(lockFile, { force: true });
    } catch {
      // ignore
    }
  }
}

// ---- The one tolerant reader of state files (the read side of the writes above) ----
// It never throws. It answers the value, or why there is none, so a caller can tell "not there" from "there and cannot be read". A reader that feeds a label,
// a count or a pass must not turn the second into "empty".
export type ReadWhy = "missing" | "unreadable" | "wrong shape";
export type ReadState<T> = { value: T; why: null } | { value: null; why: ReadWhy };
export const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const readText = (path: string): ReadState<string> => {
  try { return { value: readFileSync(path, "utf8"), why: null }; } catch (e) { return { value: null, why: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" }; }
};
export function readState<T>(path: string, isValid: (v: unknown) => v is T = (_v): _v is T => true): ReadState<T> {
  const text = readText(path);
  if (text.why !== null) return { value: null, why: text.why };
  let v: unknown;
  try { v = JSON.parse(text.value); } catch { return { value: null, why: "unreadable" }; }
  return isValid(v) ? { value: v, why: null } : { value: null, why: "wrong shape" };
}
/** The value, or null for any reason: for a cache or an optional file, where every reason means the same. */
export const readJson = <T>(path: string, isValid?: (v: unknown) => v is T): T | null => readState<T>(path, isValid).value;
export const readRecord = (path: string): Record<string, unknown> | null => readJson(path, isRecord);
/** A .jsonl file: the rows that parse, and how many lines did not (a torn or edited line is counted, never dropped in silence). */
export function readLines(path: string): { rows: unknown[]; dropped: number; why: "missing" | "unreadable" | null } {
  const text = readText(path);
  if (text.why !== null) return { rows: [], dropped: 0, why: text.why === "missing" ? "missing" : "unreadable" };
  const rows: unknown[] = [];
  let dropped = 0;
  for (const line of text.value.split("\n")) {
    if (line.trim() === "") continue;
    try { rows.push(JSON.parse(line)); } catch { dropped++; }
  }
  return { rows, dropped, why: null };
}
