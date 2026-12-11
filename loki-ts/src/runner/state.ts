// State persistence for the autonomous runner.
//
// Ported from the bash autonomy/run.sh (removed in v11.232.0; "bash" below means
// that former code, and this module is now the only implementation):
//   atomic write             (atomic .tmp.$$ + mv, as save_state() did)
//   provider state file      "Save provider for future runs"  (single-line provider name)
//
// This module is library-only. It does NOT mutate process.env, it does NOT
// emit colored output, and it never throws on a missing provider file.

import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { VALID_PROVIDERS, removedSavedProviderHint, unsupportedProviderMessage } from "./types.ts";
import { lokiDir } from "../util/paths.ts";
import { fsyncParentDir, withFileLockSync } from "../util/atomic.ts";

// --- injectable fs primitives (test-only) ----------------------------------
//
// atomicWriteFileSync historically used the destructured renameSync/copyFileSync
// imports directly, which meant tests could not simulate cross-device EXDEV
// failures without process-wide module mocking. We capture the imports in
// module-local mutable bindings so a test helper can swap them in to drive
// the EXDEV branch deterministically. Production code paths are unchanged.
let _renameSync: typeof renameSync = renameSync;
let _copyFileSync: typeof copyFileSync = copyFileSync;
let _writeFileSync: typeof writeFileSync = writeFileSync;
let _unlinkSync: typeof unlinkSync = unlinkSync;

/**
 * @internal Test-only helper. Swap the rename/copy/write/unlink syscalls used
 * by atomicWriteFileSync. Pass an empty object or omit fields to restore the
 * defaults selectively. Not part of the public API; the `__` prefix and this
 * tag exist to keep API surface scanners from picking it up.
 */
export function __setFsForTesting(overrides: {
  renameSync?: typeof renameSync;
  copyFileSync?: typeof copyFileSync;
  writeFileSync?: typeof writeFileSync;
  unlinkSync?: typeof unlinkSync;
}): void {
  _renameSync = overrides.renameSync ?? renameSync;
  _copyFileSync = overrides.copyFileSync ?? copyFileSync;
  _writeFileSync = overrides.writeFileSync ?? writeFileSync;
  _unlinkSync = overrides.unlinkSync ?? unlinkSync;
}

// --- path helpers ----------------------------------------------------------

function resolveLokiDir(override?: string): string {
  return override ?? lokiDir();
}

function providerStatePath(dir: string): string {
  return join(dir, "state", "provider");
}

// --- atomic write primitive ------------------------------------------------

// Mirror of bash idiom: write to "<path>.tmp.$$" then `mv -f`. Node's
// renameSync is atomic on POSIX when both paths live on the same filesystem,
// matching `mv -f` behavior. We swallow ENOENT on cleanup so a kill -9 mid-
// write leaves only the tmp file, which load_state's orphan sweep collects.
//
// Ported from the former run.sh save_state() ("$$" -> process.pid here).
//
// Cross-device fallback (EXDEV): renameSync fails when tmpPath and targetPath
// span different filesystems (bind mounts, tmpfs overlays in containers,
// docker volume on a different device). We mirror coreutils `mv` and fall
// back to copy + unlink. The copy is no longer atomic at the filesystem
// level but the visibility window is small and the orphan tmp sweep on next
// load_state cleans up partial writes.
//
// Multi-process safety (advisory lock): if two loki processes write the same
// target concurrently, one writer's `${path}.tmp.${pid}` could race with the
// other's rename. We acquire a per-target lockfile via O_EXCL|O_CREAT before
// the write and release it after the rename, mirroring the flock pattern in
// the former run.sh "Portable lock helper (v7.5.12)".
//
// v7.5.10 (L5 BUG-3): the prior in-line lock used a 120s mtime threshold and
// did `statSync(lockPath)` followed by `unlinkSync(lockPath)`, which gave a
// TOCTOU window in which a slow-but-legitimate writer's lock could be stolen
// between the stat and the unlink. We now delegate to the proven
// withFileLockSync from util/atomic.ts which:
//   1. Opens the sentinel once and uses fstat on the open fd (closes the
//      same-inode-swap window vs stat-by-path).
//   2. Reads the holder's pid from the sentinel and probes liveness via
//      process.kill(pid, 0). A live holder is never reaped regardless of
//      mtime -- this is the actual fix for "slow legitimate writer".
//   3. Refuses symlinked sentinels (defends against a local user planting a
//      symlink to fake staleness).
//   4. Re-stats by path after the fstat to catch a fresh holder that took
//      over between our open and our stat; backs off without removing.
// staleMs stays at 120s for back-compat with state_concurrency.test.ts which
// pre-creates an empty (no-pid) sentinel and expects it to be reaped.
const LOCK_TTL_MS = 120_000;         // mtime threshold for declaring a lock stale
const LOCK_MAX_WAIT_MS = 5_000;      // total time we'll wait for a contended lock

// v7.77.0 (W77-D MED): fsync a file by path via a fresh fd. Best-effort -- a
// failure (e.g. the path was already renamed away, or the platform rejects the
// fsync) is swallowed because the rename ordering still holds; this only adds
// durability on top. Deliberately does NOT route through the _writeFileSync
// test seam so EXDEV simulation stays unaffected.
function fsyncFileByPath(path: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    // best-effort -- rename ordering already guarantees correctness
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function atomicWriteFileSync(targetPath: string, contents: string): void {
  // v7.4.7 (W2-R3 LOW): reject targets that end in `.lock` -- they would
  // collide with the lockfile naming convention used by another writer
  // racing on the un-suffixed target. No real callers write `*.lock` today;
  // this is a defensive guard.
  if (targetPath.endsWith(".lock")) {
    throw new Error(
      `atomicWriteFileSync: target path "${targetPath}" ends in .lock which collides with the lockfile naming convention; rename the target`,
    );
  }
  // Per-process tmp suffix prevents a same-process double-write from clobbering
  // its own tmp; per-target lockfile prevents cross-process races.
  const tmpPath = `${targetPath}.tmp.${process.pid}`;

  withFileLockSync(
    targetPath,
    () => {
      // Node's writeFileSync replaces the file atomically *only* via rename; the
      // initial write to tmp may interleave on crash, which is exactly what
      // load_state's orphan sweep is designed to clean up.
      _writeFileSync(tmpPath, contents);
      // v7.77.0 (W77-D MED): fsync the tmp file before the rename so the state
      // bytes are on stable storage before the name points at them, and fsync
      // the parent dir after the rename so the rename entry itself is durable.
      // Without this, a crash in the post-rename window can surface a
      // zero-length state.json -- load_state degrades SAFE (reset-to-fresh) but
      // a durable write avoids needless work loss. The tmp fsync goes via a
      // fresh fd open (not the _writeFileSync seam) so the test EXDEV seam is
      // untouched; a failure to fsync is swallowed -- the rename still proceeds.
      fsyncFileByPath(tmpPath);
      try {
        _renameSync(tmpPath, targetPath);
        fsyncParentDir(targetPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EXDEV") {
          // Cross-device fallback: copy + unlink. Not atomic at the FS level,
          // but the orphan sweep handles a kill -9 between copy and unlink by
          // collecting the leftover tmp file.
          try {
            _copyFileSync(tmpPath, targetPath);
            fsyncFileByPath(targetPath);
            fsyncParentDir(targetPath);
            try { _unlinkSync(tmpPath); } catch { /* orphan sweep handles it */ }
            return;
          } catch (copyErr) {
            // Copy failed -- best-effort cleanup of tmp and re-throw the copy
            // error (more informative than the original EXDEV).
            try { _unlinkSync(tmpPath); } catch { /* ignore */ }
            throw copyErr;
          }
        }
        // Best-effort cleanup of the tmp file if rename fails for any other
        // reason (EACCES, ENOSPC, etc.).
        try { _unlinkSync(tmpPath); } catch { /* orphan sweep handles it */ }
        throw err;
      }
    },
    { timeoutMs: LOCK_MAX_WAIT_MS, staleMs: LOCK_TTL_MS },
  );
}

// --- provider --------------------------------------------------------------

// Read the saved provider name (single line, trailing newline trimmed).
// Ported from the former run.sh "Save provider for future runs", mirrored by status.ts:96-101.
export function readProviderName(opts: { lokiDirOverride?: string } = {}): string | null {
  const dir = resolveLokiDir(opts.lokiDirOverride);
  const target = providerStatePath(dir);
  if (!existsSync(target)) return null;
  try {
    const v = readFileSync(target, "utf8").trim();
    return v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

/** The provider a run uses: --provider, then LOKI_PROVIDER, then the project's saved choice (.loki/state/provider), else
 *  claude. A saved name Loki cannot run returns `refusal`: the migration line (or the supported list) plus how to clear it. */
export function resolveRunProvider(flag: string | undefined, env: Record<string, string | undefined>, repoDir: string): { provider: string; source: "flag" | "env" | "saved" | "default"; refusal?: string } {
  if (flag) return { provider: flag, source: "flag" };
  if (env["LOKI_PROVIDER"]) return { provider: env["LOKI_PROVIDER"], source: "env" };
  const saved = readProviderName({ lokiDirOverride: join(repoDir, ".loki") });
  if (saved === null) return { provider: "claude", source: "default" };
  return VALID_PROVIDERS.has(saved) ? { provider: saved, source: "saved" }
    : { provider: saved, source: "saved", refusal: unsupportedProviderMessage("loki", "saved provider", saved) + removedSavedProviderHint(saved) };
}
