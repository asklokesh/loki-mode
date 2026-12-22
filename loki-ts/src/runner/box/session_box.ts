// One model session in one box made through the box driver (13.6.0). The same code runs for every driver: the session's work goes in as a git bundle of a
// snapshot, the session runs as a detached job, its output is read from an offset, the box's end time is renewed while this process watches, and the work
// comes back as a bundle that is checked into a bare repository before it touches the work folder. A box lives for one session.
// New file: no file owned a session that runs through the driver; engine10/session.ts launches this through `loki engine10 box-session`.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { applyCommit, importBundle, makeBundle, snapshotCommit } from "../ckpt/bundle.ts";
import { saveCheckpoint } from "../ckpt/save.ts";
import { openCheckpointStore } from "../ckpt/open.ts";
import type { CheckpointStore } from "../ckpt/types.ts";
import { boxIdFor, installId } from "./labels.ts";
import { boxEndMinutes, isolationRefusal, openDriver, requiredIsolation } from "./open.ts";
import { probesLine, wallProbes } from "./probes.ts";
import type { BoxDriver, CpuKind, Job } from "./types.ts";

export const BOX_WORK = "/work";
const BOX_IN = "/tmp/loki-in", BOX_OUT = "/tmp/loki-out";
const MAX_FILE = 64 * 1024 * 1024, LAST_SNAPSHOT_MS = 60_000;

export interface BoxSessionPlan { run: string; attempt: string; org: string; sessionId: string; image: string; workDir: string; runDir: string | null; command: string[]; env: Record<string, string>; network: "none" | { gate: string }; endMinutes: number; checkpointEveryMs: number; size?: { cpu: number; memory_mb: number } }
export interface BoxRow { v: 1; type: "box.created" | "box.probed" | "box.renewed" | "box.ended" | "checkpoint.saved" | "checkpoint.held"; run: string; at: string; data: Record<string, unknown> }
/** head: the commit whose files are now in the work folder (the last bundle's, else the last checkpoint's); null when none came back. */
export interface BoxSessionResult { exit: number | null; state: "exited" | "lost" | "stopped" | "refused"; why: string | null; head: string | null; box: string }
export const boxKey = (p: Pick<BoxSessionPlan, "run" | "attempt" | "sessionId">): string => `${p.run}/${p.attempt}/${p.sessionId}`;
export const boxRowsFile = (runDir: string): string => join(runDir, "box.jsonl");

// ---- tar: a small ustar writer and a reader that only names regular files; nothing a box sends is ever extracted by a tar program ----
const enc = new TextEncoder(), dec = new TextDecoder();
const octal = (n: number, len: number): string => n.toString(8).padStart(len - 1, "0") + "\0";
function header(name: string, size: number, mode: number): Uint8Array | null {
  let prefix = "", base = name;
  if (enc.encode(name).length > 100) {
    const i = name.lastIndexOf("/", 155 + 100);
    const cut = name.slice(0, i), rest = name.slice(i + 1);
    if (i <= 0 || enc.encode(cut).length > 155 || enc.encode(rest).length > 100) return null;
    prefix = cut;
    base = rest;
  }
  const h = new Uint8Array(512);
  const put = (s: string, at: number): void => { h.set(enc.encode(s), at); };
  put(base, 0); put(octal(mode, 8), 100); put(octal(0, 8), 108); put(octal(0, 8), 116); put(octal(size, 12), 124); put(octal(0, 12), 136);
  put("        ", 148); put("0", 156); put("ustar\0", 257); put("00", 263); put(prefix, 345);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
function tarOf(files: { name: string; data: Uint8Array; mode?: number }[]): { tar: Uint8Array; dropped: string[] } {
  const parts: Uint8Array[] = [], dropped: string[] = [];
  for (const f of files) {
    const h = header(f.name, f.data.length, f.mode ?? 0o600);
    if (!h) { dropped.push(f.name); continue; }
    parts.push(h, f.data, new Uint8Array((512 - (f.data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return { tar: out, dropped };
}
const cstr = (b: Uint8Array): string => { const i = b.indexOf(0); return dec.decode(i < 0 ? b : b.subarray(0, i)); };
/** Regular files only: links, devices and folders are skipped. A body over limit bytes ends the reading (null). */
function untar(bytes: Uint8Array, limit: number): { name: string; data: Uint8Array }[] | null {
  const out: { name: string; data: Uint8Array }[] = [];
  let at = 0, longName: string | null = null;
  while (at + 512 <= bytes.length) {
    const h = bytes.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(cstr(h.subarray(124, 136)).trim() || "0", 8), type = String.fromCharCode(h[156] || 48);
    if (!Number.isFinite(size) || size < 0 || size > limit) return null;
    const body = bytes.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = cstr(body); continue; }
    if (type === "x" || type === "g") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(dec.decode(body));
      if (type === "x" && m) longName = m[1]!;
      continue;
    }
    const prefix = cstr(h.subarray(345, 500)), own = cstr(h.subarray(0, 100)), name = longName ?? (prefix ? `${prefix}/${own}` : own);
    longName = null;
    if (type === "0") out.push({ name, data: body.slice() });
  }
  return out;
}

// ---- what runs inside the box: plain sh, git only ----
const PRELUDE = 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="*"; ';
// $1 = the input folder, $2 = the snapshot commit, $3 = the base: the box sees the same uncommitted work as the folder outside.
const CLONE = `set -e; mkdir -p ${BOX_WORK}; cd ${BOX_WORK}; git init -q; git bundle unbundle "$1/work.bundle" >/dev/null; git checkout -q -f --detach "$2"; git reset -q --mixed "$3"; if [ -d "$1/files" ]; then cp -R "$1/files/." ${BOX_WORK}/; fi; mkdir -p ${BOX_WORK}/.loki`;
// $1 = the output folder, $2 = the base, $3 = a private index file: a snapshot with a temp index; the box's HEAD, branch and index do not move.
const SNAP = `cd ${BOX_WORK} || exit 1; mkdir -p "$1"; export GIT_INDEX_FILE="$3"; rm -f "$GIT_INDEX_FILE"; git add -A . || exit 1; git rm -r -q --cached --ignore-unmatch -- .loki || exit 1; t=$(git write-tree) || exit 1; c=$(git -c user.name=loki -c user.email=loki@localhost commit-tree "$t" -p HEAD -m "loki box snapshot") || exit 1; git update-ref refs/loki/snap "$c" || exit 1; git bundle create "$1/snap.bundle" refs/loki/snap "^$2" >/dev/null 2>&1`;
// The session's own outputs only, regular files not over 64 MB, copied to one folder that is then fetched.
const OUTPUTS = `mkdir -p "$1/dot-loki"; cd ${BOX_WORK}/.loki 2>/dev/null || exit 0; for f in iteration-*.log bounds-*.jsonl metrics/result-cost-*.json metrics/partial-usage-*.json sessions/e10-session-*.json runs/*/e10-session-*.json; do if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le ${MAX_FILE} ]; then mkdir -p "$1/dot-loki/$(dirname "$f")" && cp "$f" "$1/dot-loki/$f"; fi; done; exit 0`;
// Runs the session: its pid is kept so an abort can stop it by pid.
const WRAP = `cd ${BOX_WORK} && mkdir -p ${BOX_OUT} && echo $$ > ${BOX_OUT}/session.pid && exec "$@"`;
const STOP = `p=$(cat ${BOX_OUT}/session.pid 2>/dev/null) || exit 0; kill -TERM "$p" 2>/dev/null; sleep 2; kill -KILL "$p" 2>/dev/null; exit 0`;
const OUTPUT_OK = /^(iteration-[\w.-]+\.log|bounds-[\w.-]+\.jsonl|metrics\/result-cost-[\w.-]+\.json|metrics\/partial-usage-[\w.-]+\.json|sessions\/e10-session-[\w.-]+\.json|runs\/[\w.-]+\/e10-session-[\w.-]+\.json)$/;

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const plain = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
function withLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, no) => { t = setTimeout(() => no(new Error(`took longer than ${Math.round(ms / 1000)} seconds`)), ms); })]).finally(() => clearTimeout(t));
}
const gitOut = (cwd: string, args: string[]): string | null => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : null;
};

export interface BoxIo { out: (chunk: string) => void; err: (line: string) => void; signal: AbortSignal; store?: CheckpointStore | null; note?: (row: BoxRow) => void; now?: () => number; sleep?: (ms: number) => Promise<void> }

export async function runInBox(d: BoxDriver, p: BoxSessionPlan, io: BoxIo): Promise<BoxSessionResult> {
  const now = io.now ?? Date.now, sleep = io.sleep ?? realSleep, store = io.store ?? null;
  const key = boxKey(p), id = boxIdFor(key), workDir = resolve(p.workDir);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const note = (type: BoxRow["type"], data: Record<string, unknown>): void => { try { io.note?.({ v: 1, type, run: p.run, at: iso(now()), data }); } catch { /* a record that cannot be written never ends a session */ } };
  const result = (state: BoxSessionResult["state"], exit: number | null, why: string | null, head: string | null): BoxSessionResult => ({ exit, state, why, head, box: id });
  const ownBare = p.runDir === null;
  const bareDir = p.runDir ? join(p.runDir, "box", "import.git") : mkdtempSync(join(tmpdir(), "loki-box-import-"));
  let created = false;
  const finish = async (r: BoxSessionResult): Promise<BoxSessionResult> => {
    if (created) {
      note("box.ended", { box: id, state: r.state, exit: r.exit });
      void d.stop(id).catch(() => undefined).then(() => d.delete(id)).catch(() => undefined); // not waited for: the end time and the sweep find what is left
    }
    if (ownBare) { try { rmSync(bareDir, { recursive: true, force: true }); } catch { /* temp */ } }
    return r;
  };
  // a. the folder as it is, without moving HEAD
  let base: string | null, snap: string, bundle: Uint8Array;
  try {
    base = gitOut(workDir, ["rev-parse", "HEAD"]);
    if (base === null) return await finish(result("refused", null, "the work folder is not a git checkout with a commit, so there is nothing to send to a box", null));
    snap = snapshotCommit(workDir, `box ${key}`);
    bundle = makeBundle(workDir, snap, null);
  } catch (e) {
    return await finish(result("refused", null, `the work folder could not be packed for the box: ${plain(e)}`, null));
  }
  // b. the record first, then the box
  const endMs = p.endMinutes * 60_000;
  const endTime = iso(now() + endMs);
  note("box.created", { box: id, driver: d.name, key, end_time: endTime });
  // the session's environment: a path under the work folder moves to /work and a file it names goes in with the work; a host path outside it is dropped and named
  const env: Record<string, string> = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
  const files: { name: string; data: Uint8Array }[] = [{ name: "work.bundle", data: bundle }];
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(p.env)) {
    const path = v.startsWith("/") && !/[\n\0]/.test(v) && !v.includes(":");
    if (!path || !within(v, workDir)) {
      if (path && k.startsWith("LOKI_")) { dropped.push(k); continue; } // a host path the box cannot see, as containerRunArgv drops it
      env[k] = v;
      continue;
    }
    const rel = relative(workDir, v);
    env[k] = rel === "" ? BOX_WORK : `${BOX_WORK}/${rel}`;
    try {
      const st = lstatSync(v);
      if (rel === "" || rel.startsWith(".git/") || !st.isFile() || st.size > MAX_FILE) continue;
      files.push({ name: `files/${rel}`, data: new Uint8Array(readFileSync(v)) });
    } catch { /* a path that is not there is still rewritten */ }
  }
  if (dropped.length > 0) io.err(`these settings name a path outside the work folder and were not sent to the box: ${dropped.sort().join(", ")}`);
  let cpu: CpuKind = "x86_64";
  try {
    const f = await d.capabilities();
    cpu = f.cpu_kinds[0] ?? cpu;
    const refusal = isolationRefusal(f.isolation, requiredIsolation());
    if (refusal) return await finish(result("refused", null, refusal, null));
  } catch (e) {
    return await finish(result("refused", null, plain(e), null));
  }
  try {
    await d.create({ key, image: p.image, size: p.size ?? { cpu: 2, memory_mb: 4096 }, cpu_kind: cpu, labels: { install: installId(), org: p.org, run: p.run, attempt: p.attempt, role: "box" }, end_time: endTime, env, network: p.network });
    created = true;
  } catch (e) {
    created = true; // the box may exist even though the answer was lost; the end below stops and deletes it by id
    return await finish(result("refused", null, plain(e), null));
  }
  // c. the wall probes: recorded and printed, never a reason to refuse in 13.6.0
  try {
    const probes = await wallProbes(d, id, {});
    note("box.probed", { box: id, at: probes.at, ms: probes.ms, probes: probes.probes });
    io.err(probesLine(probes));
  } catch (e) {
    io.err(`the wall probes did not run: ${plain(e)}`);
  }
  // d. the work and the session's input files go in
  const packed = tarOf(files);
  if (packed.dropped.length > 0) io.err(`these input files have names too long for the box and were left out: ${packed.dropped.join(", ")}`);
  const step = async (script: string, args: string[], limitMs: number): Promise<{ code: number | null; out: string }> => {
    const job = await d.run(id, ["sh", "-c", PRELUDE + script, "loki-step", ...args], true);
    const until = Date.now() + limitMs;
    let out = "", off = 0;
    for (;;) {
      const s = await d.status(job);
      const l = await d.logs(job, off);
      off = l.next;
      out += l.text;
      if (s.state === "exited") return { code: s.exit_code, out };
      if (s.state === "lost") return { code: null, out };
      if (Date.now() > until) throw new Error(`a step took longer than ${Math.round(limitMs / 1000)} seconds`);
      await realSleep(100);
    }
  };
  try {
    await d.put(id, packed.tar, BOX_IN);
    const c = await step(CLONE, [BOX_IN, snap, base], 5 * 60_000);
    if (c.code !== 0) return await finish(result("refused", null, `the box could not take the work: ${c.out.trim().split("\n").pop()?.slice(0, 160) || "its setup step failed"}`, null));
  } catch (e) {
    return await finish(result("refused", null, `the box could not take the work: ${plain(e)}`, null));
  }
  // e. the session
  let job: Job;
  try {
    job = await d.run(id, ["sh", "-c", WRAP, "loki-session", ...p.command], true);
  } catch (e) {
    return await finish(result("refused", null, `the session could not start in the box: ${plain(e)}`, null));
  }
  const alternates = ((): string | undefined => { const o = gitOut(workDir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]); return o ?? undefined; })();
  let offset = 0, lastCommit: string | null = null, n = 0, ck: { job: Job; dir: string } | null = null, bad = 0;
  const renewEveryMs = Math.max(1, p.endMinutes / 3) * 60_000;
  let nextRenew = now() + renewEveryMs, nextCk = p.checkpointEveryMs > 0 ? now() + p.checkpointEveryMs : Infinity;
  const drain = async (): Promise<void> => {
    for (;;) {
      const l = await d.logs(job, offset);
      if (l.text === "") return;
      io.out(l.text);
      offset = l.next;
    }
  };
  const bring = async (dir: string): Promise<{ commit: string; bytes: Uint8Array } | { why: string }> => {
    const tar = await d.fetch(id, dir);
    const got = untar(tar, 2 * 1024 * 1024 * 1024)?.find((f) => f.name.endsWith("snap.bundle"));
    if (!got) return { why: "the box sent no bundle" };
    const r = importBundle(got.data, { bareDir, ...(alternates ? { alternates } : {}) });
    return r.ok ? { commit: r.commit, bytes: got.data } : { why: r.why };
  };
  const keep = async (got: { commit: string; bytes: Uint8Array }): Promise<void> => {
    const row = await saveCheckpoint({ run: p.run, attempt: p.attempt, runDir: p.runDir ?? bareDir, bareDir, commit: got.commit, base, bytes: got.bytes, store, now: () => new Date(now()) });
    lastCommit = got.commit;
    note(row.held ? "checkpoint.held" : "checkpoint.saved", row as unknown as Record<string, unknown>);
  };
  let state: BoxSessionResult["state"] = "exited", exit: number | null = null;
  for (;;) {
    if (io.signal.aborted) { state = "stopped"; break; }
    try {
      await drain();
      const s = await d.status(job);
      bad = 0;
      if (s.state === "exited") { await drain(); exit = s.exit_code; break; }
      if (s.state === "lost") { state = "lost"; break; }
    } catch (e) {
      if (++bad >= 5) { io.err(`the box stopped answering: ${plain(e)}`); state = "lost"; break; }
    }
    if (now() >= nextRenew) {
      try {
        const end = iso(now() + endMs);
        await d.renew(id, end);
        note("box.renewed", { box: id, end_time: end });
        nextRenew = now() + renewEveryMs;
      } catch (e) {
        io.err(`the box's end time could not be moved: ${plain(e)}`);
        nextRenew = now() + 60_000;
      }
    }
    try {
      if (ck) {
        const s = await d.status(ck.job);
        if (s.state !== "running") {
          const dir = ck.dir;
          ck = null;
          if (s.state === "exited" && s.exit_code === 0) {
            const got = await bring(dir);
            if ("commit" in got) await keep(got);
            else io.err(`a checkpoint could not be taken in: ${got.why}`);
          }
        }
      } else if (now() >= nextCk) {
        n++;
        const dir = `${BOX_OUT}/c${n}`;
        ck = { job: await d.run(id, ["sh", "-c", PRELUDE + SNAP, "loki-checkpoint", dir, base, `${BOX_OUT}/idx-c${n}`], true), dir };
        nextCk = now() + p.checkpointEveryMs;
      }
    } catch (e) {
      ck = null;
      io.err(`a checkpoint was not taken: ${plain(e)}`);
    }
    await sleep(1000);
  }
  // f. the end
  if (state === "stopped") {
    try { await withLimit(step(STOP, [], 15_000), 15_000); } catch { /* the box is deleted below */ }
  }
  let head: string | null = null, whyNot: string | null = null;
  try {
    const dir = `${BOX_OUT}/last`;
    const r = await withLimit((async () => {
      const t = await step(SNAP, [dir, base, `${BOX_OUT}/idx-last`], LAST_SNAPSHOT_MS);
      if (t.code !== 0) throw new Error(`the snapshot step failed${t.out.trim() ? `: ${t.out.trim().split("\n").pop()!.slice(0, 120)}` : ""}`);
      const got = await bring(dir);
      if (!("commit" in got)) throw new Error(got.why);
      return got;
    })(), LAST_SNAPSHOT_MS);
    await keep(r);
    head = r.commit;
  } catch (e) {
    io.err(lastCommit ? `the last bundle could not be fetched (${plain(e)}); the last checkpoint is used` : `the last bundle could not be fetched (${plain(e)}) and no checkpoint was saved`);
    head = lastCommit;
    if (!lastCommit) whyNot = "no work came back from the box";
  }
  if (head) {
    const ap = applyCommit(workDir, bareDir, head);
    if (!ap.ok) { whyNot = `the work from the box was not applied: ${ap.why}`; head = null; }
  }
  try {
    const o = await withLimit(step(OUTPUTS, [`${BOX_OUT}/outputs`], 30_000).then(() => d.fetch(id, `${BOX_OUT}/outputs/dot-loki`)), 30_000);
    for (const f of untar(o, MAX_FILE) ?? []) {
      const rel = f.name.replace(/^\.?\/?dot-loki\//, "");
      if (rel.includes("..") || !OUTPUT_OK.test(rel) || f.data.length > MAX_FILE) continue;
      const to = join(workDir, ".loki", rel);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, f.data, { mode: 0o600 });
    }
  } catch (e) {
    io.err(`the session's own files could not be fetched: ${plain(e)}`);
  }
  const why = state === "lost" ? whyNot ?? "the box or its job was lost" : whyNot;
  return await finish(result(state, state === "exited" ? (exit === 0 && whyNot ? 1 : exit) : null, why, head));
}

/** `loki engine10 box-session`: the plan is JSON in the file named by LOKI_BOX_PLAN_FILE (mode 600, removed by the caller). Exits with the job's code,
 *  1 when the box was lost or refused, 143 when stopped. Standard output is the session's output, standard error is the rest. */
export async function boxSessionMain(_args: string[]): Promise<number> {
  const file = process.env["LOKI_BOX_PLAN_FILE"] ?? "";
  let plan: BoxSessionPlan;
  try { plan = JSON.parse(readFileSync(file, "utf8")) as BoxSessionPlan; } catch { process.stderr.write("box session refused: no readable plan\n"); return 1; }
  const d = openDriver({ ...process.env, LOKI_BOX_DRIVER: "container" });
  if (!d) { process.stderr.write("box session refused: no box driver\n"); return 1; }
  plan.endMinutes = plan.endMinutes >= 1 ? plan.endMinutes : boxEndMinutes();
  const ac = new AbortController();
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => ac.abort());
  const rows = plan.runDir ? boxRowsFile(plan.runDir) : null;
  if (rows) { mkdirSync(dirname(rows), { recursive: true }); if (!existsSync(rows)) writeFileSync(rows, "", { mode: 0o600 }); chmodSync(rows, 0o600); }
  const r = await runInBox(d, plan, {
    out: (c) => { process.stdout.write(c); }, err: (l) => { process.stderr.write(`${l}\n`); }, signal: ac.signal, store: openCheckpointStore(),
    note: (row) => { if (rows) appendFileSync(rows, `${JSON.stringify(row)}\n`); },
  });
  if (r.why) process.stderr.write(`box session ${r.state}: ${r.why}\n`);
  if (r.state === "stopped") return 143;
  if (r.state === "exited") return r.exit ?? 1;
  return 1;
}
