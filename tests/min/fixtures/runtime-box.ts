import "./home-guard.ts";
// Checks of the box driver contract (loki-ts/src/runner/box) over a stand-in Docker: containers and volumes kept in memory, exec'd commands run in a
// temp folder per box. Usage: bun runtime-box.ts <repo root>. Prints "ok <name>" / "bad <name>" lines and exits 1 on any bad.
// New file: the lane's own fixture; no existing fixture owns the box driver. Every pass here is a stand-in pass: no Docker daemon, no real wall.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const work = mkdtempSync(join(tmpdir(), "loki-runtime-box-"));
const home = join(work, "home");
mkdirSync(home);
process.env["HOME"] = home;
process.env["LOKI_INSTALL_ID"] = "aaaaaaaaaaaa";
delete process.env["LOKI_E10_RUN_ID"];

const src = (p: string): string => join(root, "loki-ts", "src", p);
const { containerDriver } = await import(src("runner/box/container.ts"));
const { conformance } = await import(src("runner/box/conformance.ts"));
const { BOX_LABEL, boxIdFor, installId, labelArgs, labelMap } = await import(src("runner/box/labels.ts"));
const { JOB_DIR, jobStart, jobStatus, parseJobStatus } = await import(src("runner/box/jobs.ts"));
const { sweep, stopBoxes } = await import(src("runner/box/sweep.ts"));
const { BoxError } = await import(src("runner/box/types.ts"));
const { isolationRefusal, boxDriverName, requiredIsolation, wallLevel } = await import(src("runner/box/open.ts")).catch(() => ({} as Record<string, never>));
const { containerRunArgv } = await import(src("engine10/session.ts"));
const { extraLabelArgs } = await import(src("runner/container_check.ts"));
const { containerAsked } = await import(src("runner/providers.ts"));

type Exec = (argv: string[], o?: { stdin?: Uint8Array; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ code: number | null; stdout: Uint8Array; stderr: string }>;
interface Ctr { name: string; labels: Record<string, string>; runtime: string; ctl: string; root: string; env: Record<string, string> }
const enc = new TextEncoder();
const ok = (stdout = ""): { code: number; stdout: Uint8Array; stderr: string } => ({ code: 0, stdout: enc.encode(stdout), stderr: "" });
const fail = (stderr: string, code = 1): { code: number; stdout: Uint8Array; stderr: string } => ({ code, stdout: new Uint8Array(), stderr });

/** A Docker that lives in memory. The keeper is modelled by the clock: a container whose ctl/end is past is gone, as a --rm container is once its keeper exits. */
function standIn(runtimes: string[] = ["runc"], arch = "x86_64"): { exec: Exec; argvLog: string[][]; envLog: NodeJS.ProcessEnv[]; roots: Map<string, string> } {
  const ctrs = new Map<string, Ctr>(), vols = new Map<string, Record<string, string>>(), argvLog: string[][] = [], envLog: NodeJS.ProcessEnv[] = [], roots = new Map<string, string>();
  const labelsOf = (a: string[]): Record<string, string> => {
    const m: Record<string, string> = {};
    for (let i = 0; i < a.length; i++) if (a[i] === "--label") { const s = a[i + 1]!; m[s.slice(0, s.indexOf("="))] = s.slice(s.indexOf("=") + 1); }
    return m;
  };
  const alive = (name: string): Ctr | undefined => {
    const c = ctrs.get(name);
    if (!c) return undefined;
    let end = 0;
    try { end = Number(readFileSync(join(c.ctl, "end"), "utf8").trim()); } catch { /* no file: ended */ }
    if (Date.now() / 1000 >= end) { ctrs.delete(name); return undefined; }
    return c;
  };
  const filters = (a: string[]): [string, string][] => a.flatMap((x, i) => a[i - 1] === "--filter" ? [x.replace(/^label=/, "").split("=") as unknown as [string, string]].map(([k, ...v]) => [k!, v.join("=")] as [string, string]) : []);
  const matches = (labels: Record<string, string>, f: [string, string][]): boolean => f.every(([k, v]) => labels[k] === v);
  const rewrite = (c: Ctr, a: string): string => (a === "/work" || a.startsWith("/work/") ? join(c.root, a) : a);
  const runIn = (c: Ctr, argv: string[], stdin?: Uint8Array, wait = true): Promise<{ code: number | null; stdout: Uint8Array; stderr: string }> => new Promise((done) => {
    const p = spawn(argv[0]!, argv.slice(1).map((a) => rewrite(c, a)), { cwd: c.root, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env["PATH"] } });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b: Buffer) => err.push(b));
    p.stdin.on("error", () => undefined);
    p.on("close", (code) => done({ code: wait ? code : 0, stdout: new Uint8Array(Buffer.concat(out)), stderr: Buffer.concat(err).toString() }));
    p.stdin.end(stdin ? Buffer.from(stdin) : undefined);
  });
  const exec: Exec = async (argv, o = {}) => {
    argvLog.push(argv);
    envLog.push(o.env ?? {});
    const [, cmd, ...a] = argv;
    switch (cmd) {
      case "info": return ok(JSON.stringify({ Runtimes: Object.fromEntries(runtimes.map((r) => [r, {}])), Architecture: arch }));
      case "volume": {
        const [sub, ...r] = a;
        if (sub === "create") { const name = r[r.length - 1]!; if (!vols.has(name)) vols.set(name, labelsOf(r)); return ok(`${name}\n`); }
        if (sub === "ls") return ok([...vols].filter(([, l]) => matches(l, filters(r))).map(([Name, l]) => JSON.stringify({ Name, Labels: Object.entries(l).map(([k, v]) => `${k}=${v}`).join(",") })).join("\n"));
        if (sub === "rm") { if (!vols.delete(r[r.length - 1]!)) return fail("Error: No such volume"); return ok(); }
        return fail("unknown volume command");
      }
      case "run": {
        const name = a[a.indexOf("--name") + 1]!;
        if (alive(name)) return fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use`, 125);
        const bind = a.find((x) => x.startsWith("type=bind"))!, ctl = /src=([^,]+)/.exec(bind)![1]!, env: Record<string, string> = {};
        for (let i = 0; i < a.length; i++) if (a[i] === "--env") env[a[i + 1]!] = String(o.env?.[a[i + 1]!] ?? "");
        const rt = a.includes("--runtime") ? a[a.indexOf("--runtime") + 1]! : "runc", dir = join(work, name);
        mkdirSync(join(dir, "work"), { recursive: true });
        roots.set(name, dir);
        ctrs.set(name, { name, labels: labelsOf(a), runtime: rt, ctl, root: dir, env });
        return ok(`${name}\n`);
      }
      case "inspect": {
        const c = alive(a[a.length - 1]!);
        if (!c) return fail(`Error: No such object: ${a[a.length - 1]}`);
        return ok(JSON.stringify({ Name: `/${c.name}`, State: { Status: "running" }, Config: { Labels: c.labels }, HostConfig: { Runtime: c.runtime } }));
      }
      case "ps": return ok([...ctrs.keys()].map(alive).filter((c): c is Ctr => !!c && matches(c.labels, filters(a))).map((c) => JSON.stringify({ Names: c.name, State: "running", Labels: Object.entries(c.labels).map(([k, v]) => `${k}=${v}`).join(",") })).join("\n"));
      case "stop": { const n = a[a.length - 1]!; if (!alive(n)) return fail(`Error response from daemon: No such container: ${n}`); ctrs.delete(n); return ok(`${n}\n`); }
      case "rm": { const n = a[a.length - 1]!; if (!ctrs.delete(n)) return fail(`Error response from daemon: No such container: ${n}`); return ok(); }
      case "exec": {
        const detached = a.includes("-d"), rest = a.filter((x) => x !== "-d" && x !== "-i"), c = alive(rest[0]!);
        if (!c) return fail(`Error response from daemon: No such container: ${rest[0]}`);
        return runIn(c, rest.slice(1), o.stdin, !detached ? true : false);
      }
      default: return fail(`unknown command ${String(cmd)}`);
    }
  };
  return { exec, argvLog, envLog, roots };
}

let bad = 0;
const say = (good: boolean, name: string, why = ""): void => { if (!good) bad++; console.log(`${good ? "ok" : "bad"} ${name}${!good && why ? `: ${why}` : ""}`); };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const lab = (install: string, run = "r1", role: "box" | "gate" | "check" = "box") => ({ install, org: "local", run, attempt: "0", role });

try {
  const si = standIn();
  const jobDir = join(work, "jobs");
  const mk = (install: string, stand = si, runtime?: string) => containerDriver({ install, stateDir: join(work, `state-${install}`), exec: stand.exec, jobDir, ...(runtime ? { runtime } : {}) });
  const a = mk("inst-a"), b = mk("inst-b");

  // conformance, then which checks ran
  const rep = await conformance(a, { image: "img", other: b, real: false });
  for (const c of rep.checks) say(([1, 2, 3, 4, 5, 9, 10].includes(c.id) ? c.result === "pass" : c.result === "not_run"), `conformance ${c.id} ${c.name} (${c.result})`, c.why);
  say(rep.stand_in === true && rep.driver === "container", "conformance report names a stand-in container driver");
  say(rep.checks.filter((c) => c.result === "not_run").every((c) => c.why === "needs a real box and its gate"), "checks 6, 7 and 8 say needs a real box and its gate");

  // two installs never see each other's boxes
  const sa = { key: "iso-a", image: "img", size: { cpu: 1, memory_mb: 128 }, cpu_kind: "x86_64" as const, labels: lab("inst-a", "shared"), end_time: new Date(Date.now() + 600_000).toISOString() };
  const sb = { ...sa, key: "iso-b", labels: lab("inst-b", "shared") };
  const ba = await a.create(sa), bb = await b.create(sb);
  const la = (await a.list("box", { run: "shared" })).map((x: { id: string }) => x.id), lb = (await b.list("box", { run: "shared" })).map((x: { id: string }) => x.id);
  say(la.length === 1 && la[0] === ba.id && lb.length === 1 && lb[0] === bb.id, "two installs list only their own boxes", `${la.join()} | ${lb.join()}`);
  say((await a.list("disk", { run: "shared" })).length === 1, "a disk list is held to the install too");
  say(await a.list("box", { install: "inst-b" }).then(() => false, (e: unknown) => e instanceof BoxError && e.code === "invalid"), "a list for another install id is invalid");
  const stopped = await stopBoxes(a, { run: "shared" });
  say(stopped.boxes === 1 && (await b.get(bb.id)) !== null, "stopBoxes ends this install's box and leaves the other's");

  // the argv of create: every label, no secret value
  const before = si.argvLog.length;
  await a.create({ ...sa, key: "labels", env: { MODEL_LOGIN: "canary-0123456789-secret" }, end_time: new Date(Date.now() + 600_000).toISOString() });
  const runs = si.argvLog.slice(before).filter((v) => v[1] === "run"), argv = runs[0] ?? [];
  const want = labelArgs(lab("inst-a", "shared"));
  say(want.filter((_, i) => i % 2 === 1).every((l: string) => argv.includes(l)) && argv.some((x) => x.startsWith("loki.end=")), "create argv holds every label and the end");
  say(!si.argvLog.slice(before).some((v) => v.some((x) => x.includes("canary-0123456789"))), "no argv holds a secret value");
  say(si.envLog.slice(before).some((e) => e["MODEL_LOGIN"] === "canary-0123456789-secret"), "the value reached docker through its environment");
  say(["--cap-drop", "--security-opt", "--pids-limit", "--cpus", "--memory", "--init", "--rm", "-d"].every((f) => argv.includes(f)) && argv[argv.indexOf("--network") + 1] === "none", "create argv has the hardening flags and no network");
  say(argv.some((x) => /readonly$/.test(x) && x.includes("dst=/run/loki")), "the ctl mount is read-only");

  // sweep rules
  const none = await sweep({ list: async () => [], delete: async () => { throw new Error("deleted"); } }, () => "ended", new Date());
  say(none.deleted.length === 0 && none.reported.length === 0, "sweep deletes nothing on an empty list");
  const old = (id: string, run: string) => ({ id, key: null, kind: "box" as const, state: "stopped" as const, labels: { [BOX_LABEL.run]: run }, end_time: "2020-01-01T00:00:00.000Z", isolation: null });
  const gone: string[] = [];
  const two = await sweep({ list: async (k: string) => k === "disk" ? [] : [old("x1", "ended"), old("x2", "mystery"), old("x3", "live"), old("x4", "ended")], delete: async (id: string) => { gone.push(id); } }, (r: string) => (r === "ended" ? "ended" : r === "live" ? "live" : "unknown"), new Date());
  say(two.deleted.join() === "x1,x4" && two.reported.join() === "x2" && gone.join() === "x1,x4", "sweep deletes an ended run's boxes and only reports an unknown run's", JSON.stringify(two));
  const many = Array.from({ length: 5 }, (_, i) => old(`m${i}`, "ended"));
  const half = await sweep({ list: async (k: string) => k === "disk" ? [] : many, delete: async () => undefined }, () => "ended", new Date());
  say(half.deleted.length === 2 && half.reported.length === 3, "sweep never deletes more than half of what it listed", JSON.stringify(half));
  say((await sweep({ list: async (k: string) => k === "disk" ? [] : [old("only", "ended")], delete: async () => undefined }, () => "ended", new Date())).deleted.length === 1, "sweep deletes at least one");

  // labels, ids, jobs
  say(boxIdFor("k") === boxIdFor("k") && /^loki-box-[0-9a-f]{20}$/.test(boxIdFor("k")) && boxIdFor("k") !== boxIdFor("j"), "boxIdFor is stable and 20 hex");
  say(installId({ LOKI_INSTALL_ID: "given" }) === "given", "installId takes LOKI_INSTALL_ID");
  const made = installId({}, home), again = installId({}, home);
  say(/^[0-9a-f]{12}$/.test(made) && made === again && (readFileSync(join(home, ".loki", "install-id"), "utf8").trim() === made), "installId is made once, 12 hex");
  say(labelMap(lab("i"), "key")[BOX_LABEL.key]?.length === 20, "labelMap carries a 20 hex key hash");
  say(parseJobStatus("running\n").state === "running" && parseJobStatus("exited 7").exit_code === 7 && parseJobStatus("what").state === "lost", "parseJobStatus reads two lines and calls the rest lost");
  say(jobStart("0123456789abcdef", ["echo", "hi"])[0] === "sh" && JOB_DIR === "/tmp/.loki-jobs", "jobStart is plain sh");
  { // a job that ends between the look for its exit code and the look at its process: the stand-in cat writes the code as the pid is read. Red when STATUS looks for the code once
    const at = mkdtempSync(join(tmpdir(), "loki-job-")), id = "0123456789abcdef", bin = join(at, "bin");
    mkdirSync(join(at, id)); mkdirSync(bin);
    writeFileSync(join(at, id, "pid"), "999999999\n");
    writeFileSync(join(bin, "cat"), '#!/bin/sh\ncase "$1" in */pid) echo 3 > "${1%pid}code" ;; esac\nexec /bin/cat "$1"\n', { mode: 0o755 });
    const [cmd, ...rest] = jobStatus(id, at) as string[];
    const r = Bun.spawnSync([cmd!, ...rest], { env: { PATH: `${bin}:/usr/bin:/bin` } }), st = parseJobStatus(r.stdout.toString());
    rmSync(at, { recursive: true, force: true });
    say(st.state === "exited" && st.exit_code === 3, "a job that ends while its status is read is ended, not lost", JSON.stringify(st));
  }
  say(await Promise.resolve().then(() => jobStart("zz", ["x"])).then(() => false, (e: unknown) => e instanceof BoxError), "a job id that is not 16 hex is refused");

  // capabilities from the runtime, never a setting
  const gv = standIn(["runc", "runsc"]);
  say((await mk("g", gv, "runsc").capabilities()).isolation === "user-space-kernel" && (await a.capabilities()).isolation === "container", "isolation comes from the runtimes docker reports");
  say(await mk("g2", gv, "kata-runtime").capabilities().then(() => false, (e: unknown) => e instanceof BoxError && e.code === "refused"), "a runtime docker does not have is refused");
  const arm = mk("arm", standIn(["runc"], "aarch64")), flagsArm = await arm.capabilities();
  say(flagsArm.cpu_kinds.join() === "arm64" && flagsArm.can_list === "this-machine" && flagsArm.egress_pin && !flagsArm.docker_inside && flagsArm.end_notice_seconds === 10, "flags read from docker info");

  // renew: the ctl file is rewritten by rename; stop and delete of a missing box are harmless
  const ren = await a.create({ ...sa, key: "renew", end_time: new Date(Date.now() + 1500).toISOString() });
  await a.renew(ren.id, new Date(Date.now() + 600_000).toISOString());
  await sleep(2200);
  say((await a.get(ren.id)) !== null, "renew moves the end time from outside");
  say(await a.renew("loki-box-00000000000000000000", new Date().toISOString()).then(() => false, (e: unknown) => e instanceof BoxError && e.code === "not_found"), "renew of an unknown box is not_found");
  await a.stop("loki-box-00000000000000000000");
  await a.delete("loki-box-00000000000000000000");
  say(true, "stop and delete of a missing box do not throw");

  // a box the daemon is still removing: the delete waits for it, and the disk is gone when the delete returns
  const busy = standIn();
  let removing = 2;
  const c = mk("inst-c", { ...busy, exec: async (argv, o) => argv[1] === "rm" && removing-- > 0 ? fail(`Error response from daemon: removal of container ${argv[argv.length - 1]} is already in progress`) : busy.exec(argv, o) });
  const going = await c.create({ ...sa, key: "going", labels: lab("inst-c", "going") });
  await c.delete(going.id);
  say((await c.list("disk", { run: "going" })).length === 0 && (await c.list("box", { run: "going" })).length === 0, "delete returns after the box and its disk are removed, also while the daemon removes the box");

  // a character cut by the end of a read is left for the next one
  const cut = await a.create({ ...sa, key: "cut" });
  const cj = await a.run(cut.id, ["sh", "-c", "printf 'a\\303'"]);
  for (let i = 0; i < 100 && (await a.status(cj)).state === "running"; i++) await sleep(50);
  const c1 = await a.logs(cj, 0), c2 = await a.logs(cj, c1.next, true);
  say(c1.text === "a" && c1.next === 1 && c2.text === "\ufffd" && c2.next === 2, "logs hold a cut character back, and the last read takes it", JSON.stringify([c1, c2]));

  // the join to today's path
  const tag = labelArgs(lab("aaaaaaaaaaaa", process.env["LOKI_E10_RUN_ID"] ?? `pid-${process.pid}`, "box"));
  const extra = extraLabelArgs("box");
  say(["loki.install=aaaaaaaaaaaa", "loki.org=local", "loki.attempt=0", "loki.role=box"].every((l) => extra.includes(l)) && extra.some((x: string) => x.startsWith("loki.end=")) && !extra.some((x: string) => x.startsWith("loki.run=")), "extraLabelArgs: install, org, attempt, role, end; the run label stays runLabel's");
  const ra = containerRunArgv({ image: "img", name: "loki-session-x", cwd: work, uid: 1, gid: 1, hardening: [], mounts: [], env: {} }).argv;
  say(ra.includes("loki.install=aaaaaaaaaaaa") && ra.includes("loki.role=box") && ra.includes("loki.session=1") && ra.some((x: string) => x.startsWith("loki.run=")), "containerRunArgv carries the labels and keeps the run label");
  const tp = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`, traced = containerRunArgv({ image: "img", name: "n", cwd: work, uid: 1, gid: 1, hardening: [], mounts: [], env: { LOKI_TRACE_ID: "a".repeat(32), LOKI_TRACEPARENT: tp, TRACEPARENT: tp } });
  say(["LOKI_TRACE_ID", "LOKI_TRACEPARENT", "TRACEPARENT"].every((k) => traced.names.includes(k)) && traced.clientEnv["TRACEPARENT"] === tp, "a session in a box gets the run's trace id under all three names");
  say(tag.length === 10, "labelArgs gives five label pairs");
  say(containerAsked({ LOKI_BOX_DRIVER: "container" }) === true && containerAsked({}) === false && containerAsked({ LOKI_BOX_DRIVER: "kubernetes" }) === false, "containerAsked is true for LOKI_BOX_DRIVER=container, and unset decides as before");
  if (boxDriverName) {
    say(boxDriverName({}) === "host" && boxDriverName({ LOKI_BOX_DRIVER: "bogus" }) === "host" && boxDriverName({ LOKI_BOX_DRIVER: "container" }) === "container", "boxDriverName: unset or unknown is host");
    say(requiredIsolation({}) === null && requiredIsolation({ LOKI_BOX_REQUIRE_ISOLATION: "microvm" }) === "microvm" && isolationRefusal("container", "microvm") !== null && isolationRefusal("vm", "microvm") === null && isolationRefusal("none", null) === null, "isolationRefusal: one line below the need, null otherwise");
    const box = { LOKI_BOX_DRIVER: "container", LOKI_BOX_RUNTIME_CLASS: "runsc" };
    say(wallLevel({}) === "container" && wallLevel(box) === "user-space-kernel", "wallLevel reads the class of a box");
    say(wallLevel({ LOKI_BOX_RUNTIME_CLASS: "runsc" }) === "container" && wallLevel({ LOKI_ISOLATION: "container", LOKI_BOX_RUNTIME_CLASS: "runsc" }) === "container" && wallLevel({ ...box, LOKI_BOX_DRIVER: "kubernetes" }) === "container", "a session no driver starts never claims the class");
  } else {
    console.log("note open.ts did not load here: it imports kubernetes.ts, the kube lane's file, which exists after the merge");
  }
  // the package gate of a session with a goal
  const net = await import(src("runner/container_network.ts"));
  const { REGISTRY_HOSTS, closedPlan, packageAsk, packageGate } = net;
  const shut = closedPlan({ hosts: [...REGISTRY_HOSTS, "private.example.com", "listed.example.com"], endpoint: "model.example.com:443", logins: [{ name: "npm0", url: "https://private.example.com/npm", auth: "x", kind: "npm", scopes: [""] }] });
  say(!shut.hosts.some((h: string) => /npmjs|yarnpkg|jsr\.io|private/.test(h)) && shut.hosts.includes("listed.example.com") && shut.hosts.includes("pypi.org") && shut.logins.length === 0 && shut.endpoint === "model.example.com:443", "closedPlan drops every npm registry and npm login, and keeps the other ecosystems", JSON.stringify(shut));
  const noName = await packageAsk({ goal: "g", repo: "o/r", manager: "npm", name: "../x y" }, { LOKI_CONTROL: "0" });
  const noHub = await packageAsk({ goal: "g", repo: "o/r", manager: "npm", name: "left-pad" }, { LOKI_CONTROL: "0" });
  say(!noName.allowed && noName.why === "not a package name" && !noHub.allowed && noHub.code === "no_hub", "packageAsk refuses a name that is no package without asking");
  const repo = join(work, "gate-repo");
  mkdirSync(repo);
  const git = (...a: string[]): Promise<number | null> => new Promise((done) => spawn("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { stdio: "ignore" }).on("close", done));
  await git("init", "-q");
  await git("remote", "add", "origin", "https://github.com/o/r.git");
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ packages: { "": {}, "node_modules/left-pad": {} } }));
  await git("add", "package-lock.json");
  await git("commit", "-qm", "lock");
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ packages: { "node_modules/added-later": {} } }));
  say(packageGate(repo, {}) === null && packageGate(repo, { LOKI_GOAL_ID: "g" })?.known.join() === "left-pad", "packageGate is null without a goal, and reads names from HEAD not the worktree");
  const first = await new Promise<string>((done) => { let o = ""; const c = spawn("git", ["-C", repo, "rev-parse", "HEAD"]); c.stdout.on("data", (d) => { o += d; }); c.on("close", () => done(o.trim())); });
  await git("commit", "-qam", "a session's own commit");
  say(packageGate(repo, { LOKI_GOAL_ID: "g", LOKI_E10_BASE_SHA: first })?.known.join() === "left-pad", "a name a run committed itself is still asked about");
  writeFileSync(join(repo, ".npmrc"), "registry=https://npm.acme.test/\n");
  await git("add", ".npmrc");
  await git("commit", "-qm", "registry");
  say(packageGate(repo, { LOKI_GOAL_ID: "g", HOME: work }) === null, "a repository with its own default registry is never pointed at the public one");
  const proxy = readFileSync(join(root, "autonomy", "sandbox.sh"), "utf8");
  say(proxy.includes("name in KNOWN") && proxy.includes("time.monotonic() - since > 30") && proxy.split("OPEN = False").length === 2, "the proxy asks only for a name the lock does not hold");
  console.log("stand-in only: no Docker daemon was used");
} catch (e) {
  bad++;
  console.log(`bad fixture threw: ${e instanceof Error ? e.stack : String(e)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(bad > 0 ? 1 : 0);
