// Workspaces: the order of the repos, where their checkouts are, and which `after` edges the checkouts imply. No model call, no files written.
// Ported from the infer part of autonomy/lib/workspace.py.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import type { RepoEntry } from "./config.ts";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
export const slugOf = (repo: string): string => repo.replace(/\//g, "__");

const expand = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const read = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** Repo entries ordered so every `after` predecessor comes first. Throws on an unknown after entry, a duplicate repo or a cycle. */
export function orderRepos(ws: { repos?: RepoEntry[] }): RepoEntry[] {
  const entries = [...(ws.repos ?? [])];
  const names = entries.map((e) => e.repo);
  if (new Set(names).size !== names.length) throw new Error("duplicate repo in workspace");
  for (const e of entries) {
    if (typeof e.repo !== "string" || !REPO_RE.test(e.repo)) throw new Error(`repo must be owner/name, got ${JSON.stringify(e.repo)}`);
    for (const d of e.after ?? []) if (!names.includes(d)) throw new Error(`${e.repo}: unknown after repo ${d}`);
  }
  const done = new Set<string>(), ordered: RepoEntry[] = [];
  let remaining = entries;
  while (remaining.length) {
    const ready = remaining.filter((e) => (e.after ?? []).every((d) => done.has(d)));
    if (!ready.length) throw new Error(`cycle in \`after\`: ${remaining.map((e) => e.repo).join(", ")}`);
    for (const e of ready) { ordered.push(e); done.add(e.repo); }
    remaining = remaining.filter((e) => !ready.includes(e));
  }
  return ordered;
}

/** Where the checkout of a repo is, or goes when Loki clones it: the entry's path, else ~/.loki/repos/<slug>. */
export const checkoutOf = (e: RepoEntry): string => (e.path ? resolve(expand(e.path)) : join(homedir(), ".loki", "repos", slugOf(e.repo)));

/** repo -> absolute local checkout or null. */
export function localRoots(entries: RepoEntry[]): Record<string, string | null> {
  const roots: Record<string, string | null> = {};
  for (const e of entries) {
    const root = checkoutOf(e);
    roots[e.repo] = isDir(root) ? root : null;
  }
  return roots;
}

function identities(entry: RepoEntry, root: string): Set<string> {
  const ids = new Set<string>([entry.repo.split("/")[1]!.toLowerCase()]);
  const pj = read(join(root, "package.json"));
  if (pj) { try { const n = (JSON.parse(pj) as { name?: unknown }).name; if (typeof n === "string") ids.add(n.toLowerCase()); } catch { /* not JSON */ } }
  const gm = read(join(root, "go.mod"));
  if (gm) { const m = /^module\s+(\S+)/m.exec(gm); if (m) ids.add(m[1]!.toLowerCase()); }
  const pp = read(join(root, "pyproject.toml"));
  if (pp) { const m = /^name\s*=\s*["']([^"']+)["']/m.exec(pp); if (m) ids.add(m[1]!.toLowerCase().replace(/_/g, "-")); }
  return ids;
}

function depTokens(root: string): Set<string> {
  const toks = new Set<string>();
  const pj = read(join(root, "package.json"));
  if (pj) {
    try {
      const d = JSON.parse(pj) as Record<string, unknown>;
      for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) for (const n of Object.keys((d[k] as object | undefined) ?? {})) toks.add(n.toLowerCase());
    } catch { /* not JSON */ }
  }
  const gm = read(join(root, "go.mod"));
  if (gm) for (const m of gm.matchAll(/^\s*(?:require\s+)?([\w.-]+(?:\/[\w.-]+)+)\s+v\S+/gm)) toks.add(m[1]!.toLowerCase());
  const pp = read(join(root, "pyproject.toml"));
  if (pp) for (const m of pp.matchAll(/["']([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:[<>=!~[;,][^"']*)?["']/g)) toks.add(m[1]!.toLowerCase().replace(/_/g, "-"));
  return toks;
}

const SRC_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", "venv", ".venv", "__pycache__", ".loki"]);
const SCAN_MAX_FILES = 400, SCAN_MAX_BYTES = 262144;
const JS_SPEC = /(?:from\s*|require\s*\(\s*|import\s*\(?\s*)["']([^"']+)["']/g;
const PY_IMPORT = /^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import\b|import\s+([A-Za-z_][\w.]*))/;
const GO_IMPORT = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*$/;
const SPEC_KEY = /["']?(?:inputSpec|input|target)["']?\s*[:=]\s*["']?([^"',\s}]+)/g;
const GEN_CONFIG = /^(openapitools\.json|openapi-generator.*\.(?:ya?ml|json)|orval\.config\.\w+|\.orvalrc(?:\.\w+)?)$/;

function* specHits(path: string, ext: string): Generator<[number, string]> {
  const text = read(path);
  if (text === null || text.length > SCAN_MAX_BYTES) return;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (ext === ".py") { const m = PY_IMPORT.exec(line); if (m) yield [i + 1, (m[1] ?? m[2]!).toLowerCase().replace(/_/g, "-")]; }
    else if (ext === ".go") { const m = GO_IMPORT.exec(line); if (m) yield [i + 1, m[1]!.toLowerCase()]; }
    else for (const m of line.matchAll(JS_SPEC)) yield [i + 1, m[1]!.toLowerCase()];
  }
}

function importEvidence(root: string, ids: Record<string, Set<string>>): Record<string, string> {
  const found: Record<string, string> = {};
  let seen = 0, stop = false;
  const walk = (dir: string): void => {
    if (stop) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    const dirs: string[] = [], files: string[] = [];
    for (const n of names.sort()) {
      let st; try { st = lstatSync(join(dir, n)); } catch { continue; }
      if (st.isSymbolicLink()) { try { if (statSync(join(dir, n)).isDirectory()) continue; } catch { continue; } }
      (st.isDirectory() ? dirs : files).push(n);
    }
    for (const fn of files) {
      const ext = extname(fn);
      if (!SRC_EXT.has(ext)) continue;
      if (++seen > SCAN_MAX_FILES) { stop = true; return; }
      const path = join(dir, fn);
      for (const [n, spec] of specHits(path, ext)) {
        if (spec.startsWith(".")) continue;
        for (const [o, oids] of Object.entries(ids)) {
          if (!(o in found) && [...oids].some((i) => spec === i || spec.startsWith(`${i}/`) || spec.startsWith(`${i}.`))) found[o] = `${relative(root, path)}:${n} (imports ${spec})`;
        }
      }
    }
    for (const d of dirs) if (!SKIP_DIRS.has(d)) walk(join(dir, d));
  };
  walk(root);
  return found;
}

function openapiEvidence(root: string, roots: Record<string, string | null>): Record<string, string> {
  const found: Record<string, string> = {};
  let names: string[];
  try { names = readdirSync(root).sort(); } catch { return found; }
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  for (const fn of names) {
    const path = join(root, fn);
    if (!GEN_CONFIG.test(fn)) continue;
    try { if (!statSync(path).isFile()) continue; } catch { continue; }
    const lines = (read(path) ?? "").split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const m of line.matchAll(SPEC_KEY)) {
        const val = m[1]!;
        if (val.includes("://")) continue;
        const target = real(join(root, val));
        for (const [o, oroot] of Object.entries(roots)) {
          if (oroot && !(o in found) && real(oroot) !== real(root) && (target + sep).startsWith(real(oroot) + sep)) found[o] = `${fn}:${i + 1} (spec ${val})`;
        }
      }
    });
  }
  return found;
}

/** Proposed `after` lists and the evidence for each inferred edge, from manifests, imports and generator configs. */
export function inferEdges(entries: RepoEntry[], roots: Record<string, string | null>): { proposed: Record<string, string[]>; evidence: Record<string, string> } {
  const ids: Record<string, Set<string>> = {};
  for (const e of entries) ids[e.repo] = roots[e.repo] ? identities(e, roots[e.repo]!) : new Set();
  const proposed: Record<string, string[]> = {}, evidence: Record<string, string> = {};
  for (const e of entries) {
    const repo = e.repo, root = roots[repo];
    if (!root) { proposed[repo] = [...(e.after ?? [])]; continue; }
    const toks = depTokens(root), deps = [...(e.after ?? [])];
    const others: Record<string, Set<string>> = {};
    for (const x of entries) if (x.repo !== repo) others[x.repo] = ids[x.repo]!;
    const imp = importEvidence(root, others);
    const api = openapiEvidence(root, Object.fromEntries(Object.keys(others).map((o) => [o, roots[o] ?? null])));
    for (const o of Object.keys(others)) {
      if (deps.includes(o)) continue;
      if ([...toks].some((t) => [...ids[o]!].some((i) => t === i || t.startsWith(`${i}/`)))) { deps.push(o); evidence[`${repo}\u0000${o}`] = "manifest dependency"; }
      else if (o in api) { deps.push(o); evidence[`${repo}\u0000${o}`] = api[o]!; }
      else if (o in imp) { deps.push(o); evidence[`${repo}\u0000${o}`] = imp[o]!; }
    }
    proposed[repo] = deps;
  }
  return { proposed, evidence };
}
