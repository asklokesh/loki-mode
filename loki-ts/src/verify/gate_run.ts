// How a gate of `loki verify` runs a program of the project: both outputs in one text in the order they came, a time limit that ends the whole
// process group, and nothing left running when Loki is stopped. New file: util/shell.ts run keeps the outputs apart and cuts them at 16 MB,
// which would end a long test suite.
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { envWithPwd, killGroup } from "../runner/worker_proc.ts";

/** Where a program is on PATH, or null. */
export function onPath(name: string): string | null {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const at = join(dir, name);
    try {
      if (!statSync(at).isFile()) continue;
      accessSync(at, constants.X_OK);
      return at;
    }
    catch {
      // not here
    }
  }
  return null;
}

/** Seconds a build or a test suite may take. */
export const gateTimeoutS = (): number => Number(process.env["LOKI_GATE_TIMEOUT"] || 300) || 300;

export interface GateRun {
  /** 124 when the time was up, 127 when the program could not be started. */
  code: number;
  out: string;
  timedOut: boolean;
}

export async function runGate(argv: readonly string[], cwd: string, timeoutS: number): Promise<GateRun> {
  const dir = mkdtempSync(join(tmpdir(), "loki-verify-"));
  const log = join(dir, "out");
  const fd = openSync(log, "w", 0o600);
  let timedOut = false;
  try {
    const code = await new Promise<number>((done) => {
      const child = spawn(argv[0]!, argv.slice(1), { cwd, env: envWithPwd(process.env, cwd), stdio: ["ignore", fd, fd], detached: true });
      const stopWithLoki = (): void => killGroup(child.pid, "SIGKILL");
      process.once("exit", stopWithLoki);
      let force: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, "SIGTERM");
        force = setTimeout(stopWithLoki, 2_000);
        force.unref();
      }, timeoutS * 1000);
      const end = (n: number): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(force);
        process.removeListener("exit", stopWithLoki);
        stopWithLoki(); // what the program left behind in its own group
        done(n);
      };
      child.once("error", () => end(127));
      child.once("exit", (n, signal) => end(timedOut ? 124 : n ?? (signal ? 137 : 1)));
    });
    return { code, out: readFileSync(log, "utf8"), timedOut };
  }
  finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The last two lines of an output, on one line. */
export const lastLines = (out: string): string => out.trimEnd().split("\n").slice(-2).join(" ");
