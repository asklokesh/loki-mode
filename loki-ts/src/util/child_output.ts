// Starts a child and settles when it has exited and what it wrote was read, without the runtime's stream events. bun 1.3.13 on macOS was seen to never
// deliver the end of a child's pipe, so "close" never fired and the caller waited for ever. Here the child writes into a FIFO that this process reads
// itself (non-blocking reads, nothing registered with the event loop), and only the child's "exit" is waited for. No time limit, and nothing is kept on disk.
// The child opens the FIFOs itself, by name: a descriptor number handed to spawn() was later closed a second time, which can take a newer child's.
// New file: no file owns reading a child's output; ship/secrets.ts, ship/deploy.ts, ship/adapters/hosted_preview.ts and features/app_proof.ts all use it.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** After the exit, at most this much more is read from each stream: all a pipe can still hold of the child's own output. A process the child left behind
 *  that goes on writing cannot keep the caller here. */
const AFTER_EXIT_MAX = 4 * 1024 * 1024;
const IDLE_MS = 20;
const LEFT_MS = 200;

export interface Ended {
  code: number | null; signal: NodeJS.Signals | null;
  /** the child could not be started, or what it wrote could not be read */
  error?: Error;
  /** something the child left running still has one of its outputs open; this is known by reading, so a lost event does not make it true */
  held?: true;
}
export interface ReadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: "ignore" | "inherit";
  /** each piece as it is read; `stream` is 1 for standard output and 2 for standard error */
  onData: (chunk: Buffer, stream: 1 | 2) => void;
}

/** Two FIFOs with their reading ends open. `drop` takes their names away; the open ends stay. */
function fifos(): { paths: string[]; read: number[]; drop: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "loki-out-")), paths = [join(dir, "out"), join(dir, "err")], read: number[] = [];
  const drop = (): void => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ } };
  try {
    const mkfifo = existsSync("/usr/bin/mkfifo") ? "/usr/bin/mkfifo" : "mkfifo"; // a caller's PATH may hold only its own tools
    // no pipe of its own: this must not depend on the event it is here to do without
    const made = spawnSync(mkfifo, ["-m", "600", ...paths], { stdio: "ignore" });
    if (made.status !== 0) throw new Error(`could not make a pipe for the output: ${made.error?.message ?? `${mkfifo} ended with ${made.status}`}`);
    for (const p of paths) read.push(openSync(p, constants.O_RDONLY | constants.O_NONBLOCK)); // first, so that the child's opening does not wait
    return { paths, read, drop };
  } catch (e) {
    for (const fd of read) closeSync(fd);
    drop();
    throw e;
  }
}
/** Opens the two FIFOs as the child's outputs and becomes the program, so its process id, exit and signals are the program's own. */
const REDIRECT = 'o=$1 e=$2; shift 2; exec "$@" >"$o" 2>"$e"';

/** Never rejects: a child that could not be started ends with `error`. */
export function spawnRead(argv: readonly string[], o: ReadOptions): { child: ChildProcess | null; done: Promise<Ended> } {
  let pipes: ReturnType<typeof fifos> | null = null, child: ChildProcess;
  try {
    // the shell would report a missing program in its own words and exit: it is said here as spawn() says it
    const program = argv[0]!;
    if (!program.includes("/") && !Bun.which(program, { PATH: (o.env ?? process.env)["PATH"] ?? "" })) throw new Error(`spawn ${program} ENOENT`);
    if (program.includes("/") && !existsSync(resolve(o.cwd ?? ".", program))) throw new Error(`spawn ${program} ENOENT`);
    pipes = fifos();
    child = spawn("/bin/sh", ["-c", REDIRECT, "sh", ...pipes.paths, ...argv], { cwd: o.cwd, env: o.env, stdio: [o.stdin ?? "ignore", "ignore", "ignore"] });
  } catch (e) {
    for (const fd of pipes?.read ?? []) closeSync(fd);
    pipes?.drop();
    return { child: null, done: Promise.resolve({ code: null, signal: null, error: e as Error }) };
  }
  const { read, drop } = pipes;
  let exited = false;
  const buf = Buffer.allocUnsafe(65_536);
  const ended = [false, false];
  let broken: Error | undefined;
  /** Reads what is there now, up to `max` bytes, handing it to `take`; returns how much that was. */
  const drain = (i: number, max: number, take: ReadOptions["onData"] | null): number => {
    let got = 0;
    while (!ended[i] && got < max) {
      let n = 0;
      try { n = readSync(read[i]!, buf, 0, buf.length, null); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EINTR") continue;
        if (code !== "EAGAIN") { broken = e as Error; ended[i] = true; }
        break; // nothing more just now
      }
      if (n === 0) { if (exited) ended[i] = true; break; } // no writer: before the exit the child may not have opened it yet
      got += n;
      take?.(Buffer.from(buf.subarray(0, n)), i === 0 ? 1 : 2);
    }
    return got;
  };
  const shut = (): void => { for (const fd of read) closeSync(fd); };
  /** What the child left running may go on writing: it is read and dropped, so that it is neither stopped by a closed pipe nor held by a full one. This
   *  never keeps this process alive. */
  const dropRest = (): void => {
    drain(0, buf.length * 4, null);
    drain(1, buf.length * 4, null);
    if (ended[0] && ended[1]) return shut();
    setTimeout(dropRest, LEFT_MS).unref();
  };
  const done = new Promise<Ended>((resolve) => {
    let over = false, wait = 1, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (how: Ended): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      exited = true;
      try {
        drain(0, AFTER_EXIT_MAX, o.onData);
        drain(1, AFTER_EXIT_MAX, o.onData);
      } catch (e) { broken = e as Error; }
      const held = !how.error && !(ended[0] && ended[1]);
      drop();
      if (held) dropRest(); else shut();
      resolve({ ...how, ...(broken && !how.error ? { error: broken } : {}), ...(held ? { held: true as const } : {}) });
    };
    // read while the child runs, so that it is never held by a full pipe
    const poll = (): void => {
      const got = drain(0, buf.length * 4, o.onData) + drain(1, buf.length * 4, o.onData);
      wait = got > 0 ? 1 : Math.min(wait * 2, IDLE_MS);
      timer = setTimeout(poll, wait);
    };
    child.on("error", (error) => finish({ code: null, signal: null, error }));
    child.on("exit", (code, signal) => finish({ code, signal }));
    poll();
  });
  return { child, done };
}
