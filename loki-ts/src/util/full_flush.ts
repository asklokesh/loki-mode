// Flushes a file to the disk itself: fsync always; on macOS also F_FULLFSYNC (fcntl 51), which asks the drive to empty its own cache.
import { fsyncSync } from "node:fs";

type Fcntl = (fd: number, cmd: number, arg: number) => number;
let fcntl: Fcntl | null | undefined; // undefined: not loaded yet; null: not available

function loadFcntl(): Fcntl | null {
  if (fcntl !== undefined) return fcntl;
  fcntl = null;
  if (process.platform !== "darwin") return fcntl;
  try {
    // bun:ffi is loaded only here, so a runtime without it never fails at import. The third argument is unused by F_FULLFSYNC, so three ints are safe.
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const lib = ffi.dlopen("libSystem.B.dylib", { fcntl: { args: ["i32", "i32", "i32"], returns: "i32" } });
    fcntl = (fd, cmd, arg) => lib.symbols.fcntl(fd, cmd, arg) as number;
  } catch { fcntl = null; }
  return fcntl;
}

/** fsync always; "full" when the macOS full flush worked too, "fsync" when only fsync did, "none" when even that failed. Never throws. */
export function fullFlush(fd: number): "full" | "fsync" | "none" {
  let ok = false;
  try { fsyncSync(fd); ok = true; } catch { /* the full flush below may still work */ }
  try {
    const f = loadFcntl();
    if (f && f(fd, 51, 0) !== -1) return "full";
  } catch { /* fsync is what there is */ }
  return ok ? "fsync" : "none";
}
