// Starts a child and settles when it has exited and what it wrote was read, without the runtime's stream events. bun 1.3.13 on macOS was seen to never
// deliver the end of a child's pipe, so "close" never fired and the caller waited for ever. Here the child writes into a FIFO that this process reads
// itself (non-blocking reads, nothing registered with the event loop), and only the child's "exit" is waited for. No time limit, and nothing is kept on disk.
// New file: no file owns reading a child's output; ship/secrets.ts, ship/deploy.ts, ship/adapters/hosted_preview.ts and features/app_proof.ts all use it.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** After the exit, at most this much more is read from each stream: all a pipe can still hold of the child's own output. A process the child left behind
 *  that goes on writing cannot keep the caller here. */
const AFTER_EXIT_MAX = 4 * 1024 * 1024;
const IDLE_MS = 20;

export interface Ended { code: number | null; signal: NodeJS.Signals | null; error?: Error }
export interface ReadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: "ignore" | "inherit";
  /** each piece as it is read; `stream` is 1 for standard output and 2 for standard error */
  onData: (chunk: Buffer, stream: 1 | 2) => void;
}

function fifos(): { read: number[]; write: number[] } {
  const dir = mkdtempSync(join(tmpdir(), "loki-out-")), paths = [join(dir, "out"), join(dir, "err")], read: number[] = [], write: number[] = [];
  try {
    const mkfifo = existsSync("/usr/bin/mkfifo") ? "/usr/bin/mkfifo" : "mkfifo"; // a caller's PATH may hold only its own tools
    const made = spawnSync(mkfifo, ["-m", "600", ...paths], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`could not make a pipe for the output: ${made.error?.message ?? (made.stderr || "no answer").trim()}`);
    for (const p of paths) {
      read.push(openSync(p, constants.O_RDONLY | constants.O_NONBLOCK)); // first, so that opening the writing end does not wait
      write.push(openSync(p, constants.O_WRONLY));
    }
    return { read, write };
  } catch (e) {
    for (const fd of [...read, ...write]) closeSync(fd);
    throw e;
  } finally {
    rmSync(dir, { recursive: true, force: true }); // the open ends stay; no name is left
  }
}

/** Never rejects: a child that could not be started ends with `error`. */
export function spawnRead(argv: readonly string[], o: ReadOptions): { child: ChildProcess | null; done: Promise<Ended> } {
  let read: number[] = [], write: number[] = [], child: ChildProcess;
  try {
    ({ read, write } = fifos());
    child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env, stdio: [o.stdin ?? "ignore", write[0]!, write[1]!] });
  } catch (e) {
    for (const fd of [...read, ...write]) closeSync(fd);
    return { child: null, done: Promise.resolve({ code: null, signal: null, error: e as Error }) };
  }
  for (const fd of write) closeSync(fd); // the child holds its own copies
  const buf = Buffer.allocUnsafe(65_536);
  /** Reads what is there now, up to `max` bytes; returns how much that was. */
  const drain = (i: number, max: number): number => {
    let got = 0;
    while (got < max) {
      let n = 0;
      try { n = readSync(read[i]!, buf, 0, buf.length, null); } catch { break; } // EAGAIN: nothing more just now
      if (n === 0) break;
      got += n;
      o.onData(Buffer.from(buf.subarray(0, n)), i === 0 ? 1 : 2);
    }
    return got;
  };
  const done = new Promise<Ended>((resolve) => {
    let over = false, wait = 1, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ended: Ended): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      drain(0, AFTER_EXIT_MAX);
      drain(1, AFTER_EXIT_MAX);
      for (const fd of read) closeSync(fd);
      resolve(ended);
    };
    // read while the child runs, so that it is never held by a full pipe
    const poll = (): void => {
      const got = drain(0, buf.length * 4) + drain(1, buf.length * 4);
      wait = got > 0 ? 1 : Math.min(wait * 2, IDLE_MS);
      timer = setTimeout(poll, wait);
    };
    child.on("error", (error) => finish({ code: null, signal: null, error }));
    child.on("exit", (code, signal) => finish({ code, signal }));
    poll();
  });
  return { child, done };
}
