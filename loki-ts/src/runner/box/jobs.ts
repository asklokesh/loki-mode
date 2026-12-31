// What runs inside a box, the same on both drivers and in any image: plain sh, no bash. A job is a folder <dir>/<id> with its output in out and its exit
// code in code, so the client may leave and come back, and the log is read from a byte offset.
import { randomBytes } from "node:crypto";
import { BoxError, type JobStatus } from "./types.ts";

export const JOB_DIR = "/tmp/.loki-jobs";
export const newJobId = (): string => randomBytes(8).toString("hex");
const okId = (id: string): string => {
  if (!/^[0-9a-f]{16}$/.test(id)) throw new BoxError("invalid", `not a job id: ${id.slice(0, 40)}`);
  return id;
};
const okDir = (dir: string): string => {
  if (!dir.startsWith("/") || /[\n\0]/.test(dir)) throw new BoxError("invalid", `not an absolute folder: ${dir.slice(0, 80)}`);
  return dir;
};
// $0 is the job's folder inside the inner shell; the pid is written by the outer one so the status never sees a started job without it.
const START = 'd="$2/$1"; mkdir -p "$d" && : > "$d/out" || exit 1; shift 2; sh -c \'echo $$ > "$0/pid.tmp" && mv "$0/pid.tmp" "$0/pid"; "$@"; echo $? > "$0/code.tmp"; mv "$0/code.tmp" "$0/code"\' "$d" "$@" >"$d/out" 2>&1 </dev/null & while [ ! -f "$d/pid" ] && [ ! -f "$d/code" ]; do sleep 0.05 2>/dev/null || sleep 1; done; exit 0';
/** Returns at once; the command's output goes to <dir>/<id>/out and its exit code to <dir>/<id>/code. */
export function jobStart(id: string, command: string[], dir: string = JOB_DIR): string[] {
  if (command.length === 0) throw new BoxError("invalid", "a job needs a command");
  return ["sh", "-c", START, "loki-job", okId(id), okDir(dir), ...command];
}
// The exit code is looked for again once the process is gone: it is written before the process ends, so a job that ends between the two looks is not lost.
const STATUS = 'd="$2/$1"; if [ ! -f "$d/code" ] && [ -f "$d/pid" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then echo running; elif [ -f "$d/code" ]; then echo "exited $(cat "$d/code")"; else echo lost; fi';
/** Prints "running" or "exited <code>". */
export const jobStatus = (id: string, dir: string = JOB_DIR): string[] => ["sh", "-c", STATUS, "loki-job", okId(id), okDir(dir)];
/** Anything but those two lines is lost. */
export function parseJobStatus(stdout: string): JobStatus {
  const line = stdout.trim();
  if (line === "running") return { state: "running", exit_code: null };
  const m = /^exited (\d{1,3})$/.exec(line);
  return m ? { state: "exited", exit_code: Number(m[1]) } : { state: "lost", exit_code: null };
}
/** Bytes from offset. */
export function jobLogs(id: string, offset: number, dir: string = JOB_DIR): string[] {
  if (!Number.isInteger(offset) || offset < 0) throw new BoxError("invalid", `not an offset: ${offset}`);
  return ["sh", "-c", 'tail -c +"$(($3 + 1))" "$2/$1/out" 2>/dev/null; exit 0', "loki-job", okId(id), okDir(dir), String(offset)];
}
/** Text of the log bytes read at offset. A character the read cut in two is left for the next read; a `last` read takes the bytes as they are. */
export function logSlice(bytes: Uint8Array, offset: number, last = false): { text: string; next: number } {
  let n = bytes.length;
  for (let i = n - 1; !last && i >= 0 && i >= bytes.length - 3; i--) {
    const b = bytes[i]!;
    if ((b & 0xc0) === 0x80) continue;
    if (b >= 0xc2 && b <= 0xf4 && bytes.length - i < (b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2)) n = i;
    break;
  }
  return { text: new TextDecoder().decode(bytes.subarray(0, n)), next: offset + n };
}
/** tar -x from stdin into dir. */
export const putArgv = (dir: string): string[] => ["sh", "-c", 'mkdir -p "$1" && tar -x -C "$1"', "loki-put", okDir(dir)];
/** tar -c of a path to stdout. */
export const fetchArgv = (path: string): string[] => ["sh", "-c", 'tar -c -C "$(dirname "$1")" "$(basename "$1")"', "loki-fetch", okDir(path)];
