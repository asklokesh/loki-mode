// New file because verify_pr.ts is already very large and no file owns containers that stand beside the verify-pr box (#870).
// The services and databases the BASE commit's CI file (else its compose file) names, on a network with no way out.
// Nothing runs at module top level: verify_pr.ts imports this file and this file imports it.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanLine } from "../contrib/verify_pr_f2p.ts";
import { installId, labelArgs } from "../runner/box/labels.ts";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { type CiSetup, dockerBin, readYaml, REFUSED_ENV, vprTimeout, yamlMap } from "./verify_pr.ts";

export interface ServiceSpec { name: string; image: string; env: string[]; from: string }
export interface Started { network: string | null; ids: string[]; started: string[]; failed: { name: string; why: string }[] }

const COMPOSE = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];

/** The services named at the base commit. The image is the text the file gives; `left_out` reads "name (why)". */
export function servicesOf(baseDir: string, setup: CiSetup | null): { specs: ServiceSpec[]; left_out: string[] } {
  const specs: ServiceSpec[] = [], left_out: string[] = [];
  const read = (file: string): ReturnType<typeof yamlMap> => { try { return yamlMap(readYaml(readFileSync(join(baseDir, file), "utf8"))); } catch { return {}; } };
  let from = setup?.file ?? "";
  let listed = setup ? Object.entries(yamlMap(yamlMap(yamlMap(read(setup.file)["jobs"])[setup.job])["services"])) : [];
  if (listed.length === 0) {
    from = COMPOSE.find((f) => existsSync(join(baseDir, f))) ?? "";
    listed = from ? Object.entries(yamlMap(read(from)["services"])) : [];
  }
  for (const [name, body] of listed) {
    const s = yamlMap(body), image = typeof s["image"] === "string" ? s["image"] : "";
    const out = (why: string): void => { left_out.push(`${cleanLine(name)} (${why})`); };
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) out("its name cannot be a host name");
    else if (!image) out(s["build"] === undefined ? `${from} names no image for it` : `${from} builds it and names no image`);
    else if (image.includes("${")) out("its image needs a value Loki does not have");
    else if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(image)) out("its image name is not valid");
    else {
      const given = s["env"] ?? s["environment"];
      const pairs: [string, unknown][] = Array.isArray(given)
        ? given.flatMap((e): [string, unknown][] => (typeof e === "string" && e.includes("=") ? [[e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]] : []))
        : Object.entries(yamlMap(given));
      const env = pairs.filter(([k]) => /^[A-Za-z_]\w*$/.test(k) && !REFUSED_ENV.test(k)).map(([k, v]) => `${k}=${typeof v === "string" && /^[A-Za-z0-9._/:-]*$/.test(v) ? v : "loki-stand-in"}`);
      specs.push({ name, image, env, from });
    }
  }
  return { specs, left_out };
}

/** Package names from a step of the CI file that itself runs `apt-get install` or `apk add`. */
export function systemPackagesOf(setup: CiSetup | null): string[] {
  const names = new Set<string>();
  for (const line of (setup?.steps ?? []).flatMap((s) => s.replace(/\\\r?\n/g, " ").split("\n"))) {
    for (const m of line.matchAll(/\b(?:apt-get(?:\s+-\S+)*\s+install|apk(?:\s+-\S+)*\s+add)\s+([^&;|]*)/g)) {
      for (const w of m[1]!.split(/\s+/)) if (/^[a-z0-9][a-z0-9+._-]*$/.test(w)) names.add(w);
    }
  }
  return [...names];
}

/** True when /proc/net/tcp or tcp6 shows a socket that listens on an address another container can reach. */
const listens = (table: string): boolean => table.split("\n").some((l) => {
  const [, local, , state] = l.trim().split(/\s+/), address = local?.split(":")[0] ?? "";
  return state === "0A" && !/7F$/i.test(address) && !/^0{24}01000000$/.test(address);
});

/** Never throws. A service counts as started when its own health check says so, or, with none, when it listens: a test that ran before that would fail for
 *  want of the service, and such a failure on the base commit must never read as proof. Every container id is recorded as soon as it exists (create, then start), so a failed start leaves nothing unrecorded. */
export function startServices(specs: readonly ServiceSpec[], env: NodeJS.ProcessEnv): Started {
  const out: Started = { network: null, ids: [], started: [], failed: [] };
  const docker = dockerBin(env), e = tokenFreeEnv(env), seconds = vprTimeout(env);
  const run = (args: string[], ms: number): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(docker, args, { env: e, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: Math.max(1, ms), killSignal: "SIGKILL" });
    return { status: r.error ? null : r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  };
  const last = (s: string): string => cleanLine(s.trim().split("\n").pop() ?? "").slice(0, 160);
  const labels = labelArgs({ install: installId(env), org: "local", run: env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`, attempt: "0", role: "check" }, Math.floor(Date.now() / 1000) + 86_400); // what a killed check leaves behind is found by these
  const net = `loki-vpr-net-${randomBytes(8).toString("hex")}`;
  if (run(["network", "create", "--internal", ...labels, net], seconds * 1000).status !== 0) {
    out.failed = specs.map((s) => ({ name: s.name, why: "the network could not be made" }));
    return out;
  }
  out.network = net;
  specs.forEach((s, k) => {
    const end = Date.now() + seconds * 1000, left = (): number => end - Date.now();
    const fail = (why: string): void => { out.failed.push({ name: s.name, why }); };
    const late = `was not ready in ${seconds} seconds`;
    if (run(["image", "inspect", s.image], left()).status !== 0 && run(["pull", "--quiet", s.image], left()).status !== 0) return fail("image could not be pulled");
    const made = run(["create", "--pull", "never", ...labels, "--name", `loki-vpr-svc-${randomBytes(8).toString("hex")}-${k}`, "--network", net, "--network-alias", s.name, "--hostname", s.name,
      "--security-opt", "no-new-privileges", ...s.env.flatMap((v) => ["-e", v]), s.image], left());
    const id = /^[0-9a-f]{64}$/m.exec(made.stdout)?.[0];
    if (id) out.ids.push(id);
    if (!id || made.status !== 0) return fail(`could not be made: ${last(made.stderr)}`);
    const up = run(["start", id], left());
    if (up.status !== 0) return fail(`did not start: ${last(up.stderr)}`);
    for (;;) {
      const inspected = run(["inspect", "-f", "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", id], left());
      const [running, health] = inspected.status === 0 ? inspected.stdout.trim().split(" ") : [];
      if (running === "true" && health === "healthy") { out.started.push(s.name); return; }
      if (running === "true" && !health) {
        const seen = run(["exec", id, "cat", "/proc/net/tcp", "/proc/net/tcp6"], left());
        if (listens(seen.stdout)) { out.started.push(s.name); return; }
        if (seen.status === 126 || seen.status === 127) return fail("it has no health check and Loki cannot see whether it listens");
      }
      if (left() <= 0) return fail(late);
      if (running === "false") return fail("stopped right after start");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  });
  return out;
}

/** Recorded ids only (with their unnamed volumes), then the recorded network. */
export function stopServices(s: Pick<Started, "network" | "ids">, env: NodeJS.ProcessEnv): void {
  const docker = dockerBin(env), e = tokenFreeEnv(env), timeout = vprTimeout(env) * 1000;
  for (const id of s.ids) spawnSync(docker, ["rm", "-f", "-v", id], { env: e, stdio: "ignore", timeout });
  if (s.network) spawnSync(docker, ["network", "rm", s.network], { env: e, stdio: "ignore", timeout });
}

/** The sentences a person reads. `got` is null when this run starts no services. */
export function serviceNotes(specs: readonly ServiceSpec[], left_out: readonly string[], packages: readonly string[], got: Started | null, few: (l: readonly string[]) => string): string[] {
  const up = specs.filter((s) => got?.started.includes(s.name)).map((s) => `${s.name} (${s.image})`);
  const not = [
    ...(got ? got.failed.map((f) => `${f.name} (${f.why})`) : specs.map((s) => `${s.name} (services are not started in this run)`)),
    ...left_out,
    ...(packages.length ? [`system packages ${few(packages)} (the box runs without root, so nothing is installed into it)`] : []),
  ];
  return [
    ...(up.length ? [`Services started beside the box: ${few(up)}. Each answers under its own name; a test that asks for localhost does not reach it. They are started new for every run, so no run sees what another left in them.`] : []),
    ...(not.length ? [`Could not be prepared: ${few(not)}`] : []),
  ];
}
