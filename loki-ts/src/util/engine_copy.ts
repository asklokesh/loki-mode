/**
 * A run is one version from start to end. `npm i -g loki-mode@<newer>` while a run works leaves the run's processes their old code in memory,
 * but every later part (worker, session, verify, deep verify, resume) is started from a path: in the installed package that path holds the new
 * version, or nothing while npm swaps the folder. So a run keeps one private copy of the package per version and bundle content under
 * ~/.loki/engines and runs from it. A file of its own because paths.ts answers where the package is; this keeps and removes copies of it.
 *
 * A source checkout is never copied. A home folder that cannot hold the copy leaves the run on the installed files, with one line on run.started.
 */
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { homeLokiDir, KEPT_COPY_MARK, REPO_ROOT } from "./paths.ts";

/** Why this run is on the installed files; the supervisor records it on run.started. */
export const COPY_FAILED_ENV = "LOKI_ENGINE_COPY_FAILED";
const BUNDLE = join("loki-ts", "dist", "loki.js");
const USERS = ".users";

/** The commands that do a run. */
export async function startsRun(argv: readonly string[]): Promise<boolean> {
  const [cmd, ...rest] = argv;
  if (rest.includes("--help") || rest.includes("-h")) return false;
  if (cmd === "start" || cmd === "wide" || cmd === "workspace") return true;
  if (cmd === "issues") return rest[0] === "run";
  if (cmd !== "engine10") return false;
  const m = (await import("../engine10/cli.ts")).route(rest)?.module;
  return m === "supervisor.ts" || m === "../transform/cli.ts";
}

/** The programs that stay up between runs. The bundle loads its parts on demand, so without a copy an install over a worker takes away the part that
 *  reports a finished run. They read their own parts from the copy; each run they start comes from the install and makes its own choice. */
export function staysUp(argv: readonly string[]): boolean {
  const [cmd, verb] = argv;
  if (argv.includes("--help") || argv.includes("-h")) return false;
  if (cmd === "queue") return verb === "run" || verb === "work" || verb === "campaign";
  if (cmd === "runner") return verb === "start" || verb === "listen";
  if (cmd === "issues") return verb === "watch";
  return cmd === "slack" && verb === "serve";
}

const sha = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
/** The entry is the one asked for and every part it was built with is there: the entry carries one hash over them (scripts/build.ts). */
function wholeBundle(root: string, hash: string): boolean {
  const entry = join(root, BUNDLE), dist = dirname(entry);
  if (sha(entry) !== hash) return false;
  const want = /^\/\/ parts ([0-9a-f]{64})$/m.exec(readFileSync(entry, "utf8"))?.[1];
  if (!want) return true; // a bundle of one file
  const parts = createHash("sha256");
  for (const n of readdirSync(dist).filter((x) => x.endsWith(".js") && x !== basename(entry)).sort()) parts.update(n).update("\0").update(readFileSync(join(dist, n)));
  return parts.digest("hex") === want;
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const inUse = (copy: string): boolean => { try { return readdirSync(join(copy, USERS)).some((p) => alive(Number(p))); } catch { return false; } };
const use = (copy: string): void => { mkdirSync(join(copy, USERS), { recursive: true }); writeFileSync(join(copy, USERS, String(process.pid)), ""); };
const within = (p: string, dir: string): boolean => p.startsWith(dir + sep);

/** A clone where the file system has one, else a hard link (npm replaces files, it never rewrites them), else a plain copy. */
function keepFile(from: string, to: string): void {
  try { copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE); return; } catch { /* no clones here */ }
  try { linkSync(from, to); return; } catch { /* another file system */ }
  copyFileSync(from, to);
}
/** The whole package but what nothing reads at run time: installed dependencies (the bundle holds them) and the source map. */
function keepTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (["node_modules", ".git", "__pycache__", USERS].includes(e.name) || e.name.endsWith(".js.map")) continue;
    const a = join(from, e.name), b = join(to, e.name);
    if (e.isDirectory()) keepTree(a, b);
    else if (e.isSymbolicLink()) symlinkSync(readlinkSync(a), b);
    else if (e.isFile()) keepFile(a, b);
  }
}

/** Removes every other copy no live process runs from, and what an interrupted copy or removal left. */
function sweep(store: string, keep: string): void {
  for (const name of readdirSync(store)) {
    const dir = join(store, name), half = /\.(?:tmp|gone)-(\d+)$/.exec(name);
    try {
      if (half) { if (!alive(Number(half[1]))) rmSync(dir, { recursive: true, force: true }); continue; }
      if (name === keep || inUse(dir)) continue;
      const gone = `${dir}.gone-${process.pid}`;
      renameSync(dir, gone);
      if (inUse(gone)) renameSync(gone, dir); // a run took it between the two looks
      else rmSync(gone, { recursive: true, force: true });
    } catch { /* another start is at it */ }
  }
}

/** The kept copy of the package at `root`, made when there is none. Throws when the home folder cannot hold it. */
export function keptCopy(root: string, store: string, bun: string = process.execPath): { dir: string; bun: string } {
  const hash = sha(join(root, BUNDLE)), name = `${readFileSync(join(root, "VERSION"), "utf8").trim()}-${hash}`, dir = join(store, name);
  // The Bun an npm install brings lives inside that install, so it goes away with it: it is kept too.
  const real = realpathSync(bun), top = realpathSync(root), ownBun = within(real, top) || (basename(dirname(top)) === "node_modules" && within(real, dirname(top)));
  const keptBun = join(dir, ".bun", "bun");
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const whole = (): boolean => { try { return wholeBundle(dir, hash) && (!ownBun || existsSync(keptBun)); } catch { return false; } };
  if (!whole()) {
    const tmp = `${dir}.tmp-${process.pid}`;
    try {
      rmSync(tmp, { recursive: true, force: true });
      keepTree(root, tmp);
      if (ownBun) { mkdirSync(join(tmp, ".bun")); keepFile(real, join(tmp, ".bun", "bun")); }
      writeFileSync(join(tmp, KEPT_COPY_MARK), "");
      if (sha(join(root, BUNDLE)) !== hash || !wholeBundle(tmp, hash)) throw new Error("the installed package changed while it was copied");
      if (existsSync(dir) && !inUse(dir)) rmSync(dir, { recursive: true, force: true }); // a copy that is not whole
      try { renameSync(tmp, dir); } catch (e) { if (!whole()) throw e; } // another start made it first
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  use(dir);
  sweep(store, name);
  return { dir, bun: ownBun ? keptBun : bun };
}

/** Called by cli.ts before anything else. Returns the bundle to go on with when this command is to work from a kept copy, else null. In a
 *  process that already runs from a copy it only notes that the copy is in use. */
export async function handOverToKeptCopy(argv: readonly string[]): Promise<string | null> {
  if (existsSync(join(REPO_ROOT, KEPT_COPY_MARK))) { try { use(REPO_ROOT); } catch { /* a read-only home: the run goes on */ } return null; }
  const run = await startsRun(argv);
  if (!run && !staysUp(argv)) return null;
  try {
    // Only the installed bundle: a source checkout, a compiled binary and an entry someone named themselves work as they always have.
    const entry = realpathSync(process.argv[1] ?? "");
    if (existsSync(join(REPO_ROOT, "loki-ts", "src", "cli.ts")) || entry !== realpathSync(join(REPO_ROOT, BUNDLE))) return null;
  } catch { return null; }
  try {
    const kept = keptCopy(REPO_ROOT, join(homeLokiDir(), "engines")), bundle = join(kept.dir, BUNDLE);
    statSync(bundle);
    delete process.env[COPY_FAILED_ENV];
    process.env["LOKI_INSTALL_ROOT"] = REPO_ROOT;
    if (!run) return bundle;
    process.argv[1] = bundle; // every later part is started from these two
    process.execPath = kept.bun;
    process.argv[0] = kept.bun;
    return bundle;
  } catch (e) {
    process.env[COPY_FAILED_ENV] = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    return null;
  }
}
