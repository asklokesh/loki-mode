// New: a checkpoint is a git bundle of the work folder (runner/checkpoint.ts is the older state snapshot and cannot leave the machine).
// Git runs through util/safe_git.ts: hooks off, no pager, no prompts, no repository-defined filter or textconv driver, no token. The bytes of a bundle are hostile input.
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { safeGit, safeGitEnv, safeGitSpawn } from "../../util/safe_git.ts";

const IDENTITY = { GIT_AUTHOR_NAME: "loki checkpoint", GIT_AUTHOR_EMAIL: "checkpoint@loki.invalid", GIT_COMMITTER_NAME: "loki checkpoint", GIT_COMMITTER_EMAIL: "checkpoint@loki.invalid", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" };
const DEFAULT_MAX = 2 * 1024 * 1024 * 1024;
const g = (dir: string, args: string[], env: NodeJS.ProcessEnv = {}): string => safeGit(dir, ["--no-pager", ...args], { env: { ...process.env, ...IDENTITY, ...env }, timeout: 300_000 });
const gs = (dir: string, args: string[], env: NodeJS.ProcessEnv = {}) => safeGitSpawn(dir, ["--no-pager", ...args], { env: { ...process.env, ...IDENTITY, ...env }, timeout: 300_000 });

const holds = (dir: string, p: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
/** A commit whose tree is the folder's tracked and new (not ignored) files, parent HEAD, made with a temp index. HEAD, the branch and the real index do not move.
 *  hide: absolute paths of files and folders the snapshot must not hold. */
export function snapshotCommit(workDir: string, label: string, hide: readonly string[] = []): string {
  const tmp = mkdtempSync(join(tmpdir(), "loki-snap-"));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    let head = "";
    try { head = g(workDir, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).trim(); } catch { head = ""; }
    if (head) g(workDir, ["read-tree", head], env);
    const ignored = gs(workDir, ["check-ignore", "-q", ".loki"]).status === 0; // git add refuses a pathspec that names an ignored folder, also to leave it out
    g(workDir, ["add", "-A", "--", ".", ...(ignored ? [] : [":(exclude).loki"])], env);
    if (ignored) g(workDir, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ".loki"], env);
    const root = resolve(workDir), out = hide.map((p) => resolve(p)).filter((p) => p !== root && holds(root, p)).map((p) => `:(literal)${p.slice(root.length + 1)}`);
    for (let i = 0; i < out.length; i += 200) g(workDir, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...out.slice(i, i + 200)], env);
    const tree = g(workDir, ["write-tree"], env).trim();
    return g(workDir, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", label.slice(0, 200) || "checkpoint"], env).trim();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** The commit and what it needs, as a bundle. base given: `commit ^base`. */
export function makeBundle(workDir: string, commit: string, base: string | null): Uint8Array {
  const ref = `refs/loki/ckpt-${process.pid}-${Date.now()}`;
  g(workDir, ["update-ref", ref, commit]);
  try {
    const r = gs(workDir, ["bundle", "create", "-", ref, ...(base ? [`^${base}`] : [])]);
    if (r.status !== 0) throw new Error(`the bundle could not be made: ${String(r.stderr).split("\n")[0]}`);
    return new Uint8Array(r.stdout);
  } finally { try { g(workDir, ["update-ref", "-d", ref]); } catch { /* the ref is gone or never was */ } }
}

/** p is an objects folder already, or a checkout: git names its objects folder, since a linked worktree's .git is a file. */
const objectsDirOf = (p: string): string => {
  if (existsSync(join(p, "pack")) && existsSync(join(p, "info"))) return p;
  const r = gs(p, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  return r.status === 0 && String(r.stdout).trim() ? String(r.stdout).trim() : p;
};
function addAlternate(bareDir: string, alt: string): void {
  const f = join(bareDir, "objects", "info", "alternates"), line = objectsDirOf(alt);
  mkdirSync(dirname(f), { recursive: true });
  const have = existsSync(f) ? readFileSync(f, "utf8").split("\n") : [];
  if (!have.includes(line)) appendFileSync(f, `${line}\n`);
}
function initBare(bareDir: string): string | null {
  if (existsSync(join(bareDir, "HEAD"))) return null;
  mkdirSync(bareDir, { recursive: true });
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "init.templateDir=", "init", "--bare", "-q", bareDir], { env: { ...safeGitEnv(process.env), ...IDENTITY }, encoding: "utf8" });
  return r.status === 0 ? null : "the folder for the incoming checkpoint could not be made";
}

/** Hostile input: a bare repository, object checks on, hooks off, a size limit (default 2 GiB), exactly one ref. A bundle that starts from history this machine lacks is refused with one line. */
export function importBundle(bytes: Uint8Array, o: { bareDir: string; alternates?: string; maxBytes?: number }): { ok: true; commit: string } | { ok: false; why: string } {
  const max = o.maxBytes ?? DEFAULT_MAX;
  if (!bytes.length) return { ok: false, why: "the bundle is empty" };
  if (bytes.length > max) return { ok: false, why: `the bundle is ${bytes.length} bytes, over the limit of ${max}` };
  const bad = initBare(o.bareDir);
  if (bad) return { ok: false, why: bad };
  const file = join(o.bareDir, "incoming.bundle");
  try {
    if (o.alternates) addAlternate(o.bareDir, o.alternates);
    writeFileSync(file, bytes, { mode: 0o600 });
    chmodSync(file, 0o600);
    const heads = gs(o.bareDir, ["bundle", "list-heads", file]);
    if (heads.status !== 0) return { ok: false, why: "the bundle is damaged or is not a bundle" };
    const refs = String(heads.stdout).split("\n").filter(Boolean).map((l) => l.split(" ")[1] ?? "");
    if (refs.length !== 1) return { ok: false, why: `the bundle holds ${refs.length} refs; one is expected` };
    const ref = refs[0]!;
    if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..")) return { ok: false, why: "the bundle names a ref that is not allowed" };
    const ver = gs(o.bareDir, ["bundle", "verify", file]);
    if (ver.status !== 0) return { ok: false, why: /prerequisite|does not have|missing/i.test(String(ver.stderr)) ? "the bundle starts from a commit this machine does not have" : "the bundle failed its check" };
    const fe = gs(o.bareDir, ["-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true", "-c", "receive.fsckObjects=true", "fetch", "--no-tags", "--no-write-fetch-head", "--quiet", file, `+${ref}:refs/loki/imported`]);
    if (fe.status !== 0) return { ok: false, why: "the bundle could not be read (cut short or damaged)" };
    const c = g(o.bareDir, ["rev-parse", "-q", "--verify", "refs/loki/imported^{commit}"]).trim();
    return /^[0-9a-f]{40,64}$/.test(c) ? { ok: true, commit: c } : { ok: false, why: "the bundle holds no commit" };
  } catch (e) { return { ok: false, why: `the bundle could not be imported: ${String((e as Error).message).split("\n")[0]}` }; }
  finally { rmSync(file, { force: true }); }
}

/** Removes the folders a deletion emptied: never the root, never through a link; rmdir refuses one that still holds anything. */
function pruneEmptied(root: string, gone: string): void {
  for (let dir = dirname(gone); dir !== root && holds(root, dir); dir = dirname(dir)) {
    try { if (realpathSync(dir) !== join(realpathSync(root), relative(root, dir))) return; rmdirSync(dir); } catch { return; }
  }
}
const badSegment = (s: string): boolean => s === "" || s === "." || s === ".." || s.toLowerCase().replace(/[ .]+$/, "") === ".git" || /^git~\d+$/i.test(s);
/** The folder's files become the commit's tree. With from (the snapshot the work started at) only what changed between the two is written, so work done here in
 *  the meantime stays. keep: absolute paths that are never written or removed. HEAD, the branch and the index do not move. A .git path, a path that leaves the folder or a changed submodule pointer refuses the whole commit before anything is written. */
export function applyCommit(workDir: string, bareDir: string, commit: string, o: { from?: string; keep?: readonly string[] } = {}): { ok: true } | { ok: false; why: string; partial?: true } {
  let started = false;
  try {
    addAlternate(bareDir, workDir);
    const now = g(workDir, ["rev-parse", `${o.from ?? snapshotCommit(workDir, "before restore")}^{tree}`]).trim(), want = g(bareDir, ["rev-parse", `${commit}^{tree}`]).trim();
    const raw = g(bareDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", now, want]).split("\0");
    const ch: { st: string; mode: string; blob: string; path: string }[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [om, nm, , ns, st] = raw[i]!.slice(1).split(" "), path = raw[i + 1]!;
      if (om === "160000" || nm === "160000") return { ok: false, why: `the checkpoint changes a submodule pointer (${path}); it was not applied` };
      if (path.startsWith("/") || path.split("/").some(badSegment)) return { ok: false, why: `the checkpoint holds a path that is not allowed (${path.slice(0, 80)}); it was not applied` };
      ch.push({ st: st!, mode: nm!, blob: ns!, path });
    }
    const root = resolve(workDir), inside = (p: string): boolean => { const r = resolve(root, p); return r === root || r.startsWith(root + sep); };
    const removals: (() => void)[] = [], plan: (() => void)[] = [], kept = (o.keep ?? []).map((p) => resolve(p));
    for (const c of ch) {
      const to = resolve(root, c.path);
      if (kept.some((k) => holds(k, to))) continue;
      if (!inside(c.path) || normalize(c.path).startsWith("..")) return { ok: false, why: `the checkpoint holds a path that leaves the folder (${c.path.slice(0, 80)}); it was not applied` };
      if (c.st === "D") { removals.push(() => { try { if (lstatSync(to).isDirectory()) return; unlinkSync(to); } catch { return; /* already gone */ } pruneEmptied(root, to); }); continue; }
      if (!["100644", "100755", "120000"].includes(c.mode)) return { ok: false, why: `the checkpoint holds a file kind that is not allowed (${c.path.slice(0, 80)}); it was not applied` };
      const r = gs(bareDir, ["cat-file", "blob", c.blob]);
      if (r.status !== 0) return { ok: false, why: `a file of the checkpoint could not be read (${c.path.slice(0, 80)})` };
      const data = r.stdout as Buffer;
      if (c.mode === "120000") {
        const target = data.toString("utf8");
        if (isAbsolute(target) || !inside(join(dirname(c.path), target))) return { ok: false, why: `the checkpoint holds a link that leaves the folder (${c.path.slice(0, 80)}); it was not applied` };
      }
      plan.push(() => {
        let cur = root;
        for (const seg of dirname(c.path) === "." ? [] : dirname(c.path).split("/")) {
          cur = join(cur, seg);
          let st; try { st = lstatSync(cur); } catch { mkdirSync(cur); continue; }
          if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${c.path} runs through a link or a file`);
        }
        try { const st = lstatSync(to); if (st.isDirectory()) throw new Error(`${c.path} is a folder here`); unlinkSync(to); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (c.mode === "120000") symlinkSync(data.toString("utf8"), to);
        else writeFileSync(to, data, { mode: c.mode === "100755" ? 0o755 : 0o644 });
      });
    }
    started = true; // from here a failure leaves some of the changes in the folder
    for (const p of [...removals, ...plan]) p(); // removals first: a folder may turn into a file of the same name
    return { ok: true };
  } catch (e) { return { ok: false, ...(started ? { partial: true } : {}), why: `the checkpoint could not be applied: ${String((e as Error).message).split("\n")[0]}` }; }
}

/** The file name of a hit that means the scan itself did not finish. */
export const UNREAD = "(whole checkpoint)";
/** The scanner stages/pr.ts scanBeforePush already uses; no second rule set. A hit names the file and never the secret. A scan that could not finish is never clean.
 *  Async, unlike the contract's text: scanBeforePush is async and cannot be made synchronous. */
export async function scanCommit(bareDir: string, commit: string, base: string | null): Promise<{ clean: true } | { clean: false; hits: { file: string; rule: string }[] }> {
  let b = base;
  if (!b) { try { b = g(bareDir, ["rev-parse", "-q", "--verify", `${commit}^`]).trim(); } catch { b = null; } }
  try {
    const { scanBeforePush } = await import("../../engine10/stages/pr.ts");
    const r = await scanBeforePush({ repoDir: bareDir, base: b, ref: commit, branch: "checkpoint" });
    const res = r.check.result;
    if (res === "pass") return { clean: true };
    const ms = Array.isArray(r.check["secret_matches"]) ? (r.check["secret_matches"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (res === "fail") return { clean: false, hits: (ms.length ? ms : ["(where it matched was not recorded)"]).map((m) => ({ file: m.replace(/:\d+$/, "").replace(/:.*$/, "") || "(unknown)", rule: "secret scan" })) };
    return { clean: false, hits: [{ file: UNREAD, rule: "the secret scan could not finish" }] };
  } catch { return { clean: false, hits: [{ file: UNREAD, rule: "the secret scan could not run" }] }; }
}
