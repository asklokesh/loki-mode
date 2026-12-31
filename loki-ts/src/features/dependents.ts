// RX-3: tests of the depth-1 reverse dependents of changed JS, TS and Python sources. impacted() finds tests that import a changed file; a test of a module that imports it ran nothing, so a break there could seal VERIFIED.
// Imports are resolved to repo paths (relative specs, dotted Python modules, `from pkg import mod`), never matched by bare basename. Scans every tracked file (listProjectFiles), bounded by bytes and time.
import { defaultBudgetsOn } from "../engine10/types.ts";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { listProjectFiles } from "../util/safe_git.ts";
import { JS_SPEC_RE } from "../util/test_file_text.ts";
import type { TestMap, TestRef } from "../engine10/types.ts";
import { aliasCandidates, inRepo, posix, readJsResolve, type JsResolve } from "../util/js_resolve.ts";

export const MAX_DEPENDENT_TESTS = 20; // hard cap on extra test files per verify; depth is fixed at 1
const SCAN_MAX_BYTES = 48_000_000, SCAN_MAX_MS = 4000, FILE_MAX_BYTES = 256_000;
const JS = /\.(?:[cm]?[jt]sx?)$/, PY = /\.py$/, JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const PY_FROM = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm, PY_IMP = /^[ \t]*import[ \t]+([\w., \t]+)/gm;
const pyMod = (base: string): string[] => [`${base}.py`, `${base}/__init__.py`];
/** Repo paths a source file's imports can resolve to (every candidate; the caller intersects with the changed set). */
export function importTargets(rel: string, text: string, js?: JsResolve | null): string[] {
  const out: string[] = [], dir = dirname(rel);
  if (JS.test(rel)) for (const m of text.matchAll(JS_SPEC_RE)) {
    const spec = m[1] ?? "";
    const cands = spec.startsWith(".") ? [posix(join(dir, spec))] : js ? aliasCandidates(spec, js) : [];
    for (const p of cands.filter(inRepo)) { const stem = p.replace(/\.[cm]?[jt]sx?$/, ""); out.push(p, ...JS_EXT.flatMap((e) => [stem + e, `${p}/index${e}`])); }
  } else if (PY.test(rel)) {
    const add = (dots: number, mod: string, names: string[]): void => {
      const up = dots > 0 ? join(dir, ...Array(dots - 1).fill("..")) : "", roots = dots > 0 ? [up] : [".", dir], path = mod.split(".").filter(Boolean).join("/");
      for (const r of roots) { const b = join(r, path); if (path) out.push(...pyMod(posix(b)).map(posix)); for (const n of names) out.push(...pyMod(posix(join(b, n)))); }
    };
    const code = text.replace(/#[^\n]*/g, "").replace(/\\\r?\n/g, " "); // a comment or a continued line never hides an imported name
    for (const m of code.matchAll(PY_FROM)) { const dots = /^\.*/.exec(m[1]!)![0].length; add(dots, m[1]!.slice(dots), m[2]!.replace(/[()]/g, "").split(",").map((s) => s.trim().split(/\s+as\s+/)[0]!).filter((s) => /^\w+$/.test(s))); }
    for (const m of code.matchAll(PY_IMP)) for (const part of m[1]!.split(",")) add(0, part.trim().split(/\s+as\s+/)[0]!, []);
  }
  return out;
}
export interface Dependents { tests: TestRef[]; dropped: number; truncated: boolean }
const read = (repoDir: string, rel: string): string => { try { return readFileSync(join(repoDir, rel), "utf8").slice(0, FILE_MAX_BYTES); } catch { return ""; } };
const importsAny = (text: string, rel: string, set: ReadonlySet<string>, js: JsResolve | null): boolean => importTargets(rel, text, js).some((t) => set.has(t));
/** Non-test sources, then tests, that import a changed source; tests not in `already`, sorted, at most MAX_DEPENDENT_TESTS (dropped counts the rest). truncated: the byte or time bound stopped the scan. */
export function dependentTests(repoDir: string, map: TestMap, changed: readonly string[], already: readonly TestRef[]): Dependents {
  const js = readJsResolve(repoDir), chg = new Set(changed.map(posix).filter((f) => JS.test(f) || PY.test(f))), none = { tests: [], dropped: 0, truncated: false };
  if (chg.size === 0) return none;
  const isTest = new Set(map.tests.map((t) => t.path)), have = new Set(already.map((t) => t.path)), t0 = Date.now();
  let bytes = 0, truncated = false; const deps = new Set<string>();
  for (const rel of listProjectFiles(repoDir)) {
    if (!(JS.test(rel) || PY.test(rel)) || isTest.has(rel) || chg.has(rel)) continue;
    if (bytes > SCAN_MAX_BYTES || Date.now() - t0 > SCAN_MAX_MS) { truncated = true; break; }
    const text = read(repoDir, rel); bytes += text.length; if (importsAny(text, rel, chg, js)) deps.add(rel);
  }
  if (deps.size === 0) return { ...none, truncated };
  const all = map.tests.filter((t) => !have.has(t.path) && importsAny(read(repoDir, t.path), t.path, deps, js)).sort((a, b) => a.path.localeCompare(b.path));
  const cap = defaultBudgetsOn() ? MAX_DEPENDENT_TESTS : all.length; // NO-DEFAULT-BUDGET: every reverse-dependent test runs unless a budget is on
  return { tests: all.slice(0, cap), dropped: Math.max(0, all.length - cap), truncated };
}
const STYLE_EXT = [".css", ".scss", ".sass", ".less", ".pcss"], WEB = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html|css|s[ac]ss|less|pcss)$/;
/** What importTargets leaves out, because no test selection needs it: an import for its effect, a lazy one, a style of a style, a tag of an html file, a template. */
const MORE_SPECS = /(?:\bimport\s+|\bimport\(\s*|@(?:import|use|forward)\s+(?:url\(\s*)?|\b(?:templateUrl|styleUrls?)\s*:\s*\[?\s*|<(?:script|link|style)\b[^>]*?\s(?:src|href)=)["']([^"']+)["']/g;
/** Who imports whom among the files a page is made of. all: every file of the project; files: those that can make up a page; importers: by file, the files that name it. */
export interface ImportGraph { all: string[]; files: string[]; importers: Map<string, Set<string>>; text: (rel: string) => string; resolve: (from: string, spec: string) => string | null }
export function importGraph(repoDir: string, appDir = "."): ImportGraph {
  const all = listProjectFiles(repoDir).map(posix).sort(), files = all.filter((f) => WEB.test(f)), there = new Set(files), texts = new Map<string, string>(), importers = new Map<string, Set<string>>();
  const text = (rel: string): string => { let t = texts.get(rel); if (t === undefined) texts.set(rel, (t = read(repoDir, rel))); return t; };
  const js = readJsResolve(repoDir), own = appDir === "." ? null : readJsResolve(join(repoDir, appDir)), src = [join(appDir, "src"), appDir];
  const paths = (from: string, spec: string): string[] => {
    const dir = dirname(from), s = spec.replace(/[?#].*$/, "");
    if (s.startsWith(".")) return [join(dir, s)];
    if (s.startsWith("/")) return [join(dir, s), join(appDir, s), join(appDir, "public", s)];
    const home = /^(?:@|~)\/(.+)$/.exec(s), lib = /^\$lib\/(.+)$/.exec(s); // what the build tools of Vue, Nuxt and SvelteKit take these for when no tsconfig says it
    return [...(js ? aliasCandidates(s, js) : []), ...(own ? aliasCandidates(s, own).map((p) => join(appDir, p)) : []), ...(home ? src.map((d) => join(d, home[1]!)) : []), ...(lib ? [join(appDir, "src/lib", lib[1]!)] : []), ...(/\.(?:css|s[ac]ss|less|pcss|html)$/.test(from) ? [join(dir, s)] : [])];
  };
  const resolve = (from: string, spec: string): string | null => {
    for (const p of paths(from, spec).map(posix).filter(inRepo)) {
      const stem = p.replace(/\.[cm]?jsx?$/, ""), part = join(dirname(p), `_${basename(p)}`);
      const hit = [p, ...[...JS_EXT, ".vue", ".svelte"].flatMap((e) => [stem + e, `${p}/index${e}`]), ...STYLE_EXT.flatMap((e) => [p + e, part + e]), part].map(posix).find((f) => there.has(f));
      if (hit) return hit;
    }
    return null;
  };
  const link = (from: string, to: string): void => { if (to !== from) importers.set(to, (importers.get(to) ?? new Set()).add(from)); };
  for (const f of files) {
    const t = text(f);
    for (const to of importTargets(JS.test(f) ? f : `${f}.ts`, t, js)) if (there.has(to)) link(f, to);
    for (const re of [JS_SPEC_RE, MORE_SPECS]) for (const m of t.matchAll(re)) { const to = resolve(f, m[1]!); if (to) link(f, to); }
  }
  return { all, files, importers, text, resolve };
}
/** NOT PROVEN lines for a dependents result. */
export const dependentNotes = (d: Dependents): string[] => [...(d.truncated ? ["reverse-dependent scan hit its byte or time bound: some importers of changed files may not have been tested"] : []), ...(d.dropped ? [`reverse-dependent tests dropped by the ${MAX_DEPENDENT_TESTS}-file cap: ${d.dropped}`] : [])];
