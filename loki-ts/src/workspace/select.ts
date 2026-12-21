// Workspaces: which repos a goal touches, and which `after` edges the checkouts imply. Lexical and print-only: no model call, no files written.
// Ported from the infer, affected and select_affected parts of autonomy/lib/workspace.py.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import type { RepoEntry, Workspace } from "./config.ts";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
export const slugOf = (repo: string): string => repo.replace(/\//g, "__");

export interface Selection { mode: string; goal: string; terms: string[]; selected: string[]; not_selected: Record<string, string>; evidence: Record<string, string>; fallback: string | null; note?: string }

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

/** repo -> topological layer (0 = no `after`), for an orderRepos result. */
export function layersOf(ordered: RepoEntry[]): Record<string, number> {
  const layer: Record<string, number> = {};
  for (const e of ordered) layer[e.repo] = 1 + Math.max(-1, ...(e.after ?? []).map((d) => layer[d]!));
  return layer;
}

/** repo -> absolute local checkout or null (the entry's path, else ~/.loki/repos/<slug>). */
export function localRoots(entries: RepoEntry[]): Record<string, string | null> {
  const roots: Record<string, string | null> = {};
  for (const e of entries) {
    const root = e.path ? resolve(expand(e.path)) : join(homedir(), ".loki", "repos", slugOf(e.repo));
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

const GOAL_STOP = new Set("rename change update add remove fix everywhere all every across repos repo the a an to in of for from with and or field fields use make new old into on by it its be should so that this as at is are we our code support implement".split(" "));
const SCAN_EXCLUDES = ["node_modules", "dist", "build", "vendor", ".loki"];
const SCAN_TIMEOUT_MS = 60_000, MAX_TERMS = 40;
const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

function splitWords(ident: string): string[] {
  const out: string[] = [];
  for (const part of ident.split(/[_\-\s]+/)) out.push(...(part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g) ?? []).map((w) => w.toLowerCase()));
  return out;
}
function variants(words: string[]): string[] {
  const caps = words.map(cap), last = words[words.length - 1]!;
  const out = [words.join("_"), words.join("-"), words[0]! + caps.slice(1).join(""), caps.join(""), words.join("_").toUpperCase(), words.join("")];
  if (last.length <= 3) { const up = last.toUpperCase(); out.push(words[0]! + caps.slice(1, -1).join("") + up, caps.slice(0, -1).join("") + up); }
  return out;
}

/** Searchable terms for a goal: explicit identifiers verbatim, plus spelling variants of 2 or 3 consecutive plain words. */
export function goalTerms(text: string): string[] {
  text = text || "";
  const explicit: string[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`|"([^"\n]+)"|(?<!\w)'([^'\n]+)'(?!\w)/g)) {
    const t = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (t.length >= 3) explicit.push(t);
  }
  const toks = text.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? [];
  toks.forEach((tok, i) => {
    if (tok.length < 2 || GOAL_STOP.has(tok.toLowerCase())) return;
    if (tok.includes("_") || /[a-z0-9][A-Z]/.test(tok) || (i > 0 && /[A-Z]/.test(tok[0]!))) explicit.push(tok);
  });
  const terms = [...explicit];
  for (const ident of explicit) { const w = splitWords(ident); if (w.length >= 2) terms.push(...variants(w)); }
  const words = (text.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []).map((w) => w.toLowerCase());
  let run: string[] = [];
  for (const w of [...words, null]) {
    if (w !== null && !GOAL_STOP.has(w)) { run.push(w); continue; }
    for (const n of [2, 3]) for (let i = 0; i + n <= run.length; i++) terms.push(...variants(run.slice(i, i + n)));
    run = [];
  }
  const seen = new Set<string>(), out: string[] = [];
  for (const t of terms) if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  return out.slice(0, MAX_TERMS);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const termRegex = (term: string): RegExp => new RegExp(`${/[A-Z]/.test(term.charAt(0)) ? "(?<![A-Z0-9])" : "(?<![A-Za-z0-9])"}${escapeRe(term)}(?![a-z0-9])`);

/** The first tracked line in `root` with a boundary-matched term, or an error ("scan timed out", "git grep exit N"). */
function termHit(root: string, terms: string[]): Promise<{ hit: string | null; error: string | null }> {
  return new Promise((res) => {
    const args = ["-C", root, "grep", "-I", "-n", "-F", ...terms.flatMap((t) => ["-e", t]), "--", ".", ...SCAN_EXCLUDES.map((d) => `:(exclude,glob)**/${d}/**`)];
    const rx = terms.map((t) => [t, termRegex(t)] as const);
    let child; try { child = spawn("git", args, { stdio: ["ignore", "pipe", "ignore"] }); } catch (e) { res({ hit: null, error: (e as Error).name }); return; }
    let buf = "", settled = false, timedOut = false;
    const finish = (v: { hit: string | null; error: string | null }): void => { if (settled) return; settled = true; clearTimeout(timer); res(v); };
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, SCAN_TIMEOUT_MS);
    const scan = (line: string): boolean => {
      const parts = line.split(":");
      if (parts.length < 3) return false;
      const text = parts.slice(2).join(":");
      for (const [t, r] of rx) if (r.test(text)) { finish({ hit: `${parts[0]}:${parts[1]} (${t})`, error: null }); child.kill("SIGKILL"); return true; }
      return false;
    };
    child.stdout!.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (scan(line)) return; }
    });
    child.on("error", (e) => finish({ hit: null, error: e.name }));
    child.on("close", (code) => {
      if (settled) return;
      if (buf && scan(buf)) return;
      if (timedOut) finish({ hit: null, error: `scan timed out after ${SCAN_TIMEOUT_MS / 1000}s` });
      else finish({ hit: null, error: code === 0 || code === 1 ? null : `git grep exit ${code}` });
    });
  });
}

/** The goal's text: an owner/repo#N goal reads the issue through gh (title and body); a failure says so and gives no terms. */
function issueText(repo: string, num: number, say: (s: string) => void): string {
  const r = spawnSync("gh", ["issue", "view", String(num), "--repo", repo, "--json", "number,title,labels,body"], { encoding: "utf8", env: process.env });
  if (r.status !== 0) { say(`workspace: issue text unavailable (${((r.stderr ?? "").trim().split("\n")[0]) || "gh error"})`); return ""; }
  try { const d = JSON.parse(r.stdout || "{}") as { title?: string; body?: string }; return `${d.title ?? ""}\n${d.body ?? ""}`; } catch { say("workspace: issue text unavailable (unreadable)"); return ""; }
}

/** Picks the repos a goal touches by lexical search of each local checkout. Never returns an empty selection. */
export async function selectAffected(ws: Workspace, goal: string, say: (s: string) => void = (s) => process.stdout.write(`${s}\n`)): Promise<Selection> {
  const entries = (ws.repos ?? []).filter((e) => typeof e.repo === "string");
  const roots = localRoots(entries);
  const sel: Selection = { mode: "affected", goal, terms: [], selected: [], not_selected: {}, evidence: {}, fallback: null };
  const m = REF_RE.exec(goal ?? "");
  const text = m ? issueText(m[1]!, Number(m[2]), say) : goal;
  const terms = goalTerms(text);
  sel.terms = terms;
  for (const e of entries) {
    const repo = e.repo;
    if (m && repo === m[1]) { sel.selected.push(repo); sel.evidence[repo] = "issue owner"; }
    else if (!roots[repo]) { sel.selected.push(repo); sel.evidence[repo] = "no local checkout; included unscanned"; }
    else if (!terms.length) sel.not_selected[repo] = "no match";
    else {
      const r = await termHit(roots[repo]!, terms);
      if (r.error) { sel.selected.push(repo); sel.evidence[repo] = `scan failed: ${r.error}; included`; }
      else if (r.hit) { sel.selected.push(repo); sel.evidence[repo] = r.hit; }
      else sel.not_selected[repo] = "no match";
    }
  }
  if (!sel.selected.length) {
    sel.fallback = "no repo matched the goal; running every repo";
    sel.selected = entries.map((e) => e.repo);
    sel.not_selected = {};
  }
  return sel;
}

/** Repo entries for the selection with inferred `after` merged in, and a note when the inferred edges were not usable. */
export function compose(ws: Workspace, selection: Selection): { repos: RepoEntry[]; note: string | null } {
  const entries = (ws.repos ?? []).filter((e) => typeof e.repo === "string");
  const chosen = new Set(selection.selected);
  const { proposed } = inferEdges(entries, localRoots(entries));
  const picked: RepoEntry[] = [], declared: RepoEntry[] = [];
  for (const e of entries) {
    if (!chosen.has(e.repo)) continue;
    const keep = (e.after ?? []).filter((d) => chosen.has(d));
    const merged = [...new Set([...keep, ...(proposed[e.repo] ?? []).filter((d) => chosen.has(d))])];
    picked.push({ ...e, after: merged });
    declared.push({ ...e, after: keep });
  }
  try { orderRepos({ repos: picked }); return { repos: picked, note: null }; } catch (err) { return { repos: declared, note: `inferred edges not used: ${(err as Error).message}` }; }
}

