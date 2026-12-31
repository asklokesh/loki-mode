// Altered copies of a change, for verify-pr: from the tree before it and the tree with it, one copy without its non-test changes and one per
// hunk of a non-test file with only that hunk left out. New file: verify_pr.ts is over 3,000 lines and nothing else builds planted copies.
// The copy, the hunk parser, the test-file rules, git and the temp folder are the existing ones.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { ownedTempDir } from "../util/credential_env.ts";
import { revertHunks } from "../util/mutation_proof.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { isTestFile, isTestSidePath } from "../util/test_file_text.ts";
import { blockedParent, treeSymlinks, treeWith } from "./verify_pr.ts";

export type PlantKind = "without_change" | "without_hunk";
/** What one copy leaves out of one file. `start` (1-based), `count`: the lines of the second tree that are not in the copy; with `count` 0 the
 *  lines came out after line `start`. `restored`: lines of the first tree put back. No numbers: the whole path is as in the first tree. */
export interface LeftOut { path: string; start?: number; count?: number; restored?: number }
export interface PlantCopy { id: string; kind: PlantKind; dir: string; leftOut: LeftOut[]; keptTests: string[]; removedTests: string[] }
export interface PlantResult {
  copies: PlantCopy[];
  /** Distinct copies not made because of `max`. */
  notMade: number;
  /** Paths left as they are, or restored only whole (no copy per hunk), with the reason. */
  notHandled: { path: string; why: string }[];
  /** Symlinks that lead outside the tree: taken out of every copy that would have held them. */
  linksRemoved: string[];
}
export interface PlantInput {
  before: string;
  after: string;
  /** Repo-relative paths that differ. A rename is both names, as `git diff --name-only --no-renames` lists it. */
  changed: readonly string[];
  max: number;
  /** Which of `tests` (changed test files) pass on the copy at `dir`. The others are taken out of that copy. */
  passing: (dir: string, tests: readonly string[]) => readonly string[] | Promise<readonly string[]>;
  env?: NodeJS.ProcessEnv;
}

const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const insideTree = (p: string): boolean => p !== "" && p !== "." && !isAbsolute(p) && posix.normalize(p) === p && !p.endsWith("/") && !p.split("/").some((s) => s === ".." || s.toLowerCase() === ".git");
const statAt = (root: string, f: string): ReturnType<typeof lstatSync> | null => {
  if (blockedParent(root, f) !== null) return null;
  try { return lstatSync(join(root, f)); } catch { return null; }
};

/** True when following the link at `rel` leaves `root`. Walked part by part as the system does it, so `a -> s/..` with `s -> .` is caught. */
function escapes(root: string, rel: string): boolean {
  const at: string[] = [], rest = rel.split("/");
  for (let hops = 0; rest.length > 0;) {
    const part = rest.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") { if (at.pop() === undefined) return true; continue; }
    let target: string | null = null;
    try { target = readlinkSync(join(root, ...at, part)); } catch { /* not a link */ }
    if (target === null) { at.push(part); continue; }
    if (isAbsolute(target) || ++hops > 40) return true; // 40: where the system itself gives up on a loop
    rest.unshift(...target.split("/"));
  }
  return false;
}
/** Removes every symlink of the copy at `root` that leads outside it, until none does (a removal can change where another leads). */
function dropEscaping(root: string): string[] {
  const out: string[] = [];
  for (;;) {
    const bad = treeSymlinks(root).map((l) => l.path).filter((p) => escapes(root, p));
    if (bad.length === 0) return out;
    for (const p of bad) rmSync(join(root, p), { force: true });
    out.push(...bad);
  }
}
/** What stands at `f`: the text two trees are compared by. */
function stateOf(root: string, f: string): string {
  const st = statAt(root, f);
  if (!st) return "absent";
  if (st.isSymbolicLink()) return escapes(root, f) ? "absent" : `link:${readlinkSync(join(root, f))}`;
  if (st.isFile()) return `file:${Number(st.mode) & 0o111 ? "x" : "-"}:${sha(readFileSync(join(root, f)))}`;
  return "dir";
}
/** Lines with their ends, one byte per character, so a copy differs from the second tree only where a hunk was taken back. */
const linesOf = (file: string): string[] => readFileSync(file, "latin1").split(/(?<=\n)/).filter((l) => l !== "");

interface Candidate {
  kind: PlantKind;
  leftOut: LeftOut[];
  /** Paths where the copy differs from the second tree, with what stands there instead. */
  differs: [string, string][];
  /** Paths taken from the first tree as they are. */
  restore: string[];
  write?: { path: string; bytes: Buffer };
}

/** The hunks of one text file, each with the whole file without it. `cwd` is a folder for git to start in. */
function hunksOf(before: string, after: string, path: string, cwd: string, env: NodeJS.ProcessEnv): { leftOut: LeftOut; bytes: Buffer }[] {
  const was = linesOf(join(before, path)), now = linesOf(join(after, path));
  const r = safeGitSpawn(cwd, ["-c", "core.autocrlf=false", "diff", "--no-index", "-U0", "--no-color", "--text", "--diff-algorithm=myers", "--no-indent-heuristic", "--inter-hunk-context=0", "--", join(before, path), join(after, path)], { env, encoding: "utf8" });
  if (r.status !== 0 && r.status !== 1) throw new Error(`plant: git could not compare ${path}: ${r.error?.message ?? r.stderr}`);
  // revertHunks is given line numbers for the first file's lines, so each line comes back with its own end
  return revertHunks(r.stdout, was.map((_, i) => i).join("\n")).map((h) => {
    const back = h.was.map((i) => was[Number(i)]!), out = [...now];
    out.splice(h.at, h.count, ...back);
    return { leftOut: { path, start: h.count === 0 ? h.at : h.at + 1, count: h.count, restored: back.length }, bytes: Buffer.from(out.join(""), "latin1") };
  });
}

/** Makes the copies in a folder of its own, hands them to `use`, and removes the folder when `use` returns or anything throws. Writes nowhere
 *  else and reads the two trees only. Copies hold no `.git`. Same input, same ids in the same order. */
export async function withPlantCopies<T>(input: PlantInput, use: (plants: PlantResult) => T | Promise<T>): Promise<T> {
  const env = input.env ?? process.env, tmp = ownedTempDir("loki-plant-", env);
  if (tmp === null) throw new Error("plant: no temp folder could be made");
  try { return await use(await makeCopies(input, realpathSync(tmp), env)); } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function makeCopies(input: PlantInput, tmp: string, env: NodeJS.ProcessEnv): Promise<PlantResult> {
  const before = realpathSync(input.before), pristine = join(tmp, "after"), top = realpathSync(input.after);
  cpSync(top, pristine, { recursive: true, verbatimSymlinks: true, filter: (s) => s === top || basename(s) !== ".git" });
  const removed = new Set(dropEscaping(pristine)), notHandled: PlantResult["notHandled"] = [], candidates: Candidate[] = [];
  const whole: Candidate = { kind: "without_change", leftOut: [], differs: [], restore: [] }, tests: string[] = [];
  const names = [...new Set(input.changed)].sort(byName);
  for (const path of names) {
    if (!insideTree(path)) { notHandled.push({ path, why: "not a path inside the tree: ignored" }); continue; }
    if (isTestSidePath(path)) {
      if (isTestFile(path)) tests.push(path);
      else notHandled.push({ path, why: "on the test side by its folder (data or a helper): as in the second tree in every copy" });
      continue;
    }
    const a = statAt(before, path), b = statAt(top, path);
    const link = !!(a?.isSymbolicLink() || b?.isSymbolicLink());
    const under = names.filter((n) => n.startsWith(`${path}/`)), folder = !!(a?.isDirectory() || b?.isDirectory());
    // a folder none of whose own changed files would be put back (a submodule, a folder of tests): restoring it would only delete
    if (folder ? !under.some((n) => !isTestSidePath(n)) : !link && !a?.isFile() && !b?.isFile()) { notHandled.push({ path, why: "a submodule or a folder: left as in the second tree" }); continue; }
    // taking one of these back alone would also remove or replace the other, so they are restored together only
    const nested = under.length > 0 || names.some((n) => path.startsWith(`${n}/`));
    if ((a?.isSymbolicLink() && escapes(before, path)) || (b?.isSymbolicLink() && escapes(top, path))) notHandled.push({ path, why: "a symlink that leads outside the tree: in no copy" });
    const was = stateOf(before, path), now = stateOf(pristine, path);
    if (was === now) continue;
    whole.restore.push(path);
    whole.differs.push([path, was]);
    if (link || nested) {
      whole.leftOut.push({ path });
      notHandled.push({ path, why: `${link ? "a symlink" : "a file or link on one side and a folder on the other"}: restored only in the copy without the change` });
      continue;
    }
    if ((a && readFileSync(join(before, path)).includes(0)) || (b && readFileSync(join(pristine, path)).includes(0))) {
      whole.leftOut.push({ path });
      notHandled.push({ path, why: "binary: restored only in the copy without the change" });
      continue;
    }
    if (!a || !b) { // added or deleted: the file is its one hunk
      const n = linesOf(join(a ? before : pristine, path)).length;
      const leftOut: LeftOut = { path, start: a ? 0 : 1, count: a ? 0 : n, restored: a ? n : 0 };
      whole.leftOut.push(leftOut);
      candidates.push({ kind: "without_hunk", leftOut: [leftOut], differs: [[path, was]], restore: [path] });
      continue;
    }
    const hunks = hunksOf(before, pristine, path, tmp, env);
    if (hunks.length === 0) { // only the mode changed
      whole.leftOut.push({ path });
      notHandled.push({ path, why: "only the mode changed: restored only in the copy without the change" });
    }
    for (const h of hunks) {
      whole.leftOut.push(h.leftOut);
      const state = `file:${Number(b.mode) & 0o111 ? "x" : "-"}:${sha(h.bytes)}`;
      if (state !== now) candidates.push({ kind: "without_hunk", leftOut: [h.leftOut], differs: [[path, state]], restore: [], write: { path, bytes: h.bytes } });
    }
  }
  const seen = new Set<string>(), distinct = [whole, ...candidates].filter((c) => {
    const key = JSON.stringify(c.differs);
    if (c.differs.length === 0 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const chosen = distinct.slice(0, Math.max(0, input.max)), copies: PlantCopy[] = [];
  for (const c of chosen) {
    const id = sha(JSON.stringify([c.kind, c.leftOut, c.differs])).slice(0, 16), dir = treeWith(pristine, before, c.restore, join(tmp, id));
    if (c.write) {
      const file = join(dir, c.write.path), mode = Number(lstatSync(file).mode) & 0o777;
      rmSync(file);
      writeFileSync(file, c.write.bytes);
      chmodSync(file, mode);
    }
    for (const p of dropEscaping(dir)) removed.add(p);
    const here = tests.filter((t) => statAt(dir, t) !== null);
    const passed = new Set(here.length ? await input.passing(dir, here) : []);
    const removedTests = here.filter((t) => !passed.has(t));
    // the tests ran in the copy and may have changed it: never delete through a link
    const drop = (t: string): void => { if (blockedParent(dir, t) === null) rmSync(join(dir, t), { recursive: true, force: true }); };
    removedTests.forEach(drop);
    // A test file the change only edited goes back as it was: its earlier cases are the repository's, kept where they pass on this copy.
    const earlier = removedTests.filter((t) => statAt(before, t)?.isFile() && blockedParent(before, t) === null && blockedParent(dir, t) === null);
    for (const t of earlier) { mkdirSync(dirname(join(dir, t)), { recursive: true }); copyFileSync(join(before, t), join(dir, t)); }
    if (earlier.length) { const good = new Set(await input.passing(dir, earlier)); earlier.filter((t) => !good.has(t)).forEach(drop); }
    copies.push({ id, kind: c.kind, dir, leftOut: c.leftOut, keptTests: here.filter((t) => passed.has(t)), removedTests });
  }
  return { copies, notMade: distinct.length - chosen.length, notHandled, linksRemoved: [...removed].sort(byName) };
}
