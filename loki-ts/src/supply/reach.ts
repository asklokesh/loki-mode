// Whether the code reaches a package that has a hole, measured from the files. New file: nothing in Loki answers that.
// Reads source files under the folder of the lockfile; never runs anything.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Pkg } from "./lock_read.ts";
import type { Hole } from "./scanner.ts";
import { escapeRegex } from "../util/regex_escape.ts";

/** "cannot tell" sorts as reached. */
export type Reach = "called" | "imported" | "not imported" | "tests only" | "cannot tell";

type Lang = "js" | "py" | "go";
const LANG_OF: Record<string, Lang> = { npm: "js", PyPI: "py", Go: "go" };
const EXT: Record<string, Lang> = { ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".ts": "js", ".tsx": "js", ".mts": "js", ".cts": "js", ".vue": "js", ".svelte": "js", ".astro": "js", ".py": "py", ".go": "go" };
const SKIP_DIRS = new Set(["node_modules", ".git", "vendor", ".venv", "venv", "__pycache__", ".next", ".nuxt", ".tox", "site-packages", ".cache", ".yarn", ".pnpm-store"]);
/** Output folders only beside a manifest or at the top; anywhere else a folder of this name holds source. */
const OUTPUT_DIRS = new Set(["dist", "build", "out", "target", "coverage"]);
const MANIFESTS = new Set(["package.json", "go.mod", "pyproject.toml", "setup.py"]);
const BIG = 2_000_000;
const GENERATED = /\.(?:min|bundle)\.[cm]?js$/;
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|__mocks__|specs?|e2e|testdata|fixtures)\//;
const TEST_FILE = /(?:\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)conftest\.py$)/;
const isTest = (rel: string): boolean => TEST_DIR.test(rel) || TEST_FILE.test(rel);
const skipLine = (lang: Lang, line: string): boolean => { const t = line.trimStart(); return lang === "py" ? t.startsWith("#") : t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"); };

interface Walk { files: { abs: string; rel: string; lang: Lang }[]; manifests: string[]; complete: boolean }
/** Every source file of one language under root, sorted (links are not followed); complete false when something that may hold an import could not be read. */
function walk(root: string, repoDir: string, lang: Lang): Walk {
  const out: Walk = { files: [], manifests: [], complete: true };
  const visit = (dir: string): void => {
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); } catch { out.complete = false; return; }
    const project = dir === root || ents.some((e) => e.isFile() && MANIFESTS.has(e.name));
    for (const e of ents) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !(project && OUTPUT_DIRS.has(e.name))) visit(abs); continue; }
      if (!e.isFile()) continue;
      if (e.name === "package.json") out.manifests.push(abs);
      const dot = e.name.lastIndexOf(".");
      if (dot < 0 || EXT[e.name.slice(dot)] !== lang || GENERATED.test(e.name)) continue;
      out.files.push({ abs, rel: relative(repoDir, abs).split(sep).join("/"), lang });
    }
  };
  visit(root);
  return out;
}

const pyNorm = (s: string): string => s.toLowerCase().replace(/[-.]/g, "_");
const goAlias = (path: string): string => { const p = path.split("/"); const last = p[p.length - 1] ?? path; return (/^v\d+$/.test(last) && p.length > 1 ? (p[p.length - 2] ?? last) : last).replace(/\.v\d+$/, ""); };

/** The other names the code may import these packages by: `"x": "npm:real@1"` in a package.json makes `x` stand for `real`. */
function aliasesOf(w: Walk, names: readonly string[]): { alias: string; name: string }[] {
  const out: { alias: string; name: string }[] = [];
  for (const file of w.manifests) {
    let j: Record<string, unknown>;
    try { j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { w.complete = false; continue; }
    for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [alias, to] of Object.entries((j?.[key] ?? {}) as Record<string, unknown>)) {
        const name = names.find((n) => to === `npm:${n}` || String(to).startsWith(`npm:${n}@`));
        if (name !== undefined && alias !== name) out.push({ alias, name });
      }
    }
  }
  return out;
}

interface Imp { line: number; path: string; alias: string | null }
/** The lines of a file that import `name`; path and alias are filled for Go. */
function importsOf(lang: Lang, text: string, name: string): Imp[] {
  const lines = text.split("\n");
  const out: Imp[] = [];
  if (lang === "js") {
    const re = new RegExp(`(?:\\bfrom|\\brequire\\s*\\(|\\bimport\\s*\\(|\\bimport)\\s*(["'])${escapeRegex(name)}(?:\\/[^"']*)?\\1`);
    lines.forEach((l, i) => { if (!skipLine(lang, l) && re.test(l)) out.push({ line: i + 1, path: name, alias: null }); });
  } else if (lang === "py") {
    const want = pyNorm(name);
    const top = (m: string): string => pyNorm(m.trim().split(".")[0] ?? "");
    lines.forEach((l, i) => {
      if (skipLine(lang, l)) return;
      const f = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/.exec(l);
      if (f) { if (top(f[1]!) === want) out.push({ line: i + 1, path: name, alias: null }); return; }
      const m = /^\s*import\s+(.+)$/.exec(l);
      if (m && m[1]!.split(",").some((p) => top(p.trim().split(/\s+as\s+/)[0] ?? "") === want)) out.push({ line: i + 1, path: name, alias: null });
    });
  } else {
    let block = false;
    lines.forEach((l, i) => {
      if (skipLine(lang, l)) return;
      let m: RegExpExecArray | null = null;
      if (block) { if (/^\s*\)/.test(l)) { block = false; return; } m = /^\s*(?:([A-Za-z_.][\w]*|\.)\s+)?"([^"]+)"/.exec(l); }
      else if (/^\s*import\s*\(/.test(l)) { block = !/\)\s*$/.test(l); m = /\(\s*(?:([A-Za-z_][\w]*|\.)\s+)?"([^"]+)"/.exec(l); }
      else m = /^\s*import\s+(?:([A-Za-z_][\w]*|\.)\s+)?"([^"]+)"/.exec(l);
      if (m && (m[2] === name || m[2]!.startsWith(`${name}/`))) out.push({ line: i + 1, path: m[2]!, alias: m[1] ?? null });
    });
  }
  return out;
}

/** The first line of `text` where a named function is used, given how this file imports the package. */
function callLine(lang: Lang, text: string, imps: readonly Imp[], symbols: Hole["symbols"]): number | null {
  const lines = text.split("\n");
  for (const s of symbols) {
    for (const n of s.names) {
      let re: RegExp;
      if (lang === "go") {
        const imp = imps.find((i) => i.path === s.path);
        if (!imp) continue;
        const dot = n.lastIndexOf(".");
        if (dot >= 0) re = new RegExp(`\\.${escapeRegex(n.slice(dot + 1))}\\s*\\(`);
        else if (imp.alias === ".") re = new RegExp(`(?<![\\w.])${escapeRegex(n)}\\s*\\(`);
        else if (imp.alias === "_") continue;
        else re = new RegExp(`(?<![\\w$])${escapeRegex(imp.alias ?? goAlias(imp.path))}\\.${escapeRegex(n)}\\b`);
      } else re = new RegExp(`(?<![\\w$])(?:[\\w$]+\\.)?${escapeRegex(n.slice(n.lastIndexOf(".") + 1))}\\s*\\(`);
      const at = lines.findIndex((l) => !skipLine(lang, l) && re.test(l));
      if (at >= 0) return at + 1;
    }
  }
  return null;
}

/** Measured, never guessed. A package the lockfile marks as dev, or that only test files import, is "tests only". A direct npm or Go package that no file
 *  imports is "not imported"; a PyPI package never is, because its import name can differ from its name. An indirect package is "imported" when the code
 *  imports a direct package that brings it in, else "cannot tell". at: up to five file:line, tests excluded unless they are all there is. */
export function reachOf(repoDir: string, hole: Hole, pkg: Pkg): { reach: Reach; at: string[] } {
  const lang = LANG_OF[pkg.ecosystem];
  if (pkg.dev === true) return { reach: "tests only", at: [] };
  if (!lang || pkg.name === "stdlib" || pkg.name === "toolchain") return { reach: "cannot tell", at: [] };
  const root = resolve(repoDir, dirname(pkg.file));
  const top = resolve(repoDir);
  if (root !== top && !root.startsWith(top + sep)) return { reach: "cannot tell", at: [] };
  try { if (!statSync(root).isDirectory()) return { reach: "cannot tell", at: [] }; } catch { return { reach: "cannot tell", at: [] }; }

  const indirect = pkg.direct === false;
  const names = indirect ? [...new Set(pkg.via)] : pkg.direct === null ? [...new Set([pkg.name, ...pkg.via])] : [pkg.name];
  if (!names.length) return { reach: "cannot tell", at: [] };
  const w = walk(root, top, lang);
  const aliases = lang === "js" ? aliasesOf(w, [...new Set([pkg.name, ...names])]) : [];
  const sought = [...names, ...aliases.filter((a) => names.includes(a.name)).map((a) => a.alias)];
  const ownNames = [pkg.name, ...aliases.filter((a) => a.name === pkg.name).map((a) => a.alias)];
  const prod: string[] = [], test: string[] = [], called: string[] = [];
  let complete = w.complete;
  for (const f of w.files) {
    let text: string;
    try { if (statSync(f.abs).size > BIG) { complete = false; continue; } text = readFileSync(f.abs, "utf8"); } catch { complete = false; continue; }
    const lower = lang === "py" ? text.toLowerCase() : text;
    const imps = sought.flatMap((n) => (lower.includes(lang === "py" ? n.toLowerCase().split(/[-._]/)[0]! : n) ? importsOf(lang, text, n) : []));
    if (!imps.length) continue;
    const t = isTest(f.rel);
    for (const i of imps) (t ? test : prod).push(`${f.rel}:${i.line}`);
    if (!t && !indirect && hole.symbols.length) {
      const own = imps.filter((i) => ownNames.some((n) => i.path === n || i.path.startsWith(`${n}/`)));
      const c = own.length ? callLine(lang, text, own, hole.symbols) : null;
      if (c !== null) called.push(`${f.rel}:${c}`);
    }
  }
  const first = (l: string[]): string[] => [...new Set(l)].slice(0, 5);
  if (called.length) return { reach: "called", at: first(called) };
  if (prod.length) return { reach: "imported", at: first(prod) };
  // the lockfile says an indirect package ships: a test importing one of its parents says nothing about the others
  if (test.length && !(pkg.direct !== true && pkg.dev === false)) return { reach: "tests only", at: first(test) };
  if (pkg.direct === true && complete && lang !== "py") return { reach: "not imported", at: [] };
  return { reach: "cannot tell", at: [] };
}
