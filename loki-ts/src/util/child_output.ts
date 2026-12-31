// Starts a child and settles when it has exited and what it wrote was read, without a stream of the runtime. bun on macOS was seen never to deliver the
// end of a child's pipe, and descriptors closed a second time were seen to take a newer child's pipe, so "close" never fired and the caller waited for
// ever. Here the child opens two private files itself and writes into them, only its "exit" is waited for, and no descriptor is held between two turns
// of the event loop. No time limit.
// New file: no file owns reading a child's output; ship/secrets.ts, ship/deploy.ts and ship/adapters/hosted_preview.ts use it.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const LIVE_MS = 100, TAIL = 4096;
/** Opens the two files as the child's outputs and becomes the program, so its process id, exit and signals are the program's own. */
const REDIRECT = 'o=$1 e=$2; shift 2; exec "$@" >>"$o" 2>>"$e"';

export interface Ended {
  code: number | null; signal: NodeJS.Signals | null;
  /** the child could not be started, or what it wrote could not be read */
  error?: Error;
}
export interface ReadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: "ignore" | "inherit";
  /** hand the output on while the child runs, not only when it has exited */
  live?: boolean;
  /** each piece as it is read; `stream` is 1 for standard output and 2 for standard error */
  onData: (chunk: Buffer, stream: 1 | 2) => void;
}

/** The system refuses an executable file with no "#!" line and no program header; a shell would run it as a script, so it is refused here too. */
function scriptWithoutHeader(path: string): boolean {
  const head = Buffer.alloc(4);
  let n = 0;
  try {
    const fd = openSync(path, "r");
    try { n = readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
    accessSync(path, constants.X_OK);
  } catch { return false; } // unreadable, a folder or not executable: starting it says so
  return !(head.toString("latin1", 0, Math.min(n, 2)) === "#!" || ["7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"].includes(head.toString("hex")));
}

// The folders of the steps still running hold output not yet masked. They are removed when Loki exits, and when SIGINT, SIGTERM or SIGHUP that nothing else handles ends it.
const open = new Set<string>(), SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const remove = (dir: string): void => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ } };
const sweep = (): void => { for (const dir of open) remove(dir); };
const onSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) > 1) return; // another handler decides whether Loki goes on
  sweep();
  unwatch();
  process.kill(process.pid, signal);
};
const unwatch = (): void => { process.off("exit", sweep); for (const s of SIGNALS) process.off(s, onSignal); };
function hold(dir: string): void {
  if (open.size === 0) { process.on("exit", sweep); for (const s of SIGNALS) process.on(s, onSignal); }
  open.add(dir);
}
function release(dir: string): void {
  remove(dir);
  if (open.delete(dir) && open.size === 0) unwatch();
}

/** Never rejects: a child that could not be started ends with `error`. What a process the child left behind writes after the exit is not read. */
export function spawnRead(argv: readonly string[], o: ReadOptions): { child: ChildProcess | null; done: Promise<Ended> } {
  let dir = "", paths: string[] = [], child: ChildProcess;
  const drop = (): void => { if (dir) release(dir); };
  try {
    // the shell would report a missing program in its own words and exit: it is said here as spawn() says it
    const program = argv[0]!;
    // a relative PATH entry is looked up from the child's folder, as starting the program does
    const PATH = (o.env ?? process.env)["PATH"] ?? "", from = PATH && PATH.split(delimiter).map((p) => resolve(o.cwd ?? ".", p || ".")).join(delimiter);
    const found = program.includes("/") ? resolve(o.cwd ?? ".", program) : Bun.which(program, { PATH: from });
    if (found === null || !existsSync(found)) throw new Error(`spawn ${program} ENOENT`);
    if (scriptWithoutHeader(found)) throw new Error(`spawn ${program} ENOEXEC`);
    dir = mkdtempSync(join(tmpdir(), "loki-out-")); // only this user reads it, and it is removed with the exit
    hold(dir);
    paths = [join(dir, "out"), join(dir, "err")];
    for (const p of paths) writeFileSync(p, "", { mode: 0o600 });
    child = spawn("/bin/bash", ["-p", "-c", REDIRECT, "bash", ...paths, ...argv], { cwd: o.cwd, env: o.env, stdio: [o.stdin ?? "ignore", "ignore", "ignore"] });
  } catch (e) {
    drop();
    return { child: null, done: Promise.resolve({ code: null, signal: null, error: e as Error }) };
  }
  const buf = Buffer.allocUnsafe(65_536), at = [0, 0], last = [Buffer.alloc(0), Buffer.alloc(0)];
  /** Everything written since the last call. */
  const drain = (i: 0 | 1): void => {
    const end = statSync(paths[i]!).size; // only what is there now: a process left behind that never stops writing cannot hold the reader
    for (;;) {
      // opened, read and closed with nothing in between: no other close can take this descriptor
      const fd = openSync(paths[i]!, "r");
      const k = last[i]!.length;
      let n = 0;
      // one read takes the bytes seen last and what follows them: a child that opens /dev/stdout or /dev/stderr by name empties the file, and it is
      // then read again from its start, never from inside a line
      try { n = readSync(fd, buf, 0, Math.min(buf.length, Math.max(end - at[i]!, 0) + k), at[i]! - k); } finally { closeSync(fd); }
      if (n < k || !buf.subarray(0, k).equals(last[i]!)) { at[i] = 0; last[i] = Buffer.alloc(0); continue; }
      if (n === k) return;
      at[i]! += n - k;
      last[i] = Buffer.from(buf.subarray(Math.max(0, n - TAIL), n));
      o.onData(Buffer.from(buf.subarray(k, n)), i === 0 ? 1 : 2);
    }
  };
  const done = new Promise<Ended>((settle) => {
    let over = false, broken: Error | undefined, timer: ReturnType<typeof setInterval> | undefined;
    const read = (): void => { try { drain(0); drain(1); } catch (e) { broken ??= e as Error; } };
    const finish = (how: Ended): void => {
      if (over) return;
      over = true;
      clearInterval(timer);
      read();
      drop();
      settle({ ...how, ...(broken && !how.error ? { error: broken } : {}) });
    };
    child.on("error", (error) => finish({ code: null, signal: null, error }));
    child.on("exit", (code, signal) => finish({ code, signal }));
    if (o.live) timer = setInterval(read, LIVE_MS);
  });
  return { child, done };
}
