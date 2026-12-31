// Starts a child and settles when it has exited and what it wrote was read, without a stream of the runtime. bun on macOS was seen never to deliver the
// end of a child's pipe, and descriptors closed a second time were seen to take a newer child's pipe, so "close" never fired and the caller waited for
// ever. Here the child opens two private files itself and writes into them, only its "exit" is waited for, and no descriptor is held between two turns
// of the event loop. No time limit.
// New file: no file owns reading a child's output; ship/secrets.ts, ship/deploy.ts and ship/adapters/hosted_preview.ts use it.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const LIVE_MS = 100;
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

/** Never rejects: a child that could not be started ends with `error`. What a process the child left behind writes after the exit is not read. */
export function spawnRead(argv: readonly string[], o: ReadOptions): { child: ChildProcess | null; done: Promise<Ended> } {
  let dir = "", paths: string[] = [], child: ChildProcess;
  const drop = (): void => { if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ } };
  try {
    // the shell would report a missing program in its own words and exit: it is said here as spawn() says it
    const program = argv[0]!;
    const found = program.includes("/") ? existsSync(resolve(o.cwd ?? ".", program)) : Bun.which(program, { PATH: (o.env ?? process.env)["PATH"] ?? "" }) !== null;
    if (!found) throw new Error(`spawn ${program} ENOENT`);
    dir = mkdtempSync(join(tmpdir(), "loki-out-")); // only this user reads it, and it is removed with the exit
    paths = [join(dir, "out"), join(dir, "err")];
    for (const p of paths) writeFileSync(p, "", { mode: 0o600 });
    child = spawn("/bin/sh", ["-c", REDIRECT, "sh", ...paths, ...argv], { cwd: o.cwd, env: o.env, stdio: [o.stdin ?? "ignore", "ignore", "ignore"] });
  } catch (e) {
    drop();
    return { child: null, done: Promise.resolve({ code: null, signal: null, error: e as Error }) };
  }
  const buf = Buffer.allocUnsafe(65_536), at = [0, 0];
  /** Everything written since the last call. */
  const drain = (i: 0 | 1): void => {
    for (;;) {
      // opened, read and closed with nothing in between: no other close can take this descriptor
      const fd = openSync(paths[i]!, "r");
      let n = 0;
      try { n = readSync(fd, buf, 0, buf.length, at[i]!); } finally { closeSync(fd); }
      if (n <= 0) return;
      at[i]! += n;
      o.onData(Buffer.from(buf.subarray(0, n)), i === 0 ? 1 : 2);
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
