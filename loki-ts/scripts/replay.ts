// Replays stored run folders through one exported function and prints what it returns. No model, no network, and the run folders are never written:
// the function gets copies in a temp folder, sockets and fetch throw, PATH holds only the system folders without gh and the agents, and HOME and every key are gone.
//   bun loki-ts/scripts/replay.ts <module>#<export> <run folder>... [--args a,b,c] [--outcomes <outcomes.jsonl>]
// <module> is relative to loki-ts/src ("engine10/hold_labels.ts#runResultOf"). --args names what to pass, in order (default: run). Of the last run folder:
//   run          { runId, dir, events, receipt, mergeState }
//   dir runId events receipt mergeState outcome verdict
//   file:<name>  a file of the folder, parsed when it is JSON
// Of all of them together: runs (the folders), work (util/work_record.ts workOf: the change the last folder worked for)
// Literals: json:<value> (no comma in it; use @<file> for a longer one)
// Example, what a third start on the issue of two stored runs would do:
//   bun loki-ts/scripts/replay.ts util/work_record.ts#nextStep <run 1> <run 2> --args work,json:{}
// Exit 0 printed, 1 the function threw, 2 usage, 3 a run folder changed while it ran. New file: scripts/measure-run.sh reads another log (the old runner's).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const usage = (why: string): never => { process.stderr.write(`replay: ${why}\nusage: bun loki-ts/scripts/replay.ts <module>#<export> <run folder>... [--args a,b,c] [--outcomes <file>]\n`); process.exit(2); };
const stamp = (dir: string): string => { const h = createHash("sha256"); for (const f of (readdirSync(dir, { recursive: true }) as string[]).sort()) { const s = lstatSync(join(dir, f)); h.update(`${f}\0${s.mode}\0`); if (s.isFile()) h.update(readFileSync(join(dir, f))); } return h.digest("hex"); };

const CHILD = "--in-child", SYSTEM = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"], KEPT_OUT = ["gh", "claude", "codex", "opencode", "gemini"];
if (process.argv[2] !== CHILD) {
  const [target, ...rest] = process.argv.slice(2), dirs: string[] = []; let args = "run", outcomes = "";
  for (let i = 0; i < rest.length; i++) { if (rest[i] === "--args") args = rest[++i] ?? ""; else if (rest[i] === "--outcomes") outcomes = resolve(rest[++i] ?? ""); else dirs.push(resolve(rest[i]!)); }
  if (!target?.includes("#") || !dirs.length || !args) usage("need a function and a run folder");
  for (const d of dirs) if (!existsSync(join(d, "events.jsonl"))) usage(`${d} is not a run folder (no events.jsonl)`);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loki-replay-"))), before = dirs.map(stamp); let rc = 1;
  try {
    const copies = dirs.map((d, i) => { const c = join(tmp, "runs", String(i), basename(d)); cpSync(d, c, { recursive: true }); return c; });
    // on many Linux machines gh is a system tool: then the function gets links to the other system tools instead
    let path = SYSTEM;
    if (SYSTEM.some((d) => KEPT_OUT.some((n) => existsSync(join(d, n))))) {
      const bin = join(tmp, "bin"); mkdirSync(bin);
      for (const d of SYSTEM) if (existsSync(d)) for (const n of readdirSync(d)) if (!KEPT_OUT.includes(n) && !existsSync(join(bin, n))) try { symlinkSync(join(d, n), join(bin, n)); } catch { /* the folder before had it */ }
      path = [bin];
    }
    const env = { PATH: path.join(":"), HOME: join(tmp, "home"), TMPDIR: tmp, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", LOKI_TELEMETRY_DISABLED: "true", DO_NOT_TRACK: "1", LOKI_NO_UPDATE_CHECK: "1" };
    rc = spawnSync(process.execPath, [import.meta.path, CHILD, target!, args, outcomes, ...copies], { env, cwd: tmp, stdio: ["ignore", "inherit", "inherit"] }).status ?? 1;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  dirs.forEach((d, i) => { if (stamp(d) !== before[i]) { process.stderr.write(`replay: ${d} changed while the function ran\n`); rc = 3; } });
  process.exit(rc);
}

const [target, args, outcomes, ...dirs] = process.argv.slice(3) as [string, string, string, ...string[]], [mod, name] = target.split("#") as [string, string], dir = dirs.at(-1)!;
const noNet = (): never => { throw new Error("replay: no network in a replay"); };
globalThis.fetch = noNet as unknown as typeof fetch; Socket.prototype.connect = noNet as unknown as Socket["connect"];
const src = join(dirname(import.meta.path), "..", "src"), { readEvents } = await import(join(src, "engine10/events.ts")) as typeof import("../src/engine10/events.ts");
const hold = await import(join(src, "engine10/hold_labels.ts")) as typeof import("../src/engine10/hold_labels.ts"), wr = await import(join(src, "util/work_record.ts")) as typeof import("../src/util/work_record.ts");
const events = readEvents(join(dir, "events.jsonl")), receipt = hold.readReceiptJson(join(dir, "receipt.json")), mergeState = hold.readMergeState(dir), runId = basename(dir);
const last = events.findLast((e) => e.type === "run.completed")?.data, text = (f: string): string => readFileSync(f, "utf8"), parsed = (t: string): unknown => { try { return JSON.parse(t); } catch { return t; } };
const work = (): unknown => {
  const ref = wr.workRefOfRun(events); if (!ref) throw new Error("the last run's log has no change id");
  const oc = new Map((outcomes ? text(outcomes).split("\n").filter(Boolean) : []).map((l) => { const o = JSON.parse(l) as import("../src/util/repo_record.ts").RunOutcome; return [o.run_id, o] as const; }));
  return wr.workOf(ref, dirs.map((folder) => ({ folder })), oc);
};
const value = (a: string): unknown => {
  if (a.startsWith("json:")) return JSON.parse(a[5] === "@" ? text(a.slice(6)) : a.slice(5));
  if (a.startsWith("file:")) return parsed(text(join(dir, a.slice(5))));
  const known: Record<string, () => unknown> = { run: () => ({ runId, dir, events, receipt, mergeState }), dir: () => dir, runId: () => runId, events: () => events, receipt: () => receipt, mergeState: () => mergeState, outcome: () => last?.["outcome"] ?? last?.["verdict"] ?? null, verdict: () => receipt?.["verdict"] ?? last?.["verdict"] ?? null, runs: () => dirs, work };
  return (known[a] ?? usage(`unknown argument "${a}"`))();
};
const f = (await import(join(src, mod)) as Record<string, unknown>)[name]; if (typeof f !== "function") usage(`${mod} exports no function ${name}`);
const out: unknown = await (f as (...x: unknown[]) => unknown)(...args.split(",").map(value));
process.stdout.write(`${typeof out === "string" ? out : JSON.stringify(out, (_k, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v), 2) ?? "undefined"}\n`);
process.exit(0);
