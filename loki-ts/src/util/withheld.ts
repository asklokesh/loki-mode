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
/** True for a file directly in a run's folder of this store. A path that a run folder names can point anywhere, and a session can write there. */
export const inStore = (path: string): boolean => dirname(dirname(resolve(path))) === runsRoot();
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
/** A run's records for a person, in its own folder: the sealed receipt, the pull request's text and the proof pages. They say what an independent check ran and
 *  what it printed, because a person has to see that. Every other file of a run is in session words (sessionWords). */
export const PERSON_RECORDS = ["receipt.json", "receipt.md", "pr-body.md", "proof", "combined"] as const;
/** Where one checkout keeps copies of such records outside its runs: the last review, the records of a goal in parts and of its groups with their receipts, and
 *  the receipts `loki backlog` keeps beside the checkout. */
const personFolders = (checkout: string): string[] => [...["review", "milestones", "splits", "groups"].map((n) => join(checkout, ".loki", n)), join(`${checkout}-backlog`, "receipts")];
/** Closes every record that is written for a person to the sessions of this run: this run's own, the folders of this repository's other runs, the
 *  copies kept beside them (personFolders), the repository's kept records, and the same folders in its other checkouts on this machine: a run works in a worktree of its own by default, so the
 *  runs before it are in the person's checkout and in worktrees that were kept. record: the repository's folder under ~/.loki/repos, or null. */
export function closeRecords(repoDir: string, runId: string, record: string | null): () => void {
  const runs = join(repoDir, ".loki", "runs"), names = (d: string): string[] => { try { return readdirSync(d).filter((n) => /^[A-Za-z0-9]/.test(n)).sort(); } catch { return []; } };
  const newest = (d: string): string[] => names(d).filter((n) => n !== runId).slice(-30).map((n) => join(d, n));
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } }, here = real(repoDir), trees = record === null ? "" : real(join(record, "worktrees"));
  const registered = record === null ? [] : names(join(record, "checkouts")).flatMap((n) => { try { const p = (JSON.parse(readFileSync(join(record, "checkouts", n), "utf8")) as { path?: unknown }).path; return typeof p === "string" ? [p] : []; } catch { return []; } });
  const there = (ps: string[]): string[] => ps.filter((p) => real(p) !== here && existsSync(join(p, ".loki"))), persons = there(registered.filter((p) => dirname(p) !== trees)), kept = record === null ? [] : there(newest(trees));
  return closeToSessions([...(record === null ? [] : [join(record, "runs"), join(record, "work")]), ...newest(runs), ...[...persons, ...kept].map((p) => join(p, ".loki", "runs")), ...kept.map((p) => join(p, ".loki", "review")), ...[repoDir, ...persons].flatMap(personFolders), ...PERSON_RECORDS.map((n) => join(runs, runId, n))]);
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

/** The folders Claude Code keeps the transcripts of a checkout's sessions in: it names one after the folder a session works in, each other character a hyphen. A session that must not know the change opens none of them. */
export function transcriptFolders(checkout: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const root = join(env["CLAUDE_CONFIG_DIR"] || join(env["HOME"] || homedir(), ".claude"), "projects"), real = ((): string => { try { return realpathSync(checkout); } catch { return resolve(checkout); } })();
  const starts = [...new Set([resolve(checkout), real])].map((p) => p.replace(/[^A-Za-z0-9]/g, "-").slice(0, 200)); // a longer name is cut there
  try { return readdirSync(root).filter((n) => starts.some((s) => n.startsWith(s))).map((n) => join(root, n)); } catch { return []; }
}

/** How an independent check ended, in Loki's own words (stages/prove.ts headVerdict): what stands before the check's own output in a reason. */
const ENDED = "exit \\d+|stopped after [^:]*|timed out after [^:]*|environment could not be built: setup failed \\([^)]*\\)|not run here";
/** What the receipt says of a call the readers of the value ask do not agree on (engine10/stages/implement.ts thinProof). */
export const READERS_LEAD = "the readers do not agree on a call of the program: ";
const PROOF_SAID: readonly [RegExp, string][] = [
  [new RegExp(`(not proved: .*?: (?:${ENDED})): .*?(; not found on this machine \\(environment card\\): .*)?$`, "s"), "$1 (what it printed is withheld)$2"],
  [/(not proved: .*?): [^:]*: (port was not ours) \(.*$/s, "$1: $2 (what the check started is withheld)"],
  [/a check failed in Loki's own run: .*$/s, "a check failed in Loki's own run (what it runs is withheld)"],
  [/(Loki's own run: \d+ passing checks?); first: .*$/s, "$1"],
  [/(read nothing of the product or the tree when (?:it|they) ran) \(for example: .*$/s, "$1"],
  [/(Loki did not run the proof script): .*$/s, "$1"],
  [/(check not counted: it read nothing of the product or the tree when it ran): .*?( \(disclosed, [^)]*\))?$/s, "$1$2"],
  [/^(the readers do not agree on a call of the program|value ask): .*$/s, "$1 (what it is and what it must give is withheld)"],
  [/(Wall assertion arbitrated \([^)]*\): \S+) test .*$/s, "$1"],
];
/** A sentence about the independent proof or an independent test as a build session may read it: what came out, never what ran or what it printed. */
export const proofWords = (text: string): string => PROOF_SAID.reduce((t, [re, to]) => t.replace(re, to), text);
/** The reason of one ask of the independent check, in the same words. */
export const askWords = (result: unknown, reason: unknown): string => (result === "not run here" ? "" : String(reason ?? "").replace(new RegExp(`^(${ENDED}): .*$`, "s"), "$1").replace(/^.*: (port was not ours) \(.*$/s, "$1"));
/** THE RULE for everything a run writes where a build session can read it: every text in it says what came out of an independent check and never what the check
 *  ran, expected or printed. The event log's writer applies it (engine10/fix_in_run.ts eventForLog), and the result of a run (engine10/hold_labels.ts), so what
 *  is made from the two, the handoff, the lessons and the work record, holds no more. What a person reads is in the records named above and in the store. */
export function sessionWords<T>(v: T): T {
  if (typeof v === "string") return proofWords(v) as T;
  if (Array.isArray(v)) return v.map(sessionWords) as T;
  return v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sessionWords(x)])) as T) : v;
}
/** One thing an independent check found, whole, for a person: what it is about, what ran, what it printed (its end) and the file that holds all of it. */
export interface CheckSaid { about: string; ran: string; printed: string; file: string | null }
/** What the independent checks of a run ran and printed where they did not pass, from the run's receipt and its store. For a person only: the review a person
 *  reads (util/run_summary.ts writeHandoff) and the Hub's page of the run show it, and no session is given it. Empty when no check withheld anything. */
export function checksSaid(runDir: string, lines = 40): CheckSaid[] {
  type Row = Record<string, unknown>;
  const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === "object") : []), text = (v: unknown): string => (typeof v === "string" ? v : "");
  let rec: Row;
  try { rec = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as Row; } catch { return []; }
  const said: CheckSaid[] = [], prove = withheldFile(runDir, "prove");
  let passes: string[] = [];
  try { passes = readdirSync(prove).filter((n) => /^run-\d+$/.test(n)).sort((a, b) => Number(b.slice(4)) - Number(a.slice(4))); } catch { /* no scripts were run, or they were cleared */ }
  for (const a of rows((rec["prove"] as Row | undefined)?.["asks"])) {
    if (a["result"] === "proved") continue;
    const id = text(a["id"]), file = /^[A-Za-z0-9_-]+$/.test(id) ? passes.map((p) => join(prove, p, `ask-${id}.log`)).find((p) => existsSync(p)) : undefined;
    let printed = "";
    try { if (file) printed = readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n"); } catch { /* the receipt keeps the reason */ }
    said.push({ about: text(a["text"]), ran: text(a["cmd_line"]), printed: printed || text(a["reason"]), file: file ?? null });
  }
  const about = new Set<string>(), one = (what: string, whole: string): void => { if (proofWords(whole) !== whole && !about.has(whole)) { about.add(whole); said.push({ about: what, ran: "", printed: whole, file: null }); } };
  for (const l of rows(rec["issue_acceptance"])) one(text(l["line"]), text(l["reason"]));
  for (const n of Array.isArray(rec["not_proven"]) ? rec["not_proven"].map(text) : []) if (!n.startsWith("not proved: ") && ![...about].some((x) => n.includes(x))) one("", n);
  return said;
}
/** The text of an earlier pull request as a build session may read it: without the commands that proved a line. */
export const proofFreeBody = (body: string): string => body.split("\n").map((l) => proofWords(/^\|.*\|\s*$/.test(l) ? l.replace(/`[^`]*`/g, "(withheld)") : l)).join("\n");
