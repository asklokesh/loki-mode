// What a build session may not open: the tests an independent session wrote, what they printed, and the script that proves the change by running it. They are
// kept out of the run's folder, in ~/.loki/blind (each folder 0700, each file 0600), which every session on this machine is denied (util/credential_env.ts
// credentialStorePaths) and no container is given. New file: check_result.ts, holdout.ts, proof_rerun.ts and the event log all need the one place, and
// repo_record.ts, which names ~/.loki/blind for label version 2, loads too much to be loaded by them.
//   ~/.loki/blind/runs/<run id>.<8 hex>/   one run's: wall/, held/, prove/, loki-proof.sh and what it printed
//   ~/.loki/blind/authors/<name>/          where a session that writes blind tests works; open to that one session only (OWN_FOLDER_ENV)
//   <run folder>/withheld.json             names the first, so a copied, moved or handed over run folder still finds it
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const WITHHELD_POINTER = "withheld.json";
/** Set only for a session that writes blind tests: its own folder under authors/, the one part of ~/.loki/blind it is not denied. */
export const OWN_FOLDER_ENV = "LOKI_E10_BLIND_FOLDER";
export const blindRoot = (env: NodeJS.ProcessEnv = process.env): string => resolve(env["HOME"] || homedir(), ".loki", "blind");
const runsRoot = (env: NodeJS.ProcessEnv = process.env): string => join(blindRoot(env), "runs");
const authorsRoot = (env: NodeJS.ProcessEnv = process.env): string => join(blindRoot(env), "authors");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const nameOf = (s: string): string => `${s.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+/, "").slice(0, 120) || "run"}.${randomBytes(4).toString("hex")}`;
function ownFolder(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}
const known = new Map<string, string>(); // this process's runs, so a pointer that a session removed changes nothing while the run works

/** The folder of a run's withheld files, or null when it has none here. */
export function withheldAt(runDir: string): string | null {
  const key = resolve(runDir), had = known.get(key);
  if (had !== undefined && existsSync(had)) return had;
  try {
    const name = (JSON.parse(readFileSync(join(runDir, WITHHELD_POINTER), "utf8")) as { folder?: unknown }).folder;
    if (typeof name !== "string" || !NAME.test(name)) return null;
    const dir = join(runsRoot(), name);
    if (!lstatSync(dir).isDirectory()) return null;
    known.set(key, dir);
    return dir;
  } catch {
    return null;
  }
}
/** The same, made when the run has none yet. */
export function withheldDir(runDir: string): string {
  const at = withheldAt(runDir);
  if (at !== null) return at;
  if (runDir === "") throw new Error("no run folder to keep a withheld file for");
  const name = nameOf(basename(resolve(runDir)));
  for (const d of [blindRoot(), runsRoot()]) ownFolder(d);
  const dir = ownFolder(join(runsRoot(), name));
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, WITHHELD_POINTER), `${JSON.stringify({ folder: name })}\n`);
  known.set(resolve(runDir), dir);
  return dir;
}
/** Where a withheld file or folder of a run is written. */
export const withheldPath = (runDir: string, name: string): string => join(withheldDir(runDir), name);
/** Where one is read: the store, else the run's own folder, where a run of an older Loki left it. */
export function withheldFile(runDir: string, name: string): string {
  const at = withheldAt(runDir), here = join(runDir, name);
  if (at === null) return here;
  return existsSync(join(at, name)) || !existsSync(here) ? join(at, name) : here;
}
/** A withheld file as a person is told of it: below the home folder. */
export const withheldName = (runDir: string, name: string): string => withheldFile(runDir, name).replace(`${resolve(process.env["HOME"] || homedir())}/`, "~/");
/** Removes one from both places. */
export function dropWithheld(runDir: string, name: string): void {
  const at = withheldAt(runDir);
  for (const d of [runDir, ...(at === null ? [] : [at])]) rmSync(join(d, name), { recursive: true, force: true });
}
// A run that goes to another machine takes its withheld files along as one encrypted file: its folder travels through the repository's origin, and git keeps what
// passes through it where any session can read it. The key is made from the Hub's token, which both machines hold and no session is given.
export const WITHHELD_SEALED = "withheld.enc";
const TRAVELS_MAX = 64 << 20;
export const withheldKey = (hubToken: string | undefined, runId: string): Buffer | null => (hubToken ? Buffer.from(hkdfSync("sha256", hubToken, runId, "loki withheld files", 32)) : null);
/** Writes the encrypted file into the run's folder; returns what removes it again. Nothing is written without a key or without withheld files. */
export function sealWithheld(runDir: string, key: Buffer | null): () => void {
  const at = withheldAt(runDir), to = join(runDir, WITHHELD_SEALED);
  if (at === null || key === null) return () => {};
  const files: { path: string; mode: number; data: string }[] = [];
  let size = 0;
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (p === "sessions") continue; // what the sessions said is not needed to go on
      if (e.isDirectory()) walk(join(dir, e.name), p);
      if (!e.isFile()) continue;
      const st = lstatSync(join(dir, e.name));
      size += st.size;
      if (size > TRAVELS_MAX) throw new Error("the run's withheld files are too large to hand over");
      files.push({ path: p, mode: st.mode & 0o700, data: readFileSync(join(dir, e.name)).toString("base64") });
    }
  };
  walk(at, "");
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv), body = Buffer.concat([c.update(gzipSync(JSON.stringify(files))), c.final()]);
  writeFileSync(to, Buffer.concat([iv, c.getAuthTag(), body]), { mode: 0o600 });
  return () => rmSync(to, { force: true });
}
/** Opens the encrypted file of a run folder that came from another machine into this machine's own store. False when there is none or the key is not its key. */
export function openWithheld(runDir: string, key: Buffer | null): boolean {
  const from = join(runDir, WITHHELD_SEALED);
  known.delete(resolve(runDir));
  rmSync(join(runDir, WITHHELD_POINTER), { force: true }); // it names a folder of the other machine
  if (!existsSync(from)) return false;
  const all = readFileSync(from);
  rmSync(from, { force: true });
  if (key === null) return false;
  let files: { path: string; mode: number; data: string }[];
  try {
    const d = createDecipheriv("aes-256-gcm", key, all.subarray(0, 12));
    d.setAuthTag(all.subarray(12, 28));
    files = JSON.parse(gunzipSync(Buffer.concat([d.update(all.subarray(28)), d.final()])).toString("utf8")) as typeof files;
  } catch {
    return false;
  }
  const at = withheldDir(runDir);
  for (const f of files) {
    if (typeof f.path !== "string" || f.path.split("/").some((s) => s === "" || s === "." || s === "..")) continue;
    mkdirSync(dirname(join(at, f.path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(at, f.path), Buffer.from(f.data, "base64"), { mode: f.mode & 0o700 });
  }
  return true;
}

/** Moves files out of a session's reach and returns what puts them back. A move across file systems copies, then removes. */
export function setAside(paths: readonly string[], into: string): () => void {
  const moved: { from: string; to: string }[] = [];
  const move = (from: string, to: string): void => {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    rmSync(to, { recursive: true, force: true });
    try {
      renameSync(from, to);
    } catch {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      rmSync(from, { recursive: true, force: true });
    }
  };
  for (const [i, from] of paths.entries()) {
    if (!existsSync(from)) continue;
    const to = join(into, String(i), basename(from));
    try {
      move(from, to);
      moved.push({ from, to });
    } catch {
      rmSync(from, { recursive: true, force: true }); // it cannot be kept, and it may not stay
    }
  }
  return () => {
    for (const m of moved.splice(0)) {
      if (!existsSync(m.to)) continue;
      try { move(m.to, m.from); } catch { /* what needs it writes it again */ }
    }
  };
}

/** A folder for one session that writes blind tests, and the variable that opens it to that session alone. The caller removes it. */
export function authorFolder(label: string): { dir: string; env: Record<string, string> } {
  for (const d of [blindRoot(), authorsRoot()]) ownFolder(d);
  const dir = realpathSync(ownFolder(join(authorsRoot(), nameOf(label))));
  return { dir, env: { [OWN_FOLDER_ENV]: dir } };
}
/** Set for a session: more paths it may not read, as JSON. They are withheld files that have to lie elsewhere for a while. */
export const CLOSED_PATHS_ENV = "LOKI_E10_CLOSED_PATHS";
const closed = new Map<string, number>();
/** The paths every session this process starts from now on may not read. */
export const closedToSessions = (): string[] => [...closed.keys()].sort();
/** Closes paths to the sessions that start from now on; returns what opens them again. */
export function closeToSessions(paths: readonly string[]): () => void {
  for (const p of paths) closed.set(p, (closed.get(p) ?? 0) + 1);
  let open = false;
  return () => {
    if (open) return;
    open = true;
    for (const p of paths) {
      const n = (closed.get(p) ?? 1) - 1;
      if (n > 0) closed.set(p, n);
      else closed.delete(p);
    }
  };
}
/** Closes the folders of this repository's other runs to the sessions of this one: their receipts, pull request texts and logs say what an independent proof ran.
 *  record: the repository's folder under ~/.loki/repos, or null. */
export function closeOtherRuns(repoDir: string, runId: string, record: string | null): () => void {
  const runs = join(repoDir, ".loki", "runs");
  let others: string[] = [];
  try { others = readdirSync(runs).filter((n) => n !== runId && /^[A-Za-z0-9]/.test(n)).sort().slice(-30).map((n) => join(runs, n)); } catch { /* the first run here */ }
  return closeToSessions([...(record === null ? [] : [join(record, "runs")]), ...others]);
}
export function closedBy(env: NodeJS.ProcessEnv): string[] {
  try {
    const xs = JSON.parse(env[CLOSED_PATHS_ENV] ?? "[]") as unknown;
    return Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
/** What a session on this machine may not read of the store: all of it, or, for a session that writes blind tests, all but its own folder. */
export function blindPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = blindRoot(env), own = env[OWN_FOLDER_ENV];
  if (!own) return [root, ...closedBy(env)];
  const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
  const list = (d: string): string[] => { try { return readdirSync(d).map((n) => join(d, n)); } catch { return []; } };
  const authors = authorsRoot(env);
  if (dirname(real(own)) !== real(authors)) return [root];
  return [runsRoot(env), ...list(root).filter((p) => p !== authors), ...list(authors).filter((p) => real(p) !== real(own))].filter((p, i, all) => all.indexOf(p) === i);
}

/** The Claude Code transcripts of a session, by its own id: they hold every file it wrote. */
export function transcriptsOf(sessionId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!sessionId || !/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return [];
  const root = join(env["CLAUDE_CONFIG_DIR"] || join(env["HOME"] || homedir(), ".claude"), "projects");
  let dirs: string[] = [];
  try { dirs = readdirSync(root); } catch { return []; }
  return dirs.flatMap((d) => [join(root, d, `${sessionId}.jsonl`), join(root, d, sessionId)]).filter((p) => existsSync(p));
}

const PROOF_SAID: readonly [RegExp, string][] = [
  [/a check failed in Loki's own run: .*$/s, "a check failed in Loki's own run (what it runs is withheld)"],
  [/(Loki's own run: \d+ passing checks?); first: .*$/s, "$1"],
  [/(read nothing of the product or the tree when (?:it|they) ran) \(for example: .*$/s, "$1"],
  [/(Loki did not run the proof script): .*$/s, "$1"],
  [/(check not counted: it read nothing of the product or the tree when it ran): .*?( \(disclosed, [^)]*\))?$/s, "$1$2"],
  [/(Wall assertion arbitrated \([^)]*\): \S+) test .*$/s, "$1"],
];
/** A sentence about the independent proof or an independent test as a build session may read it: what came out, never what ran or what it printed. */
export const proofWords = (text: string): string => PROOF_SAID.reduce((t, [re, to]) => t.replace(re, to), text);
/** The text of an earlier pull request as a build session may read it: without the commands that proved a line. */
export const proofFreeBody = (body: string): string => body.split("\n").map((l) => proofWords(/^\|.*\|\s*$/.test(l) ? l.replace(/`[^`]*`/g, "(withheld)") : l)).join("\n");
