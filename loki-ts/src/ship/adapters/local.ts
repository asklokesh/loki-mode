// A deploy target that is this machine (no file owned this target): deploy unpacks the commit with git archive into <recordDir>/local/<target>.<environment>/<commit12>,
// stops the process it recorded before (only that PID, and only while it is still the process it started), starts the target's start command detached with PORT
// set and the deploy step's values, and records pid, commit, port and start time. Nothing here leaves the machine.
import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureSub, writeAtomic } from "../../util/repo_record.ts";
import { type DeployRequest, type Served } from "../providers.ts";
import type { OpenPlan, Said } from "./command.ts";

export interface LocalSpec { start: string[]; port: number }
interface Kept { pid: number; commit: string; port: number; started_at: string; proc_start: string; id?: string }

const specOf = (r: DeployRequest): LocalSpec | undefined => (r.target as { local?: LocalSpec }).local;
const base = (r: DeployRequest): string => ensureSub(r.recordDir, "local");
const dirOf = (r: DeployRequest): string => join(base(r), `${r.target.name}.${r.environment}`);
const recFile = (r: DeployRequest): string => join(base(r), `${r.target.name}.${r.environment}.json`);
const no = (note: string, more: Partial<Said> = {}): Said => ({ ok: false, ref: null, url: null, note, ...more });
const address = (port: number): string => `http://127.0.0.1:${port}`;
const WHERE = "this link works on this machine only";
// This machine can say which process Loki started, and from which commit. Which process holds the port, it cannot.
const UNREAD = "that this process is what answers there is not confirmed";

function kept(r: DeployRequest): Kept | null {
  try {
    const k = JSON.parse(readFileSync(recFile(r), "utf8")) as Kept;
    return Number.isInteger(k.pid) && typeof k.commit === "string" ? k : null;
  } catch {
    return null;
  }
}
/** The start time the system gives a process, or "" when there is no such process. */
function procStart(pid: number): string {
  const p = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return p.status === 0 ? p.stdout.trim() : "";
}
/** True only while the recorded PID is still the process Loki started: same PID and the same start time. */
const stillOurs = (k: Kept): boolean => k.proc_start !== "" && procStart(k.pid) === k.proc_start;
const pause = (ms: number): Promise<void> => new Promise((d) => setTimeout(d, ms));

/** Does something already listen there? Then the address would answer for a build that is not this one. */
const taken = (port: number): Promise<boolean> => new Promise((d) => {
  const s = connect({ host: "127.0.0.1", port });
  s.once("connect", () => { s.destroy(); d(true); });
  s.once("error", () => { s.destroy(); d(false); });
});

async function stop(k: Kept): Promise<boolean> {
  if (!stillOurs(k)) return false;
  const signal = (s: NodeJS.Signals): void => {
    try { process.kill(-k.pid, s); } catch { try { process.kill(k.pid, s); } catch { /* gone */ } }
  };
  signal("SIGTERM");
  for (let i = 0; i < 20 && stillOurs(k); i++) await pause(50);
  if (stillOurs(k)) {
    signal("SIGKILL");
    while (stillOurs(k)) await pause(50);
  }
  return true;
}

function unpack(r: DeployRequest, to: string): string | null {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const tar = join(base(r), `${r.target.name}.${r.environment}.tar`);
  const a = spawnSync("git", ["-C", r.repoDir, "archive", "--format=tar", "-o", tar, r.commit], { encoding: "utf8" });
  if (a.status !== 0) return `git could not unpack ${r.commit.slice(0, 12)}: ${(a.stderr || "no answer").trim().split("\n")[0]!.slice(0, 200)}`;
  const x = spawnSync("tar", ["-xf", tar, "-C", to], { encoding: "utf8" });
  try { unlinkSync(tar); } catch { /* already gone */ }
  return x.status === 0 ? null : `the unpacked files could not be written: ${(x.stderr || "no answer").trim().split("\n")[0]!.slice(0, 200)}`;
}

async function put(r: DeployRequest, going: string): Promise<Said> {
  const spec = specOf(r);
  if (!spec || !Array.isArray(spec.start) || spec.start.length === 0 || !Number.isInteger(spec.port)) return no(`target ${r.target.name} names no local block (start command and port) in .loki/policies.json`);
  const before = kept(r);
  // A take-back replaces only the installation it was decided about.
  if (r.recovery && (!before || before.commit !== r.expectedDeployment?.commit || before.id !== r.expectedDeployment.deploy))
    return no("automatic recovery did not run: what this computer records as installed is not the build it was to replace");
  const was = before ? await stop(before) : false;
  if (await taken(spec.port)) return no(`something else already answers on port ${spec.port} of this machine, so ${r.commit.slice(0, 12)} was not started; stop it, or give this target another port`);
  const to = join(dirOf(r), r.commit.slice(0, 12));
  const bad = unpack(r, to);
  if (bad) return no(bad);
  const plain = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"].flatMap((k) => (r.env[k] ? [[k, r.env[k]!]] : [])));
  const child = spawn(spec.start[0]!, spec.start.slice(1), { cwd: to, env: { ...plain, ...r.secrets, PORT: String(spec.port) }, detached: true, stdio: "ignore" });
  let failed = "";
  child.on("error", (e) => { failed = e.message; });
  await new Promise<void>((d) => setImmediate(d));
  child.unref();
  if (failed || !child.pid) return no(`the start command did not start: ${(failed || "no process was made").slice(0, 200)}`);
  const at = new Date().toISOString();
  writeAtomic(recFile(r), `${JSON.stringify({ pid: child.pid, commit: r.commit, port: spec.port, started_at: at, proc_start: procStart(child.pid), id: r.id } satisfies Kept)}\n`);
  return { ok: true, ref: r.id, url: address(spec.port), note: `${going} ${r.commit.slice(0, 12)} in ${r.environment} on this machine at ${address(spec.port)}${was ? `, after stopping ${before!.commit.slice(0, 12)}` : ""}; ${UNREAD}; ${WHERE}` };
}

async function plan(r: DeployRequest): Promise<OpenPlan> {
  const spec = specOf(r);
  if (!spec) return { ok: false, changes: [], note: `target ${r.target.name} names no local block (start command and port) in .loki/policies.json` };
  const k = kept(r);
  const running = k !== null && stillOurs(k);
  if (running && k.commit === r.commit) return { ok: true, changes: [], note: `${r.commit.slice(0, 12)} is already running here` };
  const changes = [...(running ? [`stop ${k.commit.slice(0, 12)} (process ${k.pid})`] : []), `start ${r.commit.slice(0, 12)} on port ${spec.port} with: ${spec.start.join(" ")}`];
  return { ok: true, changes, note: `a deploy would run ${r.commit.slice(0, 12)} on this machine only; nothing was changed` };
}

/** True when the recorded process is known to be gone: no such PID, or the PID now belongs to a process started at another time. */
function exited(k: Kept): boolean {
  try { process.kill(k.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") return true; }
  const now = procStart(k.pid);
  return k.proc_start !== "" && now !== "" && now !== k.proc_start;
}
/** The PIDs listening on the port, asked of lsof. null when there is no lsof, or it answers with something other than PIDs. */
function listeners(port: number): number[] | null {
  const p = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  if (p.error) return null;
  const lines = p.stdout.split("\n").map((x) => x.trim()).filter(Boolean);
  return lines.every((x) => /^\d+$/.test(x)) ? lines.map(Number) : null;
}
/** The recorded process leads its own group, so what it started is in that group or has it among its parents. */
function startedBy(pid: number, root: number): boolean {
  const seen = new Set<number>();
  for (let at = pid; at > 1 && !seen.has(at);) {
    seen.add(at);
    const [group, parent] = (spawnSync("ps", ["-o", "pgid=", "-o", "ppid=", "-p", String(at)], { encoding: "utf8" }).stdout ?? "").trim().split(/\s+/).map(Number);
    if (at === root || group === root) return true;
    at = parent ?? 0;
  }
  return false;
}

/** `other` is set only for what is known: the started process has exited, or it is another commit's. A listener that cannot be traced to the start (a
 *  container runtime or a service manager holds the port for it) is unconfirmed, and no more than that. */
async function serving(r: DeployRequest): Promise<Served | null> {
  const k = kept(r);
  if (!k) return { confirmed: false, note: "nothing is recorded as started here" };
  const pids = listeners(k.port);
  if (exited(k)) return { confirmed: false, other: true, note: `the process Loki started from ${k.commit.slice(0, 12)} has exited${pids?.length ? `, and something else listens on port ${k.port}` : ""}` };
  if (pids === null || !stillOurs(k)) return null;
  const older = k.commit === r.commit ? {} : { commit: k.commit };
  if (!pids.length) return { ...older, confirmed: false, note: `nothing listens on port ${k.port}` };
  if (!pids.every((pid) => startedBy(pid, k.pid))) return { ...older, confirmed: false, note: `port ${k.port} is held by a process Loki cannot trace to its start, so which build answers is not confirmed` };
  return { commit: k.commit, confirmed: k.commit === r.commit, note: `the process started from ${k.commit.slice(0, 12)} holds port ${k.port}` };
}

async function health(r: DeployRequest): Promise<Said> {
  const k = kept(r);
  if (!k) return no(`nothing is recorded as running for ${r.target.name} in ${r.environment}`);
  const localUrl = address(k.port), url = `${localUrl}${r.target.health_path ?? "/"}`;
  const ended = () => no(`the recorded process for ${r.target.name} in ${r.environment} is no longer running; ${WHERE}`,
    { unhealthy: true, url: localUrl });
  if (k.commit !== r.commit) return no(`what Loki started here is ${k.commit.slice(0, 12)}, not ${r.commit.slice(0, 12)}; ${WHERE}`, { unhealthy: true, url: localUrl });
  if (!stillOurs(k)) return ended();
  try {
    const got = await fetch(url, { redirect: "manual" });
    if (!stillOurs(k)) return ended();
    if (got.status >= 400) return no(`${url} answered ${got.status}; ${WHERE}`, { unhealthy: true, url: localUrl });
    return { ok: true, ref: null, url: localUrl, note: `${url} answered ${got.status} while the process started from ${k.commit.slice(0, 12)} was running; ${UNREAD}; ${WHERE}` };
  } catch {
    return no(`nothing answered at ${url}; ${WHERE}`, { unhealthy: true, url: localUrl });
  }
}

async function remove(r: DeployRequest): Promise<Said> {
  const k = kept(r);
  const stopped = k ? await stop(k) : false;
  rmSync(dirOf(r), { recursive: true, force: true });
  rmSync(recFile(r), { force: true });
  return { ok: true, ref: null, url: null, note: k ? `${stopped ? "stopped" : "found no live"} process ${k.pid} and removed the files of ${r.target.name} in ${r.environment} from this machine` : `nothing was recorded for ${r.target.name} in ${r.environment}; there is nothing to remove` };
}

export const localDeploy = {
  name: "local",
  rehearsal: false,
  serving,
  recovers: () => true,
  deploy: (r: DeployRequest) => put(r, "started"),
  rollback: (r: DeployRequest) => put(r, "went back to"),
  plan,
  health,
  remove,
};
