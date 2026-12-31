// The container box driver: one detached container per box, through docker or podman, joined to the labels today's session and check containers carry.
// End time with nobody alive: the box's first process is a keeper that exits when the clock passes the number in /run/loki/end, a read-only bind of
// <stateDir>/boxes/<id>/ctl; renew rewrites that file from outside (temp file, then rename). Work runs through `exec -d` (jobs.ts). A disk is a labelled
// volume loki-disk-<20 hex>, removed by delete. Every call goes through the injected Exec; the default spawns the client with dockerClientEnv.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dockerClientEnv } from "../container_check.ts";
import { BOX_LABEL, boxIdFor, labelArgs, type BoxLabels } from "./labels.ts";
import { fetchArgv, jobLogs, jobStart, jobStatus, JOB_DIR, logSlice, newJobId, parseJobStatus, putArgv } from "./jobs.ts";
import { BoxError, type Box, type BoxDriver, type BoxFlags, type BoxSpec, type CpuKind, type Exec, type Isolation, type Job, type JobStatus } from "./types.ts";

const dec = new TextDecoder();
/** The default Exec: argv[0] is the client, run with the environment given (default: only what the docker client needs). */
export const spawnExec: Exec = (argv, o = {}) => new Promise((done) => {
  const child = spawn(argv[0]!, argv.slice(1), { env: o.env ?? dockerClientEnv(), stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [], err: Buffer[] = [];
  const timer = o.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), o.timeoutMs) : null;
  child.stdout.on("data", (c: Buffer) => out.push(c));
  child.stderr.on("data", (c: Buffer) => err.push(c));
  child.on("error", (e) => { if (timer) clearTimeout(timer); done({ code: null, stdout: new Uint8Array(), stderr: String(e.message) }); });
  child.on("close", (code) => { if (timer) clearTimeout(timer); done({ code, stdout: new Uint8Array(Buffer.concat(out)), stderr: Buffer.concat(err).toString("utf8") }); });
  child.stdin.on("error", () => { /* the client ended before reading it all */ });
  child.stdin.end(o.stdin ? Buffer.from(o.stdin) : undefined);
});

const KEEPER = 'while :; do e=$(cat /run/loki/end 2>/dev/null) || exit 0; [ "$(date +%s)" -lt "$e" ] || exit 0; sleep 1; done';
const CTL_DIR = "/run/loki";
const notFound = (stderr: string): boolean => /no such (container|object|volume)|not found|is not running/i.test(stderr);
const conflict = (stderr: string): boolean => /already in use|conflict|already exists/i.test(stderr);
const diskIdFor = (box: string): string => `loki-disk-${box.slice("loki-box-".length)}`;
const epochOf = (iso: string): number => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new BoxError("invalid", `not a time: ${iso.slice(0, 40)}`);
  return Math.floor(t / 1000);
};
const parseLabels = (s: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (typeof s === "object" && s) return Object.fromEntries(Object.entries(s as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  for (const part of typeof s === "string" ? s.split(",") : []) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
};
export const isolationOf = (runtime: string | undefined): Isolation => (runtime && /runsc|gvisor/i.test(runtime) ? "user-space-kernel" : runtime && /kata/i.test(runtime) ? "microvm" : "container");
const stateOf = (s: string): Box["state"] => (s === "running" ? "running" : s === "created" || s === "restarting" ? "starting" : "stopped");

/** An image of the box's own image with what is in its /work. A plain commit leaves a volume out, and a box writes nowhere else. */
export async function commitBox(exec: Exec, box: string, tag: string, bin = "docker"): Promise<string> {
  const must = async (args: string[], stdin?: Uint8Array): Promise<Uint8Array> => {
    const r = await exec([bin, ...args], stdin ? { stdin } : {});
    if (r.code === 0) return r.stdout;
    throw new BoxError(r.code === null ? "unreachable" : "refused", `${bin} ${args[0]} failed: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
  };
  const image = dec.decode(await must(["inspect", "--format", "{{.Config.Image}}", box])).trim();
  const work = await must(["cp", "-a", `${box}:/work`, "-"]);
  const tmp = `loki-env-copy-${box.slice(-20)}`;
  await must(["create", "--name", tmp, image]);
  try {
    await must(["cp", "-a", "-", `${tmp}:/`], work);
    await must(["commit", tmp, tag]);
  } finally {
    await exec([bin, "rm", "-f", tmp]);
  }
  return tag;
}

/** What the shared hardening list adds to a box: the seccomp profile, and the process and swap limits when they are tighter than the driver's own. */
export interface BoxLimits { seccomp?: string; pids?: number; swap?: string }
export function containerDriver(o: { install: string; stateDir: string; exec?: Exec; bin?: string; runtime?: string; jobDir?: string; limits?: BoxLimits }): BoxDriver {
  const exec = o.exec ?? spawnExec, bin = o.bin ?? "docker", jobDir = o.jobDir ?? JOB_DIR, stateDir = resolve(o.stateDir);
  const ctlOf = (id: string): string => join(stateDir, "boxes", id, "ctl");
  const call = (args: string[], x?: { stdin?: Uint8Array; env?: NodeJS.ProcessEnv }) => exec([bin, ...args], { ...(x?.stdin ? { stdin: x.stdin } : {}), ...(x?.env ? { env: x.env } : {}), timeoutMs: 120_000 });
  const must = async (args: string[], x?: { stdin?: Uint8Array; env?: NodeJS.ProcessEnv }): Promise<Uint8Array> => {
    const r = await call(args, x);
    if (r.code === 0) return r.stdout;
    if (r.code === null) throw new BoxError("unreachable", `${bin} did not answer: ${r.stderr.trim().slice(0, 200)}`);
    throw new BoxError(notFound(r.stderr) ? "not_found" : "refused", `${bin} ${args[0]} failed: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
  };
  const writeEnd = (id: string, epochS: number): void => {
    const dir = ctlOf(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.end.${process.pid}.tmp`);
    writeFileSync(tmp, `${epochS}\n`, { mode: 0o644 });
    renameSync(tmp, join(dir, "end"));
  };
  let flags: BoxFlags | null = null;
  const capabilities = async (): Promise<BoxFlags> => {
    if (flags) return flags;
    const r = await call(["info", "--format", "{{json .}}"]);
    if (r.code !== 0) throw new BoxError("unreachable", `${bin} info failed: ${r.stderr.trim().slice(0, 200) || "no answer"}`);
    let info: { Runtimes?: Record<string, unknown>; Architecture?: string };
    try { info = JSON.parse(dec.decode(r.stdout)) as typeof info; } catch { throw new BoxError("unreachable", `${bin} info did not answer in JSON`); }
    const runtimes = Object.keys(info.Runtimes ?? {});
    if (o.runtime && !runtimes.includes(o.runtime)) throw new BoxError("refused", `the runtime ${o.runtime} is not installed in ${bin} (it has: ${runtimes.join(", ") || "none"})`);
    const arch = (info.Architecture ?? "").toLowerCase(), kinds: CpuKind[] = /aarch64|arm64/.test(arch) ? ["arm64"] : /x86_64|amd64/.test(arch) ? ["x86_64"] : [];
    flags = { isolation: isolationOf(o.runtime), max_life_seconds: null, end_notice_seconds: 10, cpu_kinds: kinds, docker_inside: false, egress_pin: true, can_list: "this-machine", ambient_identity: null, box_can_change_its_network: false };
    return flags;
  };
  const boxOf = (row: { id: string; labels: Record<string, string>; state: string; runtime?: string }, kind: Box["kind"]): Box => {
    const end = Number(row.labels[BOX_LABEL.end]);
    return { id: row.id, key: null, kind, state: kind === "disk" ? "running" : stateOf(row.state), labels: row.labels, end_time: Number.isFinite(end) && end > 0 ? new Date(end * 1000).toISOString() : null, isolation: kind === "box" && row.runtime !== undefined ? isolationOf(row.runtime) : null };
  };
  const get = async (box: string): Promise<Box | null> => {
    const r = await call(["inspect", "--format", "{{json .}}", box]);
    if (r.code !== 0) {
      if (r.code !== null && notFound(r.stderr)) return null;
      throw new BoxError("unreachable", `${bin} inspect failed: ${r.stderr.trim().slice(0, 200) || "no answer"}`);
    }
    const j = JSON.parse(dec.decode(r.stdout)) as { Name?: string; State?: { Status?: string }; Config?: { Labels?: unknown }; HostConfig?: { Runtime?: string } };
    return boxOf({ id: box, labels: parseLabels(j.Config?.Labels), state: j.State?.Status ?? "exited", runtime: j.HostConfig?.Runtime ?? "" }, "box");
  };
  const quiet = async (args: string[]): Promise<void> => {
    const r = await call(args);
    if (r.code === 0 || (r.code !== null && notFound(r.stderr))) return;
    throw new BoxError(r.code === null ? "unreachable" : "refused", `${bin} ${args[0]} failed: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
  };
  const inBox = async (box: string, argv: string[], x?: { stdin?: Uint8Array }): Promise<Uint8Array> => must(["exec", ...(x?.stdin ? ["-i"] : []), box, ...argv], x);

  return {
    name: "container",
    capabilities,
    async create(spec: BoxSpec): Promise<Box> {
      const f = await capabilities(), id = boxIdFor(spec.key), end = epochOf(spec.end_time);
      if (!f.cpu_kinds.includes(spec.cpu_kind)) throw new BoxError("unsupported", `this ${bin} runs ${f.cpu_kinds.join(", ") || "an unknown kind of"} processors, not ${spec.cpu_kind}`);
      if (spec.network && spec.network !== "none" && !f.egress_pin) throw new BoxError("unsupported", "this driver cannot pin a box's network to a gate");
      const labels: BoxLabels = { ...spec.labels, install: o.install }, env = spec.env ?? {};
      for (const k of Object.keys(env)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new BoxError("invalid", `not a setting name: ${k.slice(0, 40)}`);
      const have = await get(id);
      if (have && have.state !== "stopped") return have;
      writeEnd(id, end);
      const disk = diskIdFor(id), keyLabel = ["--label", `${BOX_LABEL.key}=${id.slice("loki-box-".length)}`];
      await must(["volume", "create", ...labelArgs(labels, end), ...keyLabel, disk]); // the disk carries the end too, so one a box left behind is found by age
      const network = spec.network && spec.network !== "none" ? spec.network.gate : "none";
      const argv = ["run", "-d", "--rm", "--init", "--name", id, ...labelArgs(labels, end), ...keyLabel, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...(o.limits?.seccomp ? ["--security-opt", o.limits.seccomp] : []), "--pids-limit", String(o.limits?.pids ?? 512), ...(o.limits?.swap ? ["--memory-swap", o.limits.swap] : []),
        "--cpus", String(spec.size.cpu), "--memory", `${spec.size.memory_mb}m`, ...(o.runtime ? ["--runtime", o.runtime] : []), "--network", network,
        "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777", "--workdir", "/work",
        "--mount", `type=bind,src=${ctlOf(id)},dst=${CTL_DIR},readonly`, "--mount", `type=volume,src=${disk},dst=/work`,
        ...Object.keys(env).sort().flatMap((k) => ["--env", k]), "--entrypoint", "sh", spec.image, "-c", KEEPER];
      const r = await call(argv, { env: { ...dockerClientEnv(), ...env } });
      if (r.code !== 0) {
        if (r.code !== null && conflict(r.stderr)) {
          const there = await get(id);
          if (there) return there;
        }
        throw new BoxError(r.code === null ? "unreachable" : "refused", `${bin} run failed: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
      }
      return (await get(id)) ?? boxOf({ id, labels: { ...Object.fromEntries(labelArgs(labels, end).filter((_, i) => i % 2 === 1).map((s) => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)])) }, state: "starting", runtime: o.runtime ?? "" }, "box");
    },
    get,
    async list(kind, labels): Promise<Box[]> {
      if (labels.install !== undefined && labels.install !== o.install) throw new BoxError("invalid", "another install's boxes cannot be listed");
      const f = await capabilities();
      if (f.can_list === "no") throw new BoxError("unsupported", "this driver cannot list boxes");
      const want: Partial<BoxLabels> = { ...labels, install: o.install };
      const filters = Object.entries(want).filter(([, v]) => v !== undefined).flatMap(([k, v]) => ["--filter", `label=loki.${k}=${v}`]);
      const out = await must(kind === "box" ? ["ps", "-a", ...filters, "--format", "{{json .}}"] : ["volume", "ls", ...filters, "--format", "{{json .}}"]);
      const rows: Box[] = [];
      for (const line of dec.decode(out).split("\n")) {
        if (!line.trim()) continue;
        let j: { Names?: string; Name?: string; Labels?: unknown; State?: string };
        try { j = JSON.parse(line) as typeof j; } catch { continue; }
        const id = (kind === "box" ? j.Names : j.Name) ?? "";
        const lb = parseLabels(j.Labels);
        if (id && lb[BOX_LABEL.install] === o.install) rows.push(boxOf({ id, labels: lb, state: j.State ?? "exited" }, kind));
      }
      return rows;
    },
    async run(box, command): Promise<Job> {
      const id = newJobId();
      await must(["exec", "-d", box, ...jobStart(id, command, jobDir)]);
      return { id, box };
    },
    async status(job): Promise<JobStatus> {
      const r = await call(["exec", job.box, ...jobStatus(job.id, jobDir)]);
      return r.code === 0 ? parseJobStatus(dec.decode(r.stdout)) : { state: "lost", exit_code: null };
    },
    async logs(job, offset, last) { return logSlice(await inBox(job.box, jobLogs(job.id, offset, jobDir)), offset, last); },
    async put(box, tar, dir) { await inBox(box, putArgv(dir), { stdin: tar }); },
    async fetch(box, path) { return inBox(box, fetchArgv(path)); },
    async renew(box, end_time) {
      if (!existsSync(ctlOf(box))) throw new BoxError("not_found", `no box ${box} on this install`);
      writeEnd(box, epochOf(end_time));
    },
    async stop(box) { await quiet(["stop", "-t", "10", box]); },
    async delete(box) {
      const own = /^loki-(box|disk)-[0-9a-f]{20}$/.test(box);
      if (!own && !/^loki-(session|check)-[A-Za-z0-9_.-]+$/.test(box)) throw new BoxError("invalid", `not a box or disk of Loki's: ${box.slice(0, 60)}`); // list also names today's session, check and gate containers
      const disk = box.startsWith("loki-disk-");
      try {
        // A stopped --rm box is being removed by the daemon itself: rm says so until that is done, and the volume is in use until then.
        for (let i = 0; !disk; i++) {
          const r = await call(["rm", "-f", box]);
          if (i >= 50 || !/removal of container .* is already in progress/i.test(r.stderr)) break;
          await new Promise((f) => setTimeout(f, 100));
        }
        if (own) await quiet(["volume", "rm", "-f", disk ? box : diskIdFor(box)]);
      } catch { /* the sweep finds what is left */ }
      try { if (own && !disk) rmSync(join(stateDir, "boxes", box), { recursive: true, force: true }); } catch { /* same */ }
    },
  };
}
