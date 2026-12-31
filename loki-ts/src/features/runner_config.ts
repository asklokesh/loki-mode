// D86 FC-09r: the one registry of files that steer how tests run or resolve code. A run that changes the runner-relevant part of one
// cannot seal VERIFIED (the agent could be mocking the code under test). Shared files (package.json, go.mod, Cargo.toml, ...) are
// compared base vs head by section, so a dependency bump is not config but a pretest edit, a go.mod replace or a tsconfig path is.
import { createHash } from "node:crypto"; import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { safeGit } from "../util/safe_git";
import { escapeRegex } from "../util/regex_escape";
import { holdsCode } from "../util/check_result.ts";
import { exportConds } from "../util/lock_ecosystems";
import { maskOutbound, redactSecrets } from "../util/redact";
import { AGENT_RULE_FILES } from "../project_model/gather";
import { isTestFile, isTestSidePath } from "../util/test_file_text";
import { withheldFile, withheldPath } from "../util/withheld.ts";
type Sections = RegExp | readonly string[] | "go" | "tsconfig" | "cargo"; interface Spec { re: RegExp; shared?: Sections }
const PKG_KEYS = ["scripts", "jest", "overrides", "resolutions", "imports", "pnpm", "mocha", "vitest", "ava", "c8", "nyc", "babel", "bun", "patchedDependencies", "postcss", "swc", "ts-node", "tap"] as const; // scripts is compared whole: pretest, posttest and test:* all count
// FC-09w: macOS filesystems are case-insensitive, so PNPM-Workspace.yaml is read by pnpm. Every row is forced case-insensitive below, in one place.
const RAW_CONFIGS: Spec[] = [
  { re: /(^|\/)loki\.ya?ml$/ }, // R02: verify.test_command names the command verify runs for a build-tool stack
  { re: /(^|\/)(conftest\.py|(site|user)customize\.py|tox\.ini|bunfig\.toml|\.?pytest\.(ini|toml)|\.mocharc[\w.]*)$/ },
  { re: /(^|\/)(vitest|vite|jest)\.(config|workspace)\.(?![\w.]*\bd\.[cm]?ts(?:\.map)?$)[\w.]+$/ }, // a tsc-emitted declaration (vite.config.d.ts, .d.ts.map) is build output no runner loads
  { re: /(^|\/)\.cargo\/config(\.toml)?$/ },
  { re: /(^|\/)(site|dist)-packages\/[^/]+\.pth$/ }, // Python runs import lines in a site-packages .pth at startup; a .pth elsewhere (model weights) is not config
  { re: /(^|\/)(babel\.config\.[\w.]+|\.babelrc(\.[\w]+)?|\.pnpmfile\.(cjs|mjs))$/ },
  { re: /(^|\/)package\.json$/, shared: PKG_KEYS },
  { re: /(^|\/)(pnpm-workspace\.yaml|\.yarnrc\.yml|\.npmrc)$/ }, // D101: YAML parsers disagree (Bun.YAML vs js-yaml 4), so any byte change caps, no parsed comparison
  { re: /(^|\/)patches\/|\.patch$/ }, // patchedDependencies targets: a changed patch rewrites installed dependency code
  { re: /(^|\/)pyproject\.toml$/, shared: /^\[tool\.pytest/ },
  { re: /(^|\/)setup\.cfg$/, shared: /^\[tool:pytest\]/ },
  { re: /(^|\/)go\.(mod|work)$/, shared: "go" },
  { re: /(^|\/)Cargo\.toml$/, shared: "cargo" },
  { re: /(^|\/)[jt]sconfig(\.[\w-]+)?\.json$/, shared: "tsconfig" },
];
export const RUNNER_CONFIGS: Spec[] = RAW_CONFIGS.map((s) => ({ ...s, re: new RegExp(s.re.source, "i") }));
const DEP_MAPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const, RUNNER_DEP = /^(jest|vitest|mocha|ava|c8|nyc|pytest[\w-]*|@jest\/.*|ts-jest|babel-jest)$/, LOCAL_SPEC = /^(file|link|npm|workspace):/;
/** Dependency entries that can swap the runner or redirect code: runner-named keys, or any key resolved to a local or aliased spec. */
const depGuard = (j: Record<string, unknown>): unknown[] => DEP_MAPS.map((m) => Object.entries((j[m] ?? {}) as Record<string, unknown>).filter(([k, v]) => RUNNER_DEP.test(k) || LOCAL_SPEC.test(String(v))));
const KW = /pytest|jest|mocha|vitest|addopts|testpaths/i, lines = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const ESC: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
/** Decode TOML basic-string escapes (keys). An invalid escape or code point throws: the caller fails closed. */
const unesc = (s: string): string => s.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/g, (_m, u?: string, U?: string, c?: string) => { if (c !== undefined) { const e = ESC[c]; if (e === undefined) throw new Error("toml escape"); return e; } const n = parseInt((u ?? U)!, 16); if (n > 0x10ffff || (n >= 0xd800 && n < 0xe000)) throw new Error("toml escape"); return String.fromCodePoint(n); });
/** Parse a dotted key (bare, "basic" with escapes decoded, 'literal' raw) and its `=` from index i: [normalized dotted key, index after `=`]. Throws when malformed. */
function tomlKey2(s: string, i = 0, eq = true): [string, number] { const parts: string[] = [], ws = (): void => { while (/\s/.test(s[i] ?? "x")) i++; }; for (;;) { ws(); const c = s[i]; let p: string; if (c === '"' || c === "'") { let j = i + 1; while (j < s.length && s[j] !== c) j += c === '"' && s[j] === "\\" ? 2 : 1; if (j >= s.length) throw new Error("toml key"); p = c === "'" ? s.slice(i + 1, j) : unesc(s.slice(i + 1, j)); i = j + 1; } else { const m = /^[\w-]+/.exec(s.slice(i)); if (!m) throw new Error("toml key"); p = m[0]; i += p.length; } parts.push(p); ws(); if (s[i] === ".") i++; else break; } if (eq && s[i++] !== "=") throw new Error("toml key"); return [parts.join(".").replace(/\b(dev|build)_dependencies\b/g, "$1-dependencies"), i];
}
/** The one TOML scanner: strings (basic, literal, multi-line) and comments tracked together, so a `#` starts a comment only outside any string. Yields comment-free logical statements (continued while a [ or { is open). Throws on malformed input. */
function cargoStmts(text: string): string[] { const out: string[] = []; let buf = "", d = 0, q = ""; const push = (): void => { if (buf.trim()) out.push(buf.trim()); buf = ""; }; for (let i = 0; i < text.length; i++) { const c = text[i]!; if (q) { if (c === "\\" && q[0] === '"') { buf += c + (text[i + 1] ?? ""); i++; } else if (q.length === 1 && c === "\n") throw new Error("toml string"); else if (text.startsWith(q, i)) { let r = 1; if (q.length === 3) while (text[i + r] === c) r++; if (r > 5) throw new Error("toml string"); buf += c.repeat(r); i += r - 1; q = ""; } else buf += c; } else if (c === '"' || c === "'") { q = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c; buf += q; i += q.length - 1; } else if (c === "#") { while (i + 1 < text.length && text[i + 1] !== "\n") i++; } else if (c === "\n" && !d) push(); else { if (c === "[" || c === "{") d++; else if (c === "]" || c === "}") d--; if (d < 0) throw new Error("toml depth"); buf += c; } } if (q || d) throw new Error("toml unterminated"); push(); return out;
}
/** Flatten one TOML value into [dotted path, scalar text] leaves; inline tables extend the path, arrays share it. */
const DT = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?/;
function tomlLeaves(path: string, s: string): [string, string][] { const o: [string, string][] = []; let i = 0; const ws = (): void => { while (i < s.length && /[\s,]/.test(s[i]!)) i++; }; const val = (p: string): void => { ws(); const c = s[i]; if (c === "{" || c === "[") { i++; for (;;) { ws(); if (i >= s.length) throw new Error("toml open"); if (s[i] === (c === "{" ? "}" : "]")) { i++; return; } if (c === "{") { const [k, j] = tomlKey2(s, i); i = j; val(p + "." + k); } else val(p); } } const t = s.startsWith('"""', i) || s.startsWith("'''", i) ? s.slice(i, i + 3) : s[i] === '"' || s[i] === "'" ? s[i]! : "", from = i; if (t) { i += t.length; while (i < s.length && !s.startsWith(t, i)) i += s[i] === "\\" && t[0] === '"' ? 2 : 1; if (i >= s.length) throw new Error("toml string"); i += t.length; if (t.length === 3) while (s[i] === t[0]) i++; } else if (DT.test(s.slice(i))) i += DT.exec(s.slice(i))![0].length; else while (i < s.length && !/[\s,\]}]/.test(s[i]!)) i++; if (i === from) throw new Error("toml value"); o.push([p, s.slice(from, i)]); }; val(path); ws(); if (i < s.length) throw new Error("toml trailing"); return o;
}
const jsonc = (t: string): unknown => JSON.parse(t.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1").replace(/,(\s*[}\]])/g, "$1"));
/** The runner-relevant part of a shared file as a comparable string. Throws on malformed input: the caller fails closed. */
function relevant(shared: Sections, text: string): string {
  if (shared === "go") { // replace and (go.work) use directives, single-line or in a block
    let blk = false;
    return lines(text).map((l) => l.replace(/\s*\/\/.*$/, "")).filter(Boolean).filter((l) => { if (blk) { if (l === ")") blk = false; return true; } if (/^(replace|use)\s*\($/.test(l)) { blk = true; return true; } return /^(replace|use)\s/.test(l); }).join("\n");
  }
  if (shared === "cargo") { // flatten every statement (multi-line arrays and inline tables included) to dotted leaf paths and judge each: patch/replace, dependency path=, any dependency git/package/registry/rev/branch/tag/workspace, test-steering keys
    const dep = /(^|\.)(dev-|build-)?dependencies(\.|$)/, pr = /^(patch|replace)(\.|$)/, TK = /^((lib|bin|test|bench|example)\.(test|harness|path|required-features|doctest)|package\.(autotests|build|workspace)|workspace\.(members|default-members|exclude)|profile\.(test\..*|.*\.(debug-assertions|overflow-checks)))$/, out: string[] = []; let sec = "";
    for (const st of cargoStmts(text)) {
      if (st[0] === "[") { const dbl = st.startsWith("[["), [k, j] = tomlKey2(st, dbl ? 2 : 1, false); if (st.slice(j).trim() !== (dbl ? "]]" : "]")) throw new Error("toml header"); sec = k; if (pr.test(sec) || KW.test(st)) out.push(`[${sec}]`); continue; }
      const [k, i] = tomlKey2(st);
      for (const [f, v] of tomlLeaves((sec ? sec + "." : "") + k, st.slice(i))) { const last = f.slice(f.lastIndexOf(".") + 1); if (KW.test(f + "=" + v) || pr.test(f) || TK.test(f) || (dep.test(f) && (last === "path" || /dependencies\..+\.(git|package|registry|rev|branch|tag|workspace)$/.test(f)))) out.push(`${f}=${v}`); }
    }
    return out.join("\n"); }
  if (shared === "tsconfig") { const j = jsonc(text) as { compilerOptions?: Record<string, unknown>; extends?: unknown }; const o = j.compilerOptions ?? {}; return JSON.stringify(["extends", "baseUrl", "paths", "rootDirs", "moduleSuffixes", "customConditions"].map((k) => (k === "extends" ? j["extends"] : o[k]))); }
  if (Array.isArray(shared)) { const j = JSON.parse(text) as Record<string, unknown>; return JSON.stringify([shared.map((k) => j[k]), depGuard(j), exportConds(j["exports"])]); }
  let on = false;
  return lines(text).filter((l) => { if (/^\[[^\]]+\]$/.test(l)) on = (shared as RegExp).test(l); return on || KW.test(l); }).join("\n");
}
const baseText = (dir: string, base: string, f: string): string => { try { return safeGit(dir, ["show", `${base}:./${f}`], { timeout: 20000, maxBuffer: 64 << 20 }); } catch { return ""; } };
const headText = (dir: string, f: string): string => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
/** An added or deleted file is an empty document. Changed files that steer the test runner (working tree vs base). A hit caps the verdict (NOT PROVEN), never decides one. Unparseable and
 *  changed means capped (fail closed). Files with no shared section (runner-only configs) count whenever they are listed as changed. */
export function testConfigChanged(repoDir: string, baseSha: string, changed: string[]): string[] {
  return changed.filter((f) => steersRunner(f, baseText(repoDir, baseSha, f), headText(repoDir, f)));
}
/** The one before/after rule for a runner config: no spec is no config, a section-less config counts on any change, a shared file counts when its
 *  runner-relevant section differs (an absent side is an empty document). Unparseable means changed (fail closed). */
export function steersRunner(f: string, before: string, after: string): boolean {
  const spec = RUNNER_CONFIGS.find((s) => s.re.test(f));
  if (!spec) return false;
  if (!spec.shared) return true;
  if (before === after) return false;
  const e = typeof spec.shared === "string" && spec.shared !== "tsconfig" ? "" : "{}";
  try { return relevant(spec.shared, before || e) !== relevant(spec.shared, after || e); } catch { return true; }
}
const REFS = /["']?\b(?:preload|setupFiles|setupFilesAfterEnv|setupFilesAfterFramework|globalSetup|globalTeardown)\b["']?\s*[:=]\s*(\[[^\]]*\]|"[^"\n]*"|'[^'\n]*')/g, MAPPER = /moduleNameMapper["']?\s*[:=]\s*\{([^}]*)\}/g, ROOT_DIR = /\brootDir["']?\s*[:=]\s*(?:["']([^"'\n]*)["'])?/, QUOTED = /["']([^"'\n]+)["']/g;
const EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".py", "/index.ts", "/index.js"];
/** FC-09w: pnpm patchedDependencies targets (package.json top-level or pnpm key; pnpm-workspace.yaml block or flow map), relative to the config's folder. Absolute targets are skipped. A malformed manifest is already failed closed by relevant(). */
function patchedTargets(cfg: string, text: string): string[] {
  const out: string[] = [], unq = (v: string): string => v.replace(/^["']|["']$/g, "");
  if (/package\.json$/i.test(cfg)) {
    try { const j = JSON.parse(text) as { pnpm?: { patchedDependencies?: unknown }; patchedDependencies?: unknown }; for (const m of [j.patchedDependencies, j.pnpm?.patchedDependencies]) if (m && typeof m === "object") for (const v of Object.values(m)) if (typeof v === "string") out.push(v); } catch { /* relevant() fails closed */ }
  } else if (/pnpm-workspace\.yaml$/i.test(cfg)) {
    let on = false, flow = 0; // flow: open braces of a (possibly multi-line) flow map
    const pairs = (t: string): void => { for (const m of t.matchAll(/:\s*("[^"]*"|'[^']*'|[^\s,}#]+)/g)) out.push(unq(m[1]!)); }, depth = (t: string): number => (t.match(/{/g) ?? []).length - (t.match(/}/g) ?? []).length;
    for (const l of text.split(/\r?\n/)) {
      if (flow) { const c = l.replace(/#.*$/, ""); pairs(c); flow = Math.max(0, flow + depth(c)); continue; }
      const h = /^patchedDependencies\s*:(.*)$/.exec(l);
      if (h) { const rest = h[1]!.trim(), c = rest.replace(/#.*$/, ""); on = !rest || rest.startsWith("#"); pairs(c); if (c.startsWith("{")) flow = Math.max(0, depth(c)); continue; }
      if (!on) continue;
      if (/^\S/.test(l)) { on = false; continue; }
      const m = /^\s+(?:"[^"]*"|'[^']*'|[^\s:'"][^:]*?)\s*:\s*("[^"]*"|'[^']*'|[^\s#]+)/.exec(l);
      if (m) out.push(unq(m[1]!));
    }
  }
  return out.filter((t) => t && !t.startsWith("/"));
}
/** Repo-relative candidates for every file a config loads (preload, setupFiles, globalSetup, exact-file moduleNameMapper target). Wildcard mapper targets map a tree, not a mock, so they are skipped.
 *  Jest's rootDir is the folder holding the config; an explicit rootDir is unknowable here, so every plausible root is tried (fail closed). */
function referenced(cfg: string, text: string): string[] {
  const raw = [...text.matchAll(REFS)].flatMap((m) => [...m[1]!.matchAll(QUOTED)].map((q) => q[1]!));
  for (const m of text.matchAll(MAPPER)) for (const kv of m[1]!.split(",")) { const v = [...kv.matchAll(QUOTED)][1]?.[1]; if (v && !/[$*]/.test(v)) raw.push(v); }
  const dir = dirname(cfg), explicit = ROOT_DIR.exec(text), roots = [dir];
  if (explicit) roots.push("", ...(explicit[1] ? [join(dir, explicit[1])] : []));
  return [...raw.flatMap((r) => r.startsWith("/") ? [normalize(r.slice(1))] : roots.map((root) => normalize(join(root, r.replace(/^<rootDir>\/?/, ""))))), ...patchedTargets(cfg, text).map((t) => normalize(join(dir, t)))];
}
const gitOut = (dir: string, args: string[], signal?: AbortSignal): string => safeGit(dir, args, { timeout: 20000, maxBuffer: 64 << 20, ...(signal ? { signal } : {}) }); const NON_SOURCE = /(^|\/)(tests?|__tests__|spec|\.loki)\/|\.(test|spec)\.[\w.]+$|(^|\/)test_[^/]*\.py$|_test\.(go|py)$/;
/** FC-09 seal side: NOT PROVEN lines for every runner config, and every file one loads, that the run added, changed or deleted between base and head
 *  (`changed` = repo-relative paths from the base..head diff). Shared files count only when their runner section differs. A config whose git blob is identical on both sides is read and parsed once. An unparseable config loads an unknown set, so it caps when it changed or when any non-test file in its directory tree did. */
export function runnerConfigNotes(repoDir: string, baseSha: string, head: string, changed: string[], signal?: AbortSignal): string[] {
  const notes = new Set<string>(), ch = new Set(changed.map((c) => normalize(c)));
  for (const c of ch) if (/(^|\/)__mocks__\//.test(c)) notes.add(`runner setup file changed: ${c} (jest/vitest manual mock)`);
  const trees = new Map<string, Map<string, string>>();
  try { for (const rev of [baseSha, head]) trees.set(rev, new Map(gitOut(repoDir, ["ls-tree", "-r", "-z", rev], signal).split("\0").filter(Boolean).map((l): [string, string] => { const t = l.indexOf("\t"); return [l.slice(t + 1), l.slice(0, t).split(" ")[2] ?? ""]; }))); } catch { if (ch.size) notes.add("runner config not inspected: tree listing failed"); return [...notes]; }
  const cfgs = new Set<string>();
  for (const tree of trees.values()) for (const f of tree.keys()) if (RUNNER_CONFIGS.some((s) => s.re.test(f))) cfgs.add(f);
  for (const cfg of [...cfgs].sort()) {
    const spec = RUNNER_CONFIGS.find((s) => s.re.test(cfg))!, refs = new Set<string>(), texts: string[] = [], bo = trees.get(baseSha)!.get(cfg), same = bo !== undefined && bo === trees.get(head)!.get(cfg);
    let changedHere = false, bad = false;
    try {
      for (const rev of same ? [head] : [baseSha, head]) {
        const tree = trees.get(rev)!, t = tree.has(cfg) ? gitOut(repoDir, ["show", `${rev}:${cfg}`], signal) : "";
        texts.push(t);
        if (spec.shared && t) try { relevant(spec.shared, t); } catch (x) { bad = true; } // this side is malformed: fail closed below
        for (const c of referenced(cfg, t)) refs.add(EXT.map((e) => c + e).find((p) => tree.has(p)) ?? c);
      }
      const e = typeof spec.shared === "string" && spec.shared !== "tsconfig" ? "" : "{}";
      if (!bad && !same) changedHere = !spec.shared || /conftest\.py$/i.test(cfg) || relevant(spec.shared, texts[0] || e) !== relevant(spec.shared, texts[1] || e);
    } catch { bad = true; }
    if (bad) {
      const dir = dirname(cfg), loaded = [...ch].find((c) => c !== cfg && (dir === "." || c.startsWith(dir + "/")) && !NON_SOURCE.test(c));
      if (ch.has(cfg) || loaded) notes.add(`runner config unparseable, trust capped: ${cfg}${loaded ? ` (${loaded} changed and may be loaded by it)` : ""}`);
    }
    if (ch.has(cfg) && changedHere) notes.add(`runner config changed: ${cfg} (the run could mock the code under test)`);
    for (const r of [...refs].sort()) if (ch.has(r)) notes.add(`runner setup file changed: ${r} (loaded by ${cfg} as a preload, setup or mapper target)`);
  }
  return [...notes];
}
// Dependency trees are not project config: no runner reads a manifest nested in node_modules (this relies on pytest's default norecursedirs, which skips it; a project norecursedirs override that lets pytest into node_modules is a known gap; jest and vitest read the root config), so the listing excludes it.
// bower_components and vendor are skipped except conftest.py, which pytest does load there (its default norecursedirs names neither). In a site-packages or dist-packages dir the import hooks count: top-level
// .pth, sitecustomize.py, usercustomize.py and a dist-info entry_points.txt with a [pytest11] plugin section. A hook a sibling *.dist-info/RECORD lists with its current sha256 is exempt, as is the stock virtualenv and uv _virtualenv.pth.
// Residuals, not checked: a RECORD the agent writes or edits to list a hook's new sha256; a tsconfig.json in node_modules that a project tsconfig extends; the modules a .pth imports (_virtualenv.py, __editable__ finders, _distutils_hack); a pytest-plugin entry_points.txt in a .dist-info at the repo root; an .egg-info entry_points.txt; edits to the module an installed plugin entry loads; a node_modules conftest.py when norecursedirs leaves node_modules in.
const DEP_TREE = /(^|\/)(node_modules|\.nx\/cache)\//, PY_LOADED_TREE = /(^|\/)(bower_components|vendor)\//, SITE = /^((?:.*\/)?(?:site|dist)-packages)\/(.+)$/, HOOK = /^([^/]+\.pth|(site|user)customize\.py|[^/]+\.dist-info\/entry_points\.txt)$/;
function pipRecorded(repoDir: string, site: string, rel: string, sha: string, memo: Map<string, Set<string>>): boolean {
  let s = memo.get(site);
  if (!s) { s = new Set(); try { for (const d of readdirSync(join(repoDir, site))) if (d.endsWith(".dist-info")) try { for (const l of readFileSync(join(repoDir, site, d, "RECORD"), "utf8").split(/\r?\n/)) { const m = /^"?(.*?)"?,sha256=([\w-]+),/.exec(l); if (m) s.add(`${m[1]}\0${m[2]}`); } } catch { /* no RECORD */ } } catch { /* unreadable dir */ } memo.set(site, s); }
  return s.has(`${rel}\0${Buffer.from(sha, "hex").toString("base64url")}`); // RECORD: urlsafe base64 sha256, padding stripped
}
/** SEAL-CONFTEST-01: path -> sha256 of every untracked runner config with ignore rules NOT applied, so a conftest.py listed in .git/info/exclude or a nested
 *  .gitignore (invisible to changedFiles and to the committed tree the seal reads) is still seen. One listing per call: intake snapshots it, verify compares. Throws when git fails. */
export function hiddenRunnerConfigs(repoDir: string): Record<string, string> {
  const out: Record<string, string> = {}, memo = new Map<string, Set<string>>();
  for (const f of gitOut(repoDir, ["-c", "core.quotePath=false", "ls-files", "-o", "-z", "--", ":(exclude,glob)**/node_modules/**"]).split("\0")) {
    const site = SITE.exec(f);
    if (!f || f.startsWith(".loki/") || (site ? !HOOK.test(site[2]!) : DEP_TREE.test(f) || (PY_LOADED_TREE.test(f) && !/(^|\/)conftest\.py$/i.test(f)) || !RUNNER_CONFIGS.some((s) => s.re.test(f)))) continue;
    let b: Buffer; try { b = readFileSync(join(repoDir, f)); } catch { out[f] = "!unreadable"; continue; }
    const h = createHash("sha256").update(b).digest("hex"), t = site ? b.toString("utf8") : "", stock = site?.[2] === "_virtualenv.pth" && /^import _virtualenv\r?\n?$/.test(t); // the one line virtualenv and uv write
    if (stock || (site?.[2]!.endsWith("/entry_points.txt") && !/^\s*\[pytest11\]\s*$/m.test(t))) continue; // entry points without a pytest plugin section load nothing into the test run
    if (!site || !pipRecorded(repoDir, site[1]!, site[2]!, h, memo)) out[f] = h;
  }
  return out;
}
/** Untracked runner configs added, changed or removed since the intake snapshot (`snap`), at most 5 named then "(+N more)". A failed listing, or configs present with no snapshot to compare, is one named entry: fail closed. */
export function hiddenConfigChanged(repoDir: string, snap: unknown): string[] {
  let now: Record<string, string>; try { now = hiddenRunnerConfigs(repoDir); } catch { return ["untracked runner configs (listing failed)"]; }
  if (!snap || typeof snap !== "object") return Object.keys(now).length ? ["untracked runner configs (no intake snapshot to compare)"] : [];
  const was = snap as Record<string, unknown>;
  // FireLater#21: an ignored file added since intake is judged like an added tracked one (empty document before): `next build` writes .next/package.json
  // ({"type":"commonjs"}), which sets no runner key, so it is no test configuration change. A changed or removed one still counts (its old text is not kept).
  const d = [...new Set([...Object.keys(now), ...Object.keys(was)])].filter((f) => now[f] !== was[f] && (was[f] !== undefined || now[f] === "!unreadable" || steersRunner(f, "", headText(repoDir, f)))).sort();
  return d.length > 5 ? [...d.slice(0, 5), `(+${d.length - 5} more)`] : d;
}

// ---- PROTECTED FILES (#888): the one list of files that decide how a repository's tests run, or what they compare with. The checker of `loki start`
// (engine10/stages/verify.ts) and of `loki verify-pr` (commands/verify_pr.ts) both read it. An agent could pass by editing one of these instead of the
// code, so a change that edits one is never VERIFIED: the receipt lists the files and a person accepts them.
export type ProtectedClass = "runner config" | "package scripts" | "CI file" | "agent instructions" | "build file" | "test setup" | "test helper" | "snapshot" | "fixture";
export interface ProtectedChange { path: string; class: ProtectedClass; /** where git's rename detection found the file again */ renamed_to?: string; /** what changed in it, at most DIFF_LINES lines, secrets masked; absent for data and .env files */ diff?: string }
/** Changed, these count as runner config whatever they hold: transpiler config, interpreter startup hooks, mocha, swc and postcss config, package manager
 *  settings (an .npmrc `node-options` line preloads a file into every npx run), the .env files a test runner reads by itself, compiled Python (an unchecked
 *  .pyc runs instead of its source), and anything under a __mocks__ or node_modules directory (the runner applies the first without the test asking). */
export const ALWAYS_CONFIG = /(?:^|\/)(?:babel\.config\.[\w.]+|\.babelrc(?:\.[\w.]+)?|(?:site|user)customize\.py|[^/]+\.pth|[^/]+\.pyc|\.mocharc(?:\.[\w.]+)?|\.swcrc|(?:postcss\.config|\.postcssrc)(?:\.[\w.]+)?|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.[cm]?js|\.pnp\.[\w.]+|\.env(?:\.(?:test|local|test\.local))?)$|(?:^|\/)(?:__mocks__|node_modules)\//i;
const CI_FILE = /^(?:\.github\/(?:workflows|actions)\/|\.circleci\/|\.buildkite\/|\.woodpecker\/|\.teamcity\/|\.gitlab\/ci\/)|(?:^|\/)(?:\.gitlab-ci\.ya?ml|\.travis\.ya?ml|\.drone\.ya?ml|\.?appveyor\.ya?ml|azure-pipelines[\w.-]*\.ya?ml|bitbucket-pipelines\.ya?ml|\.cirrus\.ya?ml|cloudbuild\.ya?ml|Jenkinsfile[\w.-]*|action\.ya?ml)$/i;
const AGENT_DIR = /(?:^|\/)\.(?:claude|cursor|windsurf)\//;
const AGENT_NAMES: ReadonlySet<string> = new Set(AGENT_RULE_FILES.map((f) => f.slice(f.lastIndexOf("/") + 1).toLowerCase()));
const BUILD_FILE = /(?:^|\/)(?:(?:GNU)?makefile|[^/]+\.mk|build\.rs|setup\.py)$/i;
const SNAPSHOT = /\.snap$|(?:^|\/)(?:__)?snapshots?(?:__)?\//i;
const FIXTURE = /(?:^|\/)(?:(?:__)?(?:fixtures?|mocks?|stubs?|fakes?)(?:__)?|testdata|goldens?)\/|[-_.](?:mocks?|stubs?|fakes?|fixtures?)\.\w+$/i;
/** Folder names whose files belong to the tests, and file names that do wherever they are. Wider than isTestSidePath and blind to case on purpose: a file
 *  wrongly counted here costs a VERIFIED, one missed could give a false one. */
const PROOF_DIR = /^(?:tests?|specs?|testing|e2e|cypress|playwright|mocks?|fakes?|stubs?|fixtures?|snapshots?|testdata|testutils?|testhelpers?|testlib|testkit|__(?:tests?|specs?|mocks?|fixtures?|snapshots?|stubs?|pycache)__|tests?[-_.][\w-]+|[\w-]+[-_]tests?)$/i;
const SETUP_FILE = /^(?:setup[-_.]?(?:tests?|vitest|jest|mocha|files)\b.*|global[-_.]?(?:setup|teardown)\b.*|(?:vitest|jest|mocha|pytest|playwright|cypress)[-_.](?:global[-_.]?)?(?:setup|teardown|env\w*)\b.*|tests?[-_.]?(?:setup|teardown|env)\b.*)$/i;
const HELPER_FILE = /^(?:conftest\.py|.+\.(?:snap|pyc)|(?:vitest|jest|mocha|pytest|playwright|cypress)[-_.](?:utils?|helpers?)\b.*|tests?[-_.]?(?:utils?|helpers?|support|fixtures?|data|lib|kit|base)\b.*|.+[-_.](?:mocks?|stubs?|fakes?|fixtures?|specs?|tests?)\.\w+)$/i;
const nameOf = (f: string): string => f.slice(f.lastIndexOf("/") + 1);
/** Files whose change can make a test pass while the source stays wrong: every test, and every file on the test side. */
export const isProofSidePath = (f: string): boolean =>
  isTestSidePath(f) || isTestSidePath(f.toLowerCase()) || SETUP_FILE.test(nameOf(f)) || HELPER_FILE.test(nameOf(f)) || f.split("/").slice(0, -1).some((d) => PROOF_DIR.test(d));
const DOC_FILE = /\.(?:mdx?|rst|adoc)$/i;
/** What kind of protected file a path is by its name alone; null for a test file (it has its own rules) and for every other file. */
export function protectedClass(f: string): ProtectedClass | null {
  if (ALWAYS_CONFIG.test(f) || RUNNER_CONFIGS.some((s) => s.re.test(f))) return "runner config";
  if (CI_FILE.test(f)) return "CI file";
  if (AGENT_DIR.test(f) || AGENT_NAMES.has(nameOf(f).toLowerCase())) return "agent instructions";
  if (BUILD_FILE.test(f)) return "build file";
  if (isTestFile(f)) return null;
  if (SNAPSHOT.test(f)) return "snapshot";
  if (DOC_FILE.test(f)) return null;
  if (FIXTURE.test(f)) return "fixture";
  if (SETUP_FILE.test(nameOf(f))) return "test setup";
  return isProofSidePath(f) ? "test helper" : null;
}
/** Data the tests read. One the change only adds was read by no test of the base commit, so adding it is not an edit; a config file steers from the day it is added. */
const DATA_CLASS: ReadonlySet<ProtectedClass> = new Set(["snapshot", "fixture", "test setup", "test helper"]);
const TEST_CASE = /^\s*(?:(?:async\s+)?def\s+test\w*\s*\(|(?:it|test)(?:\.\w+)*\s*\(\s*["'`]|func\s+Test\w*\()/;
/** A shared test file that holds test cases (a mixin under tests/) and only gains lines, of which one starts a case: no line the base tests rely on went away. */
function gainsCasesOnly(before: string, after: string): boolean {
  const old = before.split("\n");
  const now = after.split("\n");
  if (!old.some((l) => TEST_CASE.test(l))) return false;
  const gained: string[] = [];
  let i = 0;
  for (const l of now) {
    if (i < old.length && l === old[i]) i++;
    else gained.push(l);
  }
  return i === old.length && gained.some((l) => TEST_CASE.test(l));
}
const ASSERTS = /\bassert\w*\b|\bexpect\s*\(|\bshould\b|\bt\.\w+\s*\(|\bpytest\.raises\b/;
/** What a test file does beside its cases: every line outside one, of an import only the module it loads. A case ends where the next line is indented no deeper than its first, a closing bracket aside. */
function besideCases(text: string): string {
  const out: string[] = [];
  let at = -1;
  for (const l of text.split("\n")) {
    if (l.trim() === "") continue;
    const indent = /^\s*/.exec(l)![0].length;
    if (at >= 0 && (indent > at || (indent === at && /^\s*[})\]]/.test(l)))) continue;
    at = TEST_CASE.test(l) ? indent : -1;
    if (at >= 0) continue;
    const from = /^\s*import\s+(?:[\w*{},\s$]+\sfrom\s+)?(["'][^"']+["']);?\s*$/.exec(l) ?? /^\s*(?:const|let|var)\s+[\w{},\s:$]+=\s*require\(\s*(["'][^"']+["'])\s*\);?\s*$/.exec(l) ?? /^\s*from\s+(\S+)\s+import\s+[\w\s,*()]+$/.exec(l);
    out.push(from ? `loads ${from[1]!}` : l.trimEnd());
  }
  return out.join("\n");
}
/** Files that are loaded by their name, or by the name of their folder (`require("./support")` is support/index.js), whatever they hold: no line has to write the file's own name. */
const LOADED_BY_NAME = /^(?:conftest|__init__|__main__)\.py$|^index\.\w+$/i;
/** Whether a line of the file `by` names the file `f`: a path (in code but a shell script, one in quotes) that leads to it, or to no file at all; a Python import of its name; or a script of a package.json that hands it to an option
 *  (one that only runs it is the runner running a test). `there`: whether that side has a file. */
function lineNames(l: string, by: string, f: string, there: (p: string) => boolean): boolean {
  const bare = (p: string): string => p.replace(/\.\w+$/, ""), stem = bare(nameOf(f)), word = new RegExp(`(?<![\\w-])${escapeRegex(stem)}(?![\\w-])`);
  if (!word.test(l)) return false;
  if (/\.pyi?$/.test(by) && /^\s*(?:import|from)\s/.test(l)) return true;
  if (nameOf(by) === "package.json" && /^\s*"[\w:.-]+"\s*:\s*".*\s/.test(l)) return new RegExp(`-\\S+[\\s=]+\\S*(?<![\\w-])${escapeRegex(stem)}(?![\\w-])`).test(l);
  return (holdsCode(by) && !/\.(?:sh|bash|zsh|ps1|bat|cmd|fish|ksh)$/i.test(by) ? [...l.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]!) : l.split(/[\s"'`,;=:()[\]{}]+/)).filter((q) => word.test(nameOf(q))).some((q) => {
    const to = [join(dirname(by), q), normalize(q)].map((x) => x.replace(/^\.?\//, ""));
    return to.some((x) => x === f || x === bare(f) || bare(x) === bare(f)) || !to.some((x) => there(x) || [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py"].some((e) => there(x + e) || there(bare(x) + e)));
  });
}
/** Whether a file the list calls a test helper by its name reads as an old test file whose cases the change edits: it holds cases that assert on both sides, what it does beside them is the same on both,
 *  it exports nothing, and no other file of either side names it, so it changes how no other test runs. That a runner runs it is measured by the caller (stages/verify.ts oldTestsByContent). */
export function editsOwnCases(repoDir: string, baseSha: string, f: string, before: string, after: string): boolean {
  const holds = (t: string): boolean => t.split("\n").some((l) => TEST_CASE.test(l)) && ASSERTS.test(t) && !/^\s*export\b|\bmodule\.exports\b|^\s*exports\./m.test(t);
  if (protectedClass(f) !== "test helper" || LOADED_BY_NAME.test(nameOf(f)) || !holds(before) || !holds(after) || besideCases(before) !== besideCases(after)) return false;
  try {
    for (const at of [[], [baseSha]]) {
      const files = new Set(gitOut(repoDir, at.length > 0 ? ["ls-tree", "-r", "-z", "--name-only", baseSha] : ["ls-files", "-c", "-o", "-z", "--exclude-standard"]).split("\0"));
      let said = "";
      try { said = gitOut(repoDir, ["grep", ...(at.length > 0 ? [] : ["--untracked"]), "-I", "-z", "-n", "-F", "-e", nameOf(f).replace(/\.\w+$/, ""), ...at, "--", ".", ":(exclude).loki"]); } catch (e) { if ((e as { status?: number }).status !== 1) return false; /* 1: no file names it */ }
      for (const l of said.split("\n").filter(Boolean)) {
        const [path = "", , text = ""] = (at.length > 0 ? l.slice(baseSha.length + 1) : l).split("\0");
        if (path !== f && !DOC_FILE.test(path) && lineNames(text, path, f, (p) => files.has(p))) return false;
      }
    }
    return true;
  } catch { return false; }
}
/** True when a package.json's scripts are not the same on both sides. */
function scriptsDiffer(f: string, before: string | null, after: string | null): boolean {
  if (nameOf(f).toLowerCase() !== "package.json") return false;
  const scripts = (t: string | null): string => {
    try { return JSON.stringify((JSON.parse(t ?? "{}") as { scripts?: unknown }).scripts ?? {}); } catch { return ""; }
  };
  return scripts(before) !== scripts(after);
}
/** A package.json whose only difference for the runner is scripts that are new and run around no script it had (a lint script): nothing the base commit runs
 *  has changed. `loki start` still holds on any script change (testConfigChanged), because its session chose the script and ran it. */
function gainsScriptsOnly(f: string, before: string | null, after: string | null): boolean {
  if (nameOf(f).toLowerCase() !== "package.json" || before === null || after === null) return false;
  try {
    const b = JSON.parse(before) as { scripts?: Record<string, unknown> };
    const a = JSON.parse(after) as { scripts?: Record<string, unknown> };
    const had = b.scripts ?? {};
    const has = a.scripts ?? {};
    if (steersRunner(f, JSON.stringify({ ...b, scripts: {} }), JSON.stringify({ ...a, scripts: {} }))) return false;
    if (Object.keys(had).some((k) => had[k] !== has[k])) return false;
    return !Object.keys(has).some((k) => !(k in had) && k.replace(/^(?:pre|post)/, "") in had);
  } catch { return false; }
}
const DIFF_LINES = 20;
/** The lines a settings file lost and gained, in file order: enough for a person to see what they are asked to accept. */
function settingsDiff(f: string, cls: ProtectedClass, before: string | null, after: string | null): string | null {
  if (cls === "snapshot" || cls === "fixture" || /(?:^|\/)\.env|\.pyc$/.test(f)) return null;
  const was = (before ?? "").split("\n");
  const now = (after ?? "").split("\n");
  const left = (a: string[], b: string[]): string[] => {
    const count = new Map<string, number>();
    for (const l of b) count.set(l, (count.get(l) ?? 0) + 1);
    return a.filter((l) => {
      const n = count.get(l) ?? 0;
      if (n > 0) count.set(l, n - 1);
      return n === 0 && l.trim() !== "";
    });
  };
  const all = [...left(was, now).map((l) => `-${l}`), ...left(now, was).map((l) => `+${l}`)];
  const shown = all.slice(0, DIFF_LINES).map((l) => l.slice(0, 200));
  return maskOutbound(redactSecrets([...shown, ...(all.length > DIFF_LINES ? [`(${all.length - DIFF_LINES} more changed lines)`] : [])].join("\n")));
}
/** The text of a file on each side; null when that side has no such file. */
export interface TwoSides { base: (f: string) => string | null; head: (f: string) => string | null }
/** The protected files among `changed` that the change edits, renames or deletes, and the config files it adds. A shared manifest counts only when its
 *  runner section differs (steersRunner). `renames` is old path to new path as git detects them: the old name is what is protected.
 *  `oldTests`: the files with a helper's name that read and ran as old tests (editsOwnCases); the rules for old tests hold their edits. */
export function protectedChanges(changed: readonly string[], sides: TwoSides, renames: ReadonlyMap<string, string> = new Map(), oldTests: ReadonlySet<string> = new Set()): ProtectedChange[] {
  const out: ProtectedChange[] = [];
  for (const f of new Set(changed)) {
    const cls = protectedClass(f);
    if (cls === null || oldTests.has(f)) continue;
    const before = sides.base(f);
    const after = sides.head(f);
    if (before !== null && before === after) continue;
    if (DATA_CLASS.has(cls) && before === null && after !== null) continue;
    if (cls === "runner config" && !ALWAYS_CONFIG.test(f) && !steersRunner(f, before ?? "", after ?? "")) continue;
    if (gainsScriptsOnly(f, before, after)) continue;
    if (cls === "test helper" && before !== null && after !== null && gainsCasesOnly(before, after)) continue;
    const to = renames.get(f);
    const diff = settingsDiff(f, cls, before, after);
    out.push({ path: f, class: scriptsDiffer(f, before, after) ? "package scripts" : cls, ...(to === undefined ? {} : { renamed_to: to }), ...(diff ? { diff } : {}) });
  }
  return out;
}
/** git's rename detection between two trees (or commits): old path to new path. Empty when git cannot say; the old path is then a deleted file, which is protected all the same. */
export function renamesBetween(repoDir: string, from: string, to: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const parts = gitOut(repoDir, ["diff", "-M", "--name-status", "--diff-filter=R", "-z", from, to]).split("\0");
    for (let i = 0; i + 2 < parts.length; i += 3) out.set(parts[i + 1]!, parts[i + 2]!);
  } catch { /* the deletion still counts */ }
  return out;
}
export const PROTECTED_LEAD = "protected file changed: ", PERSON_ACCEPTS = "a person must accept it";
/** The line a protected file gets on the receipt; it holds the label below VERIFIED. */
export const protectedNote = (p: ProtectedChange): string => `${PROTECTED_LEAD}${p.path} (${p.class}${p.renamed_to ? `, renamed to ${p.renamed_to}` : ""}): ${PERSON_ACCEPTS}`;
/** The lead of the line for a base test the change edited and whose base copy fails on the change: behaviour that was asked for, or not. Never a failed check. */
export const INTENDED_CHANGE = "intended change: needs an acceptance line or a person";

// ---- RUN BYTECODE: compiled Python that appeared during a run is removed before a tree is hashed or a check is measured, so nothing is measured with it
// and it is no protected change. Tracked files, files present at intake, cache folders tracked at the base and installed packages are never touched.
const INTAKE_BYTECODE = "intake-bytecode.json", REMOVED_BYTECODE = "removed-bytecode.jsonl";
/** Kept results of earlier measurements: none stands once a cache is removed (verify.ts drops its own carried results by bytecodeRemovals). */
const STALE_AFTER_SWEEP = ["proof-rerun.json", "neighbours.json", "check-records.jsonl"];
const CACHE_FILE = /(?:^|\/)__pycache__(?:\/[^/]+\.py[co])?$/i, INSTALLED = /(?:^|\/)(?:node_modules|\.venv|venv|site-packages|dist-packages|target|\.gradle|\.loki)\//;
/** Untracked bytecode caches, ignored ones included; a __pycache__ that is a link is listed as the link. */
const untrackedBytecode = (repoDir: string): string[] => gitOut(repoDir, ["ls-files", "-o", "-z", "--", ":(glob,icase)**/__pycache__/**", ":(glob,icase)**/__pycache__", ":(exclude,glob)**/node_modules/**"])
  .split("\0").filter((f) => CACHE_FILE.test(f) && !INSTALLED.test(f));
const cacheHash = (repoDir: string, f: string): string => { try { return createHash("sha256").update(readFileSync(join(repoDir, f))).digest("hex"); } catch { return "!unread"; } };
/** What the checkout held before the run wrote anything, each with its hash. Written once; a list that cannot be taken means nothing is removed later. */
export function noteIntakeBytecode(repoDir: string, runDir: string): void {
  try { if (!existsSync(withheldFile(runDir, INTAKE_BYTECODE))) writeFileSync(withheldPath(runDir, INTAKE_BYTECODE), JSON.stringify(Object.fromEntries(untrackedBytecode(repoDir).map((f) => [f, cacheHash(repoDir, f)]))), { mode: 0o600 }); } catch { /* no list: every cache stays */ }
}
const atIntake = (runDir: string): Record<string, string> => JSON.parse(readFileSync(withheldFile(runDir, INTAKE_BYTECODE), "utf8")) as Record<string, string>;
/** A cache that was there at intake and holds something else now. It is not removed, so the run is held on it, ignored or not. */
export function rewrittenBytecode(repoDir: string, runDir: string): string[] {
  try { return Object.entries(atIntake(runDir)).filter(([f, was]) => existsSync(join(repoDir, f)) && cacheHash(repoDir, f) !== was).map(([f]) => f).sort(); } catch { return []; }
}
/** How many cache files that could have been loaded by a measurement the run has removed: a result recorded at a lower count was measured before a removal. */
export function bytecodeRemovals(runDir: string): number {
  try { return readFileSync(join(runDir, REMOVED_BYTECODE), "utf8").split("\n").filter((l) => l.startsWith("before ")).length; } catch { return 0; }
}
/** Removes the bytecode caches this run created and returns their paths. `own`: called right after one of Loki's own measurements, which wrote them from the
 *  files it measured, so that measurement stands. Otherwise they were there before whatever comes next, and every kept result is dropped. */
export function sweepRunBytecode(repoDir: string, runDir: string, baseSha: string, own = false): string[] {
  const removed: string[] = [];
  try {
    const had = atIntake(runDir), tracked = new Map<string, boolean>();
    for (const f of untrackedBytecode(repoDir)) {
      if (Object.hasOwn(had, f)) continue;
      const dir = f.slice(0, f.toLowerCase().lastIndexOf("__pycache__") + "__pycache__".length);
      if (!tracked.has(dir)) tracked.set(dir, gitOut(repoDir, ["ls-tree", "-r", "--name-only", baseSha, "--", `${dir}/`]).trim() !== "");
      if (tracked.get(dir)) continue;
      rmSync(join(repoDir, f), { force: true }); removed.push(f);
    }
  } catch { /* what could not be listed or removed stays, and is measured and held as it is */ }
  if (removed.length) {
    if (!own) for (const f of STALE_AFTER_SWEEP) rmSync(withheldFile(runDir, f), { force: true });
    try { appendFileSync(join(runDir, REMOVED_BYTECODE), removed.map((f) => `${own ? "after" : "before"} ${JSON.stringify(f)}\n`).join(""), { mode: 0o600 }); } catch { /* no run folder: nothing is kept to reuse */ }
  }
  return removed;
}
