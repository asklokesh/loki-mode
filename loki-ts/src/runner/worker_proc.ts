// Worker process control for the Loki 10 supervisor (extracted verbatim from engine10/supervisor.ts, CAP-1131):
// spawn the worker in its own process group, drain its stdout, and kill the group on a backstop or stop.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { join, resolve } from "node:path";
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, lstatSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { HANDED_FD_ENV } from "../util/credential_env.ts";
import { providerCause } from "./retry_class.ts";
import { armTimer, hangSampleS, hangWatchS } from "../engine10/types.ts";
import { cmpVersion } from "../commands/doctor.ts";
import { createSuspendClock, sessionKillsS, stallThresholdS } from "./watchdog.ts";

const CANCEL_GRACE_MS = Number(process.env["LOKI_E10_CANCEL_GRACE_MS"]) > 0 ? Number(process.env["LOKI_E10_CANCEL_GRACE_MS"]) : 10000; // SIGINT/SIGTERM: time the worker gets to stop sessions and record usage before SIGKILL
const DRAIN_MS = 2000; // after the worker exits, how long P0 waits for stdout to drain before closing it
export function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { /* group already gone */ }
}
const KILL_GRACE_MS = 2000; // ENGINE.md section 10: SIGKILL 2s after SIGTERM
/** A box session told to stop fetches its last work first (runner/box/session_box.ts), so it gets longer. */
export const BOX_KILL_GRACE_MS = 120_000;
// SIGTERM now, SIGKILL after the grace, against the whole group; shared by the limit timeout and an external abort.
export function killGroupWithGrace(pgid: number | undefined, graceMs = KILL_GRACE_MS): void {
  if (!pgid) return;
  const send = (signal: NodeJS.Signals) => { try { process.kill(-pgid, signal); } catch { /* already exited */ } };
  send("SIGTERM");
  // Re-check before SIGKILL: a group that is gone may have its pgid reused by an unrelated process.
  const t = setTimeout(() => { try { process.kill(-pgid, 0); } catch { return; } send("SIGKILL"); }, graceMs);
  if (graceMs > KILL_GRACE_MS) t.unref(); // a long wait never keeps this process alive
}
/** On a child's exit, reap its own group (recorded pgid only) when anything is still alive in it; onReap runs first, only then. */
export function reapLiveGroup(pgid: number | undefined, onReap: () => void): void {
  if (!pgid) return;
  try { process.kill(-pgid, 0); } catch { return; }
  onReap();
  killGroupWithGrace(pgid);
}
// ---- HUNG-NOT-SLOW: tell a command that stopped working from one that is only slow (plan honest-label section 2). One judge, over one process group Loki recorded. ----
// A command is hung only when, over a whole stretch, it printed no byte, its tree used under 1 s of processor time, no process of the tree started, ended or ran,
// and nothing it waits on can be named as alive. It is never a time limit: a command that works is left alone at any age. Every reading that fails is "unsure".
export type HangVerdict = { state: "working" } | { state: "unsure"; waiting_on: string } | { state: "hung"; waiting_on: string | null; idle_s: number };
export interface HungInfo { waiting_on: string | null; idle_s: number }
export interface TreeSample { at: number; pids: number[]; cpuS: number; running: boolean; bytes: number }
interface HangKit {
  sampleTree(pgid: number, bytes: number): TreeSample | null;
  descendants(pid: number): number[];
  namedWaits(pids: readonly number[]): string[] | null;
  judgeHang(samples: readonly (TreeSample | null)[], waits: readonly string[] | null, stretchS: number): HangVerdict;
  guard(o: { pgid: number | undefined; bytes: () => number; stretchS: number; sampleS: number; onHung: (v: { waiting_on: string | null; idle_s: number }) => void; onUnsure?: (waiting_on: string) => void; onWatchUnsure?: (waiting_on: string) => void }): () => void;
}
/** The whole judge as ONE function that names nothing outside itself: the sync launcher of util/check_result.ts runs the very same text (HANG_KIT_SRC) inside its own process, which cannot import
 *  this file once Loki is bundled, so there is one copy of the rules, not two. `req` is the module loader (require). Wait names carry a prefix: "cover:" (leave it alone), "unsure:" (left alone, named), "hung:" (names why it is hung). */
function hangKit(req: (m: string) => any): HangKit { // eslint-disable-line @typescript-eslint/no-explicit-any
  const cp = req("node:child_process"), fs = req("node:fs");
  const sh = (cmd: string, args: string[]): { out: string; status: number | null } | null => {
    try { const r = cp.spawnSync(cmd, args, { encoding: "utf8", timeout: 8000, maxBuffer: 64 * 1024 * 1024 }); return r.error ? null : { out: String(r.stdout ?? ""), status: r.status }; } catch { return null; }
  };
  const seconds = (t: string): number => { // [[dd-]hh:]mm:ss[.cc]
    const m = /^(?:(\d+)-)?([\d:]+)(?:\.(\d+))?$/.exec(t.trim()); if (!m) return NaN;
    const p = m[2]!.split(":").map(Number); let v = 0; for (const x of p) v = v * 60 + x;
    return v + (m[1] ? Number(m[1]) * 86400 : 0) + (m[3] ? Number("0." + m[3]) : 0);
  };
  interface Row { pid: number; ppid: number; pgid: number; state: string; cpu: number }
  let tick: number | null = null;
  const clk = (): number => { if (tick === null) { const r = sh("getconf", ["CLK_TCK"]); const n = r ? Number(r.out.trim()) : NaN; tick = Number.isFinite(n) && n > 0 ? n : 100; } return tick; };
  const table = (): Row[] | null => {
    if (process.platform === "linux") {
      try {
        const out: Row[] = [];
        for (const d of fs.readdirSync("/proc") as string[]) {
          if (!/^\d+$/.test(d)) continue;
          try { const t = fs.readFileSync(`/proc/${d}/stat`, "utf8") as string, f = t.slice(t.lastIndexOf(")") + 2).split(" "); out.push({ pid: Number(d), ppid: Number(f[1]), pgid: Number(f[2]), state: f[0]!, cpu: (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) / clk() }); } catch { /* it ended */ }
        }
        return out.length ? out : null;
      } catch { return null; }
    }
    const r = sh("ps", ["-A", "-o", "pid=,ppid=,pgid=,state=,time="]); if (!r || r.status !== 0) return null;
    const out: Row[] = [];
    for (const l of r.out.split("\n")) { const f = l.trim().split(/\s+/); if (f.length < 5) continue; const cpu = seconds(f[4]!); if (!Number.isFinite(cpu)) return null; out.push({ pid: Number(f[0]), ppid: Number(f[1]), pgid: Number(f[2]), state: f[3]!, cpu }); }
    return out.length ? out : null;
  };
  const sampleTree = (pgid: number, bytes: number): TreeSample | null => {
    const t = table(); if (!t) return null;
    const mine = new Set<number>(t.filter((r) => r.pgid === pgid).map((r) => r.pid)); if (mine.size === 0) return null;
    for (let grew = true; grew;) { grew = false; for (const r of t) if (!mine.has(r.pid) && mine.has(r.ppid)) { mine.add(r.pid); grew = true; } }
    const rows = t.filter((r) => mine.has(r.pid));
    return { at: Date.now(), pids: rows.map((r) => r.pid).sort((a, b) => a - b), cpuS: rows.reduce((a, r) => a + r.cpu, 0), running: rows.some((r) => "RDU".includes(r.state[0] ?? "")), bytes };
  };
  const descendants = (pid: number): number[] => {
    const t = table(); if (!t) return [];
    const mine = new Set<number>([pid]);
    for (let grew = true; grew;) { grew = false; for (const r of t) if (!mine.has(r.pid) && mine.has(r.ppid)) { mine.add(r.pid); grew = true; } }
    mine.delete(pid); return [...mine];
  };
  const durS = (w: string): number => { // sleep and timeout arguments: a number, with s m h d on GNU; infinity and the rest give no cover
    const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(w); if (!m) return NaN; return Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2]!]!;
  };
  const loopback = (h: string): boolean => /^(127\.|\[?::1\]?$|\[?::ffff:127\.)/i.test(h);
  const WATCHER = /(?:^|\s)--watch(?:All)?(?:=(?!false|0)\S*)?(?=\s|$)|\bnodemon\b|\bfswatch\b|\binotifywait\b|\bwatchman\b|\b(?:tsc|tsup|esbuild|vite|vitest|jest|webpack|sass|nodemon)\b[^|;&]*\s-w(?=\s|$)/;
  const splitHP = (a: string): [string, string] => { const i = a.lastIndexOf(":"); return [a.slice(0, i), a.slice(i + 1)]; };
  /** ps view: sleeps and timeouts that still have time, and a watcher's command line. */
  const byCommand = (pids: readonly number[]): { waits: string[]; watchers: Set<number> } | null => {
    const r = sh("ps", ["-o", "pid=,etime=,command=", "-p", pids.join(",")]); if (!r || (r.status !== 0 && r.status !== 1)) return null;
    const waits: string[] = [], watchers = new Set<number>();
    for (const l of r.out.split("\n")) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(l); if (!m) continue;
      const words = m[3]!.trim().split(/\s+/), prog = (words[0] ?? "").split("/").pop() ?? "", age = seconds(m[2]!);
      if (WATCHER.test(m[3]!)) watchers.add(Number(m[1]));
      let want = NaN;
      if (prog === "sleep") { const a = words.slice(1).map(durS); want = a.length && a.every(Number.isFinite) ? a.reduce((x, y) => x + y, 0) : NaN; }
      else if (prog === "timeout" || prog === "gtimeout") { const rest = words.slice(1); let i = 0; while (i < rest.length && rest[i]!.startsWith("-")) i += /^(-s|-k|--signal|--kill-after)$/.test(rest[i]!) ? 2 : 1; want = rest[i] === undefined ? NaN : durS(rest[i]!); }
      if (Number.isFinite(want) && Number.isFinite(age) && age < want) waits.push(`cover:${prog} ${Math.ceil(want - age)} s left`);
    }
    return { waits, watchers };
  };
  /** lsof view (macOS): sockets whose other end is outside the tree, and kqueue holders. */
  const byLsof = (pids: readonly number[], inTree: ReadonlySet<number>): { waits: string[]; kq: Set<number> } | null => {
    const r = sh("lsof", ["-nP", "-a", "-p", pids.join(","), "-d", "0-65535", "-F", "pftPnTd"]); if (!r || (r.status !== 0 && r.status !== 1)) return null;
    interface F { pid: number; fd: number; type: string; name: string; dev: string; st: string }
    const fl: F[] = []; let pid = 0, cur: F | null = null;
    for (const l of r.out.split("\n")) {
      const c = l[0], v = l.slice(1);
      if (c === "p") pid = Number(v);
      else if (c === "f") { cur = { pid, fd: Number(v), type: "", name: "", dev: "", st: "" }; fl.push(cur); }
      else if (!cur) continue;
      else if (c === "t") cur.type = v; else if (c === "n") cur.name = v; else if (c === "d") cur.dev = v; else if (c === "T" && v.startsWith("ST=")) cur.st = v.slice(3);
    }
    const waits: string[] = [], kq = new Set<number>(fl.filter((f) => f.type === "KQUEUE").map((f) => f.pid));
    const mineLocal = new Set<string>(), listenIn = new Set<string>(), devs = new Set<string>(fl.map((f) => f.dev).filter(Boolean));
    for (const f of fl) if (/^IPv[46]$/.test(f.type)) { const loc = f.name.split("->")[0]!; mineLocal.add(splitHP(loc)[1]); if (f.st === "LISTEN") listenIn.add(splitHP(loc)[1]); }
    for (const f of fl) {
      if (/^IPv[46]$/.test(f.type) && (f.st === "ESTABLISHED" || f.st === "SYN_SENT") && f.name.includes("->")) {
        const [rh, rp] = splitHP(f.name.split("->")[1]!);
        if (!loopback(rh)) { waits.push(`unsure:the network: ${rh}:${rp}`); continue; }
        if (listenIn.has(rp)) { waits.push(`hung:port ${rp}, which is idle`); continue; }
        if (mineLocal.has(rp)) continue; // both ends inside the tree
        const q = sh("lsof", ["-nP", `-iTCP:${rp}`, "-sTCP:LISTEN", "-F", "p"]); if (!q || (q.status !== 0 && q.status !== 1)) return null;
        const owners = q.out.split("\n").filter((x) => x[0] === "p").map((x) => Number(x.slice(1)));
        if (owners.some((x) => inTree.has(x))) waits.push(`hung:port ${rp}, which is idle`); else waits.push(`unsure:a local service on port ${rp}${owners.length ? ` (pid ${owners[0]})` : ""} that this run did not start`);
      } else if (f.type === "unix" && f.fd > 2 && f.name.startsWith("->") && f.name !== "->(none)" && !devs.has(f.name.slice(2))) waits.push("unsure:a local socket whose other end is outside it");
    }
    return { waits, kq };
  };
  /** Locks. Linux reads /proc/locks. macOS does not show who holds one, so a file the tree has open for writing that a process outside it has open too may be a lock it waits on: unsure. */
  const locksOf = (pids: readonly number[], inTree: ReadonlySet<number>): string[] | null => {
    if (process.platform === "linux") {
      try {
        const rows = (fs.readFileSync("/proc/locks", "utf8") as string).split("\n").map((l) => l.trim().split(/\s+/)).filter((t) => t.length >= 7);
        const at = (t: string[]): number => (t[1] === "->" ? 1 : 0), waits: string[] = [];
        for (const t of rows) {
          if (t[1] !== "->" || !inTree.has(Number(t[at(t) + 4]))) continue;
          const holder = rows.find((h) => h[1] !== "->" && h[at(h) + 5] === t[at(t) + 5]), hp = holder ? Number(holder[at(holder) + 4]) : NaN;
          if (!holder || !Number.isFinite(hp) || hp < 0) { waits.push("unsure:a lock whose holder could not be read"); continue; }
          let alive = true; try { process.kill(hp, 0); } catch { alive = false; }
          waits.push(inTree.has(hp) || !alive ? `hung:a lock ${alive ? "the command itself holds" : "whose holder is gone"}` : `unsure:a lock held by pid ${hp}`);
        }
        return waits;
      } catch { return null; }
    }
    const l = sh("lsof", ["-nP", "-a", "-p", pids.join(","), "-d", "3-65535", "-F", "pfatn"]); if (!l || (l.status !== 0 && l.status !== 1)) return null;
    const files = new Set<string>(); let ty = "", acc = "";
    for (const x of l.out.split("\n")) { if (x[0] === "f") { ty = ""; acc = ""; } else if (x[0] === "a") acc = x.slice(1); else if (x[0] === "t") ty = x.slice(1); else if (x[0] === "n" && ty === "REG" && /[wu]/.test(acc) && x.startsWith("n/")) files.add(x.slice(1)); }
    if (files.size === 0) return [];
    const q = sh("lsof", ["-nP", "-F", "pn", "--", ...[...files].slice(0, 100)]); if (!q || (q.status !== 0 && q.status !== 1)) return null;
    const waits: string[] = []; let pid = 0;
    for (const x of q.out.split("\n")) { if (x[0] === "p") pid = Number(x.slice(1)); else if (x[0] === "n" && !inTree.has(pid)) waits.push(`unsure:a file that pid ${pid} may hold a lock on: ${x.slice(1)}`); }
    return waits;
  };
  const linuxSockets = (pids: readonly number[], inTree: ReadonlySet<number>): { waits: string[]; kq: Set<number> } | null => {
    try {
      const mine = new Map<string, number>(), high = new Set<string>(), kq = new Set<number>();
      for (const p of pids) { let fds: string[] = []; try { fds = fs.readdirSync(`/proc/${p}/fd`) as string[]; } catch { continue; } for (const fd of fds) { let t = ""; try { t = fs.readlinkSync(`/proc/${p}/fd/${fd}`) as string; } catch { continue; } const m = /^socket:\[(\d+)\]$/.exec(t); if (m) { mine.set(m[1]!, p); if (Number(fd) > 2) high.add(m[1]!); } if (t.includes("inotify")) kq.add(p); } }
      const addr = (h: string): [string, string] => { const [a, pt] = h.split(":") as [string, string]; const port = String(parseInt(pt, 16)); if (a.length === 8) return [[6, 4, 2, 0].map((i) => parseInt(a.slice(i, i + 2), 16)).join("."), port]; return [a === "00000000000000000000000001000000" ? "::1" : a.toLowerCase().startsWith("0000000000000000ffff0000") ? [30, 28, 26, 24].map((i) => parseInt(a.slice(i, i + 2), 16)).join(".") : "ipv6", port]; };
      const rows: { local: string; rh: string; rp: string; st: string; ino: string }[] = [];
      for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) for (const l of (f.endsWith("6") && !fs.existsSync(f) /* a machine without IPv6 has no such file */ ? "" : fs.readFileSync(f, "utf8") as string).split("\n").slice(1)) { const t = l.trim().split(/\s+/); if (t.length < 10) continue; const [, lp] = addr(t[1]!), [rh, rp] = addr(t[2]!); rows.push({ local: lp, rh, rp, st: t[3]!, ino: t[9]! }); }
      const listenIn = new Set(rows.filter((r) => r.st === "0A" && mine.has(r.ino)).map((r) => r.local)), localIn = new Set(rows.filter((r) => mine.has(r.ino)).map((r) => r.local)), waits: string[] = [];
      for (const r of rows) {
        if (!mine.has(r.ino) || (r.st !== "01" && r.st !== "02")) continue;
        if (!loopback(r.rh)) { waits.push(`unsure:the network: ${r.rh}:${r.rp}`); continue; }
        if (listenIn.has(r.rp)) waits.push(`hung:port ${r.rp}, which is idle`); else if (!localIn.has(r.rp)) waits.push(`unsure:a local service on port ${r.rp} that this run did not start`);
      }
      const unixIn = (fs.readFileSync("/proc/net/unix", "utf8") as string).split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((t) => t.length >= 7 && high.has(t[6]!));
      for (const t of unixIn) if (t[5] === "03" && !t[7]) waits.push("unsure:a local socket whose other end is outside it");
      void inTree; return { waits, kq };
    } catch { return null; }
  };
  const namedWaits = (pids: readonly number[]): string[] | null => {
    if (pids.length === 0) return [];
    const inTree = new Set<number>(pids), c = byCommand(pids); if (!c) return null;
    const s = process.platform === "linux" ? linuxSockets(pids, inTree) : byLsof(pids, inTree); if (!s) return null;
    const k = locksOf(pids, inTree); if (!k) return null;
    const out = [...c.waits, ...s.waits, ...k];
    for (const w of c.watchers) if (s.kq.has(w)) out.push("hung:it is a watcher and waits for file changes");
    return out;
  };
  const judgeHang = (samples: readonly (TreeSample | null)[], waits: readonly string[] | null, stretchS: number): HangVerdict => {
    if (samples.length < 2) return { state: "working" };
    if (samples.some((x) => x === null)) return { state: "unsure", waiting_on: "the process table could not be read" };
    const ss = samples as TreeSample[], first = ss[0]!, last = ss[ss.length - 1]!, span = (last.at - first.at) / 1000;
    if (span + 0.5 < stretchS) return { state: "working" };
    if (ss.some((x) => x.bytes !== first.bytes || x.running || x.pids.length !== first.pids.length || x.pids.some((p, i) => p !== first.pids[i]))) return { state: "working" };
    if (last.cpuS - first.cpuS >= 1) return { state: "working" };
    if (waits === null) return { state: "unsure", waiting_on: "what it waits on could not be read" };
    if (waits.some((w) => w.startsWith("cover:"))) return { state: "working" };
    const u = waits.find((w) => w.startsWith("unsure:")); if (u) return { state: "unsure", waiting_on: u.slice(7) };
    const h = waits.find((w) => w.startsWith("hung:"));
    return { state: "hung", waiting_on: h ? h.slice(5) : null, idle_s: Math.round(span) };
  };
  const guard: HangKit["guard"] = (o) => {
    let stopped = false, told = false, alive = -Infinity /* when it last waited on something that may be alive: a new quiet stretch starts when that wait is over */; const seen: { at: number; s: TreeSample | null }[] = [];
    const unsure = (w: string): void => { o.onUnsure?.(w); if (!told) { told = true; o.onWatchUnsure?.(w); } };
    const stop = (): void => { stopped = true; clearInterval(timer); };
    const step = (): void => {
      if (stopped) return;
      if (o.pgid === undefined) { unsure("no process group was recorded for it"); return; }
      const now = Date.now(); seen.push({ at: now, s: sampleTree(o.pgid, o.bytes()) });
      let i = -1; for (let k = 0; k < seen.length; k++) if (seen[k]!.at <= now - o.stretchS * 1000 + 500) i = k;
      if (i < 0) return; if (i > 0) seen.splice(0, i);
      const win = seen.map((x) => x.s), quick = judgeHang(win, [], o.stretchS);
      if (quick.state === "working") return;
      if (quick.state === "unsure") { unsure(quick.waiting_on); return; }
      const last = win[win.length - 1]!, waits = namedWaits(last.pids), v = judgeHang(win, waits, o.stretchS);
      if (waits?.some((w) => w.startsWith("cover:"))) { seen.splice(0, seen.length - 1); return; } // it sleeps on purpose: a new quiet stretch starts when the sleep is over
      if (v.state === "unsure") { alive = now; unsure(v.waiting_on); } else if (v.state === "hung" && now - alive >= o.stretchS * 1000) { stop(); o.onHung({ waiting_on: v.waiting_on, idle_s: v.idle_s }); }
    };
    const timer = setInterval(step, Math.max(50, o.sampleS * 1000)); (timer as { unref?: () => void }).unref?.();
    step();
    return stop;
  };
  return { sampleTree, descendants, namedWaits, judgeHang, guard };
}
const hangRules = hangKit(require);
/** The text of hangKit, for the one process that cannot import this file (the sync launcher in util/check_result.ts): it runs `(HANG_KIT_SRC)(require)`. */
export const HANG_KIT_SRC = `(${hangKit.toString()})`;
/** One reading of the process group `pgid` and what hangs from it. null: the process table could not be read (the verdict is then "unsure"). */
export const sampleTree: (pgid: number, bytes: number) => TreeSample | null = hangRules.sampleTree;
/** Every process now hanging from `pid`, without `pid` itself; empty when the process table could not be read. */
export const descendantsOf: (pid: number) => number[] = hangRules.descendants;
/** SIGKILL for a command with no group of its own and everything hanging from it: a child left alive holds the pipes, and the caller would wait for it. */
export function killWithChildren(proc: { pid: number; exitCode: number | null; kill(sig: NodeJS.Signals): void }): void {
  const under = proc.exitCode === null ? descendantsOf(proc.pid) : []; // read before the parent dies; signalled after it, so it starts nothing new
  try { proc.kill("SIGKILL"); } catch { /* already exited */ }
  for (const pid of under) { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
}
/** What the processes wait on, named (prefix cover: leave it alone, unsure:, hung:); null: it could not be read. */
export const namedWaits: (pids: readonly number[]) => string[] | null = hangRules.namedWaits;
/** Pure: the verdict over the samples of one stretch of `stretchS` seconds. */
export const judgeHang: (samples: readonly (TreeSample | null)[], waits: readonly string[] | null, stretchS: number) => HangVerdict = hangRules.judgeHang;
let watchSink: ((waiting_on: string) => void) | null = null;
/** Where the one `command.watch_unsure` line of each guard goes (the session sets it to the run's event log). */
export const setWatchSink = (f: ((waiting_on: string) => void) | null): void => { watchSink = f; };
/** Watches one recorded process group; returns its own stop. It never stops anything itself: onHung is the caller's to act on, onUnsure is the only time its old silence limit may act. */
export function hangGuard(o: { pgid: number | undefined; bytes: () => number; onHung: (v: { waiting_on: string | null; idle_s: number }) => void; onUnsure?: (waiting_on: string) => void; expect?: "ends" | "stays up"; env?: NodeJS.ProcessEnv }): () => void {
  if (o.expect === "stays up") return () => {};
  const env = o.env ?? process.env;
  return hangRules.guard({ pgid: o.pgid, bytes: o.bytes, stretchS: hangWatchS(env), sampleS: hangSampleS(env), onHung: o.onHung, ...(o.onUnsure ? { onUnsure: o.onUnsure } : {}), onWatchUnsure: (w) => watchSink?.(w) });
}
/** The env a guard reads when its caller also keeps an old silence limit of `silenceS`: it looks at least four times inside that limit, so a short limit is still read on time (and the usual 1800 s keeps the usual ten seconds). */
export const watchEnv = (silenceS: number, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({ ...env, LOKI_E10_HANG_SAMPLE_S: String(Math.min(hangSampleS(env), Math.max(0.05, silenceS / 4))) });
export const HUNG_LEAD = "could not run: it stopped working";
export const hangReason = (v: { waiting_on: string | null; idle_s: number }): string => `${HUNG_LEAD} (no output, no processor time and no child process at work for ${Math.round(v.idle_s)} s); it was waiting on ${v.waiting_on ?? "nothing Loki could see"}`;
const BASH_CLAMP_FLOOR_MS = 30_000, BASH_CLAMP_MARGIN_MS = 10_000;
export const MAX_TURNS_EXIT = 98; // a session whose SDK result said error_max_turns: harness-owned, never a code failure
const SECONDS_PER_TURN = 3, MIN_TURNS = 10;
/** Per-stage turn cap derived from the stage's own time budget; an explicit positive-integer LOKI_E10_MAX_TURNS wins. */
export function maxTurnsFor(limitS: number, env: NodeJS.ProcessEnv): number {
  const user = Number(env["LOKI_E10_MAX_TURNS"]);
  return Number.isInteger(user) && user > 0 ? user : Math.max(MIN_TURNS, Math.ceil(limitS / SECONDS_PER_TURN));
}
/** Clamp Claude Code's Bash timeouts to the stage budget (minus a margin, floored) so one command cannot outlive the stage; a smaller user value wins. Also hands the session its maxTurns cap.
 *  NO-DEFAULT-BUDGET: with no stage limit the default Bash maximum is the bare-session rule (bareBashMaxMs: the silence threshold minus 60 s), not Claude's own 600 s, so
 *  one rule covers both routes; a user's BASH_MAX_TIMEOUT_MS is kept as given. */
export function clampBashTimeoutEnv(env: NodeJS.ProcessEnv, limitS: number): void {
  const turns = maxTurnsFor(limitS, env); if (Number.isFinite(turns)) env["LOKI_E10_MAX_TURNS"] = String(turns); else delete env["LOKI_E10_MAX_TURNS"]; // NO-DEFAULT-BUDGET: no stage limit, no derived turn cap (the session's silence and loop guards end it)
  const budget = Math.max(BASH_CLAMP_FLOOR_MS, Math.floor(limitS * 1000) - BASH_CLAMP_MARGIN_MS), maxDflt = Number.isFinite(limitS) ? 600_000 : bareBashMaxMs(limitS, env);
  for (const [k, dflt] of [["BASH_DEFAULT_TIMEOUT_MS", Math.min(120_000, maxDflt)], ["BASH_MAX_TIMEOUT_MS", maxDflt]] as const) {
    const cur = Number(env[k]);
    env[k] = String(Math.min(Number.isFinite(cur) && cur > 0 ? cur : dflt, budget));
  }
}
/** BARE-SESSION F9: the Bash maximum of a bare session with no time limit. null ships the fallback, the session's silence threshold minus 60 s (1,740,000 ms by
 *  default), because no real run has yet shown a tool_progress frame during a foreground Bash on SDK 0.3.336 (the frames keep a long quiet command from reading as a
 *  dead session, engine10/session.ts). Set it to BARE_BASH_PLANNED_MS (two hours) once one has: that is the one-line change. */
export const BARE_BASH_NO_LIMIT_MS: number | null = null;
export const BARE_BASH_PLANNED_MS = 7_200_000;
/** The Bash maximum of a bare session (plan 12.6): with a time limit, the stage time left minus the same margin and floor clampBashTimeoutEnv uses, so a command
 *  never outlives the stage; with no limit, BARE_BASH_NO_LIMIT_MS. While that is null, a command is also kept under the session's silence threshold minus 60 s
 *  whenever a silence kill applies, since a quiet command cannot then be told from a dead session. */
export function bareBashMaxMs(limitS: number, env: NodeJS.ProcessEnv = process.env): number {
  const silenceS = sessionKillsS(limitS, env).stallS, silenceCap = silenceS > 0 ? Math.max(BASH_CLAMP_FLOOR_MS, Math.floor(silenceS * 1000) - 60_000) : Infinity;
  const base = Number.isFinite(limitS) ? Math.max(BASH_CLAMP_FLOOR_MS, Math.floor(limitS * 1000) - BASH_CLAMP_MARGIN_MS) : BARE_BASH_NO_LIMIT_MS ?? silenceCap;
  return BARE_BASH_NO_LIMIT_MS === null ? Math.min(base, silenceCap) : base;
}
/** #265 COMMAND BOUNDS: the limits of one command, held by the shell the agent starts (autonomy/lib/bounded/bash), so they are the core's on every agent that uses the shell named in SHELL. A
 *  person sets any of them (LOKI_CMD_MAX_S, LOKI_CMD_MAX_OUTPUT_BYTES, LOKI_CMD_MAX_PROCS); an agent other than Claude Code, which has no bounds of its own that
 *  Loki knows, gets these defaults. Claude Code keeps its own Bash time limit, and with nothing set its session is as it was. Returns the shell's name to
 *  start, or null when no bound applies. */
export const BOUND_DEFAULTS = { LOKI_CMD_MAX_OUTPUT_BYTES: "100000000", LOKI_CMD_MAX_PROCS: "192" } as const; // 192: under the container's own 256, so the command is stopped and named before the session itself cannot start a process
const BOUND_NAMES = ["LOKI_CMD_MAX_S", "LOKI_CMD_MAX_OUTPUT_BYTES", "LOKI_CMD_MAX_PROCS"] as const;
export const BOUNDED_SHELL = "autonomy/lib/bounded/bash", BOUNDS_LOG_ENV = "LOKI_CMD_BOUNDS_LOG";
export function commandBoundsEnv(env: NodeJS.ProcessEnv, o: { provider: string; limitS: number; root: string; log: string }): void {
  delete env[BOUNDS_LOG_ENV];
  for (const k of BOUND_NAMES) if (env[k] !== undefined && !/^[1-9]\d{0,14}$/.test(env[k]!.trim())) throw new Error(`${k} must be a positive whole number, got ${JSON.stringify(env[k])}`);
  if (o.provider !== "claude") {
    const own = Number(env["BASH_MAX_TIMEOUT_MS"]), ms = Number.isFinite(own) && own > 0 ? own : bareBashMaxMs(o.limitS, env);
    if (Number.isFinite(ms)) env["LOKI_CMD_MAX_S"] ??= String(Math.ceil(ms / 1000));
    for (const [k, v] of Object.entries(BOUND_DEFAULTS)) env[k] ??= v;
  }
  if (!BOUND_NAMES.some((k) => env[k])) return;
  rmSync(o.log, { force: true }); // what an earlier session of the same name left
  env["SHELL"] = join(o.root, BOUNDED_SHELL);
  env[BOUNDS_LOG_ENV] = o.log;
}
/** What the bounded shell stopped in one session, for session.ended: the limit, its value and how long the command had run. */
export function boundsHit(log: string | undefined): { bound: string; limit: number; after_s: number }[] {
  if (!log) return [];
  try {
    return readFileSync(log, "utf8").split("\n").filter(Boolean).slice(0, 20).map((l) => JSON.parse(l) as { bound: string; limit: number; after_s: number });
  } catch { return []; }
}
const RETRY_WATCHDOG_MIN_VERSION = "2.1.336", RETRY_WATCHDOG_FLOOR_MS = 30_000, RETRY_WATCHDOG_MAX_MS = 600_000;
/** RETRY-WATCHDOG: let Claude Code wait out a 429/529 burst or a short usage limit inside the session (it keeps its context and cache) instead of ending it. Only for a claude session whose binary
 *  (`binVersion`, from its own --version) is 2.1.336 or later: before that a subagent at some usage limits sleeps until the reset. The wait W = min(10 min, stall threshold - 60 s, stage limit - 10 s) so a
 *  waiting session is never flagged stalled, never stopped as silent and never outlives its stage; under 30 s sets nothing. A value the user already set wins; LOKI_RETRY_WATCHDOG=0 sets nothing.
 *  When the cap is reached the request ends and the pause or quota path runs as before. Returns the wait in ms, or 0 when nothing was set. */
export function retryWatchdogEnv(env: NodeJS.ProcessEnv, limitS: number, binVersion: string | null): number {
  if (env["LOKI_RETRY_WATCHDOG"] === "0" || !binVersion || cmpVersion(binVersion, RETRY_WATCHDOG_MIN_VERSION, 3) < 0) return 0;
  const w = Math.min(RETRY_WATCHDOG_MAX_MS, stallThresholdS(env["LOKI_E10_STALL_S"]) * 1000 - 60_000, Number.isFinite(limitS) ? limitS * 1000 - 10_000 : Infinity);
  if (!(w >= RETRY_WATCHDOG_FLOOR_MS)) return 0;
  const ms = String(Math.floor(w));
  for (const [k, v] of [["CLAUDE_CODE_RETRY_WATCHDOG", "1"], ["CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS", ms], ["CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS", ms], ["CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS", "60000"], ["CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS", ms]] as const) if (env[k] === undefined || env[k] === "") env[k] = v;
  return Math.floor(w);
}
const POSIX_BASH = "/bin/bash";
const isExecutable = (p: string): boolean => { try { accessSync(p, fsConstants.X_OK); return true; } catch { return false; } };
/** Claude Code's Bash tool sources the rc of the shell named in SHELL and replays its aliases, so a user's `alias ls=eza` hangs a heredoc followed by a bare `ls` to the Bash timeout. Pin SHELL to /bin/bash for the session (only SHELL changes). Cost: zsh-only aliases and functions are not available to agent Bash commands; LOKI_E10_KEEP_USER_SHELL=1 leaves SHELL as is. `canExec` is injectable for tests. */
export function pinBashShellEnv(env: NodeJS.ProcessEnv, canExec: (p: string) => boolean = isExecutable): void {
  if (env["LOKI_E10_KEEP_USER_SHELL"] === "1" || !canExec(POSIX_BASH)) return;
  env["SHELL"] = POSIX_BASH;
}
// A spawn with cwd D must give the child PWD=D: node/bun set the cwd but inherit the parent PWD, so a non-shell
// child (opencode, node tools) resolves "." against the parent. Only PWD changes; cwd undefined leaves env untouched.
export function envWithPwd<T extends Record<string, string | undefined>>(env: T, cwd: string | undefined): T {
  return cwd === undefined ? env : { ...env, PWD: resolve(cwd) };
}
/** Bun reads bunfig.toml (preload) and .env from its cwd, which for a respawn is the user repo. Every Bun respawn from that cwd starts with these flags. */
export const SAFE_BUN_FLAGS = ["--no-env-file", "--config=/dev/null"] as const;
export const ULIMIT_REFUSED_EXIT = 97;
// Debian/Ubuntu /bin/sh is dash, which has no `ulimit -u` ("Illegal option -u"); bash is on macOS and every Linux runner.
const LIMIT_SHELL = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
const ULIMIT_KNOBS = [["LOKI_ULIMIT_VMEM_KB", "-v"], ["LOKI_ULIMIT_NPROC", "-u"]] as const;
// Opt-in process limits (#265 slice B). Node cannot set rlimits, so a set knob wraps argv in a shell that applies them
// and execs the worker. Values are positional arguments, never script text. Unset knobs return argv unchanged.
export function ulimitArgv(argv: string[], env: NodeJS.ProcessEnv): string[] {
  const set = ULIMIT_KNOBS.filter(([name]) => env[name] !== undefined && env[name] !== "");
  if (set.length === 0) return argv;
  const values: string[] = [];
  for (const [name] of set) {
    const v = env[name]!;
    if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(v)}; refusing to start the worker`);
    values.push(v);
  }
  const why = `loki: the OS refused the requested process limit (${set.map(([name]) => name).join(", ")}); the worker was not started. macOS rejects ulimit -v, so use LOKI_ULIMIT_NPROC alone there.`;
  const script = `${set.map(([, flag], i) => `ulimit ${flag} "$${i + 1}"`).join(" && ")} || { printf '%s\\n' '${why}' >&2; exit ${ULIMIT_REFUSED_EXIT}; }; shift ${set.length}; exec "$@"`;
  return [LIMIT_SHELL, "-c", script, "sh", ...values, ...argv];
}
// Spawns the worker in its own process group, waits for exit plus stdout drain (DRAIN_MS), and backstops at
// backstopMs with SIGTERM then SIGKILL after escalateMs, clamped so a SIGTERM-trapping worker cannot outlive the cap.
/** True only while the live console owns the terminal (console.ts sets the mark while its wrapper is installed) and this process's stderr is that terminal. */
export const forwardsWorkerStderr = (stream: { isTTY?: boolean } = process.stderr): boolean => stream.isTTY === true && (globalThis as Record<symbol, unknown>)[Symbol.for("loki.consoleOwnsTerminal")] === true;
const HANG_POLL_MS = 30_000;
/** True when `pid` has at least one child process (pgrep -P). An unreadable process table reads as true: the hang guard never kills on a failed probe. */
export function hasChildProcess(pid: number): boolean {
  try { const r = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 5000 }); return r.status === 1 && r.stdout.trim() === "" ? false : true; } catch { return true; }
}
/** The supervisor's hang test, pure and clock-injected: true when no worker event came for silenceS. HOST-SLEEP: a gap between polls of more than three
 *  poll periods is a host suspend (createSuspendClock) and is credited, so a laptop that slept through a usage wait is not stopped as hung on wake. The
 *  supervisor owns lastEventMs, so the credit is kept here and dropped at the next worker event; a suspend that ended before that event is not credited. */
export function createHangCheck(silenceS: number, lastEventMs: () => number, pollMs: number, now: () => number = Date.now): { due(): boolean } {
  const clock = createSuspendClock(pollMs); let seen = lastEventMs(), credit = 0, prevT = now(); clock.gap(prevT);
  return {
    due() {
      const t = now(), ev = lastEventMs(); let slept = clock.gap(t);
      if (ev !== seen) { seen = ev; credit = 0; if (ev >= prevT) slept = 0; }
      prevT = t; credit += slept;
      return t - (ev + credit) >= silenceS * 1000;
    },
  };
}
export function spawnWorker(
  argv: string[], env: NodeJS.ProcessEnv, cwd: string, backstopMs: number, escalateMs: number, onLine: (l: string) => void,
  hang?: { silenceS: number; lastEventMs: () => number }, onStopped: (stopped: boolean) => void = () => {}, heldMs: () => number = () => 0,
  handed: Record<string, string> | null = null, // what the worker may not show in its environment: it reads this once over a pipe (credential_env.ts takeHandedOver)
): Promise<{ code: number | null; killed: boolean; cancelled?: NodeJS.Signals; hung?: true; signal?: NodeJS.Signals }> {
  return new Promise((resolve) => {
    if (!argv[0]) return resolve({ code: null, killed: false });
    let wrapped: string[];
    try { wrapped = ulimitArgv(argv, env); } catch (e) { process.stderr.write(`${(e as Error).message}\n`); return resolve({ code: ULIMIT_REFUSED_EXIT, killed: false }); }
    const [cmd, ...args] = wrapped as [string, ...string[]];
    // The worker's stderr is the supervisor's own stderr, with one exception: while the live console owns the terminal, a byte the worker wrote straight
    // to it would land under the panel and the next redraw would leave that many rows of the old panel behind. So in that one case (the console is up
    // AND stderr is the terminal) stderr is a pipe, and each line is written through process.stderr.write, which the console wraps to print it above the
    // panel. Every other case (--json, --verbose, a pipe, `2>file`) keeps "inherit", byte for byte as before.
    const fwd = forwardsWorkerStderr();
    const given = handed ? { ...env, [HANDED_FD_ENV]: "3" } : env;
    const child = spawn(cmd, args, { cwd, env: envWithPwd(fwd ? { ...given, LOKI_E10_STDERR_TTY: "1" } : given, cwd), stdio: ["ignore", "pipe", fwd ? "pipe" : "inherit", ...(handed ? ["pipe" as const] : [])], detached: true });
    if (handed) {
      const pipe = child.stdio[3] as import("node:stream").Writable;
      pipe.on("error", () => { /* the worker ended before it read them; its own exit says why */ });
      pipe.end(`${JSON.stringify(handed)}\n`);
    }
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", onLine);
    let killed = false;
    let settled = false;
    let endedBy: NodeJS.Signals | undefined; // the signal that ended the worker, when one did: its code is then null
    const timers: ReturnType<typeof setTimeout>[] = [];
    // Whole lines are passed on as they arrive, in order; an unfinished line waits 200 ms for its end (so one line is never printed as two), and whatever
    // is left is written when the pipe ends and again before this returns, so a crash trace or a last line with no newline is never lost.
    const dec = new StringDecoder("utf8"); let errTail = "", errTimer: ReturnType<typeof setTimeout> | null = null;
    const flushErr = (): void => { if (errTimer) { clearTimeout(errTimer); errTimer = null; } if (errTail) { const t = errTail; errTail = ""; process.stderr.write(t); } };
    const onErr = (b: Buffer | string): void => {
      errTail += typeof b === "string" ? b : dec.write(b);
      const cut = errTail.lastIndexOf("\n");
      if (cut >= 0) { const whole = errTail.slice(0, cut + 1); errTail = errTail.slice(cut + 1); if (errTimer) { clearTimeout(errTimer); errTimer = null; } process.stderr.write(whole); }
      if (errTail && !errTimer) errTimer = setTimeout(() => { errTimer = null; flushErr(); }, 200);
    };
    if (fwd && child.stderr) { child.stderr.on("data", onErr); child.stderr.on("end", () => { errTail += dec.end(); flushErr(); }); }
    // Cancel: SIGTERM the worker so it can stop its sessions and record partial usage, keep draining its stdout, and
    // SIGKILL the group after CANCEL_GRACE_MS (a second signal escalates at once). finish() then reports `cancelled`.
    let cancelled: NodeJS.Signals | undefined;
    const onStop = (sig: NodeJS.Signals) => { // the worker no longer shares the terminal's group, so forward a stop to it
      if (cancelled) { killGroup(child.pid, "SIGKILL"); return; }
      cancelled = sig;
      killGroup(child.pid, "SIGTERM");
      timers.push(setTimeout(() => killGroup(child.pid, "SIGKILL"), CANCEL_GRACE_MS));
    };
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
    process.on("SIGHUP", onStop); // terminal closed: the detached worker would otherwise outlive the supervisor and keep spending
    (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = true; // cli.ts's blanket exit(130/143) stands down while this supervisor owns the stop
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      process.off("SIGHUP", onStop);
      (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = false;
      for (const t of timers) clearTimeout(t); backstop.clear(); if (hangBeat) clearInterval(hangBeat);
      rl.close();
      child.stdout?.destroy();
      if (fwd && child.stderr) { for (let b = child.stderr.read() as Buffer | string | null; b !== null; b = child.stderr.read() as Buffer | string | null) onErr(b); flushErr(); child.stderr.off("data", onErr); child.stderr.destroy(); }
      killGroup(child.pid, "SIGKILL"); onStopped(cancelled !== undefined); // reap anything the worker left in its group, and every announced session group (backstop and worker-exit paths too)
      resolve({ code, killed, ...(cancelled ? { cancelled } : {}), ...(hung ? { hung: true as const } : {}), ...(endedBy ? { signal: endedBy } : {}) });
    };
    const stopWorker = (): void => {
      if (killed) return;
      killed = true;
      killGroup(child.pid, "SIGTERM");
      timers.push(setTimeout(() => killGroup(child.pid, "SIGKILL"), escalateMs));
    };
    // RELEASE A ASK ONCE: heldMs is the time the supervisor has spent waiting for a person's answer (an open wait included); when the backstop is due it
    // waits that much longer, so a person's answer time never counts against the user's time cap.
    let heldSeen = 0, backstop = armTimer(() => due(), backstopMs); // NO-DEFAULT-BUDGET: Infinity (no time limit) arms nothing
    function due(): void { const h = heldMs(); if (h > heldSeen) { const more = h - heldSeen; heldSeen = h; backstop = armTimer(() => due(), more); return; } stopWorker(); }
    // NO-DEFAULT-BUDGET hang guard (only when there is no backstop): no worker event for hang.silenceS while the worker runs no process of its own. A long
    // test suite or a model session is a child process with its own silence guard, so it never trips this.
    let hung = false;
    const pollMs = hang ? Math.max(100, Math.min(HANG_POLL_MS, Math.floor(hang.silenceS * 500))) : 0, hangCheck = hang ? createHangCheck(hang.silenceS, hang.lastEventMs, pollMs) : null;
    const hangBeat = hangCheck ? setInterval(() => { if (!killed && hangCheck.due() && child.pid !== undefined && !hasChildProcess(child.pid)) { hung = true; stopWorker(); } }, pollMs) : null;
    hangBeat?.unref();
    child.on("error", () => finish(null));
    child.on("exit", (code, signal) => {
      endedBy = signal ?? undefined;
      const drained = (): boolean => (child.stdout?.readableEnded ?? true) && (!fwd || (child.stderr?.readableEnded ?? true)); // a piped stderr is read to its end too
      if (drained()) return finish(code);
      const check = (): void => { if (drained()) finish(code); };
      child.stdout?.once("end", check); if (fwd) child.stderr?.once("end", check);
      timers.push(setTimeout(() => finish(code), DRAIN_MS));
    });
  });
}
// E-68 (augmentiq #52 P0): every exit code a provider call can produce, named. 125 and 143 are explicitly in scope (a container runtime or the shell itself can emit either). A code outside this table
// still names the number: classifyExitCause never falls back to an un-named string.
const EXIT_CAUSES: Readonly<Record<number, string>> = Object.fromEntries(([
  [0, "success"], [1, "general error"], [2, "misuse of shell command"], [124, "timeout"], [125, "timeout or container failure"],
  [126, "command not executable"], [127, "command not found"], [130, "SIGINT"], [137, "SIGKILL"], [143, "SIGTERM"], [98, "turn cap"],
] as const).map(([code, what]) => [code, `exit ${code} (${what})`]));
// E-68: a session child traps SIGTERM and exits 143, so classify from what the ENGINE knows (it sent the kill), never the child's code: killed always wins. killCause names which kill fired; it defaults to "limit".
export function classifyExitCause(exit: number | null, killed: boolean, killCause?: "limit" | "aborted" | "stalled", tail?: string, provider?: string): string {
  if (killed) return killCause ?? "limit";
  if (exit === null) return "external kill";
  if (exit !== 0) { const c = providerCause(tail, provider); if (c) return c; } // a known provider auth or credit line outranks the bare exit code
  return EXIT_CAUSES[exit] ?? `exit ${exit} (unrecognized code)`;
}

/** A fire-and-forget child that outlives this process: its own process group, no stdio, unref'd. The pid, or null when it did not start. */
export function spawnDetached(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): number | null {
  try { const c = spawn(cmd, args, { ...opts, stdio: "ignore", detached: true }); c.on("error", () => {}); if (!c.pid) return null; c.unref(); return c.pid; } catch { return null; }
}

// Q1 RUN-SCRATCH (issue runs on claude, LOKI_E10_PROVE_BY_RUNNING=0 opts out): the implement session's own scratch directory. Short path (a unix socket path is
// limited to about 104 characters; a session's tsx failed with EINVAL on a 107-character TMPDIR), owner-marked. The session gets it as LOKI_SCRATCH and TMPDIR
// and the run's nonce as LOKI_RUN_OWNER. Its record (dir, nonce, since, worker pid) is written to <runDir>/scratch.json at creation, so the supervisor, an exit
// hook or the next run can clean up after a stop the worker never saw.
// Q1 SCRATCH-OWNED: the harness proves ownership itself and never trusts the session's own pids file. A process of this user that started at or after `since`
// is the run's when its environment carries the run's nonce, its resolved working directory is inside the scratch directory, a path on its command line
// resolves inside it, or its parent is the run's. Never by a path in the work tree, never by anything else under a shared temp root. A pid in
// <dir>/pids that passes none of these is left alone and reported. Measured on macOS (2026-11-16, real binaries): a pg_ctl postmaster carries the nonce
// and sits in its data directory; npm exec tsx and its node children carry it or descend from it; `redis-server --daemonize yes` loses it (its process
// title overwrites the environment area) and is found only when its --dir is in scratch. macOS also hides the environment of its own platform binaries
// (/bin/sleep and the like) from ps; such a process is found only by its directory, its command line or its parent.
export const SCRATCH_MARKER = ".loki-scratch-owned", SCRATCH_RECORD = "scratch.json", PROVER_SCRATCH_RECORD = "scratch-prover.json", OWNER_ENV = "LOKI_RUN_OWNER";
/** TASK MEMORY: the read-only subdirectory of an implement scratch an older Loki wrote; the cleanup still removes one it finds. */
export const TASK_MEMORY_SUBDIR = "task-memory";
export interface SessionScratch { dir: string; since: number; nonce: string }
/** Now, in the clock `ps -o lstart=` reads. On linux that is /proc/stat's btime (whole seconds) plus the time since boot, which can be a second behind
 *  Date.now(): a process started right after a Date.now() reading then listed as older than it, and was left running. Elsewhere, Date.now(). */
function startClockNow(): number {
  try {
    const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8")), up = parseFloat(readFileSync("/proc/uptime", "utf8"));
    // a container may show its own uptime beside the host's btime: a value far from the wall clock is not used
    const t = boot && up > 0 ? Number(boot[1]) + Math.floor(up) : 0;
    if (Math.abs(t - Math.floor(Date.now() / 1000)) <= 5) return t;
  } catch { /* no /proc: macOS records each start in wall time */ }
  return Math.floor(Date.now() / 1000) - (process.platform === "linux" ? 1 : 0);
}
export function createSessionScratch(runDir?: string, record: string = SCRATCH_RECORD): SessionScratch {
  // Keep local review work under its private run marker. An ordinary session still needs a short path for Unix sockets.
  let base = existsSync("/tmp") ? realpathSync("/tmp") : realpathSync(tmpdir());
  const run = process.env["LOKI_RUN_TMP"];
  if (run && run.startsWith(base + "/") && /^loki-run\.[A-Za-z0-9]{8}$/.test(run.slice(base.length + 1))) {
    try {
      const marker = join(run, ".loki-run-owned"), a = lstatSync(run), b = lstatSync(marker);
      if (a.isDirectory() && b.isFile() && b.size <= 256 && a.uid === process.getuid?.() && b.uid === a.uid &&
          (a.mode & 0o777) === 0o700 && (b.mode & 0o777) === 0o600 && readFileSync(marker, "utf8") === run + "\n") base = run;
    } catch { /* no valid private run root */ }
  }
  const dir = realpathSync(mkdtempSync(join(base, "lk-")));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, SCRATCH_MARKER), dir, { mode: 0o600 });
  const s = { dir, since: startClockNow(), nonce: `o${randomBytes(9).toString("hex")}` };
  if (runDir) { try { mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, record), JSON.stringify({ ...s, worker_pid: process.pid }) + "\n", { mode: 0o600 }); } catch { /* the in-process hooks still clean up */ } }
  return s;
}
/** The LOKI_RUN_OWNER value and the env a session of this scratch gets. */
export const scratchSessionEnv = (s: SessionScratch): Record<string, string> => ({ LOKI_SCRATCH: s.dir, LOKI_SCRATCH_SINCE: String(s.since), TMPDIR: s.dir, [OWNER_ENV]: s.nonce });
/** Epoch seconds of a `ps -o lstart=` text ("Mon Nov  6 01:02:03 2026"; one or two spaces before a single-digit day), or null. The text is read as UTC:
 *  psOut runs ps with TZ=UTC, so both sides use one zone whatever TZ the user exported (a local-time read shifted every start by the TZ offset). */
export function lstartEpoch(t: string): number | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(t.trim());
  if (!m) return null;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m[1]!);
  return mon < 0 ? null : Math.floor(Date.UTC(Number(m[6]), mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) / 1000);
}
const psOut = (args: string[], timeout = 4000): string => (spawnSync("ps", args, { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, timeout }).stdout ?? "");
/** Epoch seconds a process started (ps lstart, read in UTC), or null when it is gone or unreadable. */
export function processStartEpoch(pid: number): number | null { return lstartEpoch(psOut(["-o", "lstart=", "-p", String(pid)])); }
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const inside = (p: string, dir: string): boolean => { let r = p; try { r = realpathSync(p); } catch { /* a path that no longer exists keeps its text */ } return r === dir || r.startsWith(`${dir}/`); };
interface Cand { pid: number; ppid: number; start: number; command: string; stamp?: string }
/** The kernel's own start stamp of a process (the boot, and the clock ticks since it: /proc/PID/stat field 22), or undefined without /proc. `ps lstart` is worked out
 *  from the wall clock, so a clock correction moves it by a second for a process that did not change: two readings of it cannot say whether this is the same one. */
const bootId = ((): string => { try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return ""; } })();
function startStamp(pid: number, before = Infinity): string | undefined {
  try { const s = readFileSync(`/proc/${pid}/stat`, "latin1"), ticks = s.slice(s.lastIndexOf(")") + 2).split(" ")[19]; return ticks && Number(ticks) < before ? `${bootId}:${ticks}` : undefined; } catch { return undefined; }
}
/** The time since the boot in the ticks of a start stamp (100 a second on Linux), read before `ps` runs. A process older than this held its number while `ps` read it,
 *  so its stamp is that row's. A newer one may have taken the number of a row that ended meanwhile: it gets no stamp and is compared by start time. */
const ticksNow = (): number => { try { return Math.floor(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 100); } catch { return 0; } };
/** Whether two readings are of one process: by the kernel's stamp when both have it, else by the start time. */
const sameStart = (a: { start: number; stamp?: string }, b: { start: number; stamp?: string }): boolean => (a.stamp && b.stamp ? a.stamp === b.stamp : a.start === b.start);
/** Whether this number still belongs to the process that was read. */
const stillIs = (x: { pid: number; start: number; stamp?: string }): boolean => (x.stamp ? startStamp(x.pid) === x.stamp : processStartEpoch(x.pid) === x.start);
/** This user's processes that started at or after `since`, never this process or its parent. */
function candidates(since: number): Cand[] {
  const before = ticksNow();
  return rowsOf(psOut(PS_ALL, 8000), since, before);
}
const PS_ALL = ["-A", "-o", "pid=,ppid=,uid=,lstart=,command="];
function rowsOf(text: string, since: number, before = 0): Cand[] {
  const uid = process.getuid?.() ?? -1, out: Cand[] = [];
  for (const l of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(l); if (!m) continue;
    const pid = Number(m[1]), start = lstartEpoch(m[4]!);
    if (pid > 1 && pid !== process.pid && pid !== process.ppid && Number(m[3]) === uid && start !== null && start >= since) { const stamp = startStamp(pid, before); out.push({ pid, ppid: Number(m[2]), start, command: m[5]!.slice(0, 400), ...(stamp ? { stamp } : {}) }); }
  }
  return out;
}
/** Which of `pids` carry this nonce in their environment (linux /proc/PID/environ, else `ps eww`); nothing else of an environment is kept or printed. */
function carriesNonce(pids: number[], nonce: string): Set<number> {
  const out = new Set<number>(), needle = `${OWNER_ENV}=${nonce}`;
  if (existsSync("/proc/self/environ")) { for (const pid of pids) { try { if (readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(needle)) out.add(pid); } catch { /* gone */ } } return out; }
  for (let i = 0; i < pids.length; i += 40) for (const l of psOut(["eww", "-o", "pid=,command=", "-p", pids.slice(i, i + 40).join(",")], 8000).split("\n")) { const p = /^\s*(\d+)\s/.exec(l); if (p && (` ${l} `).includes(` ${needle} `)) out.add(Number(p[1])); }
  return out;
}
const portOf = (pid: number): number | null => { const r = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8", timeout: 3000 }); const m = /\nn[^\n]*:(\d+)/.exec(`\n${r.stdout ?? ""}`); return m ? Number(m[1]) : null; };
/** #713 RUN MARKER: a script the harness runs gets a read-only descriptor on the scratch's marker file as descriptor 3, opened by a small sh wrapper that then
 *  execs the script (same pid, so a group kill or a timeout is unchanged). fork, setsid, `env -i` and a process title that overwrites the environment all keep an
 *  inherited descriptor (measured on macOS 2026-11-26: a python double fork under env -i and `redis-server --daemonize yes` both still held it), so a daemon that
 *  left the run's group, lost the nonce and sits in a directory outside the scratch is still provably this run's. A program that closes its inherited
 *  descriptors, or a session whose shells do not pass them on, loses it. The child opens the file itself: a descriptor handed to Bun.spawn is closed by Bun
 *  later, so a parent that also closed it could close a reused descriptor number. When the marker is not readable the script runs without it. */
export const withScratchMarker = (s: SessionScratch, argv: readonly string[]): string[] => ["/bin/sh", "-c", '[ -r "$1" ] && exec 3<"$1"; shift; exec "$@"', "loki-run-marker", join(s.dir, SCRATCH_MARKER), ...argv];
/** Which of `pids` hold this file open (linux /proc/PID/fd, else one `lsof` on the file). */
function holdsFile(pids: number[], file: string): Set<number> {
  const out = new Set<number>(); if (!pids.length) return out;
  if (existsSync("/proc/self/fd")) { for (const pid of pids) { try { for (const f of readdirSync(`/proc/${pid}/fd`)) { try { if (readlinkSync(`/proc/${pid}/fd/${f}`) === file) { out.add(pid); break; } } catch { /* closed meanwhile */ } } } catch { /* gone, or not ours */ } } return out; }
  // Each proof copy closes its own scratch. Intersect the marker lookup with
  // the same eligible PIDs we would keep, so lsof need not inspect every
  // descriptor on the machine once per copy. Retain the result filter.
  const want = new Set(pids), r = spawnSync("lsof", ["-nPw", "-a", "-p", pids.join(","), "-Fp", "--", file], { encoding: "utf8", timeout: 4000 });
  for (const l of (r.stdout ?? "").split("\n")) if (l.startsWith("p") && want.has(Number(l.slice(1)))) out.add(Number(l.slice(1)));
  return out;
}
/** #713 OUTSIDE DIRECTORY: the directory to remove for a process already proven the run's whose working directory is outside the scratch: a directory that sits
 *  directly in a temp root, was created after the run's scratch directory and is no other run's scratch. Never the temp root itself. Also how a suspect is
 *  told apart (below). Returns the directory, or null. */
function outsideTempDir(cwd: string, since: number, scratchDir: string): string | null {
  if (!cwd) return null;
  let born = since * 1000; try { const b = lstatSync(scratchDir).birthtimeMs; if (b > 0) born = b; } catch { /* scratch already gone: the second-level start time stands */ }
  const roots = new Set<string>(); for (const r of ["/tmp", "/var/tmp", tmpdir(), process.env["TMPDIR"] ?? ""]) { if (!r) continue; try { roots.add(realpathSync(r)); } catch { /* absent */ } }
  for (const root of roots) {
    if (!cwd.startsWith(`${root}/`)) continue;
    const top = join(root, cwd.slice(root.length + 1).split("/")[0]!);
    try {
      const st = lstatSync(top); if (!st.isDirectory() || st.isSymbolicLink() || !(st.birthtimeMs > 0) || st.birthtimeMs < born) return null; // no birth time: a ctime moves with every new entry, so an old shared directory could pass
      if (existsSync(join(top, SCRATCH_MARKER)) || existsSync(join(top, ".loki-run-owned"))) return null;
      return top;
    } catch { return null; }
  }
  return null;
}
/** #713 OUTSIDE HOLDERS: live processes other than `skip` whose working directory or an open file is inside `dir` (linux /proc, else one `lsof +D`). An outside
 *  directory can be shared: a foreign process in a sibling subdirectory must keep it. When the check cannot run (no lsof), the answer is "held". */
function holdersIn(dir: string, skip: Set<number>): number[] | null {
  const out = new Set<number>(), under = (l: string): boolean => l === dir || l.startsWith(`${dir}/`); // /proc links are already resolved
  if (existsSync("/proc/self/fd")) {
    for (const e of readdirSync("/proc")) {
      if (!/^\d+$/.test(e)) continue; const pid = Number(e); if (skip.has(pid)) continue;
      try { if (under(readlinkSync(`/proc/${pid}/cwd`))) { out.add(pid); continue; } } catch { /* gone, or not readable */ }
      try { for (const f of readdirSync(`/proc/${pid}/fd`)) { try { if (under(readlinkSync(`/proc/${pid}/fd/${f}`))) { out.add(pid); break; } } catch { /* closed meanwhile */ } } } catch { /* gone, or not ours */ }
    }
    return [...out];
  }
  const r = spawnSync("lsof", ["-Fp", "+D", dir], { encoding: "utf8", timeout: 8000 });
  if (r.error || r.status === null) return null;
  for (const l of (r.stdout ?? "").split("\n")) if (l.startsWith("p")) { const pid = Number(l.slice(1)); if (pid > 0 && !skip.has(pid)) out.add(pid); }
  return [...out];
}
/** The processes this scratch's run owns, by the evidence above; `why` says which. `outside` is set when an owned process sits in a temp directory made during
 *  the run outside the scratch: that directory is removed once every owned process is gone and no other live process sits in it or holds a file in it. */
export function ownedProcesses(s: SessionScratch): (Cand & { why: string; outside?: string })[] {
  const c = candidates(s.since), pids = c.map((x) => x.pid), nonce = s.nonce ? carriesNonce(pids, s.nonce) : new Set<number>(), marker = holdsFile(pids, join(s.dir, SCRATCH_MARKER)), owned = new Map<number, Cand & { why: string; outside?: string }>();
  // Read each eligible working directory in the same snapshot. One lsof per process made verification cost grow with every other run.
  const folders = cwdsOf(pids.filter(pid => !nonce.has(pid) || marker.has(pid)), true);
  for (const x of c) {
    const cwd = folders.get(x.pid) ?? "";
    const why = nonce.has(x.pid) ? "environment" : marker.has(x.pid) ? "holds the run's marker" : inside(cwd, s.dir) ? "working directory" : x.command.split(/\s+/).some((w) => w.startsWith("/") && inside(w.replace(/[,;:]+$/, ""), s.dir)) ? "command line" : null;
    if (!why) continue;
    const top = marker.has(x.pid) && cwd && !inside(cwd, s.dir) ? outsideTempDir(cwd, s.since, s.dir) : null;
    owned.set(x.pid, { ...x, why, ...(top ? { outside: top } : {}) });
  }
  for (let grew = true; grew;) { grew = false; for (const x of c) if (!owned.has(x.pid) && owned.has(x.ppid)) { owned.set(x.pid, { ...x, why: "child of an owned process" }); grew = true; } }
  return [...owned.values()];
}
/** The working folders of these processes (linux /proc, else one lsof). One that cannot be read is not in it. */
function cwdsOf(pids: number[], literal = false): Map<number, string> {
  const out = new Map<number, string>(); let pid = 0;
  if (existsSync("/proc/self/cwd")) { for (const p of pids) { try { const path = readlinkSync(`/proc/${p}/cwd`); out.set(p, literal ? path : path.replace(/ \(deleted\)$/, "")); } catch { /* gone, or not ours */ } } return out; }
  if (pids.length) for (const l of (spawnSync("lsof", ["-nPw", "-a", "-p", pids.join(","), "-d", "cwd", "-Fpn"], { encoding: "utf8", timeout: 8000 }).stdout ?? "").split("\n")) { if (l.startsWith("p")) pid = Number(l.slice(1)); else if (l.startsWith("n")) out.set(pid, l.slice(1)); }
  return out;
}
export interface Started { pid: number; start: number; name: string; stamp?: string }
/** Keeps a list of what `root` starts, while it runs: every process whose parent is on the list, by number and start time. One whose parent ended before Loki read the
 *  processes is not seen. `found` gets the list when it grows. The returned function reads it a last time and ends the watch. */
export function watchStarted(root: number, found: (seen: Started[]) => void, everyMs = 500): () => void {
  const since = Math.floor(Date.now() / 1000) - 2, seen = new Map<number, Started>(); let busy = false, over = false;
  const take = (text: string, before: number): void => {
    const rows = rowsOf(text, since, before), was = seen.size, live = new Set(rows.filter((x) => x.pid === root || (seen.has(x.pid) && sameStart(seen.get(x.pid)!, x))).map((x) => x.pid));
    for (let grew = true; grew;) { grew = false; for (const x of rows) if (!live.has(x.pid) && live.has(x.ppid)) { live.add(x.pid); seen.set(x.pid, { pid: x.pid, start: x.start, name: procName(x.command), ...(x.stamp ? { stamp: x.stamp } : {}) }); grew = true; } }
    // one first read while it was younger than the reading has no stamp yet: it takes it from a later reading with the same start time
    let stamped = false;
    for (const x of rows) { const k = seen.get(x.pid); if (k && !k.stamp && x.stamp && k.start === x.start) { seen.set(x.pid, { ...k, stamp: x.stamp }); stamped = true; } }
    if (seen.size !== was || stamped) found([...seen.values()]);
  };
  const timer = setInterval(() => {
    if (busy) return; busy = true;
    const before = ticksNow();
    execFile("ps", PS_ALL, { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, timeout: 8000, maxBuffer: 1 << 26 }, (_e, text) => { busy = false; if (!over) take(text, before); });
  }, everyMs);
  timer.unref();
  return () => { if (over) return; over = true; clearInterval(timer); const before = ticksNow(); take(psOut(PS_ALL, 8000), before); };
}
/** Whether a process that started since then and is none of `known` has lost its parent and still runs: then what the app started was not followed to its end, because this one can
 *  be the app's as well as another program's. Without one, everything the app started has ended. The system's own programs, which macOS starts that way, do not count. */
export const lostSight = (since: number, known: readonly Started[]): boolean => {
  const before = ticksNow(), rows = rowsOf(psOut(PS_ALL, 8000), 0, before);
  return orphansOf(rows.filter((x) => x.start >= since), rows.filter((x) => /(?:^|\/)systemd\b.*--user\b/.test(x.command)).map((x) => x.pid)).some((x) => !known.some((k) => k.pid === x.pid && sameStart(k, x)));
};
export const orphansOf = <T extends { ppid: number; command: string }>(rows: readonly T[], reapers: readonly number[] = []): T[] => rows.filter((x) => (x.ppid === 1 || reapers.includes(x.ppid)) && !/^\(|^\/(?:System|usr\/libexec)\//.test(x.command));
/** Those of `seen` that are still running, after up to a second for the ones that are on their way out. */
export function stillRunning(seen: readonly Started[]): Started[] {
  let left = [...seen];
  for (let i = 0; i < 20 && (left = left.filter((x) => alive(x.pid) && stillIs(x) && !psOut(["-o", "stat=", "-p", String(x.pid)]).trim().startsWith("Z"))).length > 0; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return left;
}
/** Ends every process that carries `mark` in its environment or stands in one of `dirs` (folders only the marked work uses), and what those started, wherever they went (a
 *  server that left its process group, a daemon). Start time and mark or folder are read again before each signal, so a number the system gave to another process, or
 *  one that has gone elsewhere since, is not hit. Nothing is found by a name or a port. Returns what it found, ended or not. */
export function stopMarked(mark: string, since: number, dirs: readonly string[] = [], termWaitMs = 1000): Started[] {
  const found = new Map<number, Started>(), pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
  if (!/^\w{12,}$/.test(mark)) return [];
  const real = dirs.map((d) => { try { return realpathSync(d); } catch { return d; } }), stands = (cwd: string | undefined): boolean => !!cwd && real.some((d) => inside(cwd, d));
  for (let round = 0; round < 4; round++) {
    const c = candidates(since), pids = c.map((x) => x.pid), marked = carriesNonce(pids, mark), own = new Set(marked);
    if (real.length) for (const [pid, cwd] of cwdsOf(pids)) if (stands(cwd)) own.add(pid);
    const direct = new Set(own);
    for (let grew = true; grew;) { grew = false; for (const x of c) if (!own.has(x.pid) && own.has(x.ppid)) { own.add(x.pid); grew = true; } }
    const mine = c.filter((x) => own.has(x.pid) && alive(x.pid));
    const still = (x: Cand): boolean => alive(x.pid) && (!direct.has(x.pid) || carriesNonce([x.pid], mark).has(x.pid) || (real.length > 0 && stands(cwdsOf([x.pid]).get(x.pid)))) && stillIs(x);
    const send = (sig: NodeJS.Signals): void => { for (const x of mine) if (still(x)) { try { process.kill(x.pid, sig); } catch { /* gone */ } } };
    if (mine.length === 0) break;
    for (const x of mine) found.set(x.pid, { pid: x.pid, start: x.start, name: procName(x.command), ...(x.stamp ? { stamp: x.stamp } : {}) });
    send("SIGTERM");
    for (let i = 0; i < Math.ceil(termWaitMs / 50) && mine.some((x) => alive(x.pid)); i++) pause(50);
    send("SIGKILL"); pause(50);
  }
  return [...found.values()];
}
/** One process in a cleanup record: the base name of its executable only, never its arguments (a command line can carry a password or a token). */
export interface ScratchProc { pid: number; name: string; port: number | null; why: string }
export const procName = (command: string): string => (command.trim().split(/\s+/)[0] ?? "").split("/").pop()!.slice(0, 60);
/** #713 SUSPECT: a listener the run's evidence does not cover but that looks like a leak (it started during the run, its parent is init, and its working
 *  directory is in a temp directory made after the scratch). Recorded for a person to check, never signalled; its directory is never removed. It may be another
 *  run's or an unrelated test's. */
export interface ScratchSuspect { pid: number; name: string; port: number; cwd: string }
export interface ScratchCleanup { dir: string; stopped: ScratchProc[]; left: ScratchProc[]; removed: boolean; kept?: string; outside_removed?: string[]; outside_kept?: { dir: string; pids: number[] }[]; suspects?: ScratchSuspect[] }
function suspectProcesses(s: SessionScratch, skip: Set<number>): ScratchSuspect[] {
  const out: ScratchSuspect[] = [];
  const rows = candidates(s.since).filter(x => x.ppid === 1 && !skip.has(x.pid) && alive(x.pid));
  const folders = cwdsOf(rows.map(x => x.pid), true);
  for (const x of rows) {
    const cwd = folders.get(x.pid); if (!cwd || inside(cwd, s.dir) || !outsideTempDir(cwd, s.since, s.dir)) continue;
    const port = portOf(x.pid); if (port !== null) out.push({ pid: x.pid, name: procName(x.command), port, cwd: cwd.slice(0, 200) });
  }
  return out.slice(0, 20);
}
/** Stops every process the run owns (start time rechecked before each signal; TERM, about 2 s, then KILL), scans again until nothing owned is alive, and
 *  only then removes the directory (its marker must hold its own path). A pid the session listed in <dir>/pids that is not provably the run's is left alone and
 *  reported. `signal` is a test seam. Never throws. */
export function cleanupSessionScratch(s: SessionScratch, o: { signal?: (pid: number, sig: NodeJS.Signals) => void; termWaitMs?: number } = {}): ScratchCleanup {
  const send = o.signal ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); }), stopped: ScratchCleanup["stopped"] = [], left: ScratchCleanup["left"] = [];
  let still: (Cand & { why: string })[] = []; const outside = new Set<string>();
  try {
    for (let round = 0; round < 4; round++) {
      const own = ownedProcesses(s).filter((x) => alive(x.pid));
      if (own.length === 0) { still = []; break; }
      for (const x of own) if (x.outside) outside.add(x.outside);
      const info = own.map((x) => ({ ...x, port: portOf(x.pid) }));
      for (const x of info) { if (stillIs(x)) { try { send(x.pid, "SIGTERM"); } catch { /* gone */ } } }
      for (let i = 0; i < Math.ceil((o.termWaitMs ?? 2000) / 100) && info.some((x) => alive(x.pid)); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      for (const x of info) if (alive(x.pid) && stillIs(x)) { try { send(x.pid, "SIGKILL"); } catch { /* gone */ } }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      for (const x of info) if (!stopped.some((y) => y.pid === x.pid)) stopped.push({ pid: x.pid, name: procName(x.command), port: x.port, why: x.why });
      still = info.filter((x) => alive(x.pid) && stillIs(x));
    }
    try {
      const listed = [...new Set(readFileSync(join(s.dir, "pids"), "utf8").split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number))];
      for (const pid of listed) if (alive(pid) && !stopped.some((y) => y.pid === pid)) left.push({ pid, name: procName(psOut(["-o", "comm=", "-p", String(pid)])), port: portOf(pid), why: "left running, not proven ours" });
    } catch { /* no pids file: it is only a hint */ }
  } catch { /* never fails the run */ }
  let suspects: ScratchSuspect[] = []; try { suspects = suspectProcesses(s, new Set([...stopped, ...left].map((x) => x.pid))); } catch { /* a record only */ }
  const sus = suspects.length ? { suspects } : {};
  const live = stopped.filter((x) => still.some((y) => y.pid === x.pid));
  if (live.length) return { dir: s.dir, stopped, left, removed: false, ...sus, kept: `kept: ${live.length} owned process(es) did not stop: ${live.map((x) => x.pid).join(", ")}` };
  // #713: only after every owned process is gone, and only when no other live process sits in the directory or holds a file in it (then it is kept and named)
  const outside_removed: string[] = [], outside_kept: { dir: string; pids: number[] }[] = [], mine = new Set([process.pid, ...stopped.map((x) => x.pid)]);
  for (const d of outside) {
    let held: number[] | null = null; try { held = holdersIn(d, mine); } catch { held = null; }
    if (held === null || held.length) { outside_kept.push({ dir: d, pids: (held ?? []).slice(0, 20) }); continue; }
    try { rmSync(d, { recursive: true, force: true }); if (!existsSync(d)) outside_removed.push(d); } catch { /* left: the next run's scan or the user */ }
  }
  let removed = false;
  try { if (readFileSync(join(s.dir, SCRATCH_MARKER), "utf8") === s.dir) { try { chmodSync(join(s.dir, TASK_MEMORY_SUBDIR), 0o700); } catch { /* no task memory here */ } rmSync(s.dir, { recursive: true, force: true }); removed = !existsSync(s.dir); } } catch { removed = !existsSync(s.dir); } // TASK MEMORY: its read-only directory is made writable first, or the removal fails on it
  return { dir: s.dir, stopped, left, removed, ...(outside_removed.length ? { outside_removed } : {}), ...(outside_kept.length ? { outside_kept } : {}), ...sus };
}
/** The record a run wrote at scratch creation, when its directory still exists. */
export function readScratchRecord(runDir: string, record: string = SCRATCH_RECORD): (SessionScratch & { worker_pid?: number }) | null {
  try { const r = JSON.parse(readFileSync(join(runDir, record), "utf8")) as SessionScratch & { worker_pid?: number }; return typeof r.dir === "string" && typeof r.since === "number" && existsSync(r.dir) ? r : null; } catch { return null; }
}
/** Q1 SCRATCH-FINAL: what the worker's exit hook cleaned (a cancelled or aborted run ends before implement records anything), kept in the run directory
 *  for the supervisor to turn into the scratch.cleanup event. */
export const SCRATCH_EXIT_RECORD = "scratch-cleanup.json";
export function writeExitCleanup(runDir: string, r: ScratchCleanup): void { try { writeFileSync(join(runDir, SCRATCH_EXIT_RECORD), JSON.stringify(r) + "\n", { mode: 0o600 }); } catch { /* the event is a record, never a reason to fail */ } }
export function readExitCleanup(runDir: string): ScratchCleanup | null { try { const r = JSON.parse(readFileSync(join(runDir, SCRATCH_EXIT_RECORD), "utf8")) as ScratchCleanup; return Array.isArray(r.stopped) && Array.isArray(r.left) ? r : null; } catch { return null; } }
/** The supervisor's pass after the worker exited, and the next run's pass over records whose worker is gone: the same ownership cleanup. */
export function cleanupScratchRecord(runDir: string): ScratchCleanup | null {
  return [SCRATCH_RECORD, PROVER_SCRATCH_RECORD].map((f) => {
    const r = readScratchRecord(runDir, f);
    return r ? cleanupSessionScratch({ dir: r.dir, since: r.since, nonce: r.nonce ?? "" }) : null;
  }).reduce(bothCleanups);
}
/** The cleanups of the builder's scratch and of the independent prover's as one record. */
export function bothCleanups(a: ScratchCleanup | null, b: ScratchCleanup | null): ScratchCleanup | null {
  if (a === null || b === null) return a ?? b;
  const kept = [a.kept, b.kept].filter(Boolean).join("; ");
  const all = <K extends "outside_removed" | "outside_kept" | "suspects">(k: K): Partial<ScratchCleanup> => (a[k] || b[k] ? { [k]: [...(a[k] ?? []), ...(b[k] ?? [])] } : {});
  return { dir: a.dir, stopped: [...a.stopped, ...b.stopped], left: [...a.left, ...b.left], removed: a.removed && b.removed, ...(kept ? { kept } : {}), ...all("outside_removed"), ...all("outside_kept"), ...all("suspects") };
}
export function cleanupStaleScratches(lokiRoot: string): ScratchCleanup[] {
  const out: ScratchCleanup[] = []; let runs: string[] = [];
  try { runs = readdirSync(join(lokiRoot, "runs")); } catch { return out; }
  for (const id of runs) { const d = join(lokiRoot, "runs", id), r = readScratchRecord(d) ?? readScratchRecord(d, PROVER_SCRATCH_RECORD); if (r && typeof r.worker_pid === "number" && !alive(r.worker_pid)) { const c = cleanupScratchRecord(d); if (c) out.push(c); } }
  return out;
}
