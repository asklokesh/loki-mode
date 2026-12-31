// #955, #958: what an always-on runner (`loki runner start`, the worker loop of commands/queue.ts) keeps on disk so that a restart loses nothing, and what
// it does with a run it goes on with. No other module owns state that outlives a worker: the queue holds the item and its lease, the run's own folder holds
// its event log, and nothing said which of the two belong together once the worker process is gone.
//   <lokiDir>/runner/<item>.held.json   the item this worker holds, its lease token (0600), and the process group of the run it started
//   <lokiDir>/runner/<item>.stop.json   the stop request of that run, read by the run itself (util/run_control.ts RUN_CONTROL_ENV)
//   <lokiDir>/runner/<run>.ship.json    a run whose last events the Hub has not taken yet
//   <lokiDir>/runner/given/<run>/       the clone a run handed over by another machine goes on in
import { createHash, createPublicKey } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { runSource, shipRun } from "../../../packages/control-plane/src/shipper/ship.ts";
import { EventLog, endedCostUsd, parseEvents, readEvents } from "../engine10/events.ts";
import { MODEL_PROVIDER_KEY_VARS, providerAuthName, registryCredentialName, secretShapedName, userKeepsName } from "./credential_env.ts";
import { rawHostId } from "./outbox.ts";
import { kidOf } from "./receipt_signer.ts";
import { redactSecrets } from "./redact.ts";
import { stopWords, type StopOrder } from "./run_control.ts";
import { processStartTime, runOwnerAlive } from "./run_pid.ts";
import { withheldKey } from "./withheld.ts";

const RUN_ID = /^e10-[A-Za-z0-9-]{1,80}$/;
const fileOf = (id: string): string => id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
export const runnerDir = (lokiDir: string): string => join(lokiDir, "runner");
export const stopFile = (lokiDir: string, itemId: string): string => join(runnerDir(lokiDir), `${fileOf(itemId)}.stop.json`);
const heldFile = (lokiDir: string, itemId: string): string => join(runnerDir(lokiDir), `${fileOf(itemId)}.held.json`);

/** One held item. `item` is the queue's own row, so a restarted worker needs nothing else to go on with it. */
export interface Held<T = Record<string, unknown>> {
  item: T & { id: string };
  lease_token: string;
  /** The lease's epoch, sent with the token on every later call about the item. */
  lease_epoch?: number;
  pid: number;
  start: string | null;
  host: string;
  group: { pid: number; start: string | null } | null;
  /** Set once the work has ended and the Hub has not been told yet. */
  end?: { how: "complete" | "fail" | "release" | "hold"; body: Record<string, unknown> };
}
const HELD_STALE_MS = 60_000; // a live worker touches its held file with every heartbeat (10 s or less)

export function writeHeld<T>(lokiDir: string, h: { item: T & { id: string }; lease_token: string; lease_epoch?: number; group?: number; end?: Held["end"] }): void {
  const group = h.group ? { pid: h.group, start: processStartTime(h.group) } : null;
  const rec: Held<T> = { item: h.item, lease_token: h.lease_token, ...(h.lease_epoch === undefined ? {} : { lease_epoch: h.lease_epoch }), pid: process.pid, start: processStartTime(process.pid), host: rawHostId(), group, ...(h.end ? { end: h.end } : {}) };
  try {
    mkdirSync(runnerDir(lokiDir), { recursive: true, mode: 0o700 });
    const path = heldFile(lokiDir, h.item.id), tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    process.stderr.write(`loki: could not keep the record of ${h.item.id} (${e instanceof Error ? e.message : String(e)}); a restart would wait for its lease to end before going on\n`);
  }
}
export function touchHeld(lokiDir: string, itemId: string): void {
  const now = new Date();
  try { utimesSync(heldFile(lokiDir, itemId), now, now); } catch { /* the next beat retries */ }
}
export function dropHeld(lokiDir: string, itemId: string): void {
  rmSync(heldFile(lokiDir, itemId), { force: true });
  rmSync(stopFile(lokiDir, itemId), { force: true });
}

/** The items an earlier worker of this folder held when it died. One whose worker still lives is left alone: on this machine by its pid and start time, on
 *  another (a shared volume) by how long ago it was touched. */
export function abandoned<T>(lokiDir: string, now: number = Date.now()): Held<T>[] {
  let names: string[] = [];
  try { names = readdirSync(runnerDir(lokiDir)).filter((n) => n.endsWith(".held.json")).sort(); } catch { return []; }
  const out: Held<T>[] = [];
  for (const n of names) {
    const path = join(runnerDir(lokiDir), n);
    try {
      const h = JSON.parse(readFileSync(path, "utf8")) as Held<T>;
      if (typeof h.item?.id !== "string" || typeof h.lease_token !== "string") continue;
      const here = h.host === rawHostId();
      const alive = here ? h.pid !== process.pid && h.start !== null && processStartTime(h.pid) === h.start : now - statSync(path).mtimeMs < HELD_STALE_MS;
      if (!alive) out.push(h);
    } catch { /* half a file, or gone: the lease expires and the item returns to the queue */ }
  }
  return out;
}

/** Ends what a dead worker left running for an item: the recorded group only, and only while its leader is the process that was recorded. The run gets
 *  SIGTERM first, so it closes its own record, then SIGKILL after graceMs. */
export async function endLeftover(h: Pick<Held, "group" | "host">, graceMs: number): Promise<boolean> {
  const g = h.group;
  if (!g || h.host !== rawHostId() || g.start === null) return false;
  const same = (): boolean => processStartTime(g.pid) === g.start;
  if (!same()) return false;
  try { process.kill(-g.pid, "SIGTERM"); } catch { return false; }
  const until = Date.now() + graceMs;
  while (same() && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  if (same()) try { process.kill(-g.pid, "SIGKILL"); } catch { /* gone */ }
  return true;
}

/** Every folder under a worker's .loki that can hold a run it started: this checkout, the folders of other repositories' items, the clones of handed over
 *  runs, and Loki's own copies of repositories. */
async function runRoots(lokiDir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const { stopAllRoots } = await import("../commands/run_status.ts");
  const out = new Set<string>([join(lokiDir, "runs")]);
  for (const base of [join(lokiDir, "queue-items"), join(runnerDir(lokiDir), "given")]) {
    let kids: string[] = [];
    try { kids = readdirSync(base); } catch { /* none yet */ }
    for (const k of kids) out.add(join(base, k, ".loki", "runs"));
  }
  for (const r of stopAllRoots(env, join(lokiDir, ".."))) out.add(r);
  const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };
  return [...new Set([...out].map(real).filter((p): p is string => p !== null))];
}
/** The folder of a run on this runner (the checkout, clone or worktree whose .loki/runs holds it), or null. */
export async function folderOfRun(lokiDir: string, runId: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (!RUN_ID.test(runId)) return null;
  for (const root of await runRoots(lokiDir, env)) if (existsSync(join(root, runId, "events.jsonl"))) return join(root, "..", "..");
  return null;
}
/** The run an item made, read from the runs themselves: run.started names the item that started it. The newest one when a restart made a second.
 *  since: when this lease was taken; a run whose latest attempt (run.started or run.resumed) began before it is an earlier lease's and is not returned. */
export async function runOfItem(lokiDir: string, itemId: string, env: NodeJS.ProcessEnv, since?: number): Promise<{ runId: string; repoDir: string } | null> {
  let best: { runId: string; repoDir: string; at: number } | null = null;
  for (const root of await runRoots(lokiDir, env)) {
    let ids: string[] = [];
    try { ids = readdirSync(root).filter((n) => RUN_ID.test(n)); } catch { continue; }
    for (const id of ids) {
      const log = join(root, id, "events.jsonl");
      try {
        const at = statSync(log).mtimeMs;
        if (best && at <= best.at) continue;
        const raw = readFileSync(log, "utf8"), first = JSON.parse(raw.split("\n", 1)[0] ?? "") as { data?: { started_by?: unknown } };
        if (first.data?.started_by !== `queue:${itemId}`) continue;
        if (since === undefined || Date.parse(parseEvents(raw).findLast((e) => e.type === "run.started" || e.type === "run.resumed")?.ts ?? "") >= since) best = { runId: id, repoDir: join(root, "..", ".."), at };
      } catch { /* no log yet */ }
    }
  }
  return best;
}

/** True when the run went on with an answer and has not ended since: its question is settled and must not be answered a second time. */
export function hasAnswer(runDir: string): boolean {
  const last = readEvents(join(runDir, "events.jsonl")).findLast((e) => e.type === "run.completed" || (e.type === "run.resumed" && e.data["answered"] === true));
  return last?.type === "run.resumed";
}

/** #958: a run that was stopped while its runner was down has no process left that could write its end, so it is written here: stopped, by whom and from
 *  where. Never over an end the run wrote itself, and never sealed: this runner did not watch the log being written, so it does not vouch for it. True when
 *  an end was written. */
export function endStopped(runDir: string, runId: string, stop: StopOrder): boolean {
  const path = join(runDir, "events.jsonl");
  if (!existsSync(path) || runOwnerAlive(runDir)) return false;
  const events = readEvents(path);
  const last = events.findLast((e) => e.type === "run.started" || e.type === "run.resumed" || e.type === "run.completed");
  if (!last || last.type === "run.completed") return false;
  const wall = Math.max(0, (Date.parse(events.at(-1)!.ts) - Date.parse(events[0]!.ts)) / 1000);
  const open = new Map<unknown, number>(); // a session in flight when the runner died has no cost record: the total is then unknown, not the others' sum
  for (const e of events) if (e.type === "session.started" || e.type === "cost") open.set(e.data["session_id"], (open.get(e.data["session_id"]) ?? 0) + (e.type === "cost" ? -1 : 1));
  const cost = [...open.values()].some((n) => n > 0) ? null : endedCostUsd(events, false, dirname(dirname(runDir)));
  new EventLog(path, runId).append("run.completed", null, { verdict: "FAILED", cancelled: true, signal: "request", outcome: "CANCELLED", stopped_by: stop.by, stopped_from: stop.from, pr_url: null, not_proven: [stopWords(stop)], cost_usd: cost, wall_s: wall });
  return true;
}

/** What an item's run was started with, less what a build has no use for: every secret-shaped name except the model's own sign-in, the GitHub token its
 *  pull request needs, the package registries' and the ones the person listed. A deploy credential given to the runner by mistake never reaches a run, its
 *  sessions or its checks. `auth` is where the switches of a cloud sign-in are read (Bedrock, Vertex, Foundry): the person's Claude settings can hold them.
 *  Every provider's own sign-in stays, since the item, not this runner, says which one its run uses. */
const DEPLOY_PLACE = /^(KUBECONFIG|KUBE_[A-Z0-9_]+|DOCKER_CONFIG|AWS_PROFILE|AWS_SHARED_CREDENTIALS_FILE|AWS_CONFIG_FILE|GOOGLE_APPLICATION_CREDENTIALS|AZURE_CONFIG_DIR|CLOUDSDK_[A-Z0-9_]+)$/;
export function runEnvOf(env: NodeJS.ProcessEnv, auth: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const needed = (name: string): boolean => name.startsWith("LOKI_") || providerAuthName(name, "claude", auth) || (MODEL_PROVIDER_KEY_VARS as readonly string[]).includes(name) || registryCredentialName(name) || userKeepsName(name);
  for (const [name, value] of Object.entries(env)) {
    if (!needed(name) && (secretShapedName(name, value) || DEPLOY_PLACE.test(name))) continue;
    out[name] = value;
  }
  return out;
}

const shipFile = (lokiDir: string, runId: string): string => join(runnerDir(lokiDir), `${fileOf(runId)}.ship.json`);
/** Marks a run whose events must all reach the Hub; shipPending clears it once they have. */
export function noteToShip(lokiDir: string, runId: string, runDir: string, repoDir: string): void {
  try {
    mkdirSync(runnerDir(lokiDir), { recursive: true, mode: 0o700 });
    writeFileSync(shipFile(lokiDir, runId), `${JSON.stringify({ run_dir: runDir, repo_dir: repoDir })}\n`, { mode: 0o600 });
  } catch { /* loki control backfill still sends them */ }
}
const LINE_SHOT = /^app-proof\/line-[0-9]{1,6}\.(?:local|base)\.png$/;
const PICTURE_NAME = /^(?:before_after\/(?:before|after)\/)?evidence\/[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.png$/;
/** Answers that the same bytes would get again: what the Hub refused is left out, and never holds the queue. */
const REFUSED = [400, 409, 413, 415, 422];
/** The bytes of a picture the record names, or null unless it is a plain file inside the run folder with the recorded hash. */
function pictureBytes(runDir: string, name: string, sha256: string): Uint8Array<ArrayBuffer> | null {
  if (!PICTURE_NAME.test(name)) return null;
  try {
    const path = join(runDir, name);
    if (!lstatSync(path).isFile() || !realpathSync(path).startsWith(realpathSync(runDir) + sep)) return null;
    const bytes = new Uint8Array(readFileSync(path));
    return createHash("sha256").update(bytes).digest("hex") === sha256 ? bytes : null;
  } catch { return null; }
}
/** A plain file inside the run folder, read once, with the hash of the bytes read; null when there is none. */
function keptBytes(runDir: string, name: string): { bytes: Uint8Array<ArrayBuffer>; sha: string } | null {
  try {
    const path = join(runDir, name);
    if (!lstatSync(path).isFile() || !realpathSync(path).startsWith(realpathSync(runDir) + sep)) return null;
    const bytes = new Uint8Array(readFileSync(path));
    return { bytes, sha: createHash("sha256").update(bytes).digest("hex") };
  } catch { return null; }
}
/** The log goes before the receipt it seals, and as it lies on disk: the signature check reads the signed bytes. */
const KEPT_FILES = ["events.jsonl", "app-proof.json", "receipt.json"];
/** What there is to see of a run (before_after/seen.json: its pictures, then the record), then its log, app proof and receipt. True only when the Hub has
 *  all it could send or never will: a refusal, or a Hub too old to have the route (404 to its owner, 403 to a scoped token). False leaves the run marked. */
async function shipAll(runDir: string, base: string, token: string | undefined, f: typeof fetch): Promise<boolean> {
  type Shot = { path?: unknown; sha256?: unknown } | null;
  type Answer = { before?: { body?: unknown } | null; after?: { body?: unknown } | null };
  type Record_ = { pictures?: { before?: Shot; after?: Shot }[]; answers?: Answer[] };
  let seen: Record_ | null = null;
  try {
    const read = JSON.parse(readFileSync(join(runDir, "before_after", "seen.json"), "utf8")) as unknown;
    if (read && typeof read === "object") seen = read as Record_;
  } catch { /* no pictures were made */ }
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  if (seen) {
    const shots = (Array.isArray(seen.pictures) ? seen.pictures : []).flatMap((p) => [p?.before, p?.after]);
    for (const shot of shots) {
      if (typeof shot?.path !== "string" || typeof shot.sha256 !== "string") continue;
      const bytes = pictureBytes(runDir, shot.path, shot.sha256);
      if (!bytes) continue;
      const r = await f(`${base}/${shot.path}`, { method: "PUT", headers: { "content-type": "image/png", "x-loki-sha256": shot.sha256, ...auth }, body: bytes });
      if (r.status === 404 || r.status === 403) return true;
      if (!r.ok && !REFUSED.includes(r.status)) return false;
    }
    for (const a of Array.isArray(seen.answers) ? seen.answers : []) {
      for (const side of [a?.before, a?.after]) if (typeof side?.body === "string") side.body = redactSecrets(side.body);
    }
    const r = await f(base, { method: "PUT", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(seen) });
    if (r.status === 404 || r.status === 403) return true;
    if (!r.ok && !REFUSED.includes(r.status)) return false;
  }
  // the pictures the app proof names for its lines, before the record that names them
  const named = new Set<string>();
  try {
    type Side = { picture?: unknown } | null;
    const proof = JSON.parse(readFileSync(join(runDir, "app-proof.json"), "utf8")) as { lines?: ({ local?: Side; base?: Side } | null)[] };
    for (const l of Array.isArray(proof?.lines) ? proof.lines : []) {
      for (const side of [l?.local, l?.base]) if (typeof side?.picture === "string" && LINE_SHOT.test(side.picture)) named.add(side.picture);
    }
  } catch { /* no app proof was made */ }
  for (const name of named) {
    const file = keptBytes(runDir, name);
    if (!file) continue;
    const r = await f(`${base}/${name}`, { method: "PUT", headers: { "content-type": "image/png", "x-loki-sha256": file.sha, ...auth }, body: file.bytes });
    if (r.status === 404 || r.status === 403) return true;
    if (!r.ok && !REFUSED.includes(r.status)) return false;
  }
  let logRefused = false;
  for (const name of KEPT_FILES) {
    if (name === "receipt.json" && logRefused) continue;
    const file = keptBytes(runDir, name);
    if (!file) continue;
    const type = name === "events.jsonl" ? "application/x-ndjson" : "application/json";
    const r = await f(`${base}/kept/${name}`, { method: "PUT", headers: { "content-type": type, "x-loki-sha256": file.sha, ...auth }, body: file.bytes });
    if (r.status === 404 || r.status === 403) return true;
    if (!r.ok && !REFUSED.includes(r.status)) return false;
    if (!r.ok && name === "events.jsonl") logRefused = true;
  }
  return true;
}
/** Sends what the Hub has not taken yet of every marked run. The run's own live shipping stops with its process, so its last events, and all of them while
 *  the Hub was away, go from here, and after them the run's pictures and kept files. Returns the runs still waiting. */
export async function shipPending(lokiDir: string, url: string, token: string | undefined, fetchImpl?: typeof fetch): Promise<string[]> {
  let names: string[] = [];
  try { names = readdirSync(runnerDir(lokiDir)).filter((n) => n.endsWith(".ship.json")); } catch { return []; }
  const left: string[] = [];
  for (const n of names) {
    const path = join(runnerDir(lokiDir), n), run = n.slice(0, -".ship.json".length);
    try {
      const rec = JSON.parse(readFileSync(path, "utf8")) as { run_dir?: string; repo_dir?: string };
      if (!rec.run_dir || !rec.repo_dir || !existsSync(join(rec.run_dir, "events.jsonl"))) { rmSync(path, { force: true }); continue; }
      const source = runSource(rec.run_dir, rec.repo_dir);
      const r = await shipRun({ runDir: rec.run_dir, url, source, token, fetchImpl });
      const base = `${url.replace(/\/+$/, "")}/v1/runs/${source}/${run}/seen`;
      if (r.ok && (await shipAll(rec.run_dir, base, token, fetchImpl ?? fetch))) rmSync(path, { force: true }); else left.push(run);
    } catch { left.push(run); }
  }
  return left;
}

/** Where a run handed over by another machine is on origin (packages/control-plane routes/queue.ts resumeProblem checked it). */
export interface Resume { run_id: string; origin: string; branch: string; evidence: string; head: string; source: string; signer?: { kid: string; x: string }; no_pr?: boolean }
export const resumeOf = (item: { ref: string; request: Record<string, unknown> | null }): Resume | null => {
  const r = item.request?.["resume"] as Resume | undefined;
  return r && RUN_ID.test(String(r.run_id)) && item.ref === `run:${r.run_id}` ? r : null;
};
/** Puts a handed over run in a clone of its own, on its own branch with its record beside it, ready for `loki start --resume <run>`. The clone made before a
 *  restart is used again as it is: the run has gone on there since. */
export async function takeOver(lokiDir: string, r: Resume, env: NodeJS.ProcessEnv, hubToken?: string): Promise<{ cwd: string; env: NodeJS.ProcessEnv } | { fail: string }> {
  const { partOriginOk } = await import("../../../packages/control-plane/src/server/routes/queue.ts");
  if (!partOriginOk(r.origin) || r.branch !== `loki/${r.run_id}` || r.evidence !== `refs/loki/evidence/${r.run_id}`) return { fail: "the handed over run names an address or a branch this runner does not take" };
  const { envCredential, hostUrl } = await import("./code_host.ts"), cred = envCredential(env);
  const cwd = join(runnerDir(lokiDir), "given", r.run_id), runDir = join(cwd, ".loki", "runs", r.run_id), keys = join(runnerDir(lokiDir), "keys");
  const github = r.origin.startsWith(hostUrl("", env));
  const git = (args: string[]): { code: number; err: string } => {
    const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 15 * 60_000 });
    return { code: p.exitCode ?? 1, err: String(p.stderr ?? "").trim().split("\n").pop()?.slice(0, 300) ?? "" };
  };
  if (!existsSync(join(runDir, "source"))) { // written last: events.jsonl arrives before the head and checkout checks
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    const steps: string[][] = [["init", "--quiet"], ["remote", "add", "origin", r.origin], ...(github ? [["config", cred.key, cred.value]] : []), ["fetch", "--quiet", "origin"]];
    for (const s of steps) {
      const g = git(s);
      if (g.code !== 0) return { fail: `could not read ${r.origin} (git said: ${g.err}); give the runner a git credential that can read and push it` };
    }
    git(["remote", "set-head", "origin", "--auto"]);
    const got = await (await import("./group_integrate.ts")).fetchAttempt(cwd, r.origin, { branch: r.branch, evidence: r.evidence }, r.run_id, cwd, env, withheldKey(hubToken, r.run_id));
    rmSync(join(runDir, "source"), { force: true }); // the fetched run folder may carry an earlier take's: ours is the one written below
    if ("why" in got) return { fail: `could not take the run over: ${got.why}` };
    if (got.head !== r.head) return { fail: `the branch ${r.branch} moved on origin since the run was handed over (${got.head.slice(0, 12)}, not ${r.head.slice(0, 12)})` };
    const out = git(["checkout", "--quiet", "-B", r.branch, got.head]);
    if (out.code !== 0) return { fail: `could not check out ${r.branch} (git said: ${out.err})` };
    for (const f of ["ship.json", "run.pid", "alive", "given.json", "control-request.json"]) rmSync(join(runDir, f), { force: true }); // the first machine's own state, never the run's record
    writeFileSync(join(cwd, ".git", "info", "exclude"), ".loki/\n.loki-knowledge/\n");
    writeFileSync(join(runDir, "source"), `${r.source}\n`);
  }
  const id = git(["config", "user.email"]).code === 0 ? {} : { GIT_AUTHOR_NAME: "Loki", GIT_AUTHOR_EMAIL: "loki@localhost", GIT_COMMITTER_NAME: "Loki", GIT_COMMITTER_EMAIL: "loki@localhost" };
  const pem = keyFile(keys, r.signer);
  const known = [env.LOKI_RECEIPT_RETIRED_PUBKEYS, pem].filter(Boolean).join(":");
  return { cwd, env: { ...id, ...(known ? { LOKI_RECEIPT_RETIRED_PUBKEYS: known } : {}) } };
}
/** The first machine's public receipt key as a file, so this runner can check the seals that machine put on the run's log. */
function keyFile(dir: string, signer: Resume["signer"]): string | null {
  if (!signer || !/^[A-Za-z0-9_-]{43}$/.test(String(signer.x))) return null;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: signer.x }, format: "jwk" });
    if (kidOf(key) !== signer.kid) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${fileOf(signer.kid)}.pem`);
    writeFileSync(path, key.export({ type: "spki", format: "pem" }) as string);
    return path;
  } catch { return null; }
}

/** A run's own end, for the item that ran it: its label and pull request when the output did not name them (a run in Loki's own copy of a repository). null
 *  when the run wrote nothing since `since`: it refused to go on, and an earlier end is not the end of this work. */
export function endOfRun(runDir: string, since: number): { verdict: string | null; pr: string | null } | null {
  const log = join(runDir, "events.jsonl");
  try { if (statSync(log).mtimeMs < since) return null; } catch { return null; }
  const done = readEvents(log).findLast((e) => e.type === "run.completed")?.data, text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return { verdict: text(done?.["outcome"]) ?? text(done?.["verdict"]), pr: text(done?.["pr_url"]) };
}
