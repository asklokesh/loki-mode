// The machine record of one repository (plan 2026-12-09 section 5, layer L2): ~/.loki/repos/<host>/<owner>/<name>/, keyed by the remote's
// identity, not by folder, so every clone of a repository on this machine shares one run index, one set of issue records and leases, and (Builder 2)
// one bare mirror and its worktrees. Files are the truth; the Hub only indexes them.
//   VERSION "1\n" | record.json | checkouts/<source_id>.json | runs.jsonl (append-only, start and end line per run) | runs/<run_id>/ (sealed copies)
//   outcomes.jsonl (append-only, what later happened to each run's pull request, #772; the latest line per run wins)
//   issues/<n>.json | issues/<n>.lease | mirror.lock | batches/<id>.json | card/ and improve/ (one-time copies of the legacy stores) | import.done
// Rules: every directory 0700 and every file 0600; every write is a temp file in the same directory then rename (runs.jsonl is the one exception:
// one O_APPEND write per line); a corrupt or unreadable file reads as absent and never throws; nothing here deletes a directory; the only network
// call the record itself makes is one optional `gh api` lookup when a record is first created (bounded, LOKI_RECORD_LOOKUP=0 turns it off), never on later calls.
// HOME comes from the env (process.env unless passed) so a test with a throwaway HOME never touches the real ~/.loki.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RUN_SOURCE_FILE, runSource, sourceId as shipSourceId } from "../../../packages/control-plane/src/shipper/ship.ts";
import { repoName } from "../e10ext/repomemory.ts";
import { configDecides, configStamp } from "./engine_origin.ts";
import { hostId, rawHostId } from "./outbox.ts";
import { pidGone, processStartTime } from "./run_pid.ts";
import { safeGit } from "./safe_git.ts";

export const RECORD_VERSION = 1;
export interface RepoId { key: string; host: string; segments: string[]; local: boolean }

const SEG = /^[a-z0-9_][a-z0-9_.-]{0,99}$/;
const LOCAL_SEG = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|path-[0-9a-f]{24})$/;
const SCHEMES = new Set(["ssh", "git", "http", "https", "git+ssh", "ssh+git"]);
const segOk = (s: string): boolean => SEG.test(s) && s !== "." && s !== "..";
const hostOk = (h: string): boolean => segOk(h) && h !== "local";

/** host plus the path as the remote spells it (no userinfo, port, slashes at either end or .git), or null for anything that is not a network remote. */
function splitRemote(url: string): { host: string; path: string } | null {
  const u = url.trim();
  if (!u || /\s/.test(u)) return null;
  let auth: string, path: string;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(u);
  if (m) {
    if (!SCHEMES.has(m[1]!.toLowerCase())) return null; // file:// and anything unknown: a local path, treated as no remote
    const rest = m[2]!, slash = rest.indexOf("/");
    if (slash <= 0) return null;
    auth = rest.slice(0, slash); path = rest.slice(slash + 1);
  } else {
    const c = u.indexOf(":"), s = u.indexOf("/");
    if (c <= 0 || (s >= 0 && s < c)) return null; // scp form needs host: before any slash; ./x, /x and C:/x style paths are not remotes
    auth = u.slice(0, c); path = u.slice(c + 1);
  }
  const at = auth.lastIndexOf("@");
  let host = (at >= 0 ? auth.slice(at + 1) : auth).toLowerCase();
  host = host.replace(/:\d*$/, "");
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return { host, path };
}

/** One canonical id for a network remote: ssh, https, git:// and scp forms, any case, with or without userinfo, port or .git, give one key. */
export function parseRemote(url: string): RepoId | null {
  const r = splitRemote(url);
  if (!r || !hostOk(r.host)) return null;
  const segments = r.path.toLowerCase().split("/");
  if (segments.length < 2 || segments.length > 4 || !segments.every(segOk)) return null;
  return { key: [r.host, ...segments].join("/"), host: r.host, segments, local: false };
}

/** The remote with any userinfo (a user name, a password, a token) removed, so record.json never holds a credential. */
export function stripUserinfo(url: string): string {
  const u = url.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1") : u.replace(/^[^/:]*@/, "");
}

// no time limit: an answer cut off on a busy machine gave the repository a second name with an empty record
const git = (repoDir: string, args: string[]): string | null => { try { return safeGit(repoDir, args).trim(); } catch { return null; } };
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const realOr = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/** The remote that names the repository: origin, else the first other remote by name that is not "upstream". null: there is none. undefined: git did not answer. */
function remoteUrl(repoDir: string): string | null | undefined {
  const list = git(repoDir, ["remote"]);
  if (list === null) return undefined;
  const names = list.split("\n").map((s) => s.trim()).filter(Boolean);
  const pick = names.includes("origin") ? "origin" : names.filter((n) => n !== "upstream").sort()[0];
  return pick ? git(repoDir, ["config", "--get", `remote.${pick}.url`]) || undefined : null;
}
const pathHash = (repoDir: string): string => sha256(`${hostname()}:${realOr(repoDir)}`).slice(0, 24);

const keptIds = new Map<string, { stamp: string; id: RepoId }>();
const copyId = (id: RepoId): RepoId => ({ ...id, segments: [...id.segments] });

/** True when git would find no repository from this folder up (a person's home, say), so no git process is asked. A bare repository has HEAD and objects itself. */
function noRepository(at: string): boolean {
  if (process.env["GIT_DIR"] || !existsSync(at)) return false;
  for (let d = at; ; d = resolve(d, "..")) {
    if (existsSync(join(d, ".git")) || (existsSync(join(d, "HEAD")) && existsSync(join(d, "objects")))) return false;
    if (resolve(d, "..") === d) return true;
  }
}

/** The git folders of a checkout, found without a git process (a worktree has its own HEAD and index and shares the rest). null when the files there
 *  are not the whole truth: git pointed elsewhere by the environment, no readable .git here, or refs kept as reftable. */
export function gitDirs(at: string): { own: string; common: string } | null {
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG"].some((k) => process.env[k])) return null;
  try {
    let own = join(at, ".git");
    if (statSync(own).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(own, "utf8"));
      if (!m) return null;
      own = resolve(at, m[1]!.trim());
    } else statSync(join(own, "HEAD"));
    const link = join(own, "commondir"), common = existsSync(link) ? resolve(own, readFileSync(link, "utf8").trim()) : own;
    return existsSync(join(common, "reftable")) ? null : { own, common };
  } catch { return null; }
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A file's identity as it is now; "none" when it is not there. Throws on any other failure. */
function fileStamp(p: string): string {
  const st = statSync(p, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : "none";
}
/** What HEAD names, read from its files. sha null: an unborn branch. null: a shape not read here, so git is asked. */
export function headFacts(d: { own: string; common: string }): { stamp: string; sha: string | null } | null {
  try {
    const head = readFileSync(join(d.own, "HEAD"), "utf8").trim();
    if (SHA.test(head)) return { stamp: head, sha: head };
    const ref = /^ref: (refs\/heads\/[^\0\s]+)$/.exec(head)?.[1];
    if (!ref || ref.includes("..") || !resolve(d.common, ref).startsWith(resolve(d.common) + sep)) return null;
    const loose = join(d.common, ref);
    if (existsSync(loose)) {
      const text = readFileSync(loose, "utf8").trim();
      return SHA.test(text) ? { stamp: `${head}|${text}`, sha: text } : null;
    }
    const packed = join(d.common, "packed-refs"), stamp = fileStamp(packed);
    const line = stamp === "none" ? undefined : readFileSync(packed, "utf8").split("\n").find((l) => l.endsWith(` ${ref}`) && l.indexOf(" ") === l.length - ref.length - 1);
    if (line === undefined) return { stamp: `${head}|none`, sha: null };
    const sha = line.slice(0, line.indexOf(" "));
    return SHA.test(sha) ? { stamp: `${head}|packed:${stamp}`, sha } : null;
  } catch { return null; }
}

/** The stamp a local/ id is kept under: the checkout's config, HEAD and its ref, and the user's own git config (a remote added there counts).
 *  null when those files do not decide it: an include, a worktree config, a shallow clone, replace refs, or a shape headFacts does not read. */
function localStamp(at: string, now: { file: string; stamp: string } | null): string | null {
  const d = now ? gitDirs(at) : null, head = d ? headFacts(d) : null;
  if (!now || !d || !head) return null;
  try {
    if (existsSync(join(d.common, "shallow")) || existsSync(join(d.common, "refs", "replace"))) return null;
    const home = process.env["HOME"] || homedir(), own = process.env["GIT_CONFIG_GLOBAL"];
    const users = own ? [own] : [join(home, ".gitconfig"), join(process.env["XDG_CONFIG_HOME"] || join(home, ".config"), "git", "config")];
    for (const f of [now.file, ...users]) if (existsSync(f) && /\[\s*include|worktreeconfig/i.test(readFileSync(f, "utf8"))) return null;
    return [now.stamp, head.stamp, ...users.map(fileStamp)].join("|");
  } catch { return null; }
}

/** Remote first; else local/<smallest root commit> so every clone of one history unifies; else local/path-<hash of host and path> (no commit yet).
 *  An id is kept in memory for the checkout and answered with no git process until a file that decides it changes: the git config file for an id that
 *  came from a remote, and for a local/ root commit id also HEAD, its ref or packed-refs, and the user's git config. A local/path- id, and one that no
 *  such file decides, is read every time. */
export function repoId(repoDir: string): RepoId {
  const at = realOr(repoDir), now = configStamp(at), kept = keptIds.get(at);
  if (now && kept && !kept.id.local && kept.stamp === now.stamp) return copyId(kept.id);
  const whole = localStamp(at, now); // taken before git is asked, so a change made meanwhile is seen on the next call
  if (whole && kept?.id.local && kept.stamp === whole) return copyId(kept.id);
  keptIds.delete(at);
  if (!now && noRepository(at)) return { key: `local/path-${pathHash(repoDir)}`, host: "local", segments: [`path-${pathHash(repoDir)}`], local: true };
  const url = remoteUrl(repoDir), p = url ? parseRemote(url) : null;
  if (p) {
    if (now && url && configDecides(now.file, url)) keptIds.set(at, { stamp: now.stamp, id: copyId(p) });
    return p;
  }
  const roots = (git(repoDir, ["rev-list", "--max-parents=0", "HEAD"]) ?? "").split("\n").map((s) => s.trim()).filter((s) => LOCAL_SEG.test(s) && !s.startsWith("path-")).sort();
  const seg = roots[0] ?? `path-${pathHash(repoDir)}`;
  const id: RepoId = { key: `local/${seg}`, host: "local", segments: [seg], local: true };
  if (whole && url !== undefined && roots[0]) keptIds.set(at, { stamp: whole, id: copyId(id) });
  return id;
}

function keyOk(key: string): boolean {
  const parts = key.split("/"), [host, ...segs] = parts;
  if (host === "local") return segs.length === 1 && LOCAL_SEG.test(segs[0]!);
  return host !== undefined && hostOk(host) && segs.length >= 2 && segs.length <= 4 && segs.every(segOk);
}
const lokiHome = (env: NodeJS.ProcessEnv = process.env): string => resolve(env["HOME"] || homedir(), ".loki");
const reposRoot = (env: NodeJS.ProcessEnv = process.env): string => join(lokiHome(env), "repos");
/** Where the blind tests of a repository are kept (#935): ~/.loki/blind/<host>/<owner>/<name>, beside its record and closed to every session as one folder
 *  (util/credential_env.ts credentialStorePaths). A record folder outside ~/.loki/repos keeps them in itself. */
export function blindDirOf(recordDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const rel = relative(reposRoot(env), recordDir);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? join(recordDir, "blind") : join(lokiHome(env), "blind", rel);
}

/** ~/.loki/repos/<key>. Throws on a key that is not a valid record key (it could name a path outside the record tree). */
export function recordDir(id: RepoId | string, env: NodeJS.ProcessEnv = process.env): string {
  const key = typeof id === "string" ? id : id.key;
  if (!keyOk(key)) throw new Error(`repo_record: invalid record key: ${JSON.stringify(key)}`);
  return join(reposRoot(env), ...key.split("/"));
}

// ---------- files ----------

let tmpSeq = 0;
/** Temp file in the same directory, mode 0600, then rename over the target. */
export function writeAtomic(path: string, text: string | Buffer): void {
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) { try { unlinkSync(tmp); } catch { /* never written */ } throw e; }
}
/** Whole-file exclusive create: the body is written to a temp file and hard-linked into place, so the name is never seen half-written. false when the name exists. */
export function createExclusive(path: string, text: string): boolean {
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    chmodSync(tmp, 0o600);
    try { linkSync(tmp, path); return true; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw e;
      try { writeFileSync(path, text, { mode: 0o600, flag: "wx" }); chmodSync(path, 0o600); return true; } catch (e2) { if ((e2 as NodeJS.ErrnoException).code === "EEXIST") return false; throw e2; }
    }
  } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
}
const readJson = (path: string): unknown => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** Creates one directory 0700 when missing. An existing directory is left as it is (never re-moded); a symlink or a file in its place is refused. */
function mkOwned(p: string, follow: boolean): void {
  try {
    const st = follow ? statSync(p) : lstatSync(p);
    if (!st.isDirectory()) throw new Error(`repo_record: not a directory: ${p}`);
    return;
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  try { mkdirSync(p, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return mkOwned(p, follow); throw e; }
  chmodSync(p, 0o700);
}
/** ~/.loki and ~/.loki/repos may be symlinks the user made; every directory below them must be a real directory. Exported for Builder 2: a run
 *  started outside any checkout (the Hub, `loki start owner/repo#N` from elsewhere) needs the record directory before mirror.git exists. */
export function ensureRecordTree(env: NodeJS.ProcessEnv, key: string): string {
  const home = lokiHome(env);
  mkOwned(home, true);
  let cur = join(home, "repos");
  mkOwned(cur, true);
  for (const s of key.split("/")) { cur = join(cur, s); mkOwned(cur, false); }
  return cur;
}
export const ensureSub = (dir: string, name: string): string => { const p = join(dir, name); mkOwned(p, false); return p; };

// ---------- record.json ----------

export interface RecordJson { v: 1; id: string; remote: string | null; display: string; node_id: string | null; upstream: string | null; aliases: string[]; created_at: string; legacy: { card_sha: string | null; improve_sha: string | null } }

function readRecordJson(dir: string, key?: string): RecordJson | null {
  const j = readJson(join(dir, "record.json"));
  if (!isObj(j) || j["v"] !== 1 || typeof j["id"] !== "string" || (key !== undefined && j["id"] !== key)) return null;
  const leg = isObj(j["legacy"]) ? j["legacy"] : {};
  if (!strOrNull(j["remote"]) || typeof j["display"] !== "string" || !strOrNull(j["node_id"]) || !strOrNull(j["upstream"]) || typeof j["created_at"] !== "string") return null;
  return {
    v: 1, id: j["id"], remote: j["remote"], display: j["display"], node_id: j["node_id"], upstream: j["upstream"],
    aliases: Array.isArray(j["aliases"]) ? (j["aliases"] as unknown[]).filter((a): a is string => typeof a === "string" && keyOk(a)) : [],
    created_at: j["created_at"],
    legacy: { card_sha: typeof leg["card_sha"] === "string" ? leg["card_sha"] : null, improve_sha: typeof leg["improve_sha"] === "string" ? leg["improve_sha"] : null },
  };
}
const recordText = (r: RecordJson): string => JSON.stringify(r, null, 2) + "\n";
function addAlias(dir: string, alias: string): void {
  const r = readRecordJson(dir);
  if (!r || r.id === alias || r.aliases.includes(alias)) return;
  r.aliases.push(alias);
  writeAtomic(join(dir, "record.json"), recordText(r));
}

/** The code host's id of the repository as recorded when its record was made; null when none was recorded. */
export function recordedHostId(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const id = repoId(repoDir);
  return readRecordJson(recordDir(id, env), id.key)?.node_id ?? null;
}

/** A record made without the code host's id takes the first one the host answers with, so a later repository under the same name is seen. */
export function keepHostId(repoDir: string, hostId: string, env: NodeJS.ProcessEnv = process.env): void {
  const id = repoId(repoDir), dir = recordDir(id, env), r = readRecordJson(dir, id.key);
  if (!r || r.node_id || !/^[A-Za-z0-9_=-]{1,100}$/.test(hostId)) return;
  writeAtomic(join(dir, "record.json"), recordText({ ...r, node_id: hostId }));
}

/** gh with a fixed argv and no shell, for modules that would otherwise start it themselves. No time limit unless one is given; stderr is the caller's to show. */
export const ghSync = (args: readonly string[], o: { cwd?: string; env: NodeJS.ProcessEnv; timeout?: number }): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync("gh", [...args], { ...(o.cwd ? { cwd: o.cwd } : {}), env: o.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...(o.timeout ? { timeout: o.timeout, killSignal: "SIGKILL" as const } : {}) });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
/** One optional `gh api repos/<o>/<n>` call, only when a github.com record is first created: node_id and the fork parent. Bounded; any failure is null. */
function ghLookup(id: RepoId, env: NodeJS.ProcessEnv): { node_id: string | null; parent: string | null } {
  const none = { node_id: null, parent: null };
  if (id.local || id.host !== "github.com" || id.segments.length !== 2 || /^(0|off|false|no)$/i.test((env["LOKI_RECORD_LOOKUP"] ?? "").trim())) return none;
  try {
    const r = ghSync(["api", `repos/${id.segments.join("/")}`, "--jq", "[.node_id // \"\", .parent.full_name // \"\"] | @tsv"], { env, timeout: 3000 });
    if (r.status !== 0) return none;
    const [node, parent] = r.stdout.trim().split("\t");
    const pk = parent ? parseRemote(`https://github.com/${parent}`) : null;
    return { node_id: node && /^[A-Za-z0-9_=-]{1,100}$/.test(node) ? node : null, parent: pk ? pk.key : null };
  } catch { return none; }
}

// ---------- the record index ----------
// One index per process (and record tree), built by one walk and kept until a file that decided it changes, so another process adding, moving or removing
// a record or a run line is seen on the next call. A run that is found is confirmed by the stats of its own record; one that is not found checks the whole
// tree by stats first, and walks again only when something in it changed.

/** "root" may be a link the person made; "dir" is a folder the walk looked into; "bad" is one with a record.json that names no record (mended in place,
 *  its folder does not change); "record" is a record, where only what makes it one counts. */
interface Node { path: string; kind: "root" | "dir" | "bad" | "record"; stamp: string }
interface Rec { node: Node; seen: string; runs: Map<string, RunStart[]> }
interface Index { nodes: Node[]; records: Rec[] }
const indexes = new Map<string, Index>();
let walks = 0;
/** How many times the record tree was walked in this process (the latency budget test). */
export const recordWalks = (): number => walks;
/** Drops the index, so the next question walks the tree again. */
export const forgetRecords = (): void => indexes.clear();

function stampOf(path: string, kind: Node["kind"] | "file"): string {
  try {
    if (kind === "file" || kind === "root") return fileStamp(path);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return "none";
    if (kind === "record") return [st.ino, fileStamp(join(path, "VERSION")), fileStamp(join(path, "record.json"))].join("|");
    const own = `${st.ino}:${st.mtimeMs}:${st.size}`;
    return kind === "bad" ? `${own}|${fileStamp(join(path, "record.json"))}` : own;
  } catch { return "unreadable"; }
}
const stands = (n: Node): boolean => stampOf(n.path, n.kind) === n.stamp;
/** The record's start lines by run id, read again only when runs.jsonl changed. A read that fails is tried again next time. */
function runsOf(r: Rec): Map<string, RunStart[]> {
  const file = join(r.node.path, "runs.jsonl"), now = stampOf(file, "file");
  if (now === r.seen) return r.runs;
  let text = "";
  try { if (now !== "none") text = readFileSync(file, "utf8"); r.seen = now; } catch { r.seen = ""; }
  r.runs = new Map();
  for (const { start } of parseRuns(text)) r.runs.set(start.run_id, [...(r.runs.get(start.run_id) ?? []), start]);
  return r.runs;
}

/** Every record directory under the tree (a directory holding VERSION and a record.json whose id is its own path). Skips the run locks (*.lock files),
 *  the workspace clones (<owner>__<name>: host names have no "_") and anything holding a .git entry. lstat only, bounded depth. Each stamp is taken
 *  before the folder is read, so a change made meanwhile is seen on the next call. whole: false when a read failed for a reason that may pass. */
function walkRecords(root: string): Index & { whole: boolean } {
  walks++;
  const nodes: Node[] = [], records: Rec[] = [];
  let whole = true;
  const failed = (e: unknown): void => { if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) whole = false; };
  const node = (path: string, kind: Node["kind"]): Node => ({ path, kind, stamp: stampOf(path, kind) });
  const walk = (p: string, rel: string[]): void => {
    let seen = node(p, rel.length ? "dir" : "root");
    if (rel.length >= 2 && existsSync(join(p, "record.json"))) {
      const own = node(p, "record"), bad = node(p, "bad");
      try { readFileSync(join(p, "record.json")); } catch (e) { failed(e); }
      if (existsSync(join(p, "VERSION")) && readRecordJson(p, rel.join("/"))) { // local/<root> has 2 parts
        const rec: Rec = { node: own, seen: "", runs: new Map() };
        runsOf(rec);
        nodes.push(own); records.push(rec);
        return;
      }
      seen = bad;
    }
    nodes.push(seen);
    if (rel.length >= 5) return;
    let names: string[] = [];
    try { names = readdirSync(p).sort(); } catch (e) { failed(e); return; }
    for (const n of names) {
      if (rel.length === 0 ? !(n === "local" || (hostOk(n) && !n.includes("_"))) : !(segOk(n) || LOCAL_SEG.test(n))) continue;
      const c = join(p, n);
      try {
        if (!lstatSync(c).isDirectory()) continue;
        if (existsSync(join(c, ".git"))) { nodes.push(node(c, "dir")); continue; }
      } catch (e) { failed(e); continue; }
      walk(c, [...rel, n]);
    }
  };
  walk(root, []);
  return { nodes, records, whole };
}

/** The index as the tree is now: the kept one when every folder and record in it stands, else a new walk. */
function currentIndex(env: NodeJS.ProcessEnv): Index {
  const root = reposRoot(env), had = indexes.get(root);
  if (had && had.nodes.every(stands)) return had;
  const next = walkRecords(root);
  if (next.whole) indexes.set(root, next); else indexes.delete(root);
  return next;
}
const listRecords = (env: NodeJS.ProcessEnv = process.env): string[] => currentIndex(env).records.map((r) => r.node.path);

/** The first answer look gives for a record, in the order of the walk. The records known to hold the run are asked first, each confirmed by its own stats;
 *  when none answers, every record is asked, after the tree was checked. */
function seekRun<T>(env: NodeJS.ProcessEnv, runId: string, look: (dir: string, starts: RunStart[]) => T | null): T | null {
  for (const r of indexes.get(reposRoot(env))?.records ?? []) {
    if (!r.runs.has(runId)) continue;
    if (!stands(r.node)) break;
    const hit = look(r.node.path, runsOf(r).get(runId) ?? []);
    if (hit !== null) return hit;
  }
  for (const r of currentIndex(env).records) {
    const hit = look(r.node.path, runsOf(r).get(runId) ?? []);
    if (hit !== null) return hit;
  }
  return null;
}

/** Every repository this machine has a record of, by its key, with no git started: a page that counts over all of them reads this. Read only, never throws. */
export const recordsHere = (env: NodeJS.ProcessEnv = process.env): { key: string; dir: string }[] => listRecords(env).flatMap((dir) => { const r = readRecordJson(dir); return r ? [{ key: r.id, dir }] : []; });

/** Every folder registered in any record's checkouts/ (each `loki start` registers its checkout), deduplicated by real path, existing folders only.
 *  Read only: never creates a record. Never throws. The unattended helper (commands/control.ts) reads these to find open programs. */
export function registeredCheckouts(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  for (const dir of listRecords(env)) {
    let names: string[] = [];
    try { names = readdirSync(join(dir, "checkouts")).filter((n) => n.endsWith(".json")).sort(); } catch { continue; }
    for (const n of names) {
      const j = readJson(join(dir, "checkouts", n)), p = isObj(j) ? j["path"] : null;
      if (typeof p !== "string" || !isAbsolute(p)) continue;
      try { if (statSync(p).isDirectory()) out.add(realOr(p)); } catch { /* gone */ }
    }
  }
  return [...out];
}

export function registerCheckout(dir: string, repoDir: string, kind: "user" | "managed"): void {
  const path = realOr(repoDir), sid = shipSourceId(repoDir);
  const dirs = gitDirs(path), head = (dirs ? headFacts(dirs)?.sha : null) ?? git(repoDir, ["rev-parse", "HEAD"]);
  const body = { path, source_id: sid, kind, head, last_seen: new Date().toISOString() };
  writeAtomic(join(ensureSub(dir, "checkouts"), `${sid}.json`), JSON.stringify(body) + "\n");
}

/** Copies regular files and directories (never symlinks), 0700 and 0600, temp then rename. The source is only read. Never throws: returns
 *  "none" when there is no source directory, "ok" when every entry copied, "partial" when any entry failed (the import is then retried next call).
 *  Exported for Builder 2: the sealed run directory is copied to <record>/runs/<run_id> at run end with the same rules. */
export function copyTree(src: string, dst: string, depth = 0): "none" | "ok" | "partial" {
  let st; try { st = lstatSync(src); } catch { return "none"; }
  if (!st.isDirectory()) return "none";
  if (depth > 8) return "partial";
  let res: "ok" | "partial" = "ok";
  try {
    mkOwned(dst, false);
    for (const n of readdirSync(src)) {
      try {
        const s = join(src, n), d = join(dst, n), cs = lstatSync(s);
        if (cs.isDirectory()) { if (copyTree(s, d, depth + 1) === "partial") res = "partial"; }
        else if (cs.isFile() && cs.size <= 20 * 1024 * 1024) writeAtomic(d, readFileSync(s));
      } catch { res = "partial"; }
    }
  } catch { return "partial"; }
  return res;
}

/** The record of the repository repoDir belongs to: creates the tree when absent, registers this checkout, and imports the legacy card and improve
 *  data once (copied, never moved; import.done marks it). Throws only when the record directory itself cannot be created or written. */
export function repoRecord(repoDir: string, o: { env?: NodeJS.ProcessEnv } = {}): { dir: string; record: RecordJson; created: boolean; imported: boolean } {
  const env = o.env ?? process.env, id = repoId(repoDir), dir = ensureRecordTree(env, id.key);
  let ver = ""; try { ver = readFileSync(join(dir, "VERSION"), "utf8"); } catch { /* absent */ }
  if (ver !== `${RECORD_VERSION}\n`) writeAtomic(join(dir, "VERSION"), `${RECORD_VERSION}\n`);
  const legacyName = repoName(repoDir), legacySha = sha256(legacyName), home = lokiHome(env);
  let record = readRecordJson(dir, id.key), created = false;
  if (!record) {
    const url = id.local ? null : remoteUrl(repoDir);
    const r = url ? splitRemote(url) : null;
    const gh = ghLookup(id, env);
    const upRemote = git(repoDir, ["config", "--get", "remote.upstream.url"]), upKey = upRemote ? parseRemote(upRemote)?.key ?? null : null;
    const fresh: RecordJson = {
      v: 1, id: id.key, remote: url ? stripUserinfo(url) : null, display: r ? r.path : basename(realOr(repoDir)),
      node_id: gh.node_id, upstream: gh.parent ?? (upKey && upKey !== id.key ? upKey : null), aliases: [], created_at: new Date().toISOString(),
      legacy: { card_sha: existsSync(join(home, "repo-cards", legacySha)) ? legacySha : null, improve_sha: existsSync(join(home, "improve", legacySha)) ? legacySha : null },
    };
    // links: a no-commit record of this same folder, and a record with the same GitHub node_id under another key (a rename or transfer)
    const links: string[] = [];
    if (id.local && !id.segments[0]!.startsWith("path-")) links.push(`local/path-${pathHash(repoDir)}`);
    if (fresh.node_id) for (const d of listRecords(env)) { const x = readRecordJson(d); if (x && x.id !== id.key && x.node_id === fresh.node_id) links.push(x.id); }
    for (const k of links) { const d = recordDir(k, env); if (readRecordJson(d, k)) { fresh.aliases.push(k); addAlias(d, id.key); } }
    if (createExclusive(join(dir, "record.json"), recordText(fresh))) { record = fresh; created = true; }
    else {
      record = readRecordJson(dir, id.key); // another process created it first
      if (!record) { writeAtomic(join(dir, "record.json"), recordText(fresh)); record = fresh; created = true; } // corrupt: rebuilt
    }
  }
  for (const sub of ["checkouts", "issues", "runs", "worktrees", "batches"]) ensureSub(dir, sub); // pending.facts and outbox/ are made when first written
  const wt = realOr(join(dir, "worktrees")) + sep, here = realOr(repoDir) + sep;
  registerCheckout(dir, repoDir, here.startsWith(wt) ? "managed" : "user");
  // Import once. Until import.done exists the copy is redone whole (a partial copy is never marked done); it never fails the caller.
  let imported = false;
  if (!existsSync(join(dir, "import.done"))) {
    try {
      const card = copyTree(join(home, "repo-cards", legacySha), join(dir, "card"));
      const improve = copyTree(join(home, "improve", legacySha), join(dir, "improve"));
      if (card !== "partial" && improve !== "partial") {
        writeAtomic(join(dir, "import.done"), JSON.stringify({ v: 1, at: new Date().toISOString(), legacy_name_sha: legacySha, card: card === "ok", improve: improve === "ok" }) + "\n");
        imported = true;
      }
    } catch { /* retried on the next call */ }
  }
  return { dir, record, created, imported };
}

// ---------- runs.jsonl ----------

export type RunStart = { ev: "start"; run_id: string; host_id: string; source_id: string; path: string; kind: "user" | "managed"; issue: number | null; branch: string; started_at: string };
export type RunEnd = { ev: "end"; run_id: string; host_id: string; ended_at: string; verdict: string | null; pr_url: string | null; pushed: boolean | null; worktree: "removed" | "kept" | "none"; kept_reason: string | null; copy: string | null };

const isStart = (j: unknown): j is RunStart => isObj(j) && j["ev"] === "start" && typeof j["run_id"] === "string" && typeof j["host_id"] === "string" && typeof j["source_id"] === "string"
  && typeof j["path"] === "string" && (j["kind"] === "user" || j["kind"] === "managed") && (j["issue"] === null || (Number.isInteger(j["issue"]) && (j["issue"] as number) > 0))
  && typeof j["branch"] === "string" && typeof j["started_at"] === "string";
const isEnd = (j: unknown): j is RunEnd => isObj(j) && j["ev"] === "end" && typeof j["run_id"] === "string" && typeof j["host_id"] === "string" && typeof j["ended_at"] === "string"
  && strOrNull(j["verdict"]) && strOrNull(j["pr_url"]) && (j["pushed"] === null || typeof j["pushed"] === "boolean")
  && (j["worktree"] === "removed" || j["worktree"] === "kept" || j["worktree"] === "none") && strOrNull(j["kept_reason"]) && strOrNull(j["copy"]);

/** One line, one O_APPEND write (never read-modify-write), so lines from several processes never interleave or overwrite each other. */
export function appendRun(dir: string, line: RunStart | RunEnd): void {
  if (!(line.ev === "start" ? isStart(line) : isEnd(line))) throw new Error("repo_record: appendRun: malformed line");
  appendLine(join(dir, "runs.jsonl"), line);
}
export function appendLine(file: string, line: unknown): void {
  const fd = openSync(file, "a+", 0o600);
  try {
    const st = fstatSync(fd), last = Buffer.alloc(1);
    if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    const lead = st.size > 0 && readSync(fd, last, 0, 1, st.size - 1) === 1 && last[0] !== 10 ? "\n" : ""; // a torn earlier row must not take this one with it
    const buf = Buffer.from(lead + JSON.stringify(line) + "\n", "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally { closeSync(fd); }
}

/** The ordinary readers still return every readable row. A decision also needs to know
 * whether a missing row could have changed that answer. Writers terminate every row. */
interface HistoryRead { complete: boolean; parse: (line: string, name: string) => unknown }
function parsedRow(text: string, file: string, status?: HistoryRead): unknown {
  try { return status ? status.parse(text, file) : JSON.parse(text); }
  catch { return null; }
}
function historyText(file: string, status?: HistoryRead): string {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return "";
    if (!info.isFile() || info.nlink !== 1) throw new Error("Not a regular history file");
    const text = readFileSync(file, "utf8");
    if (status && (!text.endsWith("\n") || /(^|\n)[ \t\r]*\n/.test(text))) status.complete = false;
    return text;
  } catch {
    if (status) status.complete = false;
    return "";
  }
}

/** Start lines in file order, each paired with its newest end line (same run_id and host_id; a stopped run that went on ends again) or null. Corrupt lines are skipped. */
export function listRuns(dir: string, status?: HistoryRead): { start: RunStart; end: RunEnd | null }[] {
  return parseRuns(historyText(join(dir, "runs.jsonl"), status), status);
}
function parseRuns(text: string, status?: HistoryRead): { start: RunStart; end: RunEnd | null }[] {
  const out: { start: RunStart; end: RunEnd | null }[] = [], byKey = new Map<string, { start: RunStart; end: RunEnd | null }>();
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    const j = parsedRow(l, "runs.jsonl", status);
    if (isStart(j)) {
      const k = `${j.host_id}\0${j.run_id}`;
      if (!byKey.has(k)) { const p = { start: j, end: null }; byKey.set(k, p); out.push(p); }
      else if (status) status.complete = false;
    } else if (isEnd(j)) {
      const p = byKey.get(`${j.host_id}\0${j.run_id}`);
      if (p) p.end = j;
      else if (status) status.complete = false;
    } else if (status) status.complete = false;
  }
  return out;
}

/** The runs of this folder's repository that have, or are making, a worktree of their own. */
export function managedRunIds(repoDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  try { return readdirSync(join(recordDir(cachedId(repoDir), env), "worktrees")).filter((d) => /^e10-/.test(d)); } catch { return []; }
}
/** The run folders in one runs folder, oldest first (a run id begins with its time). */
export function runDirsIn(runsDir: string): string[] {
  try {
    return readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(runsDir, d.name)).sort();
  } catch {
    return [];
  }
}
/** True for a run folder inside a run's worktree that is not that run's own. The worktree is where a session writes, so what such a folder says of another
 *  run is not that run's record. */
export const isStrayRun = (dir: string): boolean => {
  const tree = /[/\\]worktrees[/\\](e10-[^/\\]+)[/\\]\.loki[/\\]runs[/\\][^/\\]+$/.exec(dir)?.[1];
  return tree !== undefined && tree !== basename(dir);
};
/** Every run folder of this folder's repository, for what must miss none: this folder's own, those in worktrees of their own, and the record's copies
 *  of the ones whose worktree is gone. A run in two of them comes first from where it ran, and last from the worktree of another run. */
export function allRunDirs(repoDir: string, lokiDir: string = join(repoDir, ".loki"), env: NodeJS.ProcessEnv = process.env): string[] {
  let record = "";
  try { record = recordDir(cachedId(repoDir), env); } catch { return runDirsIn(join(lokiDir, "runs")); }
  const inTrees = managedRunIds(repoDir, env).flatMap((id) => runDirsIn(join(record, "worktrees", id, ".loki", "runs")));
  return [...runDirsIn(join(lokiDir, "runs")), ...inTrees.filter((d) => !isStrayRun(d)), ...runDirsIn(join(record, "runs")), ...inTrees.filter(isStrayRun)];
}
/** What allRunDirs finds, each run once and oldest first: the list every count of a repository's runs is made from (stats, cost, estimate, fleet, the Hub's
 *  metrics). A folder with no event log gives way to one of the same run that has it. A .loki folder the person named elsewhere (LOKI_DIR) is read alone. */
export function repoRuns(repoDir: string, lokiDir: string = join(repoDir, ".loki"), env: NodeJS.ProcessEnv = process.env): { id: string; dir: string }[] {
  const at = new Map<string, string>();
  const own = realOr(lokiDir) === realOr(join(repoDir, ".loki"));
  for (const dir of own ? allRunDirs(repoDir, lokiDir, env) : runDirsIn(join(lokiDir, "runs"))) {
    const id = basename(dir);
    const had = at.get(id);
    if (had === undefined || (!existsSync(join(had, "events.jsonl")) && existsSync(join(dir, "events.jsonl")))) at.set(id, dir);
  }
  return [...at.keys()].sort().map((id) => ({ id, dir: at.get(id)! }));
}
/** repoRuns of several folders with no run counted twice: two clones of one repository share the runs that worked in worktrees of their own. A run belongs to
 *  the folder that holds it, and one that none of them holds to the first of its repository. */
export function runsOfFolders(folders: readonly string[], env: NodeJS.ProcessEnv = process.env): Map<string, { id: string; dir: string }[]> {
  const taken = new Set(folders.flatMap((f) => runDirsIn(join(f, ".loki", "runs")).filter((d) => existsSync(join(d, "events.jsonl"))).map((d) => basename(d)))); // an empty folder holds no run
  const out = new Map<string, { id: string; dir: string }[]>();
  for (const folder of new Set(folders)) {
    const here = join(folder, ".loki", "runs");
    const mine = repoRuns(folder, undefined, env).filter((r) => r.dir === join(here, r.id) || !taken.has(r.id));
    for (const r of mine) taken.add(r.id);
    out.set(folder, mine);
  }
  return out;
}
/** The runs of this folder's repository that worked in a worktree of their own, each with the source its events are sent to a Hub under. Once the worktree is
 *  gone that is the one its start line names: this machine may have another name now. */
export function worktreeRuns(repoDir: string, env: NodeJS.ProcessEnv = process.env): { dir: string; source: string; standing: boolean }[] {
  let record = "";
  try { record = recordDir(cachedId(repoDir), env); } catch { return []; }
  const treeOf = (id: string): string => join(record, "worktrees", id);
  const standing = managedRunIds(repoDir, env).flatMap((id) => runDirsIn(join(treeOf(id), ".loki", "runs")).filter((dir) => !isStrayRun(dir)).map((dir) => ({ dir, source: runSource(dir, treeOf(id)), standing: true })));
  const have = new Set(standing.map((r) => basename(r.dir)));
  const started = new Map(listRuns(record).filter((r) => r.start.kind === "managed").map((r) => [r.start.run_id, r.start.source_id]));
  const gone = runDirsIn(join(record, "runs")).flatMap((dir) => {
    const id = basename(dir);
    const source = started.get(id);
    if (source === undefined || have.has(id)) return [];
    const handedOver = existsSync(join(dir, RUN_SOURCE_FILE));
    return [{ dir, source: handedOver ? runSource(dir, treeOf(id)) : source, standing: false }];
  });
  return [...standing, ...gone];
}
/** Where the run a command asks about is, when it is not in this folder: a run works in a worktree of its own by default, so its folder is under the
 *  repository's record. wanted: the run named, else the repository's newest. dir: the run's worktree while it stands; loki: the folder that holds `runs`,
 *  which is the record itself once the worktree is gone. Null when this folder holds the run, or knows no other. Read only; never throws. */
export function runHome(repoDir: string, wanted?: string): { dir: string | null; loki: string; runId: string } | null {
  try {
    const record = recordDir(cachedId(repoDir)), here = join(repoDir, ".loki", "runs"), own = realOr(join(record, "worktrees"));
    let local: string[] = [];
    try { local = readdirSync(here).filter((d) => /^e10-/.test(d)).sort(); } catch { /* no run was ever here */ }
    const runs = listRuns(record).map((r) => r.start).filter((s) => realOr(s.path).startsWith(`${own}/`)).sort((a, b) => (a.run_id < b.run_id ? -1 : 1));
    const run = wanted ? runs.find((r) => r.run_id === wanted) : runs.at(-1);
    if (!run || local.includes(run.run_id) || (!wanted && (local.at(-1) ?? "") > run.run_id)) return null;
    if (existsSync(join(run.path, ".loki", "runs", run.run_id))) return { dir: run.path, loki: join(run.path, ".loki"), runId: run.run_id };
    return existsSync(join(record, "runs", run.run_id)) ? { dir: null, loki: record, runId: run.run_id } : null;
  } catch { return null; }
}

// ---------- outcomes.jsonl (#772) ----------

/** What happened to a run's pull request after Loki delivered it, read from the forge (util/receipt_record.ts readPrOutcome). Files and line counts
 *  only, never file contents. edit "as-delivered": the pull request's head is the commit Loki delivered; "edited": commits came after it (base_merges
 *  counts the merge commits among them, which bring base changes into the counts); "unknown": the delivered commit is not known or the comparison
 *  failed. reverted: false (no revert on the base branch since the merge), the reverting commit, or null (not merged, or not readable). checks: the
 *  check runs on the delivered commit (on the final head when the delivered one is not known), or null when they could not be read. review: counts of
 *  the pull request's reviews, no names. later_fix: a later commit on the base changed lines this change added. closed_by: only for "closed". */
export interface ReviewFacts { others: number; approvals: number; asked: number; rounds: number; own: number; open_minutes: number | null }
export interface RunOutcome {
  v: 1; run_id: string; pr_url: string; read_at: string; verdict: string | null;
  state: "open" | "draft" | "merged" | "closed"; merged_at: string | null;
  delivered_head: string | null; final_head: string | null;
  edit: { kind: "as-delivered" | "edited" | "unknown"; commits: number | null; base_merges: number | null; files: number | null; added: number | null; deleted: number | null; names: string[] };
  reverted: { sha: string } | false | null;
  checks: { sha: string; passed: number; failed: number; pending: number; other: number } | null;
  // since the production release; an older line has none of these. merge_checks: the check runs on the merge commit. after_deploy: a rollback of, or an
  // incident linked to, a build that first carried this change (ship/after_ship.ts); an empty list means none is linked, not that none happened.
  merge_sha?: string | null;
  merge_checks?: RunOutcome["checks"];
  after_deploy?: AfterDeployEvent[];
  review?: ReviewFacts | null; // absent: an older line. null: the reviews could not be read
  later_fix?: { sha: string } | false | null; // null: not read
  closed_by?: "author" | "other" | "bot" | null;
}
export interface AfterDeployEvent {
  kind: "rollback" | "incident"; at: string; id: string; environment: string | null; commit: string; link: string | null;
  target?: string | null; deploy_id?: string | null; change_commit?: string; classification?: "policy" | "defect" | "unknown";
  /** A later edit to the same lines or a revert was observed on this target. Neither establishes incident resolution. */
  later_edit?: { commit: string; build: string; deploy_id: string };
  revert?: { commit: string; build: string; deploy_id: string };
}
const STATES = ["open", "draft", "merged", "closed"], EDITS = ["as-delivered", "edited", "unknown"];
const numOrNull = (v: unknown): boolean => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const isReview = (v: unknown): boolean => v === undefined || v === null || (isObj(v) && ["others", "approvals", "asked", "rounds", "own"].every((k) => numOrNull(v[k]) && v[k] !== null) && numOrNull(v["open_minutes"]));
const isLaterFix = (v: unknown): boolean => v === undefined || v === null || v === false || (isObj(v) && typeof v["sha"] === "string");
const isClosedBy = (v: unknown): boolean => v === undefined || v === null || v === "author" || v === "other" || v === "bot";
export const isOutcome = (j: unknown): j is RunOutcome => isObj(j) && j["v"] === 1 && typeof j["run_id"] === "string" && typeof j["pr_url"] === "string" && typeof j["read_at"] === "string"
  && strOrNull(j["verdict"]) && STATES.includes(j["state"] as string) && strOrNull(j["merged_at"]) && strOrNull(j["delivered_head"]) && strOrNull(j["final_head"])
  && isObj(j["edit"]) && EDITS.includes((j["edit"] as Record<string, unknown>)["kind"] as string) && ["commits", "base_merges", "files", "added", "deleted"].every((k) => numOrNull((j["edit"] as Record<string, unknown>)[k]))
  && Array.isArray((j["edit"] as Record<string, unknown>)["names"]) && ((j["edit"] as { names: unknown[] }).names).every((n) => typeof n === "string")
  && (j["reverted"] === null || j["reverted"] === false || (isObj(j["reverted"]) && typeof j["reverted"]["sha"] === "string"))
  && (j["checks"] === null || (isObj(j["checks"]) && typeof j["checks"]["sha"] === "string" && ["passed", "failed", "pending", "other"].every((k) => numOrNull((j["checks"] as Record<string, unknown>)[k]) && (j["checks"] as Record<string, unknown>)[k] !== null)))
  && isReview(j["review"]) && isLaterFix(j["later_fix"]) && isClosedBy(j["closed_by"]);
/** One outcome line, one O_APPEND write, like runs.jsonl. Throws on a malformed outcome. */
export function appendOutcome(dir: string, o: RunOutcome): void {
  if (!isOutcome(o)) throw new Error("repo_record: appendOutcome: malformed outcome");
  appendLine(join(dir, "outcomes.jsonl"), o);
}
/** The latest outcome per run id (file order), corrupt lines skipped. Never throws. */
export function readOutcomes(dir: string, status?: HistoryRead, visit?: (o: RunOutcome) => void): Map<string, RunOutcome> {
  const m = new Map<string, RunOutcome>();
  for (const l of historyText(join(dir, "outcomes.jsonl"), status).split("\n")) {
    if (!l.trim()) continue;
    const j = parsedRow(l, "outcomes.jsonl", status);
    if (!isOutcome(j)) { if (status) status.complete = false; continue; }
    visit?.(j);
    m.set(j.run_id, j);
  }
  return m;
}

/** The record and start line of a run, by the Hub's (source, run) key. The start line's folder is accepted only when it is a managed worktree of that
 *  record or the folder registered for that source in checkouts/, and when sourceId(folder) equals the source asked for; anything else is refused (null). */
export function findRun(sourceId: string, runId: string): { dir: string; start: RunStart } | null {
  if (!/^[0-9a-f]{16}$/.test(sourceId) || !runId) return null;
  return seekRun(process.env, runId, (dir, starts) => {
    for (const start of starts) {
      if (start.source_id !== sourceId || !isAbsolute(start.path)) continue;
      const real = realOr(start.path), wt = realOr(join(dir, "worktrees")) + sep;
      const reg = readJson(join(dir, "checkouts", `${sourceId}.json`));
      const registered = isObj(reg) && reg["source_id"] === sourceId && typeof reg["path"] === "string" && realOr(reg["path"]) === real;
      if ((real.startsWith(wt) || registered) && shipSourceId(start.path) === sourceId) return { dir, start };
    }
    return null;
  });
}
/** The record's own copy of a run's folder, by the Hub's (source, run) key: what is left of a run once the worktree or the folder it ran in is gone. Taken only
 *  when the run's start line, or the source file handed over with it, names that source; a link is refused. Read only, never throws. */
export function keptRun(sourceId: string, runId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) || runId.includes("..")) return null;
  return seekRun(env, runId, (dir, starts) => {
    try {
      const copy = join(dir, "runs", runId);
      if (!existsSync(copy) || realpathSync(copy) !== join(realpathSync(dir), "runs", runId)) return null;
      const handed = existsSync(join(copy, RUN_SOURCE_FILE)) && runSource(copy, join(dir, "worktrees", runId)) === sourceId;
      return handed || starts.some((s) => s.source_id === sourceId) ? copy : null;
    } catch { return null; } // this record cannot be read: the next one
  });
}

// ---------- issues and leases ----------

export interface IssueRecord { v: 1; number: number; attempts: { run_id: string; host_id: string; started_at: string; ended_at: string | null; verdict: string | null; pr_url: string | null }[]; status: "open" | "running" | "pr_open" | "done" | "failed"; branch: string | null; pr_url: string | null; last_run: string | null }
export interface Lease { v: 1; host_id: string; pid: number; pid_start: string; run_id: string; run_dir: string; heartbeat_at: string; expires_at: string; batch?: true /* held by a run of several issues for one child run: nothing to stop by itself */ }

const STATUSES = new Set(["open", "running", "pr_open", "done", "failed"]);
export const LEASE_TTL_MS = 10 * 60_000;
const GATE_STALE_MS = 10_000;
const issueNum = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
const sleepMs = (ms: number): void => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* spin */ } };

function asIssue(j: unknown, n: number): IssueRecord | null {
  if (!isObj(j) || j["v"] !== 1 || j["number"] !== n || !STATUSES.has(j["status"] as string) || !Array.isArray(j["attempts"])) return null;
  if (!strOrNull(j["branch"]) || !strOrNull(j["pr_url"]) || !strOrNull(j["last_run"])) return null;
  const attempts = (j["attempts"] as unknown[]).filter((a): a is IssueRecord["attempts"][number] => isObj(a) && typeof a["run_id"] === "string" && typeof a["host_id"] === "string"
    && typeof a["started_at"] === "string" && strOrNull(a["ended_at"]) && strOrNull(a["verdict"]) && strOrNull(a["pr_url"]));
  return { v: 1, number: n, attempts, status: j["status"] as IssueRecord["status"], branch: j["branch"], pr_url: j["pr_url"], last_run: j["last_run"] };
}
export function readIssue(dir: string, n: number): IssueRecord | null {
  return issueNum(n) ? asIssue(readJson(join(dir, "issues", `${n}.json`)), n) : null;
}

/** A gate's holder that still runs here keeps it, however old; a process that started after the gate was written only reuses the holder's pid. A gate with no readable pid, or from another host (its pid says nothing here), is judged by
 *  age alone; so is our own pid, which this synchronous function cannot be holding. */
function gateHeld(text: string): boolean {
  const [p, at, , host] = text.trim().split(/\s+/), pid = Number(p);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (host !== undefined && host !== hostId() && !sameMac(host, hostId())) return false;
  if (pidGone(pid)) return false;
  const start = processStartTime(pid, "UTC"); // unreadable: NaN, so the gate stays held. The margin covers a clock correction
  return !(Date.parse(`${start} UTC`) > Number(at) + GATE_STALE_MS);
}

/** A gate FILE (exclusive create, removed by unlink): one process at a time in a read-modify-write. A gate older than GATE_STALE_MS whose holder no longer runs is a crashed holder's. */
export function withGate<T>(gate: string, f: () => T): T {
  const me = `${process.pid} ${Date.now()} ${Math.random().toString(16).slice(2)} ${hostId()}\n`;
  for (let i = 0; ; i++) {
    let got = false;
    try { writeFileSync(gate, me, { flag: "wx", mode: 0o600 }); got = true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // a crashed holder's gate: moved aside (only one waiter can move a given file), and put back if what moved was not the stale one
      try {
        const seen = readFileSync(gate, "utf8");
        if (Date.now() - statSync(gate).mtimeMs > GATE_STALE_MS && !gateHeld(seen)) {
          const aside = `${gate}.stale.${process.pid}.${++tmpSeq}`;
          renameSync(gate, aside);
          if (readFileSync(aside, "utf8") !== seen) { try { linkSync(aside, gate); } catch { /* a newer gate exists */ } }
          unlinkSync(aside);
        }
      } catch { /* raced */ }
      if (i > 800) throw new Error(`repo_record: gate busy: ${gate}`);
      sleepMs(15 + Math.floor(Math.random() * 20));
    }
    if (got) {
      try { return f(); } finally { try { if (readFileSync(gate, "utf8") === me) unlinkSync(gate); } catch { /* gone */ } }
    }
  }
}

export function updateIssue(dir: string, n: number, f: (r: IssueRecord) => IssueRecord): IssueRecord {
  if (!issueNum(n)) throw new Error(`repo_record: invalid issue number: ${n}`);
  const idir = ensureSub(dir, "issues"), path = join(idir, `${n}.json`);
  return withGate(`${path}.gate`, () => {
    const cur = readIssue(dir, n) ?? { v: 1, number: n, attempts: [], status: "open", branch: null, pr_url: null, last_run: null };
    const next = asIssue({ ...f(structuredClone(cur)), v: 1, number: n }, n);
    if (!next) throw new Error(`repo_record: updateIssue produced an invalid record for issue ${n}`);
    writeAtomic(path, JSON.stringify(next, null, 2) + "\n");
    return next;
  });
}

function asLease(j: unknown): Lease | null {
  if (!isObj(j) || j["v"] !== 1 || typeof j["host_id"] !== "string" || !Number.isInteger(j["pid"]) || (j["pid"] as number) <= 1 || typeof j["pid_start"] !== "string") return null;
  if (typeof j["run_id"] !== "string" || typeof j["run_dir"] !== "string" || typeof j["heartbeat_at"] !== "string" || typeof j["expires_at"] !== "string") return null;
  if (!Number.isFinite(Date.parse(j["expires_at"])) || !Number.isFinite(Date.parse(j["heartbeat_at"]))) return null;
  return { v: 1, host_id: j["host_id"], pid: j["pid"] as number, pid_start: j["pid_start"], run_id: j["run_id"], run_dir: j["run_dir"], heartbeat_at: j["heartbeat_at"], expires_at: j["expires_at"], ...(j["batch"] === true ? { batch: true as const } : {}) };
}
/** pid_start when the start time could not be read twice (ps failed or timed out): such a lease or lock is live until it expires (lead ruling 8). */
export const START_UNKNOWN = "unknown";
/** This process's start time, read twice before giving up; START_UNKNOWN when both reads fail. Never "". */
const startOf = (pid: number): string => processStartTime(pid) ?? processStartTime(pid) ?? START_UNKNOWN;
/** A machine without a boot id (macOS) is named with its boot time in minutes, which a restart or a corrected clock changes. The same name is the same
 *  machine, so pid and start time decide; else a holder that died in a restart keeps its lock until it expires. */
const sameMac = (a: string, b: string): boolean => /\/bt\d+$/.test(a) && /\/bt\d+$/.test(b) && a.replace(/\d+$/, "") === b.replace(/\d+$/, "");
export const localLeaseHost = (host: string): boolean => host === rawHostId() || sameMac(host, rawHostId());
/** Liveness of a holder (lead rulings 8 and 9). Another host: only the expiry speaks. This host: a pid the kernel says is gone is dead; a known start
 *  time decides alone (match: live even past expires_at, so a suspended or blocked run keeps its lease; differ: the pid was reused, dead); an unknown
 *  start time, written or read now, means live until expires_at, never dead. */
export function holderLive(host: string, pid: number, start: string, expired: boolean): boolean {
  if (!localLeaseHost(host)) return !expired;
  if (pidGone(pid)) return false;
  if (start === "" || start === START_UNKNOWN) return !expired;
  const cur = processStartTime(pid);
  return cur === null ? !expired : cur === start;
}
function leaseLive(l: Lease, now: Date): boolean {
  return holderLive(l.host_id, l.pid, l.pid_start, !(Date.parse(l.expires_at) > now.getTime()));
}
const leasePath = (dir: string, n: number): string => join(dir, "issues", `${n}.lease`);
// A session keeps its original lease. Match the worker under the mutation gate,
// ignoring only the dates that change on each heartbeat.
export const sameWorker = (a: Lease, b: Lease): boolean => a.host_id === b.host_id && a.pid === b.pid && a.pid_start === b.pid_start
  && a.run_id === b.run_id && a.run_dir === b.run_dir;
const mine = (l: Lease, owner: string | Lease): boolean => l.host_id === rawHostId() && l.pid === process.pid
  && (typeof owner === "string" ? l.run_id === owner : sameWorker(l, owner));

export function readLease(dir: string, n: number, now: Date = new Date()): { lease: Lease; live: boolean } | null {
  if (!issueNum(n)) return null;
  const lease = asLease(readJson(leasePath(dir, n)));
  return lease ? { lease, live: leaseLive(lease, now) } : null;
}

/** Exclusive create; a live holder is refused and named; a dead one (same host and its process gone or reused, or any host past expiry) is replaced
 *  under the <n>.lease.take gate file, so two takers of one dead lease cannot both win. A corrupt lease reads as dead. */
export function takeLease(dir: string, n: number, runId: string, runDir: string, now: Date = new Date(), batch = false): { ok: true; lease: Lease } | { ok: false; holder: Lease } {
  if (!issueNum(n)) throw new Error(`repo_record: invalid issue number: ${n}`);
  const path = join(ensureSub(dir, "issues"), `${n}.lease`);
  const lease: Lease = { v: 1, host_id: rawHostId(), pid: process.pid, pid_start: startOf(process.pid), run_id: runId, run_dir: resolve(runDir), heartbeat_at: now.toISOString(), expires_at: new Date(now.getTime() + LEASE_TTL_MS).toISOString(), ...(batch ? { batch: true as const } : {}) };
  let holder: Lease | null = null;
  for (let i = 0; i < 40; i++) {
    if (createExclusive(path, JSON.stringify(lease) + "\n")) return { ok: true, lease };
    holder = asLease(readJson(path));
    if (holder && mine(holder, lease)) return { ok: true, lease: holder };
    if (holder && leaseLive(holder, now)) return { ok: false, holder };
    // A dead or corrupt holder is replaced in place (rename over it) under the gate, so the name never goes absent and an exclusive create by
    // another taker cannot land in between; an absent file is left to the exclusive create on the next pass.
    const won = withGate(`${path}.take`, () => {
      if (!existsSync(path)) return false;
      const again = asLease(readJson(path));
      if (again && leaseLive(again, now)) return false;
      writeAtomic(path, JSON.stringify(lease) + "\n");
      return true;
    });
    if (won) return { ok: true, lease };
  }
  return { ok: false, holder: holder ?? { ...lease, run_id: "(unknown)", pid: 0 } };
}

/** Only the holder can refresh heartbeat_at and expires_at (now + 10 minutes). */
export function beatLease(dir: string, n: number, owner: string | Lease, now: Date = new Date()): boolean {
  if (!issueNum(n)) return false;
  const path = leasePath(dir, n);
  try {
    return withGate(`${path}.take`, () => {
      const l = asLease(readJson(path));
      if (!l || !mine(l, owner)) return false;
      writeAtomic(path, JSON.stringify({ ...l, heartbeat_at: now.toISOString(), expires_at: new Date(now.getTime() + LEASE_TTL_MS).toISOString() }) + "\n");
      return true;
    });
  } catch { return false; }
}

/** At run end, by the holder only (same host, same pid, same run). Anything else is left in place; a crashed holder's lease expires. */
export function releaseLease(dir: string, n: number, owner: string | Lease): void {
  if (!issueNum(n)) return;
  const path = leasePath(dir, n);
  if (!existsSync(path)) return;
  try {
    withGate(`${path}.take`, () => { const l = asLease(readJson(path)); if (l && mine(l, owner)) unlinkSync(path); });
  } catch { /* left to expire */ }
}

// ---------- limits, mirror lock, batches ----------

/** The run limits in limits.json: the user's max_runs is used as given (no ceiling of Loki's own); absent, the defaults 4 and 3. */
export function limits(dir: string): { global: number; repo: number } {
  const pick = (path: string, dflt: number): number => {
    const j = readJson(path), m = isObj(j) && j["v"] === 1 ? j["max_runs"] : undefined;
    return typeof m === "number" && Number.isInteger(m) && m >= 1 ? m : dflt;
  };
  return { global: pick(join(lokiHome(), "limits.json"), 4), repo: pick(join(dir, "limits.json"), 3) };
}

const heldMirror = new Set<string>();
/** Runs f while holding <record>/mirror.lock (fetch, worktree add and worktree remove happen only under it). Re-entrant within one process. A lock
 *  is taken over only when its holder is dead by the lease rule (holderLive: same host, gone or a differing start time; else older than 6 hours). Waits up to LOKI_MIRROR_LOCK_WAIT_MS
 *  (default 15 minutes), then throws naming the holder. The wait holds the whole process, so a server passes wait 0: it takes the lock now or throws. */
export function withMirrorLock<T>(dir: string, f: () => T, wait?: number): T {
  const path = join(dir, "mirror.lock");
  if (heldMirror.has(path)) return f();
  const me = { pid: process.pid, start: startOf(process.pid), host: rawHostId(), at: new Date().toISOString(), nonce: Math.random().toString(16).slice(2) };
  const body = JSON.stringify(me) + "\n", waitMs = wait ?? (Number(process.env["LOKI_MIRROR_LOCK_WAIT_MS"] ?? "") || 15 * 60_000), t0 = Date.now();
  const dead = (j: unknown): boolean => {
    if (!isObj(j)) { try { return Date.now() - statSync(path).mtimeMs > 30_000; } catch { return true; } }
    const at = Date.parse(String(j["at"])), old = !(at > Date.now() - 6 * 3600_000);
    if (typeof j["pid"] !== "number" || typeof j["host"] !== "string") return old;
    return !holderLive(j["host"], j["pid"], typeof j["start"] === "string" ? j["start"] : START_UNKNOWN, old); // the same rule as a lease: 6 hours is its expiry
  };
  for (;;) {
    if (createExclusive(path, body)) break;
    if (dead(readJson(path))) {
      const won = withGate(`${path}.take`, () => { if (!existsSync(path) || !dead(readJson(path))) return false; writeAtomic(path, body); return true; }); // replaced in place, never unlinked
      if (won) break;
      continue;
    }
    if (Date.now() - t0 > waitMs) throw new Error(`repo_record: mirror.lock held: ${(() => { try { return readFileSync(path, "utf8").trim(); } catch { return "?"; } })()}`);
    sleepMs(100);
  }
  heldMirror.add(path);
  try { return f(); } finally {
    heldMirror.delete(path);
    try { if (readFileSync(path, "utf8") === body) unlinkSync(path); } catch { /* gone */ }
  }
}

export function writeBatch(dir: string, b: { id: string; numbers: number[]; per_run_usd: number | null; parallel: number; pid: number; pid_start: string; created_at: string; where: "managed" | "checkout"; checkout: string | null }): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.id) || !b.numbers.every(issueNum)) throw new Error(`repo_record: invalid batch ${JSON.stringify(b.id)}`);
  const path = join(ensureSub(dir, "batches"), `${b.id}.json`);
  writeAtomic(path, JSON.stringify({ v: 1, ...b }, null, 2) + "\n");
  return path;
}

// ---------- per-repository stores (repo card, improve data) ----------

const idCache = new Map<string, RepoId>();
/** repoId per folder, cached for the process (a no-commit id is not cached: its first commit changes it). */
function cachedId(repoDir: string): RepoId {
  const k = realOr(repoDir), hit = idCache.get(k);
  if (hit) return hit;
  const id = repoId(repoDir);
  if (!id.segments[0]!.startsWith("path-")) idCache.set(k, id);
  return id;
}
/** Where a per-repository store (the repo card, the improve data) lives: <record>/<name> when this folder's repository has a record and the record
 *  holds the copy or there is no legacy directory (created 0700 then, so writes land in the record and every clone shares it); otherwise the legacy
 *  directory, so a machine with only the legacy store still reads and writes it. Never creates a record. Never throws. */
export function storeDir(repoDir: string, name: "card" | "improve", legacy: string): string {
  try {
    const id = cachedId(repoDir), dir = recordDir(id);
    if (!existsSync(join(dir, "record.json"))) return legacy;
    const p = join(dir, name);
    if (existsSync(p)) return p;
    if (existsSync(legacy)) return legacy;
    mkOwned(p, false);
    return p;
  } catch { return legacy; }
}

// ---------- read-only views: doctor and status (never create a record) ----------

const inGitTree = (repoDir: string): boolean => git(repoDir, ["rev-parse", "--is-inside-work-tree"]) === "true";
function sizeOf(p: string): string {
  try {
    const r = spawnSync("du", ["-sk", p], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const kb = Number((r.stdout ?? "").split(/\s/)[0]);
    return Number.isFinite(kb) && kb > 0 ? (kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`) : "size unknown";
  } catch { return "size unknown"; }
}

/** The `loki doctor` record section: record path, imported or not, adopted or not, pending facts, kept worktrees with sizes, legacy stores found.
 *  Empty outside a git work tree. Read only: never creates the record. Never throws. */
export function doctorLines(repoDir: string): string[] {
  try {
    if (!inGitTree(repoDir)) return [];
    const id = repoId(repoDir), dir = recordDir(id), home = lokiHome(), out: string[] = [];
    const rec = readRecordJson(dir, id.key);
    out.push(`record: ${dir}${rec ? "" : " (not created yet; the first run here creates it)"}`);
    if (rec) {
      const imp = readJson(join(dir, "import.done"));
      out.push(`legacy import: ${isObj(imp) ? `done ${String(imp["at"] ?? "")}`.trim() : "not done"}`);
    }
    const facts = git(repoDir, ["cat-file", "-e", "HEAD:.github/loki/repo.facts"]) !== null;
    const yaml = git(repoDir, ["show", "HEAD:loki.yaml"]) ?? "";
    out.push(`adopted: ${facts && /^knowledge:\s*(?:\{[^}]*\bcommit:\s*true\b|\n(?:[ \t]+.*\n)*?[ \t]+commit:\s*true\b)/m.test(yaml + "\n") ? "yes" : "no"} (at HEAD)`);
    let pending = 0; try { pending = readFileSync(join(dir, "pending.facts"), "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).length; } catch { /* none */ }
    out.push(`pending facts: ${pending}`);
    let kept: string[] = []; try { kept = readdirSync(join(dir, "worktrees")).filter((n) => { try { return lstatSync(join(dir, "worktrees", n)).isDirectory(); } catch { return false; } }).sort(); } catch { /* none */ }
    out.push(`kept worktrees: ${kept.length}`);
    for (const n of kept.slice(0, 20)) out.push(`  ${join(dir, "worktrees", n)} (${sizeOf(join(dir, "worktrees", n))})`);
    const legacySha = sha256(repoName(repoDir)), found: string[] = [];
    for (const p of [join(home, "repo-cards", legacySha), join(home, "improve", legacySha)]) if (existsSync(p)) found.push(p);
    if (!id.local) {
      const names = new Set([`${id.segments[0]}__${id.segments[id.segments.length - 1]}`]);
      if (rec && rec.display.includes("/")) { const d = rec.display.split("/"); names.add(`${d[0]}__${d[d.length - 1]}`); }
      for (const n of names) if (existsSync(join(home, "checkouts", n))) found.push(join(home, "checkouts", n));
    }
    out.push(`legacy stores: ${found.length ? found.join(", ") : "none"}`);
    return out;
  } catch { return []; }
}

/** Live runs of this repository in other folders on this machine: a start line whose folder differs from repoDir, held either by a live
 *  issue lease for that run or by the folder's run.lock naming that run with a live process (a stopped run that went on has an end line already). Read only; [] when there is no record. Never throws. */
export function otherLiveRuns(repoDir: string, now: Date = new Date()): { run_id: string; path: string; issue: number | null }[] {
  try {
    if (!inGitTree(repoDir)) return [];
    const id = repoId(repoDir), dir = recordDir(id);
    if (!readRecordJson(dir, id.key)) return [];
    const here = realOr(repoDir), host = rawHostId(), out: { run_id: string; path: string; issue: number | null }[] = [];
    for (const { start } of listRuns(dir)) {
      if (realOr(start.path) === here) continue;
      const lease = start.issue !== null ? readLease(dir, start.issue, now) : null;
      let live = lease !== null && lease.live && lease.lease.run_id === start.run_id;
      if (!live && start.host_id === host) {
        const lock = readJson(join(start.path, ".loki", "run.lock"));
        live = isObj(lock) && lock["run_id"] === start.run_id && typeof lock["pid"] === "number" && typeof lock["start"] === "string" && processStartTime(lock["pid"]) === lock["start"];
      }
      if (live) out.push({ run_id: start.run_id, path: start.path, issue: start.issue });
    }
    return out;
  } catch { return []; }
}
