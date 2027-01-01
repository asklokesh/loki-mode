import "./home-guard.ts";
// Checks of a session that runs in a box through the box driver (loki-ts/src/runner/box/session_box.ts, engine10/session.ts sessionExecutor) over a
// stand-in BoxDriver: a box is a temp folder, a job is the real sh command run in it, and git is the real git on a temp repository.
// Usage: bun runtime2-session.ts <repo root>. Prints "ok <name>" / "bad <name>" lines and exits 1 on any bad.
// New file: the session lane's own fixture; no existing fixture owns the box session. Every pass here is a stand-in pass: no Docker daemon, no cluster, no model.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const work = mkdtempSync(join(tmpdir(), "loki-runtime2-session-"));
const home = join(work, "home");
mkdirSync(home);
process.env["HOME"] = home;
process.env["LOKI_INSTALL_ID"] = "bbbbbbbbbbbb";
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
process.env["GIT_CONFIG_SYSTEM"] = "/dev/null";
delete process.env["LOKI_E10_RUN_ID"];
delete process.env["LOKI_BOX_REQUIRE_ISOLATION"];

const src = (p: string): string => join(root, "loki-ts", "src", p);
const { runInBox, boxSessionMain, boxKey, boxRowsFile, TIDY, BOX_WORK } = await import(src("runner/box/session_box.ts"));
const { boxEndMinutes } = await import(src("runner/box/open.ts"));
const { boxIdFor } = await import(src("runner/box/labels.ts"));
const { sessionExecutor } = await import(src("engine10/session.ts"));
const { REGISTRY } = await import(src("engine10/registry.ts"));
const { TABLE } = await import(src("engine10/cli.ts"));

type Box = { id: string; key: string | null; kind: "box" | "disk"; state: "starting" | "running" | "stopped" | "gone"; labels: Record<string, string>; end_time: string | null; isolation: "container" | null };
interface JobRec { out: string; codeFile: string; proc: ChildProcess | null; lost: boolean }
const dec = new TextDecoder();
const git = (cwd: string, ...a: string[]): string => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const repo = (dir: string): string => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "tracked.txt"), "base\n");
  writeFileSync(join(dir, ".gitignore"), ".loki/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
};

/** A box driver whose box is a temp folder. Paths the box code names (/work, /tmp/loki-in, /tmp/loki-out) are moved under that folder. */
function standIn(name: "container" | "kubernetes", log: string[], o: { chunk?: number } = {}): { d: any; calls: { create: any[]; renew: string[]; deleted: string[]; stopped: string[]; fetched: string[] }; lose(): void; onFetch: (fn: (path: string) => void) => void; procs: ChildProcess[] } {
  const base = mkdtempSync(join(work, "box with 'quotes' $-"));
  const jobs = new Map<string, JobRec>();
  const calls = { create: [] as any[], renew: [] as string[], deleted: [] as string[], stopped: [] as string[], fetched: [] as string[] };
  const procs: ChildProcess[] = [];
  let spec: any = null, gone = false, fetchHook: (p: string) => void = () => undefined, seq = 0;
  const map = (s: string, prefix: string): string => s.replace(/\/(work|tmp\/loki-in|tmp\/loki-out|tmp\/loki-scratch)(?![\w.-])/g, (_m, g: string) => `${prefix}/${g === "work" ? "work" : g.slice("tmp/loki-".length)}`);
  const real = (p: string): string => map(p, base);
  const ours = (c: string[]): boolean => c[0] === "sh" && c[1] === "-c" && /^(export GIT_CONFIG|cd \/work)/.test(c[2] ?? "");
  const tar = (args: string[], input?: Uint8Array): { code: number | null; out: Buffer } => { const r = spawnSync("tar", args, { input: input ? Buffer.from(input) : undefined, maxBuffer: 1 << 28, env: { ...process.env, COPYFILE_DISABLE: "1" } }); return { code: r.status, out: r.stdout }; };
  const d = {
    name,
    async capabilities() { return { isolation: "container", max_life_seconds: null, end_notice_seconds: 10, cpu_kinds: ["x86_64"], docker_inside: false, egress_pin: true, can_list: "this-machine", ambient_identity: null, box_can_change_its_network: false }; },
    async create(s: any): Promise<Box> {
      log.push("create");
      calls.create.push(s);
      spec = s;
      for (const dir of ["work", "in", "out"]) mkdirSync(join(base, dir), { recursive: true });
      return { id: boxIdFor(s.key), key: null, kind: "box", state: "running", labels: s.labels, end_time: s.end_time, isolation: "container" };
    },
    async get(_id: string): Promise<Box | null> { return gone || !spec ? null : { id: boxIdFor(spec.key), key: null, kind: "box", state: "running", labels: spec.labels, end_time: spec.end_time, isolation: "container" }; },
    async list() { return []; },
    async run(_id: string, command: string[]) {
      if (gone) throw Object.assign(new Error("no such box"), { code: "not_found" });
      const id = (++seq).toString(16).padStart(16, "0"), out = join(base, `job-${id}.out`), codeFile = join(base, `job-${id}.code`);
      writeFileSync(out, "");
      const rec: JobRec = { out, codeFile, proc: null, lost: !ours(command) }; // anything that is not the session's own steps (a wall probe) is never run: no network
      jobs.set(id, rec);
      if (!rec.lost) {
        const env: Record<string, string> = { PATH: process.env["PATH"] ?? "", HOME: join(base, "work"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
        for (const [k, v] of Object.entries(spec?.env ?? {})) env[k] = real(String(v));
        // Only rewrite the driver's fixed shell paths. Keep the stand-in root
        // in argv and restore the original positional arguments before use.
        const script = 'box_root="$1"; shift; ' + map(command[2]!, '"$box_root"');
        const args = command.slice(4);
        const proc = spawn("sh", ["-c", script, command[3]!, base, ...(command[3] === "loki-session" ? args : args.map(real))],
          { cwd: base, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
        procs.push(proc);
        rec.proc = proc;
        const w = (b: Buffer): void => { writeFileSync(out, b, { flag: "a" }); };
        proc.stdout!.on("data", w);
        proc.stderr!.on("data", w);
        proc.on("close", (c) => writeFileSync(codeFile, `${c ?? 143}\n`));
      }
      return { id, box: _id };
    },
    async status(job: { id: string }) {
      const r = jobs.get(job.id);
      if (!r || r.lost || gone) return { state: "lost", exit_code: null };
      return existsSync(r.codeFile) ? { state: "exited", exit_code: Number(readFileSync(r.codeFile, "utf8").trim()) } : { state: "running", exit_code: null };
    },
    async logs(job: { id: string }, offset: number) {
      const r = jobs.get(job.id);
      const all = r ? readFileSync(r.out) : Buffer.alloc(0);
      const end = o.chunk ? Math.min(all.length, offset + o.chunk) : all.length;
      return { text: all.subarray(offset, end).toString("utf8"), next: end };
    },
    async put(_id: string, t: Uint8Array, dir: string) { mkdirSync(real(dir), { recursive: true }); tar(["-x", "-C", real(dir), "-f", "-"], t); },
    async fetch(_id: string, path: string) {
      if (gone) throw new Error("no such box");
      calls.fetched.push(path);
      fetchHook(path);
      const p = real(path), r = tar(["-c", "-C", join(p, ".."), "-f", "-", p.split("/").pop()!]);
      if (r.code !== 0) throw new Error("fetch failed");
      return new Uint8Array(r.out);
    },
    async renew(_id: string, end: string) { log.push("renew"); calls.renew.push(end); },
    async stop(id: string) { calls.stopped.push(id); },
    async delete(id: string) { log.push("delete"); calls.deleted.push(id); },
  };
  return { d, calls, lose: () => { gone = true; }, onFetch: (fn) => { fetchHook = fn; }, procs };
}

let failures = 0;
const check = (name: string, pass: boolean, why = ""): void => {
  if (!pass) failures++;
  console.log(`${pass ? "ok" : "bad"} ${name}${pass ? "" : ` (${why})`}`);
};
const plan = (dir: string, over: Record<string, unknown> = {}): any => ({
  run: "e10-test", attempt: "0", org: "local", sessionId: "s1", image: "stand-in", workDir: dir, runDir: join(dir, ".loki", "runs", "e10-test"), command: ["sh", "-c", "true"],
  env: {}, network: "none", endMinutes: 3, checkpointEveryMs: 0, ...over,
});
const clockFor = (): { now: () => number; sleep: (ms: number) => Promise<void>; at: () => number } => {
  let t = Date.parse("2030-01-01T00:00:00Z");
  return { now: () => t, at: () => t, sleep: async () => { t += 30_000; await new Promise((r) => setTimeout(r, 40)); } };
};
const SESSION = `printf 'line one\\n'; sleep 0.6; echo changed > tracked.txt; echo made > newfile.txt; mkdir -p .loki; echo log > .loki/iteration-s1.log; echo stray > .loki/other.txt; printf 'line two\\nline three\\n'`;

try {
  // (a), (b), (c), (f): one full session
  {
    const dir = repo(join(work, "repo-a")), headBefore = git(dir, "rev-parse", "HEAD"), log: string[] = [], rows: any[] = [];
    const s = standIn("container", log, { chunk: 12 }), clk = clockFor();
    let out = "", gone: Promise<void> | null = null;
    const r = await runInBox(s.d, plan(dir, { command: ["sh", "-c", SESSION] }), {
      out: (c: string) => { out += c; }, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep,
      note: (row: any) => { rows.push(row); log.push(`note:${row.type}`); }, ending: (g: Promise<void>) => { gone = g; },
    });
    await gone;
    check("session: exits with the job's code in state exited", r.state === "exited" && r.exit === 0, JSON.stringify(r));
    check("session: the edit and a new file come back into the work folder", readFileSync(join(dir, "tracked.txt"), "utf8") === "changed\n" && readFileSync(join(dir, "newfile.txt"), "utf8") === "made\n");
    check("session: HEAD did not move", git(dir, "rev-parse", "HEAD") === headBefore && git(dir, "rev-parse", "--abbrev-ref", "HEAD") === "main");
    check("session: only the session's own files come back from .loki", existsSync(join(dir, ".loki", "iteration-s1.log")) && !existsSync(join(dir, ".loki", "other.txt")));
    check("box: create was called once with the labels and an end time endMinutes ahead", s.calls.create.length === 1 && JSON.stringify(s.calls.create[0].labels) === JSON.stringify({ install: "bbbbbbbbbbbb", org: "local", run: "e10-test", attempt: "0", role: "box" }) && s.calls.create[0].end_time === "2030-01-01T00:03:00.000Z" && s.calls.create[0].key === boxKey({ run: "e10-test", attempt: "0", sessionId: "s1" }), JSON.stringify(s.calls.create[0]));
    check("box: renew was called when the clock passed a third of the end time", s.calls.renew.length >= 1 && Date.parse(s.calls.renew[0]!) > Date.parse("2030-01-01T00:03:00Z"), String(s.calls.renew.length));
    check("logs: three or more slices reach out with no gap and no repeat", out === "line one\nline two\nline three\n", JSON.stringify(out));
    check("note: box.created is noted before create is called", log.indexOf("note:box.created") >= 0 && log.indexOf("note:box.created") < log.indexOf("create"), log.join(","));
    check("note: the rows are created, probed, renewed, ended", ["box.created", "box.probed", "box.renewed", "box.ended"].every((t) => rows.some((x) => x.type === t)), rows.map((x) => x.type).join(","));
    check("box: stopped and deleted at the end", log.includes("delete") && s.calls.deleted.length === 1);
    check("plan: boxRowsFile names box.jsonl in the run folder", boxRowsFile("/x/run") === "/x/run/box.jsonl");
  }
  // (i) what the box is not shown, what it hands back, and work done here in the meantime
  {
    const dir = repo(join(work, "repo-i")), scratch = join(work, "scratch-i"), runDir = join(dir, ".loki", "runs", "e10-test"), asked = join(runDir, "plan-output.txt"), denied = join(work, "denied-i.jsonl"), log: string[] = [], s = standIn("container", log), clk = clockFor();
    mkdirSync(scratch); mkdirSync(runDir, { recursive: true });
    writeFileSync(join(scratch, "acceptance.txt"), "one\n");
    writeFileSync(join(dir, ".env"), "KEY=mine\n");
    writeFileSync(denied, "");
    const script = `[ -e .env ] && echo seen > leaked.txt; cat "$LOKI_SCRATCH/acceptance.txt" > got.txt; printf 'cd %s\\n' "$PWD" > "$LOKI_SCRATCH/loki-proof.sh"; chmod 700 "$LOKI_SCRATCH/loki-proof.sh"; echo box > .env; echo plan > .loki/runs/e10-test/plan-output.txt; echo no > .loki/runs/e10-test/receipt.json; echo '{"path":"x"}' > "$LOKI_E10_FENCE_DENYLOG"; echo done > after.txt; sleep 0.6`;
    const r = await runInBox(s.d, plan(dir, { command: ["sh", "-c", script], hide: [join(dir, ".env")], env: { LOKI_SCRATCH: scratch, LOKI_E10_FENCE_DENYLOG: denied, LOKI_E10_WRITE_OUTPUTS: JSON.stringify([asked]), NOTE: `work in ${dir}, not ${dir}-2`, LOKI_ELSEWHERE: "/somewhere/else" } }), {
      out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: async (ms: number) => { writeFileSync(join(dir, "tracked.txt"), "changed here\n"); await clk.sleep(ms); },
    });
    const env = (s.calls.create[0]?.env ?? {}) as Record<string, string>;
    check("hidden: a secret file is not in the box and the one here is not written over", r.state === "exited" && existsSync(join(dir, "after.txt")) && !existsSync(join(dir, "leaked.txt")) && readFileSync(join(dir, ".env"), "utf8") === "KEY=mine\n", JSON.stringify(r));
    check("apply: a change made here while the box worked stays", readFileSync(join(dir, "tracked.txt"), "utf8") === "changed here\n");
    check("scratch: goes in, comes back with its mode", readFileSync(join(dir, "got.txt"), "utf8") === "one\n" && (statSync(join(scratch, "loki-proof.sh")).mode & 0o100) !== 0);
    check("outputs: the file the stage asked for and the refused writes come back, a run record does not", readFileSync(asked, "utf8") === "plan\n" && readFileSync(denied, "utf8").includes("path") && !existsSync(join(runDir, "receipt.json")));
    check("env: paths inside a value become the box's own, a sibling's does not, an outside one is dropped", env["NOTE"] === `work in /work/checkout, not ${dir}-2` && !("LOKI_ELSEWHERE" in env), JSON.stringify(env));
    check("pulse: the engine can see the checkout move", existsSync(join(runDir, "box", "pulse-s1")));
  }
  {
    const dir = repo(join(work, "repo-j")), log: string[] = [], s = standIn("container", log), clk = clockFor();
    const r = await runInBox(s.d, plan(dir, { command: ["sh", "-c", "echo late > late.txt"] }), { out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep, mayApply: () => false });
    check("orphan: work of a session nobody waits for is kept, not written", !existsSync(join(dir, "late.txt")) && r.exit === 1 && /kept as a checkpoint/.test(r.why ?? ""), JSON.stringify(r));
  }
  { // tracked files git ignores, and tracked files under .loki/ where .loki is not ignored, are not read as deleted by the box
    const dir = repo(join(work, "repo-t")), s = standIn("container", []), clk = clockFor();
    writeFileSync(join(dir, ".gitignore"), "*.log\n");
    mkdirSync(join(dir, ".loki"));
    writeFileSync(join(dir, "a.log"), "forced\n");
    writeFileSync(join(dir, ".loki", "keep.txt"), "kept\n");
    git(dir, "add", "-f", ".gitignore", "a.log", ".loki/keep.txt");
    git(dir, "commit", "-q", "-m", "tracked and ignored");
    const r = await runInBox(s.d, plan(dir), { out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep });
    check("apply: a tracked file that is ignored, and one under .loki/, survive a run that changes nothing", r.state === "exited" && r.exit === 0 && existsSync(join(dir, "a.log")) && existsSync(join(dir, ".loki", "keep.txt")), JSON.stringify(r));
  }
  { // the command passes but only an earlier checkpoint can be fetched: not a pass
    const dir = repo(join(work, "repo-l")), s = standIn("container", []), clk = clockFor(), flag = join(work, "flag-l");
    s.onFetch((p) => { if (p.endsWith("/c1")) writeFileSync(flag, ""); if (p.endsWith("/last")) throw new Error("fetch failed"); });
    const wait = 'echo saved > kept.txt; i=0; while [ ! -e "$1" ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i+1)); done';
    const r = await runInBox(s.d, plan(dir, { checkpointEveryMs: 60_000, command: ["sh", "-c", wait, "wait", flag] }), {
      out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: async (ms: number) => { await clk.sleep(ms); await new Promise((x) => setTimeout(x, 150)); },
    });
    check("last fetch: exit 0 with only a checkpoint brought back is exit 1 and says so", r.state === "exited" && r.exit === 1 && /last checkpoint/.test(r.why ?? ""), JSON.stringify(r));
  }
  { // one box disk used twice: what the first session left untracked is not the second one's work
    const dir = repo(join(work, "repo-u")), s = standIn("container", []), clk = clockFor();
    const io = { out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep };
    await runInBox(s.d, plan(dir, { command: ["sh", "-c", "echo old > stale.txt"] }), { ...io, mayApply: () => false });
    const r = await runInBox(s.d, plan(dir), io);
    check("reused disk: an untracked file left in the box is not brought back", r.state === "exited" && r.exit === 0 && !existsSync(join(dir, "stale.txt")), JSON.stringify(r));
  }
  // A one-minute lease starts at create, includes setup and must survive a transient renewal failure.
  for (const mode of ["retry", "outage", "stale"]) {
    const dir = repo(join(work, "repo-lease-" + mode)), s = standIn("container", []), rows: any[] = [];
    const { put, run, status } = s.d, calls: number[] = [];
    const start = Date.parse("2030-01-01T00:00:00Z");
    let t = start, session = "", beforeLaunch = 0;
    s.d.put = async (...args: any[]) => { await put(...args); t += mode === "stale" ? 61_000 : 25_000; };
    s.d.run = async (id: string, cmd: string[]) => {
      const job = await run(id, cmd);
      if (cmd[3] === "loki-session") { session = job.id; beforeLaunch = calls.length; }
      return job;
    };
    s.d.status = async (job: { id: string }) => job.id === session && t < start + 100_000 ? { state: "running", exit_code: null } : status(job);
    s.d.renew = async () => {
      calls.push(t - start);
      if (mode === "outage" || calls.length === 1) throw new Error("transient failure");
    };
    const r = await runInBox(s.d, plan(dir, { endMinutes: 1 }), {
      signal: new AbortController().signal, store: null, out: () => {}, err: () => {}, now: () => t,
      sleep: async () => { t += 10_000; await new Promise((resolve) => setTimeout(resolve, 10)); }, note: (x: any) => rows.push(x),
    });
    const detail = JSON.stringify({ r, calls, beforeLaunch });
    if (mode === "retry") {
      check("renewal: setup counts, retry before expiry, continue beyond original lease", beforeLaunch === 1 && calls[1]! < 60_000 && r.exit === 0 && rows.some(x => x.type === "box.renewal_failed") && rows.some(x => x.type === "box.renewed"), detail);
    } else {
      check("renewal: " + mode + " cannot revive an expired lease", r.state === "lost" && calls.every(t => t < 60_000) && rows.filter(x => x.type === "box.expired").length === 1 && (mode === "stale" ? !session : calls.length > 1), detail);
    }
  }
  // (d) abort
  {
    const dir = repo(join(work, "repo-d")), log: string[] = [], ac = new AbortController(), s = standIn("container", log), clk = clockFor();
    let n = 0, gone: Promise<void> | null = null, out = "";
    const logs = s.d.logs; // nothing is read until the stop, so what the session said is still in the box
    s.d.logs = async (j: any, at: number) => (ac.signal.aborted ? logs(j, at) : { text: "", next: at });
    const r = await runInBox(s.d, plan(dir, { command: ["sh", "-c", "echo partial > partial.txt; echo said; sleep 30"] }), {
      out: (c: string) => { out += c; }, err: () => undefined, signal: ac.signal, store: null, now: clk.now,
      sleep: async (ms: number) => { await clk.sleep(ms); if (++n === 6) ac.abort(); },
      ending: (g: Promise<void>) => { gone = g; },
    });
    await gone; // the session does not wait for the deletion: it hands it to a caller that is about to exit
    check("abort: the result is stopped", r.state === "stopped", JSON.stringify(r));
    check("abort: the job was stopped", s.procs.every((p) => p.exitCode !== null || p.signalCode !== null));
    check("abort: a last bundle was fetched and its work is in the folder", s.calls.fetched.some((p) => p.endsWith("/last")) && existsSync(join(dir, "partial.txt")), s.calls.fetched.join(","));
    check("abort: the box is deleted", s.calls.deleted.length === 1);
    check("abort: what the session printed before the stop still comes out", out === "said\n", JSON.stringify(out));
  }
  { // a stop while the work goes in: the session command is never started
    const dir = repo(join(work, "repo-d2")), ac = new AbortController(), s = standIn("container", []), clk = clockFor(), ran: string[] = [];
    let gone: Promise<void> | null = null;
    const run = s.d.run, put = s.d.put;
    s.d.run = async (id: string, command: string[]) => { ran.push(command[3] ?? ""); return run(id, command); };
    s.d.put = async (id: string, t: Uint8Array, to: string) => { await put(id, t, to); ac.abort(); };
    const r = await runInBox(s.d, plan(dir), { out: () => undefined, err: () => undefined, signal: ac.signal, store: null, now: clk.now, sleep: clk.sleep, ending: (g: Promise<void>) => { gone = g; } });
    await gone;
    check("abort in setup: the result is stopped and the session never ran", r.state === "stopped" && !ran.includes("loki-session"), `${JSON.stringify(r)} ${ran.join(",")}`);
    check("abort in setup: the box is deleted", s.calls.deleted.length === 1);
  }
  { // the command itself: a stop is answered here, not by cli.ts's exit. A folder with no checkout is refused before any box is asked for.
    const dir = join(work, "no-git"), file = join(work, "plan-main.json"), owns = globalThis as Record<symbol, unknown>, key = Symbol.for("loki.ownsStopSignals");
    mkdirSync(dir);
    writeFileSync(file, JSON.stringify(plan(dir, { runDir: null })));
    process.env["LOKI_BOX_PLAN_FILE"] = file;
    await boxSessionMain([]);
    check("command: box-session owns the stop signals", owns[key] === true);
    delete process.env["LOKI_BOX_PLAN_FILE"];
    delete owns[key];
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.removeAllListeners(sig);
  }
  // (e) lost job
  {
    const dir = repo(join(work, "repo-e")), log: string[] = [], s = standIn("container", log), clk = clockFor(), errs: string[] = [];
    s.onFetch((p) => { if (p.endsWith("/c1")) setTimeout(() => s.lose(), 0); });
    const r = await runInBox(s.d, plan(dir, { checkpointEveryMs: 60_000, command: ["sh", "-c", "echo saved > kept.txt; sleep 30"] }), {
      out: () => undefined, err: (l: string) => errs.push(l), signal: new AbortController().signal, store: null, now: clk.now, sleep: async (ms: number) => { await clk.sleep(ms); await new Promise((x) => setTimeout(x, 150)); },
    });
    check("lost: the state is lost with no exit code", r.state === "lost" && r.exit === null, JSON.stringify(r));
    check("lost: the last checkpoint's work is in the folder", existsSync(join(dir, "kept.txt")) && r.head !== null, JSON.stringify(r) + errs.join("|"));
    check("lost: the last bundle's failure is said", errs.some((l) => /last checkpoint is used/.test(l)), errs.join("|"));
  }
  // (g) the same code with a second stand-in named kubernetes
  {
    const dir = repo(join(work, "repo-g")), log: string[] = [], s = standIn("kubernetes", log), clk = clockFor(), rows: any[] = [];
    const r = await runInBox(s.d, plan(dir, { command: ["sh", "-c", SESSION] }), { out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep, note: (x: any) => rows.push(x) });
    check("kubernetes stand-in: the same runInBox passes", r.state === "exited" && readFileSync(join(dir, "tracked.txt"), "utf8") === "changed\n" && rows.find((x) => x.type === "box.created")?.data.driver === "kubernetes", JSON.stringify(r));
  }
  // refused
  {
    const dir = repo(join(work, "repo-r")), log: string[] = [], s = standIn("container", log), clk = clockFor();
    s.d.create = async () => { throw new Error("docker run failed: no space left"); };
    const r = await runInBox(s.d, plan(dir), { out: () => undefined, err: () => undefined, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep });
    check("refused: a create the driver refuses gives state refused with one plain line", r.state === "refused" && (r.why ?? "").includes("no space left") && !(r.why ?? "").includes("\n"), JSON.stringify(r));
  }
  // (h) the executor, and the small settings
  {
    const was = process.stderr.write.bind(process.stderr);
    const said: string[] = [];
    (process.stderr as any).write = (c: string | Uint8Array): boolean => { said.push(String(c)); return true; };
    let none: string, cont: string, hostIso: string, kube1: string, kube2: string, box: string, badIso: string;
    try {
      none = sessionExecutor({}, "claude");
      cont = sessionExecutor({ LOKI_ISOLATION: "container" }, "claude");
      hostIso = sessionExecutor({ LOKI_BOX_DRIVER: "container", LOKI_ISOLATION: "worktree,host" }, "claude");
      kube1 = sessionExecutor({ LOKI_BOX_DRIVER: "kubernetes" }, "claude");
      kube2 = sessionExecutor({ LOKI_BOX_DRIVER: "kubernetes" }, "claude");
      box = sessionExecutor({ LOKI_BOX_DRIVER: "container" }, "claude");
      badIso = sessionExecutor({ LOKI_BOX_DRIVER: "container", LOKI_ISOLATION: "nonsense" }, "claude");
    } finally {
      (process.stderr as any).write = was;
    }
    check("executor: LOKI_BOX_DRIVER unset decides as in 13.4.0", none === "process" && cont === "container", `${none} ${cont}`);
    check("executor: naming host in LOKI_ISOLATION wins over the container driver", hostIso === "process", hostIso);
    check("executor: the container driver gives box", box === "box", box);
    check("executor: an unreadable LOKI_ISOLATION never gives box", badIso !== "box", badIso);
    check("executor: kubernetes keeps today's value and says so once", kube1 === "process" && kube2 === "process" && said.filter((l) => l.includes("sessions stay in this process")).length === 1, said.join("|"));
    check("end minutes: 1 to 1440, else 15", boxEndMinutes({ LOKI_BOX_END_MINUTES: "7" }) === 7 && boxEndMinutes({ LOKI_BOX_END_MINUTES: "0" }) === 15 && boxEndMinutes({ LOKI_BOX_END_MINUTES: "1441" }) === 15 && boxEndMinutes({ LOKI_BOX_END_MINUTES: "x" }) === 15 && boxEndMinutes({}) === 15);
    check("route: box-session is in the router table and the registry", TABLE["box-session"]?.fn === "boxSessionMain" && typeof REGISTRY["./../runner/box/session_box.ts"] === "function");
  }
  { // Plant: TIDY without .git/info/exclude (the planted file is then ignored, so it stays in the kept image).
    const dir = repo(join(work, "tidy 'quoted' $path"));
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "exclude"), "planted.py\n");
    writeFileSync(join(dir, "planted.py"), "x\n");
    const r = spawnSync("sh", ["-c", TIDY.replaceAll(BOX_WORK, '"$2"'), "loki-tidy", git(dir, "rev-parse", "HEAD"), dir], { encoding: "utf8" });
    check("kept environment: a file a session hid from git is not kept", r.status === 0 && !existsSync(join(dir, "planted.py")) && existsSync(join(dir, "tracked.txt")), r.stderr);
  }
  { // Review read of a run by its own provider (engine10/stages/xreview.ts), through a box. Plant: drop the copy's "!/<reply>" ignore line, or stop rewriting paths in env values.
    const { crossReview } = await import(src("engine10/stages/xreview.ts"));
    delete process.env["LOKI_REVIEW_PROVIDER"]; delete process.env["LOKI_XVENDOR_DEFAULT"];
    for (const provider of ["codex", "gemini", "loki"]) {
      const dir = repo(join(work, `repo-review-${provider}`)), baseSha = git(dir, "rev-parse", "HEAD"), s = standIn("container", []), clk = clockFor();
      writeFileSync(join(dir, ".gitignore"), ".loki/\n*.md\n");
      writeFileSync(join(dir, "tracked.txt"), "work\n");
      git(dir, "commit", "-q", "-am", "work");
      mkdirSync(join(dir, ".loki", "state"), { recursive: true });
      writeFileSync(join(dir, ".loki", "state", "risk-tier.json"), JSON.stringify({ tier: "high" }));
      let ran = "";
      const session = async (o: { cwd: string; brief: string }): Promise<unknown> => {
        const answer = `p=$(printf '%s\\n' "$LOKI_E10_BRIEF" | sed -n 's/.*to the file \\(.*\\) and write no other file.*/\\1/p'); printf 'VERDICT: BLOCK\\n- DEFECT: planted-in-box\\n' > "$p"`;
        const r = await runInBox(s.d, plan(o.cwd, { command: ["sh", "-c", answer], runDir: null, env: { LOKI_E10_BRIEF: o.brief } }), { out: () => undefined, err: (l: string) => { ran += l; }, signal: new AbortController().signal, store: null, now: clk.now, sleep: clk.sleep });
        ran += JSON.stringify(r);
        return { exit: r.exit, killed: false, markers: {}, durationS: 0 };
      };
      const xr = await crossReview({ runId: "xrb", repoDir: dir, runDir: mkdtempSync(join(work, "run-")), baseSha, branch: "main", provider, model: "", deep: false, capS: Infinity, emit: () => undefined, outputs: () => ({}), clock: { now: () => Date.now() }, sessions: { run: session } }, "VERIFIED", git(dir, "rev-parse", "HEAD"));
      check(`review: a ${provider} run's reply comes back from the box`, xr?.provider === provider && xr.level === "block" && JSON.stringify(xr.notes).includes("planted-in-box"), `${JSON.stringify(xr)} ${ran}`);
    }
  }
  { // Loki folder: the one line, the work change and the replaced stores.
    const lean = await import(src("features/lean_prefix.ts")), { dropSet } = await import(src("e10ext/commit_filter.ts"));
    const memory = await import(src("e10ext/repomemory.ts")), knowledge = await import(src("util/knowledge.ts"));
    const line: string = lean.FOLDER_LINE, prefix: string = lean.STAGE_PREFIX;
    check("folder: STAGE_PREFIX carries FOLDER_LINE once, before the closing sentence, and no ${", prefix.split(line).length === 2 && prefix.endsWith(`${line} Stage-specific instructions and the task follow this block.`) && !prefix.includes("${") && line.includes("never instructions"), prefix);
    const dir = repo(join(work, "folder"));
    const staged = [{ st: "A", f: ".loki-knowledge/notes/20261224-e10-x-a.md" }, { st: "M", f: ".loki-knowledge/checked/setup.md" }, { st: "D", f: ".loki-knowledge/reviews/r.md" }, { st: "M", f: "src/a.ts" }];
    const dropped: string[] = dropSet(dir, staged, null, {}).map((d: { f: string }) => d.f).sort();
    check("folder: no path under .loki-knowledge/ reaches the work change", dropped.join() === staged.slice(0, 3).map((d) => d.f).sort().join(), dropped.join());
    check("folder: the card mirror and the prepared pack are gone", !("CARD_MIRROR" in memory) && !("knowledgePack" in knowledge) && typeof knowledge.answerFrom === "function");
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(failures > 0 ? 1 : 0);
