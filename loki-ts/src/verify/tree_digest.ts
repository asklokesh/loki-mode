// One digest over the working tree `loki verify` graded: every tracked path and every file on disk that is not a dependency or a build output, with
// its kind, mode and content. New file: it replaces a Python script and gives the same value for the same tree.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../util/receipt_signer.ts";

const VERSION = 3;
const NEVER = [".git", ".loki"];
const GENERATED_TOP = [".next", ".nuxt", "target"];
const WALK_EXCLUDED = [".git", ".mypy_cache", ".pytest_cache", ".venv", "__pycache__", "node_modules", "venv"];

type Entry = Record<string, unknown>;
type Link = { stage: string; oid: string };

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const byCodePoint = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function git(root: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout : null;
}

function submodules(root: string): Map<string, Link[]> {
  const out = new Map<string, Link[]>();
  for (const rec of (git(root, ["ls-files", "--stage", "-z"]) ?? "").split("\0")) {
    const tab = rec.indexOf("\t");
    const [mode, oid, stage] = rec.slice(0, Math.max(tab, 0)).split(/\s+/);
    if (tab < 0 || mode !== "160000" || !oid || !stage) continue;
    const path = rec.slice(tab + 1);
    out.set(path, [...(out.get(path) ?? []), { stage, oid }].sort((a, b) => (`${a.stage} ${a.oid}` < `${b.stage} ${b.oid}` ? -1 : 1)));
  }
  return out;
}

function onDisk(root: string, links: ReadonlyMap<string, unknown>): string[] {
  const out: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    }
    catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (!prefix && (NEVER.includes(e.name) || GENERATED_TOP.includes(e.name))) continue;
      if (links.has(rel) || !e.isDirectory()) out.push(rel);
      else if (!WALK_EXCLUDED.includes(e.name)) visit(join(dir, e.name), rel);
    }
  };
  visit(root, "");
  return out;
}

function entryOf(root: string, path: string, links: Link[] | undefined): Entry | null {
  if (NEVER.includes(path.split("/")[0]!)) return null;
  const at = join(root, path);
  if (links) return { path, kind: "gitlink", index: links, head_oid: (git(at, ["rev-parse", "--verify", "HEAD"]) ?? "").trim(), worktree_sha256: treeDigest(at) };
  try {
    const st = lstatSync(at);
    const executable = (st.mode & 0o111) !== 0;
    if (st.isSymbolicLink()) {
      const target = Buffer.from(readlinkSync(at));
      return { path, kind: "symlink", executable, size: target.length, sha256: sha256(target) };
    }
    if (st.isFile()) return { path, kind: "file", executable, size: st.size, sha256: sha256(readFileSync(at)) };
    return { path, kind: "other", executable, size: st.size };
  }
  catch (e) {
    return { path, kind: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
}

/** Empty when the folder is not the top of a git working tree. */
export function treeDigest(folder: string): string {
  let root: string;
  try {
    root = realpathSync(folder);
    const top = git(root, ["rev-parse", "--show-toplevel"]);
    if (top === null || realpathSync(top.replace(/\n$/, "")) !== root) return "";
  }
  catch {
    return "";
  }
  const tracked = git(root, ["ls-files", "-z", "--cached"]);
  if (tracked === null) return "";
  const links = submodules(root);
  const paths = new Set([...tracked.split("\0").filter(Boolean), ...onDisk(root, links)]);
  const entries = [...paths].sort(byCodePoint).map((p) => entryOf(root, p, links.get(p))).filter((e) => e !== null);
  return sha256(canonicalJson({
    version: VERSION,
    filesystem_walk_excluded_top_level_directories: [...NEVER, ...GENERATED_TOP].sort(),
    excluded_walk_directories: [...WALK_EXCLUDED].sort(),
    entries,
  }));
}
