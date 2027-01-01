// One model session in one box made through the box driver. The same code runs for every driver: the session's work goes in as a git bundle of a
// snapshot, the session runs as a detached job, its output is read from an offset, the box's end time is renewed while this process watches, and the work
// comes back as a bundle that is checked into a bare repository before it touches the work folder. A box lives for one session.
// New file: no file owned a session that runs through the driver; engine10/session.ts launches this through `loki engine10 box-session`.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { applyCommit, importBundle, makeBundle, snapshotCommit } from "../ckpt/bundle.ts";
import { saveCheckpoint } from "../ckpt/save.ts";
import { openCheckpointStore } from "../ckpt/open.ts";
import type { CheckpointStore } from "../ckpt/types.ts";
import { harnessOutputs } from "../../util/config_fence.ts";
import { hubHeaders, namedHub, SECRET_DIRS, SECRET_FILE_GLOBS } from "../../util/credential_env.ts";
import { githubRepoOf } from "../../util/receipt_record.ts";
import { envStoreDir, envStoreOf, folderStore, stale, type EnvRef, type EnvStore } from "./env_store.ts";
import { commitBox, spawnExec, type BoxLimits } from "./container.ts";
import { boxIdFor, installId } from "./labels.ts";
import { boxEndMinutes, isolationRefusal, openDriver, requiredIsolation } from "./open.ts";
import { probesLine, wallProbes } from "./probes.ts";
import type { BoxDriver, CpuKind, Job } from "./types.ts";
import { escapeRegex } from "../../util/regex_escape.ts";

/** The checkout in the box: a folder of its own under the disk, so its name can be told apart in a text and changed back. */
export const BOX_WORK = "/work/checkout";
const BOX_IN = "/tmp/loki-in", BOX_OUT = "/tmp/loki-out", BOX_SCRATCH = "/tmp/loki-scratch", BOX_DENIED = `${BOX_OUT}/denied.jsonl`;
const MAX_FILE = 64 * 1024 * 1024, LAST_SNAPSHOT_MS = 60_000, PULSE_MS = 20_000, SCRATCH_FILE = 8 * 1024 * 1024, SCRATCH_FILES = 2000;

export interface BoxSessionPlan { run: string; attempt: string; org: string; sessionId: string; image: string; workDir: string; runDir: string | null; command: string[]; env: Record<string, string>; network: "none" | { gate: string }; endMinutes: number; checkpointEveryMs: number; size?: { cpu: number; memory_mb: number }; limits?: BoxLimits;
  /** Absolute paths the box must not get and may not write: the checkout's untracked secret files and the paths closed to this session. */
  hide?: string[];
  /** owner/name, for the saved environment; read from the checkout's origin when absent. */
  repo?: string;
  /** Keep this run's environment (the Hub's switch saved_env); asked of the Hub when absent. */
  keep?: boolean }
export interface BoxRow { v: 1; type: "env.restored" | "env.fallback" | "env.kept" | "env.keep_failed" | "box.created" | "box.probed" | "box.renewed" | "box.renewal_failed" | "box.expired" | "box.ended" | "checkpoint.saved" | "checkpoint.held"; run: string; session: string; at: string; data: Record<string, unknown> }
/** head: the commit whose files are now in the work folder (the last bundle's, else the last checkpoint's); null when none came back. */
export interface BoxSessionResult { exit: number | null; state: "exited" | "lost" | "stopped" | "refused"; why: string | null; head: string | null; box: string }
export const boxKey = (p: Pick<BoxSessionPlan, "run" | "attempt" | "sessionId">): string => `${p.run}/${p.attempt}/${p.sessionId}`;
export const boxRowsFile = (runDir: string): string => join(runDir, "box.jsonl");
/** One line that changes when the checkout in the box changes: the work folder here stays still while a box works, so the engine's watchdog reads this too. */
export const boxPulseFile = (runDir: string, sessionId: string): string => join(runDir, "box", `pulse-${sessionId}`);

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
function untar(bytes: Uint8Array, limit: number): { name: string; data: Uint8Array; run: boolean }[] | null {
  const out: { name: string; data: Uint8Array; run: boolean }[] = [];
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
    if (type === "0") out.push({ name, data: body.slice(), run: (parseInt(cstr(h.subarray(100, 108)).trim() || "0", 8) & 0o100) !== 0 });
  }
  return out;
}

// ---- what runs inside the box: plain sh, git only ----
const PRELUDE = 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="*"; ';
// $1 = the input folder, $2 = the snapshot commit, $3 = the base, the rest = folders the session expects to find: the box sees the same uncommitted work as the folder outside.
const CLONE = `set -e; mkdir -p ${BOX_WORK}; cd ${BOX_WORK}; git init -q; git bundle unbundle "$1/work.bundle" >/dev/null; git checkout -q -f --detach "$2"; git clean -ffdq; git reset -q --mixed "$3"; if [ -d "$1/files" ]; then cp -R "$1/files/." ${BOX_WORK}/; fi; mkdir -p ${BOX_WORK}/.loki ${BOX_SCRATCH} ${BOX_OUT}; if [ -d "$1/scratch" ]; then cp -R "$1/scratch/." ${BOX_SCRATCH}/; fi; : > ${BOX_DENIED}; shift 3; for d in "$@"; do mkdir -p "$d"; done`;
// $1 = the output folder, $2 = the base, $3 = a private index file, $4 = the snapshot the box started from, so a tracked file that git ignores stays in it: a snapshot with a temp index; the box's HEAD, branch and index do not move.
const SNAP = `cd ${BOX_WORK} || exit 1; mkdir -p "$1"; export GIT_INDEX_FILE="$3"; rm -f "$GIT_INDEX_FILE"; git read-tree "$4" || exit 1; git add -A . || exit 1; git reset -q "$4" -- .loki || exit 1; t=$(git write-tree) || exit 1; c=$(git -c user.name=loki -c user.email=loki@localhost commit-tree "$t" -p HEAD -m "loki box snapshot") || exit 1; git update-ref refs/loki/snap "$c" || exit 1; git bundle create "$1/snap.bundle" refs/loki/snap "^$2" >/dev/null 2>&1`;
// $1 = the output folder, the rest = files under .loki the stage asked for. The session's own outputs only, regular files not over 64 MB, copied to one folder that is then fetched.
const OUTPUTS = `o=$1; shift; mkdir -p "$o/dot-loki"; cd ${BOX_WORK}/.loki 2>/dev/null || exit 0; for f in "$@" iteration-*.log bounds-*.jsonl metrics/result-cost-*.json metrics/partial-usage-*.json sessions/e10-session-*.json runs/*/e10-session-*.json; do if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le ${MAX_FILE} ]; then mkdir -p "$o/dot-loki/$(dirname "$f")" && cp "$f" "$o/dot-loki/$f"; fi; done; exit 0`;
// What the session left in its scratch folder (its proof script and what it printed): regular files not over 8 MB, no packages.
const SCRATCH_OUT = `cd ${BOX_SCRATCH} 2>/dev/null || exit 1; find . -type f -size -16384 ! -path "*/node_modules/*" ! -path "*/.git/*" | head -n ${SCRATCH_FILES} | tar -cf "$1" -T -`;
// $1 = the output folder, $2 = the session: what it runs now, its provider session, and one line that changes with the checkout.
const PULSE = `mkdir -p "$1"; cd ${BOX_WORK} || exit 1; for f in .loki/runs/*/e10-running-"$2".json .loki/sessions/e10-running-"$2".json .loki/runs/*/e10-session-"$2".json .loki/sessions/e10-session-"$2".json; do if [ -f "$f" ] && [ ! -L "$f" ]; then mkdir -p "$1/$(dirname "$f")" && cp "$f" "$1/$f"; fi; done; { git diff --shortstat HEAD; git status --porcelain; } 2>/dev/null | cksum; exit 0`;
// Runs the session: its pid is kept so an abort can stop it by pid.
const WRAP = `cd ${BOX_WORK} && mkdir -p ${BOX_OUT} && echo $$ > ${BOX_OUT}/session.pid && exec "$@"`;
const STOP = `p=$(cat ${BOX_OUT}/session.pid 2>/dev/null) || exit 0; kill -TERM "$p" 2>/dev/null; sleep 2; kill -KILL "$p" 2>/dev/null; exit 0`;
const OUTPUT_OK = /^(iteration-[\w.-]+\.log|bounds-[\w.-]+\.jsonl|metrics\/result-cost-[\w.-]+\.json|metrics\/partial-usage-[\w.-]+\.json|sessions\/e10-session-[\w.-]+\.json|runs\/[\w.-]+\/e10-session-[\w.-]+\.json)$/;
const PULSE_OK = /^(runs\/[\w-][\w.-]*|sessions)\/e10-(running|session)-[\w.-]+\.json$/;

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const plain = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
function withLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, no) => { t = setTimeout(() => no(new Error(`took longer than ${Math.round(ms / 1000)} seconds`)), ms); })]).finally(() => clearTimeout(t));
}
/** Changes whole paths in a text: "/a/repo" and "/a/repo/x", never "/a/repo-2" or "/b/a/repo". */
const swapPaths = (text: string, pairs: readonly (readonly [string, string])[]): string => pairs.reduce((t, [from, to]) => t.replace(new RegExp(`(?<![\\w.-])${escapeRegex(from)}(?![\\w-]|\\.\\w)`, "g"), () => to), text);
const isText = (b: Uint8Array): boolean => b.length <= 4 * 1024 * 1024 && !b.includes(0);
/** Writes a file a box sent under root. A name that leaves root or runs through a link is not written. */
function putUnder(root: string, rel: string, data: Uint8Array, mode = 0o600): boolean {
  const parts = rel.split("/");
  if (rel === "" || parts.some((x) => x === "" || x === "." || x === "..")) return false;
  let cur = root;
  for (const [i, seg] of parts.entries()) {
    cur = join(cur, seg);
    let st;
    try { st = lstatSync(cur); } catch { st = null; }
    if (i < parts.length - 1 && !st) mkdirSync(cur, { mode: 0o700 });
    if (st && (st.isSymbolicLink() || st.isDirectory() !== (i < parts.length - 1))) return false;
  }
  writeFileSync(cur, data, { mode });
  return true;
}
/** The regular files of the scratch folder that go in: no links, no packages, nothing over 8 MB. */
function scratchFiles(dir: string): { name: string; data: Uint8Array; mode: number }[] {
  const out: { name: string; data: Uint8Array; mode: number }[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (out.length >= SCRATCH_FILES || e.name === "node_modules" || e.name === ".git") continue;
      if (e.isDirectory()) { walk(at); continue; }
      if (!e.isFile()) continue;
      const st = lstatSync(join(dir, at));
      if (st.size <= SCRATCH_FILE) out.push({ name: `scratch/${at}`, data: new Uint8Array(readFileSync(join(dir, at))), mode: st.mode & 0o700 });
    }
  };
  try { walk(""); } catch { /* what could be read goes in */ }
  return out;
}
const gitOut = (cwd: string, args: string[]): string | null => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : null;
};

export interface BoxIo { out: (chunk: string) => void; err: (line: string) => void; signal: AbortSignal; store?: CheckpointStore | null; note?: (row: BoxRow) => void;
  /** False when nobody waits for this session any more: its work is then kept as a checkpoint and not written into the folder. */
  mayApply?: () => boolean;
  /** Given the promise of the box being stopped and deleted, for a caller that is about to exit. */
  ending?: (gone: Promise<void>) => void;
  /** Given the promise of the environment being written, for the same caller. */
  keeping?: (saved: Promise<void>) => void; now?: () => number; sleep?: (ms: number) => Promise<void> }

/** The Hub's row for a saved environment gets the last start; a Hub that does not answer changes nothing. */
async function tellUsed(repo: string, ref: EnvRef, ms: number, fellBack: boolean, run: string): Promise<void> {
  const url = namedHub(process.env);
  if (!url) return;
  await fetch(`${url}/v1/envs/used`, { method: "PUT", headers: { ...hubHeaders(process.env, url), "content-type": "application/json" }, body: JSON.stringify({
    repo, ms, fell_back: fellBack, run, saved: { commit: ref.commit, ref: ref.ref, store: ref.store },
  }), signal: AbortSignal.timeout(3000) }).catch(() => undefined);
}

/** Whether the Hub says to keep environments; no Hub or no answer means no. */
async function hubKeeps(): Promise<boolean> {
  const url = namedHub(process.env);
  if (!url) return false;
  try {
    const ask = (path: string): Promise<Response> => fetch(`${url}${path}`, { headers: hubHeaders(process.env, url), signal: AbortSignal.timeout(3000) });
    let res = await ask("/v1/envs/keep"); // what a run token may read; a person's or a service's token reads the list instead
    if (res.status === 403 || res.status === 404) res = await ask("/v1/envs");
    return res.ok && ((await res.json()) as { keep?: boolean }).keep === true;
  } catch { return false; }
}

// Before the box is kept: the checkout goes back to the run's base, what the session made and git does not ignore is removed, and nothing it could have planted in git stays. Installed packages (ignored files) and the index stay.
// An ignored file that looks like a secret does not: the names of the shared list and the usual names of keys and logins, wherever they are, unless git tracks the file. A .pem is
// removed only when it holds a private key, as packages carry public certificates under that name.
const KEY_NAMES = [...SECRET_FILE_GLOBS, "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.ppk", "id_rsa*", "id_ecdsa*", "id_ed25519*", "id_dsa*", "*.env", ".envrc", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".dockercfg", "kubeconfig", "credentials", "credentials.json", "credentials.toml", "credentials.y*ml", "secrets.json", "secrets.toml", "secrets.y*ml", "service-account*.json", "service_account*.json", "*.tfvars"];
const NO_KEYS = `find . -path ./.git -prune -o -type f '(' ${[...KEY_NAMES.map((n) => `-name '${n}'`), ...SECRET_DIRS.map((n) => `-path '*/${n}/*'`)].join(" -o ")} ')' -exec sh -c 'for f do git --literal-pathspecs ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && continue; case "$f" in *.pem) grep -q "PRIVATE KEY" "$f" || continue ;; esac; rm -f -- "$f" || exit 1; done' _ {} +`;
export const TIDY = `cd ${BOX_WORK} && rm -rf .git/hooks .git/config .git/info/attributes .git/info/exclude && git init -q && git checkout -q -f --detach "$1" && git clean -ffdq && rm -rf .loki && ${NO_KEYS} && find .git/objects -type f -delete`;

/** The Hub's list gets what a run kept; a Hub that does not take it changes nothing. */
async function tellKept(ref: unknown): Promise<void> {
  const url = namedHub(process.env);
  if (!url) return;
  await fetch(`${url}/v1/envs`, { method: "PUT", headers: { ...hubHeaders(process.env, url), "content-type": "application/json" }, body: JSON.stringify(ref), signal: AbortSignal.timeout(3000) }).catch(() => undefined);
}

interface WorkerRuntimeReport {
  kind: "worker_runtime"; environment: "worker_box"; repo: string; box: string; run: string; head: string;
  observed_at: string; expires_at: string; saved: Pick<EnvRef, "commit" | "ref" | "store">;
}

const runtimeHub = (): string | null => {
  const url = namedHub(process.env);
  return url && hubHeaders(process.env, url).authorization?.startsWith("Bearer lkr_") ? url : null;
};

async function tellRuntime(url: string, report: WorkerRuntimeReport, action: "observed" | "ended"): Promise<void> {
  await fetch(`${url}/v1/envs`, { method: "PUT", headers: { ...hubHeaders(process.env, url), "content-type": "application/json" },
    body: JSON.stringify({ ...report, action }), signal: AbortSignal.timeout(3000) }).catch(() => undefined);
}

export async function runInBox(d: BoxDriver, p: BoxSessionPlan, io: BoxIo): Promise<BoxSessionResult> {
  const now = io.now ?? Date.now, sleep = io.sleep ?? realSleep, store = io.store ?? null;
  const key = boxKey(p), id = boxIdFor(key), workDir = resolve(p.workDir);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const note = (type: BoxRow["type"], data: Record<string, unknown>): void => { try { io.note?.({ v: 1, type, run: p.run, session: p.sessionId, at: iso(now()), data }); } catch { /* a record that cannot be written never ends a session */ } };
  const result = (state: BoxSessionResult["state"], exit: number | null, why: string | null, head: string | null): BoxSessionResult => ({ exit, state, why, head, box: id });
  const bareDir = p.runDir ? join(p.runDir, "box", `import-${id.slice(-20)}.git`) : mkdtempSync(join(tmpdir(), "loki-box-import-"));
  const hide = (p.hide ?? []).map((x) => resolve(x));
  let created = false, expired = false;
  let timer: ReturnType<typeof setInterval> | undefined, renewing: Promise<void> | undefined;
  let runtime: { url: string; report: WorkerRuntimeReport } | undefined;
  let toKeep: { store: EnvStore; repo: string; commit: string } | null = null;
  const finish = async (r: BoxSessionResult): Promise<BoxSessionResult> => {
    clearInterval(timer);
    await renewing;
    if (created) {
      if (runtime) await tellRuntime(runtime.url, runtime.report, "ended");
      note("box.ended", { box: id, state: r.state, exit: r.exit });
      // The image is taken while the box still exists; writing it to the store goes on after the box is gone. Neither fails the run.
      const k = r.state === "exited" && r.exit === 0 && !r.why ? toKeep : null;
      const from = now();
      const failed = (e: unknown): null => { note("env.keep_failed", { repo: k?.repo, why: plain(e) }); io.err(`the environment of ${k?.repo} was not kept: ${plain(e)}`); return null; };
      const taken: Promise<string | null> = k
        ? (async () => {
          await d.renew(id, iso(now() + Math.max(1, p.endMinutes) * 60_000));
          const job = await d.run(id, ["sh", "-c", PRELUDE + TIDY, "loki-tidy", k.commit], true);
          for (;;) {
            const s = await d.status(job);
            if (s.state === "exited" && s.exit_code === 0) break;
            if (s.state !== "running") throw new Error("the checkout could not be cleared before keeping it");
            await realSleep(200);
          }
          return commitBox(spawnExec, id, `loki-env/${k.repo.toLowerCase().replace("/", "__")}:${k.commit.slice(0, 12)}`);
        })().catch(failed)
        : Promise.resolve(null);
      const gone = taken.then(() => d.stop(id)).catch(() => undefined).then(() => d.delete(id)).catch(() => undefined); // not waited for: the end time and the sweep find what is left
      io.ending?.(gone);
      if (k) {
        io.keeping?.(taken.then(async (image) => {
          if (!image) return;
          const ref = await k.store.save(k.repo, k.commit, image, "run");
          note("env.kept", { repo: k.repo, size_bytes: ref.size_bytes, ms: now() - from });
          await tellKept(ref);
        }).catch((e) => { failed(e); }));
      }
    }
    try { rmSync(bareDir, { recursive: true, force: true }); } catch { /* temp */ } // the bundles are kept in checkpoints/
    return r;
  };
  // a. the folder as it is, without moving HEAD
  let base: string | null, snap: string, bundle: Uint8Array;
  try {
    base = gitOut(workDir, ["rev-parse", "HEAD"]);
    if (base === null) return await finish(result("refused", null, "the work folder is not a git checkout with a commit, so there is nothing to send to a box", null));
    snap = snapshotCommit(workDir, `box ${key}`, hide);
    bundle = makeBundle(workDir, snap, null);
  } catch (e) {
    return await finish(result("refused", null, `the work folder could not be packed for the box: ${plain(e)}`, null));
  }
  // b. what the driver offers, then the record, then the box
  let cpu: CpuKind = "x86_64", isolation = "";
  try {
    const f = await d.capabilities();
    cpu = f.cpu_kinds[0] ?? cpu;
    isolation = f.isolation;
    const refusal = isolationRefusal(f.isolation, requiredIsolation());
    if (refusal) return await finish(result("refused", null, refusal, null));
  } catch (e) {
    return await finish(result("refused", null, plain(e), null));
  }
  // the session's environment: a path under the work folder or the scratch folder becomes the box's own path, also inside a longer value, and a file it names
  // goes in with the work; any other host path is dropped and named
  const real = ((): string => { try { return realpathSync(workDir); } catch { return workDir; } })();
  const scratch = ((v): string | null => { try { return v.startsWith("/") && !within(v, workDir) && lstatSync(v).isDirectory() ? v : null; } catch { return null; } })(p.env["LOKI_SCRATCH"] ?? "");
  const denied = ((v): string | null => (v.startsWith("/") && !within(v, workDir) ? v : null))(p.env["LOKI_E10_FENCE_DENYLOG"] ?? "");
  const there: [string, string][] = [...(denied ? [[denied, BOX_DENIED] as [string, string]] : []), ...(scratch ? [[scratch, BOX_SCRATCH] as [string, string]] : []), [workDir, BOX_WORK], ...(real !== workDir ? [[real, BOX_WORK] as [string, string]] : [])];
  const back: [string, string][] = [[BOX_WORK, workDir], ...(scratch ? [[BOX_SCRATCH, scratch] as [string, string]] : [])];
  const textBack = (b: Uint8Array): Uint8Array => (isText(b) ? enc.encode(swapPaths(dec.decode(b), back)) : b);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
  const files: { name: string; data: Uint8Array; mode?: number }[] = [{ name: "work.bundle", data: bundle }, ...(scratch ? scratchFiles(scratch) : [])];
  const dropped: string[] = [], folders = new Set<string>();
  const dotLoki = join(workDir, ".loki");
  if (p.runDir && within(resolve(p.runDir), dotLoki)) folders.add(relative(workDir, resolve(p.runDir)));
  for (const [k, v] of Object.entries(p.env)) {
    const path = v.startsWith("/") && !/[\n\0:]/.test(v);
    env[k] = swapPaths(v, there);
    if (!path) continue;
    if (env[k] === v) {
      if (k.startsWith("LOKI_")) { delete env[k]; dropped.push(k); } // a host path the box cannot see, as containerRunArgv drops it
      continue;
    }
    if (!within(v, workDir)) continue;
    const rel = relative(workDir, v);
    if (rel === "" || rel === ".git" || rel.startsWith(".git/")) continue;
    folders.add(dirname(rel));
    if (hide.some((h) => within(resolve(v), h))) continue;
    try {
      const st = lstatSync(v);
      if (st.isDirectory()) folders.add(rel);
      if (!st.isFile() || st.size > MAX_FILE) continue;
      const data = new Uint8Array(readFileSync(v));
      files.push({ name: `files/${rel}`, data: k === "LOKI_E10_BRIEF_FILE" ? enc.encode(swapPaths(dec.decode(data), there)) : data });
    } catch { /* a path that is not there is still rewritten */ }
  }
  const asked = harnessOutputs(workDir, p.env).map((f) => relative(dotLoki, f));
  if (p.env["LOKI_CMD_BOUNDS_LOG"] && within(p.env["LOKI_CMD_BOUNDS_LOG"], dotLoki)) asked.push(relative(dotLoki, p.env["LOKI_CMD_BOUNDS_LOG"]));
  for (const f of asked) folders.add(join(".loki", dirname(f)));
  if (dropped.length > 0) io.err(`these settings name a path outside the work folder and were not sent to the box: ${dropped.sort().join(", ")}`);
  // The saved environment of this repository, when this machine keeps one; anything that goes wrong starts the box today's way and says so.
  let image = p.image;
  let restored: EnvRef | undefined;
  const keeps = d.name === "container" && (p.keep ?? await hubKeeps());
  const envs = d.name === "container" ? (keeps ? folderStore(envStoreDir(process.env)) : envStoreOf(process.env)) : null;
  const repo = envs ? p.repo ?? githubRepoOf(workDir) : null;
  if (envs && repo) {
    const from = now();
    let why: string | null = null, had = false, fresh = false;
    let attempted: EnvRef | null = null;
    try {
      attempted = envs.age(repo);
      had = attempted !== null;
      const got = had ? await envs.restore(repo) : null;
      if (got) { attempted = got.ref; image = got.image; restored = got.ref; fresh = !stale(got.ref, base); }
      else if (had) why = "the saved environment could not be loaded";
    } catch (e) {
      had = true;
      why = plain(e);
    }
    if (had) {
      const ms = now() - from;
      note(why ? "env.fallback" : "env.restored", why ? { repo, why, ms } : { repo, ms });
      io.err(why ? `the saved environment of ${repo} was not used (${why}); this run starts the usual way` : `started from the saved environment of ${repo} in ${(ms / 1000).toFixed(1)} seconds`);
      if (attempted) await tellUsed(repo, attempted, ms, why !== null, p.run);
    }
    if (keeps && !fresh) toKeep = { store: envs, repo, commit: base };
  }
  // The lease covers setup as well as execution. Restoring a large image before create must not eat into it.
  const endMs = p.endMinutes * 60_000, start = now(), retryMs = Math.min(30_000, endMs / 12);
  let expires = start + endMs, nextRenew = start + endMs / 3;
  const endTime = iso(expires);
  note("box.created", { box: id, driver: d.name, isolation, key, end_time: endTime });
  try {
    await d.create({ key, image, size: p.size ?? { cpu: 2, memory_mb: 4096 }, cpu_kind: cpu, labels: { install: installId(), org: p.org, run: p.run, attempt: p.attempt, role: "box" }, end_time: endTime, env, network: p.network });
    created = true;
  } catch (e) {
    created = true; // the box may exist even though the answer was lost; the end below stops and deletes it by id
    return await finish(result("refused", null, plain(e), null));
  }
  // Renew independently of slow uploads, log reads and checkpoint transfers. Never revive an expired lease.
  const leaseLost = "the box lease expired before it could be renewed";
  const expiredAt = (at: number): boolean => {
    if (!expired && at >= expires) {
      expired = true;
      note("box.expired", { box: id, end_time: iso(expires) });
    }
    return expired;
  };
  const renew = (): Promise<void> | undefined => {
    if (renewing) return renewing;
    const at = now();
    if (io.signal.aborted || expiredAt(at) || at < nextRenew || io.mayApply?.() === false) return;
    const end = iso(at + endMs);
    renewing = (async () => {
      try {
        await withLimit(d.renew(id, end), Math.min(15_000, expires - at));
        if (expiredAt(now())) return;
        expires = at + endMs;
        nextRenew = at + endMs / 3;
        note("box.renewed", { box: id, end_time: end });
      } catch (e) {
        nextRenew = Math.min(expires, now() + retryMs);
        note("box.renewal_failed", { box: id, end_time: iso(expires), retry_at: iso(nextRenew) });
        expiredAt(now());
        io.err(`the box's end time could not be moved: ${plain(e)}`);
      }
    })().finally(() => { renewing = undefined; });
    return renewing;
  };
  timer = setInterval(() => { void renew(); }, retryMs);
  timer.unref?.();
  try {
  await renew();
  if (expired) return await finish(result("lost", null, leaseLost, null));
  if (io.signal.aborted) return await finish(result("stopped", null, null, null)); // a stop during the setup starts nothing more in the box
  // c. the wall probes: recorded and printed, never a reason to refuse yet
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
      const l = await d.logs(job, off, s.state !== "running");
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
    await renew();
    if (expired) return await finish(result("lost", null, leaseLost, null));
    const c = await step(CLONE, [BOX_IN, snap, base, ...[...folders].sort().map((f) => `./${f}`)], 5 * 60_000);
    if (c.code !== 0) return await finish(result("refused", null, `the box could not take the work: ${c.out.trim().split("\n").pop()?.slice(0, 160) || "its setup step failed"}`, null));
  } catch (e) {
    return await finish(result("refused", null, `the box could not take the work: ${plain(e)}`, null));
  }
  // Observe inside the box after CLONE has set HEAD. The restore result by itself supplies no runtime revision.
  const observerHub = d.name === "container" && restored && repo ? runtimeHub() : null;
  if (observerHub && restored && repo) {
    try {
      const checked = await step(`cd ${BOX_WORK} && git rev-parse --verify HEAD`, [], 5_000);
      const head = checked.out.trim();
      if (checked.code === 0 && head === base && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
        const { commit, ref, store } = restored;
        const report: WorkerRuntimeReport = { kind: "worker_runtime", environment: "worker_box", repo, box: id, run: p.run,
          head, observed_at: new Date().toISOString(), expires_at: iso(expires), saved: { commit, ref, store } };
        runtime = { url: observerHub, report };
        await tellRuntime(observerHub, report, "observed");
      }
    } catch { /* Missing post-checkout evidence leaves the Hub without a worker observation. */ }
  }
  // e. the session: never started after a stop, which arrives as a flag nothing else reads before the watch below
  await renew();
  if (io.signal.aborted) return await finish(result("stopped", null, null, null));
  if (expired) return await finish(result("lost", null, leaseLost, null));
  let job: Job;
  try {
    job = await d.run(id, ["sh", "-c", WRAP, "loki-session", ...p.command], true);
  } catch (e) {
    return await finish(result("refused", null, `the session could not start in the box: ${plain(e)}`, null));
  }
  const alternates = ((): string | undefined => { const o = gitOut(workDir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]); return o ?? undefined; })();
  let offset = 0, lastCommit: string | null = null, n = 0, ck: { job: Job; dir: string } | null = null, bad = 0, lostSeen = 0, nextPulse = now() + PULSE_MS;
  let nextCk = p.checkpointEveryMs > 0 ? now() + p.checkpointEveryMs : Infinity;
  const drain = async (last = false): Promise<void> => {
    for (;;) {
      if (!last && (io.signal.aborted || expired)) return;
      const l = await d.logs(job, offset, last);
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
  // What the engine watches from outside: the running tool, the provider's session id and whether the checkout moves.
  const pulse = async (): Promise<void> => {
    const dir = `${BOX_OUT}/pulse`, t = await step(PULSE, [dir, p.sessionId], 15_000);
    for (const f of untar(await d.fetch(id, dir), SCRATCH_FILE) ?? []) {
      const rel = f.name.replace(/^\.?\/?pulse\/\.loki\//, "");
      if (PULSE_OK.test(rel) && rel.includes(`-${p.sessionId}.json`)) putUnder(dotLoki, rel, f.data);
    }
    if (p.runDir) {
      mkdirSync(join(p.runDir, "box"), { recursive: true });
      writeFileSync(boxPulseFile(p.runDir, p.sessionId), t.out.replace(/\s+/g, " ").slice(0, 200), { mode: 0o600 });
    }
  };
  let state: BoxSessionResult["state"] = "exited", exit: number | null = null;
  for (;;) {
    await renew();
    if (io.signal.aborted) { state = "stopped"; break; }
    if (expired) { state = "lost"; break; }
    try {
      await drain();
      const s = await d.status(job);
      bad = 0;
      if (s.state === "exited") { await drain(true); exit = s.exit_code; break; }
      if (s.state !== "lost") lostSeen = 0;
      else if (++lostSeen >= 3) { state = "lost"; break; } // one failed look at the box is not a lost box
    } catch (e) {
      if (++bad >= 5) { io.err(`the box stopped answering: ${plain(e)}`); state = "lost"; break; }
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
        ck = { job: await d.run(id, ["sh", "-c", PRELUDE + SNAP, "loki-checkpoint", dir, base, `${BOX_OUT}/idx-c${n}`, snap], true), dir };
        nextCk = now() + p.checkpointEveryMs;
      }
    } catch (e) {
      ck = null;
      io.err(`a checkpoint was not taken: ${plain(e)}`);
    }
    if (now() >= nextPulse && lostSeen === 0) {
      try { await pulse(); } catch { /* the next one may answer */ }
      nextPulse = now() + PULSE_MS;
    }
    await sleep(1000);
  }
  // f. the end
  if (state === "stopped") {
    try { await withLimit(step(STOP, [], 15_000), 15_000); } catch { /* the box is deleted below */ }
    try { await withLimit(drain(true), 5_000); } catch { /* what was printed last is not worth holding the stop for */ }
  }
  let head: string | null = null, whyNot: string | null = null;
  try {
    if (expired) throw new Error(leaseLost);
    const dir = `${BOX_OUT}/last`;
    const r = await withLimit((async () => {
      const t = await step(SNAP, [dir, base, `${BOX_OUT}/idx-last`, snap], LAST_SNAPSHOT_MS);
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
    whyNot = lastCommit ? "the last work could not be fetched, so only the last checkpoint was written" : "no work came back from the box";
  }
  if (head && io.mayApply?.() === false) {
    whyNot = "the run that started this session is gone, so its work is kept as a checkpoint and was not written into the folder";
    head = null;
  }
  if (head) {
    const ap = applyCommit(workDir, bareDir, head, { from: snap, keep: hide }); // only what the box changed, and never a file it was not shown
    if (!ap.ok) { whyNot = `the work from the box ${ap.partial ? "was only partly written into the folder" : "was not applied"}: ${ap.why}`; head = null; }
  }
  try {
    const o = await withLimit(step(OUTPUTS, [`${BOX_OUT}/outputs`, ...asked], 30_000).then(() => d.fetch(id, `${BOX_OUT}/outputs/dot-loki`)), 30_000);
    for (const f of io.mayApply?.() === false ? [] : untar(o, MAX_FILE) ?? []) {
      const rel = f.name.replace(/^\.?\/?dot-loki\//, "");
      if (rel.includes("..") || !(OUTPUT_OK.test(rel) || asked.includes(rel)) || hide.some((h) => within(join(dotLoki, rel), h))) continue;
      putUnder(workDir, join(".loki", rel), asked.includes(rel) ? textBack(f.data) : f.data);
    }
    if (scratch || denied) {
      const t = await withLimit(step(SCRATCH_OUT, [`${BOX_OUT}/scratch.tar`], 30_000).then(async () => [await d.fetch(id, `${BOX_OUT}/scratch.tar`).catch(() => null), await d.fetch(id, BOX_DENIED).catch(() => null)] as const), 30_000);
      const inner = t[0] ? untar(t[0], 2 * 1024 * 1024 * 1024)?.[0]?.data : undefined;
      if (scratch && inner && existsSync(scratch)) for (const f of untar(inner, SCRATCH_FILE) ?? []) putUnder(scratch, f.name.replace(/^\.\//, ""), textBack(f.data), f.run ? 0o700 : 0o600);
      const log = t[1] ? untar(t[1], MAX_FILE)?.[0]?.data : undefined;
      if (denied && log && log.length > 0) writeFileSync(denied, textBack(log), { mode: 0o600 });
    }
  } catch (e) {
    io.err(`the session's own files could not be fetched: ${plain(e)}`);
  }
  if (expired) return await finish(result("lost", null, leaseLost, head));
  const why = state === "lost" ? whyNot ?? "the box or its job was lost" : whyNot;
  return await finish(result(state, state === "exited" ? (exit === 0 && whyNot ? 1 : exit) : null, why, head));
  } finally { clearInterval(timer); }
}

/** `loki engine10 box-session`: the plan is JSON in the file named by LOKI_BOX_PLAN_FILE (mode 600, removed by the caller). Exits with the job's code,
 *  1 when the box was lost or refused, 143 when stopped. Standard output is the session's output, standard error is the rest. */
export async function boxSessionMain(_args: string[]): Promise<number> {
  const file = process.env["LOKI_BOX_PLAN_FILE"] ?? "";
  let plan: BoxSessionPlan;
  try { plan = JSON.parse(readFileSync(file, "utf8")) as BoxSessionPlan; } catch { process.stderr.write("box session refused: no readable plan\n"); return 1; }
  const d = openDriver({ ...process.env, LOKI_BOX_DRIVER: "container" }, plan.limits);
  if (!d) { process.stderr.write("box session refused: no box driver\n"); return 1; }
  plan.endMinutes = plan.endMinutes >= 1 ? plan.endMinutes : boxEndMinutes();
  const ac = new AbortController(), parent = process.ppid;
  let gone: Promise<void> | null = null, saved: Promise<void> | null = null;
  (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = true; // cli.ts's blanket exit(130/143) stands down, so the work comes back and the box is removed
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => ac.abort());
  const rows = plan.runDir ? boxRowsFile(plan.runDir) : null;
  if (rows) { mkdirSync(dirname(rows), { recursive: true }); if (!existsSync(rows)) writeFileSync(rows, "", { mode: 0o600 }); chmodSync(rows, 0o600); }
  const r = await runInBox(d, plan, {
    out: (c) => { process.stdout.write(c); }, err: (l) => { process.stderr.write(`${l}\n`); }, signal: ac.signal, store: openCheckpointStore(), mayApply: () => process.ppid === parent, ending: (g) => { gone = g; }, keeping: (s) => { saved = s; },
    note: (row) => { if (rows) appendFileSync(rows, `${JSON.stringify(row)}\n`); },
  });
  if (saved) await (saved as Promise<void>); // this process holds the write, so it ends only when the write has
  if (gone) await (gone as Promise<void>); // the box and its disk are removed before this process ends; each driver call has its own limit
  if (r.why) process.stderr.write(`box session ${r.state}: ${r.why}\n`);
  if (r.state === "stopped" || (ac.signal.aborted && r.state === "refused")) return 143; // a stop during the setup is a stop too
  if (r.state === "exited") return r.exit ?? 1;
  return 1;
}
