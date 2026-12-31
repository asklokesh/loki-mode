// Reads the packages out of dependency files, for the scan for known holes only. New file: util/lock_ecosystems.ts owns which lockfile belongs to which
// tool, and no file reads what one holds. Small readers of our own, one per format; a file that cannot be read in full says so and is never an empty one.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { listProjectFiles, safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { goPrivate, hostOf, PUBLIC_HOSTS, readGoEnv, userConfigPrivate } from "./supply_guard.ts";

export type Ecosystem = "npm" | "PyPI" | "Go" | "crates.io";
/** One file. text null: it is there and could not be read (binary, too large, no access), so it is never taken for an empty one. */
export interface LockText { path: string; text: string | null }
export type Origin = "public" | "private" | "unknown";
export interface Pkg { ecosystem: Ecosystem; name: string; version: string; file: string; direct: boolean | null; dev: boolean | null; /** the direct packages that bring it in */ via: string[]; origin: Origin }
/** ecosystem null: one Loki does not read at all. withheld: names in this file that sendable() keeps back; more than 0 makes it partial. */
export interface FileRead { path: string; ecosystem: Ecosystem | null; state: "read" | "partial" | "unread"; why: string; packages: number; withheld: number }
export interface PrivateNames { isPrivate(e: Ecosystem, name: string): boolean; send_unknown: boolean }

const MAX_FILE_BYTES = 32 * 1024 * 1024, MAX_FILES = 2000, VIA_CAP = 20, VIA_WORK = 2e7;
const ECO_KEY: Record<Ecosystem, string> = { npm: "npm", PyPI: "pypi", "crates.io": "cargo", Go: "go" };
const normPy = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, "-");
const nameKey = (e: Ecosystem, n: string): string => (e === "PyPI" ? normPy(n) : n.toLowerCase());

// ---- what leaves the machine -------------------------------------------------------------------------------------------------
/** A source address on a public registry. */
const isPublicUrl = (u: string): boolean => {
  const url = u.trim().replace(/^(?:registry|sparse)\+/, "");
  return url === "https://github.com/rust-lang/crates.io-index" || (/^https?:\/\//i.test(url) && PUBLIC_HOSTS.has(hostOf(url)));
};
const srcOf = (u: string): Src => (isPublicUrl(u) ? "public" : "other");
const readSmall = (p: string): string => { try { return statSync(p).size <= 1024 * 1024 ? readFileSync(p, "utf8") : ""; } catch { return ""; } };

interface Hints { npmAll: boolean; npmScopes: Set<string>; pypiAll: boolean }
/** Registry settings kept where userConfigPrivate does not look: yarn, bun, pnpm, uv, poetry and pdm files in each of `dirs` and in the home folder, and their
 *  environment names. An address that is not public (one Loki cannot resolve, such as ${NAME}, is not) makes every name of the ecosystem private, a scope
 *  line only its own scope. A settings file that names a registry and cannot be parsed counts as private. */
function registryHints(dirs: readonly string[], env: NodeJS.ProcessEnv): Hints {
  const out: Hints = { npmAll: false, npmScopes: new Set(), pypiAll: false }, home = env["HOME"] ?? "", conf = env["XDG_CONFIG_HOME"] || (home ? join(home, ".config") : "");
  const urls = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(urls) : isObj(v) ? urls(v["url"]) : []);
  const moved = (v: unknown): boolean => urls(v).some((u) => u.trim() !== "" && !isPublicUrl(u));
  const npm = (scope: string, v: unknown): void => { if (moved(v)) { if (scope === "") out.npmAll = true; else out.npmScopes.add(`@${scope.replace(/^@/, "")}`); } };
  const rc = (t: string): void => { for (const l of t.split("\n")) { const m = /^\s*["']?(?:(@[^:\s"']+):)?registry["']?[\s=]+["']?([^"'\s]+)/.exec(l); if (m) npm(m[1] ?? "", m[2]); } };
  const yarnrc = (t: string): void => { const y = parseYaml(t); npm("", y["npmRegistryServer"]); for (const [s, v] of Object.entries(yMap(y["npmScopes"]))) npm(s, yMap(v)["npmRegistryServer"]); };
  const pnpmws = (t: string): void => { for (const [s, v] of Object.entries(yMap(parseYaml(t)["registries"]))) npm(s === "default" ? "" : s, v); };
  const bunfig = (t: string): void => { const i = tObj(parseToml(t)["install"]); npm("", i["registry"]); for (const [s, v] of Object.entries(tObj(i["scopes"]))) npm(s, v); };
  const uvOf = (u: Tt): boolean => [u, tObj(u["pip"])].some((x) => ["index", "index-url", "extra-index-url"].some((k) => moved(x[k])) || urls(x["find-links"]).some((l) => /^https?:/i.test(l) && !isPublicUrl(l)));
  const uv = (t: string): void => { if (uvOf(parseToml(t))) out.pypiAll = true; };
  const pyp = (t: string): void => { const tool = tObj(parseToml(t)["tool"]); if (uvOf(tObj(tool["uv"])) || ["poetry", "pdm"].some((k) => moved(tObj(tool[k])["source"]))) out.pypiAll = true; };
  const read = (path: string, eco: "npm" | "pypi", f: (t: string) => void): void => {
    const t = path === "" ? "" : readSmall(path);
    if (t !== "") try { f(lf(t)); } catch { if (/regist|index|source/i.test(t)) { if (eco === "npm") out.npmAll = true; else out.pypiAll = true; } }
  };
  const at = (d: string, ...p: string[]): string => (d === "" ? "" : join(d, ...p));
  for (const d of [...dirs, home]) { read(at(d, ".yarnrc"), "npm", rc); read(at(d, ".yarnrc.yml"), "npm", yarnrc); }
  for (const d of dirs) { read(join(d, "pnpm-workspace.yaml"), "npm", pnpmws); read(join(d, "bunfig.toml"), "npm", bunfig); read(join(d, "uv.toml"), "pypi", uv); read(join(d, "pyproject.toml"), "pypi", pyp); }
  read(at(home, ".bunfig.toml"), "npm", bunfig); read(at(conf, "uv", "uv.toml"), "pypi", uv);
  for (const p of [at(conf, "pnpm", "rc"), at(home, "Library", "Preferences", "pnpm", "rc")]) read(p, "npm", rc);
  for (const [k, v] of Object.entries(env)) {
    if (!v) continue;
    if (/^p?npm_config_userconfig$/i.test(k)) read(v, "npm", rc);
    const s = /^p?npm_config_(@[^:]+):registry$/i.exec(k);
    if (s) npm(s[1]!, v); else if (/^(?:p?npm_config_registry|yarn_npm_registry_server|yarn_registry|bun_config_registry)$/i.test(k)) npm("", v);
    if (/^UV_(?:DEFAULT_INDEX|INDEX|INDEX_URL|EXTRA_INDEX_URL)$/.test(k) && moved(v.split(/\s+/).map((u) => u.replace(/^[\w-]+=/, "")))) out.pypiAll = true;
  }
  return out;
}

/** The user's own registry settings (in the repository's folder and in every folder that holds a dependency file, and those above it) and the Go tool's, `go env -w`
 *  values included (hence async), plus the organisation's prefixes. rule null: no prefixes, unknown not sent.
 *  userConfigPrivate and goPrivate (supply_guard.ts) name the ecosystems npm, pypi, go, cargo. o.goEnv: a fixture's answer in place of `go env`. */
export async function privateNames(repoDir: string, env: NodeJS.ProcessEnv, rule: { private_prefixes: string[]; send_unknown: boolean } | null, o?: { goEnv?: Record<string, string> }): Promise<PrivateNames> {
  const goEnv = o?.goEnv ?? (await readGoEnv(repoDir, env));
  const prefixes = (rule?.private_prefixes ?? []).map((p) => p.trim()).filter((p) => p !== "");
  const dirs = new Set([repoDir]);
  for (const p of depPaths(repoDir, null) ?? []) for (let d = dirname(p); d !== "."; d = dirname(d)) { if (dirs.has(join(repoDir, d))) break; dirs.add(join(repoDir, d)); }
  const hints = registryHints([...dirs], env), memo = new Map<string, boolean>();
  const set = [...dirs].filter((d) => d === repoDir || [".npmrc", "pip.conf", join(".cargo", "config.toml"), join(".cargo", "config")].some((f) => existsSync(join(d, f))));
  const byConfig = (e: Ecosystem, name: string): boolean => {
    const scope = e === "npm" && name.startsWith("@") ? name.split("/")[0]! : "";
    const key = `${e}|${scope}`, hit = memo.get(key);
    if (hit !== undefined) return hit;
    let v = set.some((d) => userConfigPrivate(ECO_KEY[e], d, env, goEnv, e === "npm" ? name : ""));
    if (e === "npm") v = v || hints.npmAll || (scope !== "" && hints.npmScopes.has(scope));
    if (e === "PyPI") v = v || hints.pypiAll;
    memo.set(key, v);
    return v;
  };
  return {
    send_unknown: rule?.send_unknown === true,
    isPrivate(e, name) {
      const k = nameKey(e, name);
      if (prefixes.some((p) => k.startsWith(nameKey(e, p)))) return true;
      if (e === "Go") return userConfigPrivate("go", repoDir, env, goEnv) || goPrivate({ ecosystem: "go", name, version_spec: "", registry: "" }, { ...env, ...goEnv });
      return byConfig(e, name);
    },
  };
}
/** public, or unknown with send_unknown on; never private. */
export function sendable(p: Pick<Pkg, "ecosystem" | "name" | "origin">, priv: PrivateNames): boolean {
  if (p.origin === "private" || priv.isPrivate(p.ecosystem, p.name)) return false;
  return p.origin === "public" || (p.origin === "unknown" && priv.send_unknown);
}

// ---- the files ---------------------------------------------------------------------------------------------------------------
type Kind = "npm-lock" | "pnpm" | "yarn" | "bun" | "bun-bin" | "uv" | "poetry" | "cargo-lock" | "requirements" | "go-mod" | "go-sum" | "package-json" | "pyproject" | "cargo-toml" | "pipfile" | "other";
const OTHER_NAMES = /^(Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|packages\.lock\.json|packages\.config|Directory\.Packages\.props|[^/]+\.csproj|setup\.py|environment\.ya?ml|pdm\.lock|pylock(\.[^/]+)?\.toml|deno\.lock|mix\.lock|pubspec\.lock|Podfile\.lock|Package\.resolved)$/;
const KINDS: [RegExp, Kind, Ecosystem | null][] = [
  [/^(package-lock|npm-shrinkwrap)\.json$/, "npm-lock", "npm"], [/^pnpm-lock\.yaml$/, "pnpm", "npm"], [/^yarn\.lock$/, "yarn", "npm"], [/^bun\.lock$/, "bun", "npm"], [/^bun\.lockb$/, "bun-bin", "npm"],
  [/^package\.json$/, "package-json", "npm"], [/^uv\.lock$/, "uv", "PyPI"], [/^poetry\.lock$/, "poetry", "PyPI"], [/^requirements.*\.txt$/, "requirements", "PyPI"], [/^Pipfile(\.lock)?$/, "pipfile", "PyPI"],
  [/^pyproject\.toml$/, "pyproject", "PyPI"], [/^Cargo\.lock$/, "cargo-lock", "crates.io"], [/^Cargo\.toml$/, "cargo-toml", "crates.io"], [/^go\.mod$/, "go-mod", "Go"], [/^go\.sum$/, "go-sum", "Go"],
];
function kindOf(path: string): { kind: Kind; eco: Ecosystem | null } | null {
  const b = basename(path);
  for (const [re, kind, eco] of KINDS) if (re.test(b)) return { kind, eco };
  if (/(^|\/)requirements\/[^/]+\.txt$/.test(path)) return { kind: "requirements", eco: "PyPI" };
  return OTHER_NAMES.test(b) ? { kind: "other", eco: null } : null;
}
/** A file depFilesAt lists. */
export const isDepFile = (path: string): boolean => kindOf(path) !== null;
const inModules = (p: string): boolean => p.split("/").some((s, i, a) => s === "node_modules" && i < a.length - 1) || p.startsWith(".git/");

/** The paths of every dependency file, sorted; null: the commit or the folder could not be read. */
function depPaths(repoDir: string, commit: string | null): string[] | null {
  let paths: string[];
  try {
    if (!statSync(repoDir).isDirectory()) return null;
    if (commit === null) {
      try { paths = safeGit(repoDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { timeout: 60_000 }).split("\0"); } catch { paths = listProjectFiles(repoDir); }
    } else {
      if (commit.startsWith("-") || !/^[\w./@-]+$/.test(commit)) return null;
      paths = safeGit(repoDir, ["ls-tree", "-r", "-z", "--name-only", commit], { timeout: 60_000 }).split("\0");
    }
  } catch { return null; }
  return [...new Set(paths)].filter((p) => p !== "" && !inModules(p) && isDepFile(p)).sort();
}
/** Every dependency file, manifests and files of ecosystems Loki does not read included. commit null: the working tree; else git show, nothing is checked out.
 *  null: the commit or the folder could not be read. [] means there is no such file. */
export function depFilesAt(repoDir: string, commit: string | null): LockText[] | null {
  const found = depPaths(repoDir, commit);
  if (found === null) return null;
  const out: LockText[] = [];
  for (const [i, path] of found.entries()) {
    if (i >= MAX_FILES) { out.push({ path, text: null }); continue; }
    let buf: Buffer | null = null;
    try {
      if (commit === null) { if (statSync(join(repoDir, path)).size <= MAX_FILE_BYTES) buf = readFileSync(join(repoDir, path)); }
      else {
        const r = safeGitSpawn(repoDir, ["cat-file", "blob", `${commit}:${path}`], { maxBuffer: MAX_FILE_BYTES, timeout: 60_000 });
        if (r.status === 0 && !r.error) buf = r.stdout;
      }
    } catch (e) { if ((e as { code?: string }).code === "ENOENT" && commit === null) continue; buf = null; }
    out.push({ path, text: buf === null || buf.subarray(0, 8192).includes(0) ? null : buf.toString("utf8") });
  }
  return out;
}

// ---- the small parsers -------------------------------------------------------------------------------------------------------
type Src = "default" | "public" | "other" | "unknown";
/** id: unique inside the file. local: a workspace member or the project itself; never a package, but its dependencies are the direct ones. dev undefined: worked out from the roots. */
interface N { name: string; version: string; src: Src; deps: string[]; dev?: boolean | null; local?: boolean }
/** skipped: entries that cannot be asked about. missing: packages the file names and does not hold (cut, or out of date). names: every package it holds, taken or
 *  not. members: the folders it says it covers, "" for its own; null when the format does not say. */
interface Raw { nodes: Map<string, N>; roots: { id: string; dev: boolean }[] | null; skipped: number; missing: Set<string>; names: Set<string>; members: Set<string> | null; partial: string | null; fmt: string }
const newRaw = (fmt: string): Raw => ({ nodes: new Map(), roots: null, skipped: 0, missing: new Set(), names: new Set(), members: null, partial: null, fmt });
/** One line ending and no byte order mark: a file saved on Windows holds the same packages. */
const lf = (t: string): string => t.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const folder = (p: string): string => p.replace(/^\.\/?/, "").replace(/\/$/, "");
/** A table with no prototype, so a key such as __proto__ in someone's file is only a key. */
const table = <T>(): { [k: string]: T } => Object.create(null) as { [k: string]: T };
type J = { [k: string]: unknown };
const isObj = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
const keysOf = (v: unknown): string[] => (isObj(v) ? Object.keys(v) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const SEMVERISH = /^\d/;

function jsonc(t: string): unknown {
  const parts: string[] = []; let from = 0, inStr = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === ",") { let j = i + 1; while (j < t.length && /\s/.test(t[j]!)) j++; if (t[j] === "}" || t[j] === "]") { parts.push(t.slice(from, i)); from = i + 1; } }
  }
  parts.push(t.slice(from));
  return JSON.parse(parts.join(""));
}

type Y = string | Y[] | { [k: string]: Y };
const unq = (s: string): string => (s.length >= 2 && s[0] === '"' && s.endsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, "$1") : s.length >= 2 && s[0] === "'" && s.endsWith("'") ? s.slice(1, -1).replace(/''/g, "'") : s);
function splitTop(s: string, sep: string): string[] {
  const out: string[] = []; let depth = 0, q = "", from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = ""; } else if (c === '"' || c === "'") q = c;
    else if (c === "{" || c === "[") depth++; else if (c === "}" || c === "]") depth--;
    else if (c === sep && depth === 0) { out.push(s.slice(from, i)); from = i + 1; }
  }
  out.push(s.slice(from));
  return out.filter((x) => x.trim() !== "");
}
function splitKv(s: string): [string, string] | null {
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0]!; let j = 1;
    while (j < s.length) { if (q === '"' && s[j] === "\\") j += 2; else if (s[j] === q) { if (q === "'" && s[j + 1] === "'") j += 2; else break; } else j++; }
    const rest = s.slice(j + 1);
    return rest.startsWith(":") ? [unq(s.slice(0, j + 1)), rest.slice(1).trim()] : null;
  }
  const m = /^(.*?):(?:\s+(.*))?$/.exec(s);
  return m ? [m[1]!, (m[2] ?? "").trim()] : null;
}
function yScalar(v0: string): Y {
  const v = v0[0] === '"' || v0[0] === "'" ? v0 : v0.replace(/\s+#.*$/, "");
  if ((v[0] === "{" && !v.endsWith("}")) || (v[0] === "[" && !v.endsWith("]"))) throw new Error("yaml value not closed");
  if (v[0] === "{") { const o = table<Y>(); for (const it of splitTop(v.slice(1, -1), ",")) { const kv = splitKv(it.trim()); if (!kv) throw new Error("yaml value"); o[kv[0]] = yScalar(kv[1]); } return o; }
  if (v[0] === "[") return splitTop(v.slice(1, -1), ",").map((x) => yScalar(x.trim()));
  return unq(v);
}
/** The block maps, scalar lists, text blocks, long "? " keys and one-line flow forms the lockfiles use; not a general YAML reader. Anything else throws: a
 *  line that is not understood must never drop the lines after it. */
function parseYaml(text: string): { [k: string]: Y } {
  const L: { ind: number; s: string }[] = [];
  for (const raw of text.split("\n")) { const s = raw.trim(); if (s !== "" && s[0] !== "#") L.push({ ind: raw.length - raw.trimStart().length, s }); }
  for (let k = 0; k < L.length; k++) {
    if (!L[k]!.s.startsWith("? ")) continue;
    const v = L[k + 1];
    if (!v || v.ind !== L[k]!.ind || !/^:(?:\s|$)/.test(v.s)) throw new Error("yaml key");
    L[k]!.s = `${L[k]!.s.slice(2).trim()}:`;
    const rest = v.s.slice(1).trim();
    if (rest === "") L.splice(k + 1, 1); else { v.ind += 2; v.s = rest; }
  }
  let i = 0;
  const isItem = (s: string): boolean => s === "-" || s.startsWith("- ");
  const block = (ind: number): Y => {
    if (isItem(L[i]!.s)) { const a: Y[] = []; while (i < L.length && L[i]!.ind === ind && isItem(L[i]!.s)) { a.push(yScalar(L[i]!.s.slice(1).trim())); i++; } return a; }
    const o = table<Y>();
    while (i < L.length && L[i]!.ind === ind) {
      const kv = splitKv(L[i]!.s); i++;
      if (!kv) throw new Error("yaml line");
      if (/^[|>][+-]?$/.test(kv[1])) { const from = i; while (i < L.length && L[i]!.ind > ind) i++; o[kv[0]] = L.slice(from, i).map((l) => l.s).join("\n"); continue; }
      if (kv[1] !== "") { o[kv[0]] = yScalar(kv[1]); continue; }
      const nx = L[i];
      o[kv[0]] = nx && (nx.ind > ind || (nx.ind === ind && isItem(nx.s))) ? block(nx.ind) : "";
    }
    return o;
  };
  if (L.length === 0) return {};
  const top = block(L[0]!.ind);
  if (i < L.length) throw new Error("yaml indent");
  return isObj(top) ? (top as { [k: string]: Y }) : {};
}
const yMap = (v: Y | undefined): { [k: string]: Y } => (v !== undefined && typeof v === "object" && !Array.isArray(v) ? v : {});
const yStr = (v: Y | undefined): string => (typeof v === "string" ? v : "");

type Tv = string | number | boolean | Tv[] | { [k: string]: Tv };
type Tt = { [k: string]: Tv };
/** Tables, arrays of tables, strings, numbers, booleans, arrays and inline tables; dates stay text. */
function parseToml(src: string): Tt {
  let i = 0; const n = src.length, root: Tt = table<Tv>();
  const skip = (nl: boolean): void => { for (;;) { const c = src[i]; if (c === " " || c === "\t" || c === "\r" || (nl && c === "\n")) i++; else if (c === "#") { while (i < n && src[i] !== "\n") i++; } else return; } };
  const quoted = (): string => {
    const q = src[i]!;
    if (src.startsWith(q + q + q, i)) { i += 3; if (src[i] === "\n") i++; const e = src.indexOf(q + q + q, i); if (e < 0) throw new Error("toml text not closed"); const s = src.slice(i, e); i = e + 3; return s; }
    i++;
    if (q === "'") { const e = src.indexOf("'", i); if (e < 0) throw new Error("toml text not closed"); const s = src.slice(i, e); i = e + 1; return s; }
    let s = "";
    while (i < n && src[i] !== '"') {
      if (src[i] === "\\") { const c = src[i + 1]!; i += 2; if (c === "u") { s += String.fromCharCode(parseInt(src.slice(i, i + 4), 16)); i += 4; } else s += c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c; } else s += src[i++];
    }
    if (i >= n) throw new Error("toml text not closed");
    i++;
    return s;
  };
  const keyPath = (): string[] => {
    const ks: string[] = [];
    for (;;) {
      skip(false);
      if (src[i] === '"' || src[i] === "'") ks.push(quoted()); else { const s = i; while (i < n && /[A-Za-z0-9_-]/.test(src[i]!)) i++; if (i === s) throw new Error("toml key"); ks.push(src.slice(s, i)); }
      skip(false);
      if (src[i] === ".") i++; else return ks;
    }
  };
  const setPath = (o: Tt, ks: string[], v: Tv): void => {
    let c = o;
    for (const k of ks.slice(0, -1)) { let nx = c[k]; if (Array.isArray(nx)) nx = nx[nx.length - 1]; if (!isObj(nx)) nx = c[k] = table<Tv>(); c = nx as Tt; }
    c[ks[ks.length - 1]!] = v;
  };
  const value = (): Tv => {
    skip(true); const c = src[i];
    if (c === '"' || c === "'") return quoted();
    if (c === "[") { i++; const a: Tv[] = []; for (;;) { skip(true); if (src[i] === "]") { i++; return a; } const b = i; a.push(value()); skip(true); if (src[i] === ",") i++; if (i === b) throw new Error("toml array"); } }
    if (c === "{") { i++; const o: Tt = table<Tv>(); for (;;) { skip(true); if (src[i] === "}") { i++; return o; } const b = i, ks = keyPath(); skip(false); if (src[i] !== "=") throw new Error("toml table"); i++; setPath(o, ks, value()); skip(true); if (src[i] === ",") i++; if (i === b) throw new Error("toml table"); } }
    const s = i; while (i < n && !/[\s,\]}#]/.test(src[i]!)) i++;
    const t = src.slice(s, i);
    if (t === "") throw new Error("toml value");
    return t === "true" ? true : t === "false" ? false : /^[+-]?\d+(_\d+)*$/.test(t) ? Number(t.replace(/_/g, "")) : t;
  };
  let cur = root;
  for (;;) {
    skip(true); if (i >= n) break;
    if (src[i] === "[") {
      const arr = src[i + 1] === "["; i += arr ? 2 : 1;
      const ks = keyPath(); skip(false);
      if (!src.startsWith(arr ? "]]" : "]", i)) throw new Error("toml table");
      i += arr ? 2 : 1;
      let c: Tt = root;
      for (const [k, key] of ks.entries()) {
        let nx = c[key];
        if (k === ks.length - 1 && arr) { if (!Array.isArray(nx)) nx = c[key] = []; const t: Tt = table<Tv>(); (nx as Tv[]).push(t); c = t; }
        else { if (Array.isArray(nx)) nx = nx[nx.length - 1]; if (!isObj(nx)) nx = c[key] = table<Tv>(); c = nx as Tt; }
      }
      cur = c; continue;
    }
    const ks = keyPath(); skip(false);
    if (src[i] !== "=") throw new Error("toml line");
    i++; setPath(cur, ks, value());
  }
  return root;
}
const tObj = (v: Tv | undefined): Tt => (isObj(v) ? (v as Tt) : {});
const tArr = (v: Tv | undefined): Tv[] => (Array.isArray(v) ? v : []);
const tStr = (v: Tv | undefined): string => (typeof v === "string" ? v : "");

// ---- versions ----------------------------------------------------------------------------------------------------------------
interface Sv { n: [number, number, number]; pre: string[] | null }
function semver(v: string): Sv | null {
  const m = /^[v=]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  return m ? { n: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], pre: m[4] === undefined ? null : m[4].split(".") } : null;
}
function cmpPre(a: string[] | null, b: string[] | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { const p = x.replace(/^0+(?=\d)/, ""), q = y.replace(/^0+(?=\d)/, ""); if (p !== q) return (p.length !== q.length ? p.length < q.length : p < q) ? -1 : 1; } else if (nx !== ny) return nx ? -1 : 1; else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
interface Pep { epoch: number; rel: number[]; pre: [number, number] | null; post: number | null; dev: number | null; local: (string | number)[] | null }
const PEP = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|beta|preview|pre|rc|a|b|c)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;
function pep440(v: string): Pep | null {
  const m = PEP.exec(v.trim());
  if (!m) return null;
  const letter = (m[3] ?? "").toLowerCase(), rank = letter === "" ? -1 : letter === "a" || letter === "alpha" ? 0 : letter === "b" || letter === "beta" ? 1 : 2;
  return {
    epoch: Number(m[1] ?? 0), rel: m[2]!.split(".").map(Number), pre: rank < 0 ? null : [rank, Number(m[4] ?? 0)],
    post: m[5] !== undefined ? Number(m[5]) : m[6] !== undefined ? Number(m[7] ?? 0) : null, dev: m[8] !== undefined ? Number(m[9] ?? 0) : null,
    local: m[10] === undefined ? null : m[10].toLowerCase().split(/[-_.]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x)),
  };
}
const sign = (x: number): number => (x < 0 ? -1 : x > 0 ? 1 : 0);
function cmpPep(a: Pep, b: Pep): number {
  if (a.epoch !== b.epoch) return sign(a.epoch - b.epoch);
  for (let i = 0; i < Math.max(a.rel.length, b.rel.length); i++) { const d = (a.rel[i] ?? 0) - (b.rel[i] ?? 0); if (d !== 0) return sign(d); }
  const preKey = (p: Pep): [number, number] => (p.pre ? p.pre : p.post === null && p.dev !== null ? [-2, 0] : [9, 0]);
  const pa = preKey(a), pb = preKey(b);
  if (pa[0] !== pb[0] || pa[1] !== pb[1]) return pa[0] !== pb[0] ? sign(pa[0] - pb[0]) : sign(pa[1] - pb[1]);
  if (a.post !== b.post) return a.post === null ? -1 : b.post === null ? 1 : sign(a.post - b.post);
  if (a.dev !== b.dev) return a.dev === null ? 1 : b.dev === null ? -1 : sign(a.dev - b.dev);
  if (a.local === null || b.local === null) return a.local === b.local ? 0 : a.local === null ? -1 : 1;
  for (let i = 0; i < Math.max(a.local.length, b.local.length); i++) {
    const x = a.local[i], y = b.local[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    if (typeof x === typeof y) return x < y ? -1 : 1;
    return typeof x === "number" ? 1 : -1;
  }
  return 0;
}
/** Below, equal, above as -1, 0, 1. null: cannot be ordered. */
export function cmpVersion(e: Ecosystem, a: string, b: string): number | null {
  if (e === "PyPI") { const x = pep440(a), y = pep440(b); return x && y ? cmpPep(x, y) : null; }
  const x = semver(a), y = semver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i]! < y.n[i]! ? -1 : 1;
  return cmpPre(x.pre, y.pre);
}
/** An alpha, beta, candidate or dev version, or a Go version made from a commit. */
export function isPreRelease(e: Ecosystem, v: string): boolean { if (e === "PyPI") { const p = pep440(v); return !!p && (p.pre !== null || p.dev !== null); } return !!semver(v)?.pre; }
/** true across a major, across a minor below 1.0, across a patch below 0.1, and from a release to a pre-release. null: cannot be ordered; the caller treats that as breaking. */
export function breaking(e: Ecosystem, from: string, to: string): boolean | null {
  const c = cmpVersion(e, from, to);
  if (c === null) return null;
  if (isPreRelease(e, to) && !isPreRelease(e, from)) return true;
  const part = (v: string): { epoch: number; n: number[] } => { if (e === "PyPI") { const p = pep440(v)!; return { epoch: p.epoch, n: [p.rel[0] ?? 0, p.rel[1] ?? 0] }; } const s = semver(v)!; return { epoch: 0, n: [s.n[0], s.n[1]] }; };
  const x = part(from), y = part(to);
  if (x.epoch !== y.epoch || x.n[0] !== y.n[0]) return true;
  if (x.n[0] !== 0) return false;
  if (x.n[1] !== y.n[1]) return true;
  return x.n[1] === 0 && c !== 0;
}

// ---- readers: each gives the packages, the graph and what it could not take -----------------------------------------------------
const NON_REGISTRY = /^(?:git|git\+[a-z]+|github|gitlab|bitbucket|gist|file|link|portal|workspace|exec|patch|https?|ssh):|^[\w.-]+\/[\w.-]+(?:#.*)?$/i;
/** needs: the names a lockfile must hold for this manifest; peers, optional ones and local sources are left out. */
interface Mani { prod: Record<string, string>; dev: Record<string, string>; has: boolean; name: string; needs: string[] }
function pkgJson(text: string | null): Mani | null {
  if (text === null) return null;
  try {
    const j = JSON.parse(text) as unknown;
    if (!isObj(j)) return null;
    const rec = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(isObj(v) ? v : {}).map(([k, x]) => [k, str(x)]));
    const prod = { ...rec(j["peerDependencies"]), ...rec(j["optionalDependencies"]), ...rec(j["dependencies"]) }, dev = rec(j["devDependencies"]);
    const opt = rec(j["optionalDependencies"]), needs = Object.entries({ ...rec(j["dependencies"]), ...dev }).filter(([k, v]) => !(k in opt) && !/^(?:workspace|file|link|portal):/.test(v)).map(([k]) => k);
    return { prod, dev, has: Object.keys(prod).length + Object.keys(dev).length > 0, name: str(j["name"]), needs };
  } catch { return null; }
}

function readNpmLock(text: string, mans: Mani[] | null): Raw {
  const j = JSON.parse(text) as unknown;
  if (!isObj(j) || j["lockfileVersion"] === undefined) throw new Error("no lockfileVersion");
  const raw = newRaw(`npm lockfile v${String(j["lockfileVersion"] ?? "?")}`), P = j["packages"];
  const resolved = (e: J): Src | "bad" => { const r = str(e["resolved"]); return r === "" ? "default" : /^https?:\/\//i.test(r) ? srcOf(r) : "bad"; };
  if (isObj(P)) {
    const isWs = (k: string): boolean => !k.includes("node_modules/");
    const hop = (from: string, n: string): string | null => {
      let base = from;
      for (;;) {
        const k = base === "" ? `node_modules/${n}` : `${base}/node_modules/${n}`, e = P[k];
        if (isObj(e)) return e["link"] === true && str(e["resolved"]) !== "" && isObj(P[str(e["resolved"])]) ? str(e["resolved"]) : k;
        if (base === "") return null;
        const i = base.lastIndexOf("/node_modules/");
        base = i >= 0 ? base.slice(0, i) : "";
      }
    };
    const roots: { id: string; dev: boolean }[] = [];
    if (isObj(P[""])) raw.members = new Set(Object.keys(P).filter(isWs));
    for (const [k, e0] of Object.entries(P)) {
      raw.names.add(k.slice(k.lastIndexOf("node_modules/") + (isWs(k) ? 1 : 13)));
      if (!isObj(e0)) { raw.skipped++; continue; }
      if (e0["link"] === true) continue;
      for (const d of [...keysOf(e0["dependencies"]), ...(isWs(k) ? keysOf(e0["devDependencies"]) : [])]) if (!(d in (isObj(e0["optionalDependencies"]) ? e0["optionalDependencies"] : {})) && hop(k, d) === null) raw.missing.add(d);
      const deps = [...keysOf(e0["dependencies"]), ...keysOf(e0["optionalDependencies"]), ...keysOf(e0["peerDependencies"])];
      if (isWs(k)) {
        raw.nodes.set(k, { name: str(e0["name"]) || k, version: "", src: "default", deps: [], local: true });
        for (const [sec, dev] of [["dependencies", false], ["optionalDependencies", false], ["peerDependencies", false], ["devDependencies", true]] as const) for (const d of keysOf(e0[sec])) { const id = hop(k, d); if (id) roots.push({ id, dev }); }
      }
      if (!k.includes("node_modules/")) continue;
      const name = str(e0["name"]) || k.slice(k.lastIndexOf("node_modules/") + 13), version = str(e0["version"]), src = resolved(e0);
      if (version === "" || !SEMVERISH.test(version) || src === "bad" || NON_REGISTRY.test(version)) { raw.skipped++; continue; }
      const out: string[] = []; for (const d of deps) { const id = hop(k, d); if (id) out.push(id); }
      raw.nodes.set(k, { name, version, src, deps: out, dev: e0["dev"] === true ? true : e0["devOptional"] === true ? null : false });
    }
    for (const [k, nd] of raw.nodes) if (nd.local) { const e = P[k]; if (isObj(e)) nd.deps = [...keysOf(e["dependencies"]), ...keysOf(e["optionalDependencies"])].map((d) => hop(k, d)).filter((x): x is string => x !== null); }
    raw.roots = roots.filter((r) => !raw.nodes.get(r.id)?.local);
    return raw;
  }
  // lockfileVersion 1: nested "dependencies" trees
  type Tree = { id: string; kids: Map<string, string>; parent: Tree | null; req: string[] };
  const trees = new Map<string, Tree>(), top = new Map<string, string>();
  const walk = (deps: unknown, parent: Tree | null, kids: Map<string, string>, prefix: string): void => {
    for (const [name, e] of Object.entries(isObj(deps) ? deps : {})) {
      raw.names.add(name);
      if (!isObj(e)) { raw.skipped++; continue; }
      const id = `${prefix}/${name}`, t: Tree = { id, kids: new Map(), parent, req: keysOf(e["requires"]) };
      kids.set(name, id); trees.set(id, t);
      let real = name, version = str(e["version"]); const al = /^npm:(.+)@([^@]+)$/.exec(version);
      if (al) { real = al[1]!; version = al[2]!; }
      const r = str(e["resolved"]), src: Src | "bad" = r === "" ? "default" : /^https?:\/\//i.test(r) ? srcOf(r) : "bad";
      if (!SEMVERISH.test(version) || NON_REGISTRY.test(version) || src === "bad") raw.skipped++;
      else raw.nodes.set(id, { name: real, version, src, deps: [], dev: e["dev"] === true });
      walk(e["dependencies"], t, t.kids, id);
    }
  };
  const rootTree: Tree = { id: "", kids: top, parent: null, req: [] };
  walk(j["dependencies"], rootTree, top, "");
  for (const [id, t] of trees) {
    const nd = raw.nodes.get(id); if (!nd) continue;
    for (const r of t.req) { let k: string | undefined; for (let c: Tree | null = t; c && !k; c = c.parent) k = c.kids.get(r); if (!k) raw.missing.add(r); else if (raw.nodes.has(k)) nd.deps.push(k); }
  }
  if (mans && mans.some((m) => m.has)) raw.roots = mans.flatMap((m) => [...Object.keys(m.prod).map((d) => ({ id: top.get(d) ?? "", dev: false })), ...Object.keys(m.dev).map((d) => ({ id: top.get(d) ?? "", dev: true }))]).filter((r) => raw.nodes.has(r.id));
  return raw;
}

const stripSuffix = (v: string): string => v.replace(/\(.*$/, "").replace(/_.*$/, "");
function readPnpm(text: string): Raw {
  const y = parseYaml(text);
  if (y["lockfileVersion"] === undefined) throw new Error("no lockfileVersion");
  const lv = parseFloat(yStr(y["lockfileVersion"]).replace(/^'|'$/g, "")) || 0;
  const raw = newRaw(`pnpm lockfile v${yStr(y["lockfileVersion"]) || "?"}`), pk = yMap(y["packages"]), snaps = yMap(y["snapshots"]);
  const split = (key0: string): { name: string; version: string } | null => {
    const key = key0.replace(/^\//, "");
    if (lv >= 6) { const base = key.replace(/\(.*$/, ""), at = base.lastIndexOf("@"); return at > 0 ? { name: base.slice(0, at), version: base.slice(at + 1) } : null; }
    const m = /^(@[^/]+\/[^/]+|[^/]+)\/([^/]+)$/.exec(key);
    return m ? { name: m[1]!, version: stripSuffix(m[2]!) } : null;
  };
  const idOf = (name: string, version: string): string => `${name}@${version}`;
  const depId = (name: string, v: string): string | null => {
    if (!v || /^link:|^file:/.test(v)) return null;
    const at = v.lastIndexOf("@"), alias = at > 0 && !SEMVERISH.test(v) ? { name: v.slice(0, at), v: v.slice(at + 1) } : null;
    const rn = alias ? alias.name.replace(/^\//, "") : name, ver = stripSuffix(alias ? alias.v : v);
    return SEMVERISH.test(ver) ? idOf(rn, ver) : null;
  };
  const held = new Set<string>(), want = (id: string | null, name: string): void => { if (id && !held.has(id)) raw.missing.add(name); };
  for (const key of Object.keys(pk)) { const kv = split(key); if (kv) { held.add(idOf(kv.name, kv.version)); raw.names.add(kv.name); } }
  const edges = (n: N, d: Y | undefined, opt: Y | undefined): void => { for (const [k, v] of [...Object.entries(yMap(d)), ...Object.entries(yMap(opt))]) { const id = depId(k, yStr(v)); if (id) n.deps.push(id); } for (const [k, v] of Object.entries(yMap(d))) want(depId(k, yStr(v)), k); };
  for (const [key, e0] of Object.entries(pk)) {
    const kv = split(key), e = yMap(e0);
    if (!kv || !SEMVERISH.test(kv.version) || NON_REGISTRY.test(kv.version) || /github\.com|codeload/.test(key)) { raw.skipped++; continue; }
    const res = yMap(e["resolution"]), tb = yStr(res["tarball"]);
    if (yStr(res["type"]) === "git" || res["directory"] !== undefined || (tb !== "" && !/^https?:/i.test(tb))) { raw.skipped++; continue; }
    const id = idOf(kv.name, kv.version);
    let nd = raw.nodes.get(id);
    if (!nd) { nd = { name: kv.name, version: kv.version, src: tb === "" ? "default" : srcOf(tb), deps: [] }; raw.nodes.set(id, nd); }
    if (yStr(e["dev"]) === "true") nd.dev = nd.dev === false ? false : true; else if (yStr(e["dev"]) === "false") nd.dev = false;
    if (lv < 9) edges(nd, e["dependencies"], e["optionalDependencies"]);
  }
  const seen = new Set<N>();
  if (lv >= 9) for (const [key, e0] of Object.entries(snaps)) { const kv = split(key), nd = kv ? raw.nodes.get(idOf(kv.name, kv.version)) : undefined; if (nd) { seen.add(nd); edges(nd, yMap(e0)["dependencies"], yMap(e0)["optionalDependencies"]); } }
  for (const nd of raw.nodes.values()) nd.deps = nd.deps.filter((d) => raw.nodes.has(d));
  if (lv >= 9) for (const nd of raw.nodes.values()) if (!seen.has(nd)) raw.missing.add(nd.name);
  raw.members = new Set(y["importers"] ? Object.keys(yMap(y["importers"])).map(folder) : [""]);
  const roots: { id: string; dev: boolean }[] = [], imp = y["importers"] ? Object.values(yMap(y["importers"])).map(yMap) : [y];
  for (const im of imp) {
    for (const [sec, dev] of [["dependencies", false], ["optionalDependencies", false], ["devDependencies", true]] as const) {
      for (const [name, v] of Object.entries(yMap(im[sec]))) { const id = depId(name, typeof v === "string" ? v : yStr(yMap(v)["version"])); raw.names.add(name); want(id, name); if (id && raw.nodes.has(id)) roots.push({ id, dev }); }
    }
  }
  raw.roots = y["importers"] || y["dependencies"] || y["devDependencies"] || y["optionalDependencies"] ? roots : null;
  return raw;
}

function readYarn(text: string, mans: Mani[] | null): Raw {
  if (/^__metadata:/m.test(text)) return readBerry(text);
  const raw = newRaw("yarn lockfile v1");
  if (!/^# yarn lockfile v1/m.test(text) && !/^\S.*:$/m.test(text)) throw new Error("not a yarn lockfile");
  interface Blk { specs: string[]; ver: string; res: string; deps: [string, string][]; opt: Set<string> }
  const blocks: Blk[] = []; let cur: Blk | null = null, sect = "";
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line[0] === "#") { if (line.trim() === "") cur = null; continue; }
    if (line[0] !== " ") { cur = line.endsWith(":") ? { specs: splitTop(line.slice(0, -1), ",").map((x) => unq(x.trim())), ver: "", res: "", deps: [], opt: new Set() } : null; if (!cur) throw new Error("a line that is no entry"); blocks.push(cur); sect = ""; continue; }
    if (!cur) continue;
    const t = line.trim(), ind = line.length - line.trimStart().length;
    if (ind === 2) {
      if (t.endsWith(":")) { sect = t.slice(0, -1); continue; }
      sect = ""; const m = /^(\S+)\s+(.*)$/.exec(t);
      if (m?.[1] === "version") cur.ver = unq(m[2]!); else if (m?.[1] === "resolved") cur.res = unq(m[2]!);
    } else if (ind === 4 && (sect === "dependencies" || sect === "optionalDependencies")) { const m = /^("[^"]+"|\S+)\s+(.*)$/.exec(t); if (m) { cur.deps.push([unq(m[1]!), unq(m[2]!)]); if (sect !== "dependencies") cur.opt.add(unq(m[1]!)); } }
  }
  const spec2id = new Map<string, string>();
  blocks.forEach((b, i) => b.specs.forEach((s) => spec2id.set(s, String(i))));
  const specParts = (s: string): { name: string; range: string } => { const at = s.lastIndexOf("@"); let name = s.slice(0, Math.max(at, 0)); const k = name.indexOf("@npm:", 1); if (k > 0) name = name.slice(k + 5); return { name, range: s.slice(at + 1) }; };
  for (const s of spec2id.keys()) raw.names.add(s.slice(0, s.indexOf("@", 1)));
  for (const b of blocks) for (const [n] of b.deps) if (!b.opt.has(n) && !raw.names.has(n)) raw.missing.add(n);
  blocks.forEach((b, i) => {
    const sp = specParts(b.specs[0]!);
    if (b.ver === "" || !SEMVERISH.test(b.ver) || b.res === "" || !/^https?:\/\//i.test(b.res) || b.specs.some((s) => NON_REGISTRY.test(specParts(s).range))) { raw.skipped++; return; }
    raw.nodes.set(String(i), { name: sp.name, version: b.ver, src: srcOf(b.res), deps: b.deps.map(([n, r]) => spec2id.get(`${n}@${r}`)).filter((x): x is string => x !== undefined) });
  });
  for (const nd of raw.nodes.values()) nd.deps = nd.deps.filter((d) => raw.nodes.has(d));
  if (mans && mans.some((m) => m.has)) raw.roots = mans.flatMap((m) => [...Object.entries(m.prod).map(([d, r]) => ({ id: spec2id.get(`${d}@${r}`) ?? "", dev: false })), ...Object.entries(m.dev).map(([d, r]) => ({ id: spec2id.get(`${d}@${r}`) ?? "", dev: true }))]).filter((r) => raw.nodes.has(r.id));
  return raw;
}
function readBerry(text: string): Raw {
  const y = parseYaml(text), raw = newRaw(`yarn lockfile v${yStr(yMap(y["__metadata"])["version"]) || "2+"}`), spec2id = new Map<string, string>(), ents: [string, { [k: string]: Y }][] = [];
  for (const [k, v] of Object.entries(y)) { if (k === "__metadata") continue; ents.push([k, yMap(v)]); }
  ents.forEach(([k], i) => splitTop(k, ",").forEach((s) => { const spec = unq(s.trim()); spec2id.set(spec, String(i)); raw.names.add(spec.slice(0, spec.indexOf("@", 1))); }));
  for (const [, e] of ents) for (const n of Object.keys(yMap(e["dependencies"]))) if (!raw.names.has(n) && yStr(yMap(yMap(e["dependenciesMeta"])[n])["optional"]) !== "true") raw.missing.add(n);
  raw.members = new Set(ents.map(([, e]) => /@workspace:(.*)$/.exec(yStr(e["resolution"]))?.[1]).filter((x): x is string => x !== undefined).map(folder));
  const roots: { id: string; dev: boolean }[] = [];
  const dep = (n: string, r: string): string | undefined => spec2id.get(`${n}@npm:${r}`) ?? spec2id.get(`${n}@${r}`);
  ents.forEach(([, e], i) => {
    const res = yStr(e["resolution"]), ver = yStr(e["version"]);
    const ds = Object.entries(yMap(e["dependencies"])).map(([n, r]) => [n, yStr(r)] as const);
    if (/@workspace:/.test(res)) { raw.nodes.set(String(i), { name: res, version: ver, src: "default", deps: [], local: true }); for (const [n, r] of ds) { const id = dep(n, r); if (id) roots.push({ id, dev: false }); } return; }
    const [plain, bound] = /@patch:/.test(res) ? [res, ""] : [res.split("::")[0]!, res.split("::")[1] ?? ""], from = /(?:^|&)__archiveUrl=([^&]+)/.exec(bound)?.[1]; // an address of its own means a registry other than the default
    const m = /^(.+?)@npm:(?:(.+)@)?([^@]+)$/.exec(plain) ?? /^.+?@patch:(.+?)@(?:npm%3A|npm:)([^#]+)#/.exec(res);
    const name = m ? (m.length === 4 ? (m[2] ?? m[1]!) : decodeURIComponent(m[1]!)) : "", version = m ? (m.length === 4 ? m[3]! : m[2]!) : "";
    if (!m || !SEMVERISH.test(version)) { raw.skipped++; return; }
    raw.nodes.set(String(i), { name, version, src: from ? srcOf(decodeURIComponent(from)) : "default", deps: [], dev: null });
    (raw.nodes.get(String(i))!).deps = ds.map(([n, r]) => dep(n, r)).filter((x): x is string => x !== undefined);
  });
  for (const nd of raw.nodes.values()) nd.deps = nd.deps.filter((d) => raw.nodes.has(d));
  raw.roots = roots.filter((r) => raw.nodes.has(r.id) && !raw.nodes.get(r.id)!.local);
  return raw;
}

function readBun(text: string): Raw {
  const j = jsonc(text);
  if (!isObj(j) || j["lockfileVersion"] === undefined || !isObj(j["packages"])) throw new Error("no lockfileVersion or packages");
  const raw = newRaw(`bun lockfile v${String(j["lockfileVersion"] ?? "?")}`), P = isObj(j["packages"]) ? j["packages"] : {}, WS = isObj(j["workspaces"]) ? j["workspaces"] : {};
  const segs = (k: string): string[] => { const out: string[] = [], p = k.split("/"); for (let i = 0; i < p.length; i++) out.push(p[i]!.startsWith("@") && i + 1 < p.length ? `${p[i]}/${p[++i]}` : p[i]!); return out; };
  const hop = (from: string, n: string): string | null => {
    const s = from === "" ? [] : segs(from);
    for (;;) { const k = [...s, n].join("/"); if (Array.isArray(P[k])) return k; if (s.length === 0) return null; s.pop(); }
  };
  raw.members = new Set(Object.keys(WS).map(folder));
  const want = (from: string, d: unknown): void => { for (const n of keysOf(d)) if (hop(from, n) === null) raw.missing.add(n); };
  for (const [k, a] of Object.entries(P)) {
    raw.names.add(segs(k).pop()!);
    if (!Array.isArray(a)) { raw.skipped++; continue; }
    const idm = /^(@?[^@]+)@(.+)$/.exec(str(a[0]));
    if (!idm) { raw.skipped++; continue; }
    let name = idm[1]!, version = idm[2]!;
    if (/^(?:workspace|root):/.test(version)) { raw.nodes.set(k, { name, version: "", src: "default", deps: [], local: true }); continue; }
    const al = /^npm:(.+)@([^@]+)$/.exec(version);
    if (al) { name = al[1]!; version = al[2]!; } else if (version.startsWith("npm:")) { raw.skipped++; continue; }
    const reg = typeof a[1] === "string" ? a[1] : "", info = isObj(a[2]) ? a[2] : isObj(a[1]) ? a[1] : {};
    if (!SEMVERISH.test(version) || NON_REGISTRY.test(version) || (reg !== "" && !/^https?:/i.test(reg))) { raw.skipped++; continue; }
    want(k, info["dependencies"]);
    raw.nodes.set(k, { name, version, src: reg === "" ? "default" : srcOf(reg), deps: [...keysOf(info["dependencies"]), ...keysOf(info["optionalDependencies"]), ...keysOf(info["peerDependencies"])].map((d) => hop(k, d)).filter((x): x is string => x !== null) });
  }
  const roots: { id: string; dev: boolean }[] = [];
  for (const [wk, w] of Object.entries(WS)) {
    if (!isObj(w)) continue;
    const wname = str(w["name"]), at = wk !== "" ? wname : "";
    want(at, w["dependencies"]); want(at, w["devDependencies"]);
    for (const [sec, dev] of [["dependencies", false], ["optionalDependencies", false], ["peerDependencies", false], ["devDependencies", true]] as const) {
      for (const d of keysOf(w[sec])) { const id = hop(at, d); if (id && !raw.nodes.get(id)?.local) roots.push({ id, dev }); }
    }
  }
  raw.roots = roots.filter((r) => raw.nodes.has(r.id));
  return raw;
}

function readUv(text: string): Raw {
  const t = parseToml(text), raw = newRaw(`uv lockfile v${String(t["version"] ?? "?")}`), pk = tArr(t["package"]).map(tObj), byName = new Map<string, string[]>();
  if (t["version"] === undefined && pk.length === 0) throw new Error("not a uv lockfile");
  pk.forEach((p, i) => { const nm = normPy(tStr(p["name"])); byName.set(nm, [...(byName.get(nm) ?? []), String(i)]); });
  const find = (d: Tt): string | undefined => { const ids = byName.get(normPy(tStr(d["name"]))) ?? [], v = tStr(d["version"]); return (v ? ids.find((i) => tStr(pk[Number(i)]!["version"]) === v) : ids[0]); };
  raw.names = new Set(byName.keys()); raw.members = new Set();
  for (const p of pk) for (const l of [p["dependencies"], ...Object.values(tObj(p["optional-dependencies"])), ...Object.values(tObj(p["dev-dependencies"]))]) for (const d of tArr(l).map(tObj)) if (find(d) === undefined) raw.missing.add(tStr(d["name"]));
  const roots: { id: string; dev: boolean }[] = [];
  pk.forEach((p, i) => {
    const src = tObj(p["source"]), id = String(i), name = normPy(tStr(p["name"])), version = tStr(p["version"]);
    const local = src["editable"] !== undefined || src["virtual"] !== undefined;
    if (local) {
      raw.members!.add(folder(tStr(src["editable"]) || tStr(src["virtual"])));
      raw.nodes.set(id, { name, version, src: "default", deps: [], local: true });
      for (const d of tArr(p["dependencies"]).map(tObj)) { const r = find(d); if (r) roots.push({ id: r, dev: false }); }
      for (const g of Object.values(tObj(p["optional-dependencies"]))) for (const d of tArr(g).map(tObj)) { const r = find(d); if (r) roots.push({ id: r, dev: false }); }
      for (const g of Object.values(tObj(p["dev-dependencies"]))) for (const d of tArr(g).map(tObj)) { const r = find(d); if (r) roots.push({ id: r, dev: true }); }
      return;
    }
    if (typeof src["registry"] !== "string" || !SEMVERISH.test(version)) { raw.skipped++; return; }
    raw.nodes.set(id, { name, version, src: srcOf(src["registry"] as string), deps: [] });
  });
  pk.forEach((p, i) => { const nd = raw.nodes.get(String(i)); if (nd && !nd.local) nd.deps = tArr(p["dependencies"]).map(tObj).map(find).filter((x): x is string => x !== undefined && raw.nodes.has(x)); });
  raw.roots = roots.filter((r) => raw.nodes.has(r.id) && !raw.nodes.get(r.id)!.local);
  return raw;
}

interface Pyp { prod: string[]; dev: string[]; has: boolean; needs: string[] }
function pyproject(text: string | null): Pyp | null {
  if (text === null) return null;
  try {
    const t = parseToml(text), needs = new Set<string>(), prod = new Set<string>(), dev = new Set<string>(), nm = (s: string): string => normPy(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(s)?.[1] ?? "");
    const reqs = (v: Tv | undefined, to: Set<string>): void => { for (const x of tArr(v)) { if (typeof x === "string") { const n = nm(x); if (n) { to.add(n); if (!x.includes(";")) needs.add(n); } } } };
    const proj = tObj(t["project"]), poetry = tObj(tObj(t["tool"])["poetry"]), uv = tObj(tObj(t["tool"])["uv"]);
    reqs(proj["dependencies"], prod); for (const g of Object.values(tObj(proj["optional-dependencies"]))) reqs(g, prod);
    for (const g of Object.values(tObj(t["dependency-groups"]))) reqs(g, dev);
    reqs(uv["dev-dependencies"], dev);
    for (const k of Object.keys(tObj(poetry["dependencies"]))) if (k.toLowerCase() !== "python") prod.add(normPy(k));
    for (const k of Object.keys(tObj(poetry["dev-dependencies"]))) dev.add(normPy(k));
    for (const g of Object.values(tObj(poetry["group"]))) for (const k of Object.keys(tObj(tObj(g)["dependencies"]))) dev.add(normPy(k));
    for (const o of [poetry, ...Object.values(tObj(poetry["group"])).map(tObj)]) for (const [k, v] of [...Object.entries(tObj(o["dependencies"])), ...Object.entries(tObj(o["dev-dependencies"]))]) if (k.toLowerCase() !== "python" && (typeof v === "string" || (isObj(v) && !["markers", "python", "optional"].some((x) => x in v)))) needs.add(normPy(k));
    for (const own of [tStr(proj["name"]), tStr(poetry["name"])]) needs.delete(normPy(own));
    return { prod: [...prod], dev: [...dev], has: prod.size + dev.size > 0, needs: [...needs] };
  } catch { return null; }
}
function readPoetry(text: string, mans: Pyp[] | null): Raw {
  const t = parseToml(text), raw = newRaw(`poetry lockfile v${tStr(tObj(t["metadata"])["lock-version"]) || "?"}`), pk = tArr(t["package"]).map(tObj), byName = new Map<string, string[]>();
  if (t["metadata"] === undefined && pk.length === 0) throw new Error("not a poetry lockfile");
  pk.forEach((p, i) => { const nm = normPy(tStr(p["name"])); byName.set(nm, [...(byName.get(nm) ?? []), String(i)]); });
  pk.forEach((p, i) => {
    const src = tObj(p["source"]), type = tStr(src["type"]), url = tStr(src["url"]), version = tStr(p["version"]);
    if (!SEMVERISH.test(version) || (type !== "" && (!["legacy", "supplemental", "explicit"].includes(type) || !/^https?:/i.test(url)))) { raw.skipped++; return; }
    const groups = tArr(p["groups"]).filter((x): x is string => typeof x === "string"), cat = tStr(p["category"]);
    const dev = groups.length ? !groups.includes("main") : cat !== "" ? cat !== "main" : undefined;
    const nd: N = { name: normPy(tStr(p["name"])), version, src: type === "" ? "default" : srcOf(url), deps: [] };
    if (dev !== undefined) nd.dev = dev;
    raw.nodes.set(String(i), nd);
  });
  pk.forEach((p, i) => { const nd = raw.nodes.get(String(i)); if (nd) nd.deps = Object.keys(tObj(p["dependencies"])).flatMap((d) => byName.get(normPy(d)) ?? []).filter((x) => raw.nodes.has(x)); });
  raw.names = new Set(byName.keys());
  for (const p of pk) for (const [d, v] of Object.entries(tObj(p["dependencies"]))) if ((typeof v === "string" || (isObj(v) && !["markers", "python", "optional"].some((k) => k in v))) && !byName.has(normPy(d))) raw.missing.add(d); // one held back by a marker may be left out of the lockfile
  if (mans && mans.some((m) => m.has)) raw.roots = mans.flatMap((m) => [...m.prod.map((n) => [n, false] as const), ...m.dev.map((n) => [n, true] as const)]).flatMap(([n, dev]) => (byName.get(n) ?? []).map((id) => ({ id, dev }))).filter((r) => raw.nodes.has(r.id));
  return raw;
}

function readCargo(text: string): Raw {
  const t = parseToml(text), raw = newRaw(`Cargo lockfile v${String(t["version"] ?? "1")}`), pk = tArr(t["package"]).map(tObj), byName = new Map<string, string[]>();
  const idOf = (name: string, version: string): string => `${name} ${version}`;
  if (t["version"] === undefined && pk.length === 0) throw new Error("not a Cargo lockfile");
  for (const p of pk) { const id = idOf(tStr(p["name"]), tStr(p["version"])); byName.set(tStr(p["name"]), [...(byName.get(tStr(p["name"])) ?? []), id]); }
  const dep = (s: string): string | undefined => { const m = /^(\S+)(?:\s+(\S+))?/.exec(s); if (!m) return undefined; return m[2] ? idOf(m[1]!, m[2]) : (byName.get(m[1]!)?.length === 1 ? byName.get(m[1]!)![0] : undefined); };
  raw.names = new Set([...byName.keys()].map((n) => n.replace(/_/g, "-")));
  const held = new Set([...byName.values()].flat());
  for (const p of pk) for (const d of tArr(p["dependencies"])) { const id = dep(tStr(d)); if (id ? !held.has(id) : !byName.has(tStr(d).split(/\s/)[0]!)) raw.missing.add(tStr(d)); }
  const roots: { id: string; dev: boolean }[] = [];
  for (const p of pk) {
    const name = tStr(p["name"]), version = tStr(p["version"]), id = idOf(name, version), source = tStr(p["source"]), ds = tArr(p["dependencies"]).filter((x): x is string => typeof x === "string").map(dep).filter((x): x is string => x !== undefined);
    if (source === "") { raw.nodes.set(id, { name, version, src: "default", deps: ds, local: true }); for (const d of ds) roots.push({ id: d, dev: false }); continue; }
    if (!/^(registry|sparse)\+/.test(source) || !SEMVERISH.test(version)) { raw.skipped++; continue; }
    raw.nodes.set(id, { name, version, src: srcOf(source), deps: ds, dev: null });
  }
  for (const nd of raw.nodes.values()) nd.deps = nd.deps.filter((d) => raw.nodes.has(d));
  raw.roots = roots.filter((r) => raw.nodes.has(r.id) && !raw.nodes.get(r.id)!.local);
  return raw;
}

function readGoMod(text: string): Raw {
  const raw = newRaw("go.mod"), direct = new Set<string>(), why: string[] = []; let block: string | null = null, goVer: string | null = null, replaces = false, sawModule = false;
  const add = (code: string, indirect: boolean): void => {
    const m = /^(\S+)\s+(v\S+)/.exec(code);
    if (!m) return;
    const id = `${m[1]}@${m[2]}`;
    raw.nodes.set(id, { name: m[1]!, version: m[2]!, src: "default", deps: [], dev: null });
    if (!indirect) direct.add(id);
  };
  for (const line of text.split("\n")) {
    const indirect = /\/\/\s*indirect\b/.test(line), code = line.replace(/\/\/.*$/, "").trim();
    if (code === "") continue;
    if (block !== null) { if (code === ")") block = null; else if (block === "require") add(code, indirect); else if (block === "replace") replaces = true; continue; }
    const open = /^(\w+)\s*\($/.exec(code);
    if (open) { block = open[1]!; if (block === "replace") replaces = true; continue; }
    const one = /^(\w+)\s+(.*)$/.exec(code);
    if (!one) continue;
    if (one[1] === "module") sawModule = true;
    if (one[1] === "go") { const g = /^(\d+)\.(\d+)/.exec(one[2]!); if (g) goVer = `${g[1]}.${g[2]}`; } else if (one[1] === "replace") replaces = true; else if (one[1] === "require") add(one[2]!, indirect);
  }
  if (!sawModule) throw new Error("no module line");
  if (replaces) why.push("it has replace lines");
  const [maj, min] = (goVer ?? "0.0").split(".").map(Number);
  if (goVer === null) why.push("it has no go line"); else if (maj! < 1 || (maj === 1 && min! < 17)) why.push("its go line is below 1.17, so indirect modules may be missing");
  raw.partial = why.length ? why.join(" and ") : null;
  raw.roots = [...direct].map((id) => ({ id, dev: false }));
  return raw;
}

/** Whether a requirements file asks an index that is not public; one written as ${NAME} is not known to be. */
const indexMoved = (text: string): boolean => text.split("\n").some((l) => { const m = /^\s*(-i|--index-url|--extra-index-url|-f|--find-links)[\s=]+(\S+)/.exec(l); return !!m && (/^https?:/i.test(m[2]!) || !/^(-f|--find-links)$/.test(m[1]!)) && !isPublicUrl(m[2]!); });
function readRequirements(text: string, path: string, idxPrivate: boolean): Raw {
  const raw = newRaw("requirements file"), compiled = /pip-compile|pip-tools|uv pip compile/i.test(text.split("\n").slice(0, 10).join("\n"));
  const logical: { text: string; notes: string[] }[] = []; let acc = "", open = false;
  for (const l of text.split("\n")) {
    const t = l.trim();
    if (open) { acc += ` ${t.replace(/\\$/, "")}`; open = t.endsWith("\\"); if (!open) logical.push({ text: acc, notes: [] }); continue; }
    if (t === "") continue;
    if (t.startsWith("#")) { logical[logical.length - 1]?.notes.push(t); continue; }
    if (t.endsWith("\\")) { acc = t.slice(0, -1); open = true; continue; }
    logical.push({ text: t, notes: [] });
  }
  const why: string[] = [], viaOf = new Map<string, string[]>(), pkgs: { id: string; name: string; version: string }[] = [];
  let allHashed = true, annotated = false, incl = false, loose = false;
  for (const { text: line, notes } of logical) {
    const inline = / #\s*via\b(.*)$/.exec(line), t = line.replace(/\s#.*$/, "").trim();
    if (t.startsWith("-")) {
      if (/^(-r|-c|--requirement\b|--constraint\b)/.test(t)) incl = true; // pip also takes the value attached: -rbase.txt
      else if (/^(-e|--editable\b)/.test(t)) loose = true;
      continue;
    }
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*===?\s*([A-Za-z0-9][^\s;,\\]*)/.exec(t);
    if (!m || m[2]!.includes("*") || /[<>~!]=?/.test(t.replace(/\s*;.*$/, "")) || /\s@\s/.test(t)) { loose = true; continue; }
    if (!/--hash=/.test(t)) allHashed = false;
    const id = `${normPy(m[1]!)}@${m[2]}`;
    pkgs.push({ id, name: normPy(m[1]!), version: m[2]! });
    const vias: string[] = []; let on = false;
    if (inline) { on = true; vias.push(...inline[1]!.split(",").map((x) => x.trim()).filter(Boolean)); }
    for (const n of notes) { const v = /^#\s*via\b\s*(.*)$/.exec(n); if (v) { on = true; vias.push(...v[1]!.split(",").map((x) => x.trim()).filter(Boolean)); } else if (on) { const x = n.replace(/^#\s*/, "").trim(); if (x) vias.push(x); } }
    if (on) { annotated = true; viaOf.set(id, vias); }
  }
  const dev = /(^|[-_.])(dev|test|tests|lint|docs?|ci)([-_.]|$)/i.test(basename(path)) ? true : null;
  for (const p of pkgs) raw.nodes.set(p.id, { name: p.name, version: p.version, src: idxPrivate ? "other" : "default", deps: [], dev });
  if (annotated) {
    const byName = new Map(pkgs.map((p) => [p.name, p.id])), roots: { id: string; dev: boolean }[] = [];
    for (const p of pkgs) for (const v of viaOf.get(p.id) ?? []) { if (/^-[rc]\s/.test(v)) roots.push({ id: p.id, dev: false }); else { const from = byName.get(normPy(v)); if (from) raw.nodes.get(from)!.deps.push(p.id); } }
    raw.roots = roots;
  }
  if (incl) why.push("it includes other requirements files");
  if (loose) why.push("some lines are not exact pins");
  if (!compiled && !allHashed) why.push("it shows the packages written in it, not the indirect ones");
  raw.partial = why.length ? why.join("; ") : null;
  return raw;
}

// ---- put one reader's answer into packages ---------------------------------------------------------------------------------------
function reach(nodes: Map<string, N>, starts: Iterable<string>): Set<string> {
  const seen = new Set<string>(), stack = [...starts];
  while (stack.length) { const id = stack.pop()!; if (seen.has(id) || !nodes.has(id)) continue; seen.add(id); for (const d of nodes.get(id)!.deps) if (!seen.has(d)) stack.push(d); }
  return seen;
}
const orBool = (a: boolean | null, b: boolean | null): boolean | null => (a === true || b === true ? true : a === null || b === null ? null : false);
const andBool = (a: boolean | null, b: boolean | null): boolean | null => (a === false || b === false ? false : a === null || b === null ? null : true);
/** What a registry can hold under a name; anything else (an address in front of the name, a path) is never asked about. */
const NAME_OK: Record<Ecosystem, RegExp> = { npm: /^(?:@[^/@\s|:]+\/)?[^/@\s|:]+$/, PyPI: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, Go: /^[\w.~-]+(?:\/[\w.~!+-]+)*$/, "crates.io": /^[\w-]+$/ }, VERSION_OK = /^v?\d[\w.+!-]*$/;
const ORIGIN_RANK: Record<Origin, number> = { public: 0, unknown: 1, private: 2 };

function finish(f: LockText, eco: Ecosystem, raw: Raw, priv: PrivateNames): { packages: Pkg[]; read: FileRead } {
  for (const [id, n] of raw.nodes) if (!n.local && !(NAME_OK[eco].test(n.name) && VERSION_OK.test(n.version))) { raw.nodes.delete(id); raw.skipped++; }
  const roots = raw.roots ? raw.roots.filter((r) => raw.nodes.has(r.id)) : null;
  const prod = roots ? reach(raw.nodes, roots.filter((r) => !r.dev).map((r) => r.id)) : null, direct = roots ? new Set(roots.map((r) => r.id)) : null;
  const tests = roots ? reach(raw.nodes, roots.filter((r) => r.dev).map((r) => r.id)) : null;
  const via = new Map<string, Set<string>>();
  if (roots && roots.length * raw.nodes.size <= VIA_WORK) {
    for (const r of new Set(roots.map((x) => x.id))) { const rn = raw.nodes.get(r)!; for (const id of reach(raw.nodes, [r])) if (id !== r) { let s = via.get(id); if (!s) via.set(id, (s = new Set())); s.add(rn.name); } }
  }
  const out = new Map<string, Pkg>();
  for (const [id, n] of raw.nodes) {
    if (n.local) continue;
    const dev = n.dev !== undefined ? n.dev : prod?.has(id) ? false : tests?.has(id) ? true : null, d = direct ? direct.has(id) : null;
    const origin: Origin = priv.isPrivate(eco, n.name) || n.src === "other" ? "private" : n.src === "unknown" ? "unknown" : "public";
    const key = `${n.name}\0${n.version}`, p = out.get(key), v = [...(via.get(id) ?? [])];
    if (!p) out.set(key, { ecosystem: eco, name: n.name, version: n.version, file: f.path, direct: d, dev, via: v, origin });
    else { p.direct = orBool(p.direct, d); p.dev = andBool(p.dev, dev); p.via = [...new Set([...p.via, ...v])]; if (ORIGIN_RANK[origin] > ORIGIN_RANK[p.origin]) p.origin = origin; }
  }
  const packages = [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  for (const p of packages) p.via = p.via.sort().slice(0, VIA_CAP);
  const withheld = packages.filter((p) => !sendable(p, priv)).length, why: string[] = [];
  if (raw.partial) why.push(raw.partial);
  if (raw.skipped > 0) why.push(`${raw.skipped} package${raw.skipped === 1 ? "" : "s"} from a git, file, link or address source ${raw.skipped === 1 ? "is" : "are"} not asked about`);
  if (raw.missing.size > 0) why.push(`${raw.missing.size} package${raw.missing.size === 1 ? "" : "s"} it names ${raw.missing.size === 1 ? "is" : "are"} not in it: it is cut or out of date`);
  if (withheld > 0) why.push(`${withheld} name${withheld === 1 ? "" : "s"} not asked about (private or of unknown origin)`);
  const state = why.length ? "partial" : "read";
  return { packages, read: { path: f.path, ecosystem: eco, state, why: state === "read" ? `${raw.fmt}, ${packages.length} package${packages.length === 1 ? "" : "s"}` : `${raw.fmt}: ${why.join("; ")}`, packages: packages.length, withheld } };
}

/** has: it declares dependencies at all. needs: the names its lockfile must hold, as Raw.names writes them. */
function declares(kind: Kind, text: string): { has: boolean; needs: string[] } | null {
  try {
    if (kind === "package-json") return pkgJson(text);
    if (kind === "pyproject") return pyproject(text);
    const t = parseToml(text), sets = (o: Tt): Tt[] => ["dependencies", "dev-dependencies", "build-dependencies"].map((k) => tObj(o[k]));
    const own = [t, ...Object.values(tObj(t["target"])).map(tObj)].flatMap(sets), ws = sets(tObj(t["workspace"]));
    const needs = own.flatMap((o) => Object.entries(o)).filter(([, v]) => !isObj(v) || (v["path"] === undefined && v["workspace"] === undefined)).map(([k, v]) => ((isObj(v) && tStr((v as Tt)["package"])) || k).replace(/_/g, "-"));
    return { has: [...own, ...ws].some((o) => Object.keys(o).length > 0), needs };
  } catch { return null; }
}

const LOCKS: Record<"npm" | "PyPI" | "crates.io", RegExp> = { npm: /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/, PyPI: /^(uv\.lock|poetry\.lock)$/, "crates.io": /^Cargo\.lock$/ };

/** Pure. One FileRead for each file handed in, in that order. */
export function readDeps(given: readonly LockText[], priv: PrivateNames): { packages: Pkg[]; reads: FileRead[] } {
  const files = given.map((f) => (f.text === null ? f : { path: f.path, text: lf(f.text) })), found: { packages: Pkg[]; read: FileRead | null }[] = files.map(() => ({ packages: [], read: null }));
  const holds = new Map<string, { names: Set<string>; members: Set<string> | null; read: FileRead }[]>(); // by ecosystem and folder: what the lockfiles read there hold and cover
  const idxPrivate = files.some((f) => f.text !== null && kindOf(f.path)?.kind === "requirements" && indexMoved(f.text)); // one file may be installed with the index another one names
  const siblings = new Set(files.filter((f) => basename(f.path) === "package.json").map((f) => pkgJson(f.text)?.name ?? "").filter(Boolean));
  const lockDirs = (eco: keyof typeof LOCKS): Set<string> => new Set(files.filter((f) => LOCKS[eco].test(basename(f.path))).map((f) => (dirname(f.path) === "." ? "" : dirname(f.path))));
  const dirs = { npm: lockDirs("npm"), PyPI: lockDirs("PyPI"), "crates.io": lockDirs("crates.io") };
  const dirOf = (p: string): string => (dirname(p) === "." ? "" : dirname(p));
  const nearest = (dir: string, set: Set<string>): string | null => { for (let d = dir; ; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "") { if (set.has(d)) return d; if (d === "") return null; } };
  /** the manifests a lockfile answers for: its own folder's and those below it with no lockfile of their own */
  const manifests = <T>(lockPath: string, eco: keyof typeof dirs, name: string, parse: (t: string | null) => T | null): T[] | null => {
    const d = dirOf(lockPath), out: T[] = [];
    for (const f of files) { if (basename(f.path) !== name) continue; const fd = dirOf(f.path); if ((fd === d || (d === "" ? true : fd.startsWith(`${d}/`))) && nearest(fd, dirs[eco]) === d) { const m = parse(f.text); if (m) out.push(m); } }
    return out.length ? out : null;
  };
  const isManifest = (k: Kind): boolean => k === "package-json" || k === "pyproject" || k === "cargo-toml";
  // the lockfiles first: what a manifest reads as depends on what they hold
  const turns = files.map((f, i) => ({ f, i, k: kindOf(f.path) })), late = (x: (typeof turns)[number]): number => Number(!!x.k && isManifest(x.k.kind));
  for (const { f, i, k } of turns.sort((a, b) => late(a) - late(b) || a.i - b.i)) {
    const slot = found[i]!;
    if (!k) { slot.read = { path: f.path, ecosystem: null, state: "unread", why: "not a dependency file Loki knows", packages: 0, withheld: 0 }; continue; }
    const say = (state: FileRead["state"], why: string): void => { slot.read = { path: f.path, ecosystem: k.eco, state, why, packages: 0, withheld: 0 }; };
    if (k.kind === "other") { say("unread", "Loki does not read this kind of file"); continue; }
    if (k.kind === "bun-bin") { say("unread", "a binary lockfile; Loki reads bun.lock, the text form"); continue; }
    if (k.kind === "pipfile") { say("unread", "Pipfile and Pipfile.lock are not read in this release"); continue; }
    if (f.text === null) { say("unread", "could not be read (binary, too large or no access)"); continue; }
    if (/^(?:<{7}|>{7}) /m.test(f.text)) { say("unread", "it holds the marks of a merge that was not finished"); continue; }
    const eco = k.eco!, dir = dirOf(f.path);
    try {
      if (k.kind === "go-sum") { say("read", "checksums only; the packages come from go.mod"); continue; }
      if (isManifest(k.kind)) {
        const dec = declares(k.kind, f.text);
        if (dec === null) { say("unread", "could not be parsed"); continue; }
        if (!dec.has) { say("read", "declares no dependencies"); continue; }
        const at = nearest(dir, dirs[eco as keyof typeof dirs]);
        if (at === null) { say("unread", "no lockfile beside it"); continue; }
        const locks = holds.get(`${eco}|${at}`) ?? [], rel = at === "" ? dir : dir.slice(at.length + 1), mine = locks.filter((l) => l.members === null || l.members.has(rel));
        if (locks.length > 0 && mine.length === 0) { say("unread", "the lockfile above it does not cover this folder"); continue; }
        const lacks = mine.map((l) => dec.needs.filter((n) => !l.names.has(n) && !siblings.has(n)).length), lost = lacks.length ? Math.min(...lacks) : 0, many = (n: number): string => `${n} package${n === 1 ? "" : "s"}`;
        if (lost > 0) say("partial", `${many(lost)} it asks for ${lost === 1 ? "is" : "are"} not in the lockfile`); else say("read", "the packages come from the lockfile");
        // a lockfile that lacks what its own manifest asks for is cut or out of date, so it is not complete either; a format that does not list its folders answers for its own only
        mine.forEach((l, n) => { if (lacks[n]! > 0 && (l.members !== null || dir === at)) Object.assign(l.read, { state: "partial", why: `${l.read.why}${l.read.state === "read" ? ": " : "; "}${many(lacks[n]!)} that ${f.path} asks for ${lacks[n] === 1 ? "is" : "are"} not in it` }); });
        continue;
      }
      let raw: Raw;
      switch (k.kind) {
        case "npm-lock": raw = readNpmLock(f.text, manifests(f.path, "npm", "package.json", pkgJson)); break;
        case "pnpm": raw = readPnpm(f.text); break;
        case "yarn": raw = readYarn(f.text, manifests(f.path, "npm", "package.json", pkgJson)); break;
        case "bun": raw = readBun(f.text); break;
        case "uv": raw = readUv(f.text); break;
        case "poetry": raw = readPoetry(f.text, manifests(f.path, "PyPI", "pyproject.toml", pyproject)); break;
        case "cargo-lock": raw = readCargo(f.text); break;
        case "go-mod": raw = readGoMod(f.text); break;
        default: raw = readRequirements(f.text, f.path, idxPrivate);
      }
      const done = finish(f, eco, raw, priv);
      Object.assign(slot, done);
      if (k.kind !== "go-mod" && k.kind !== "requirements") { const key = `${eco}|${dir}`; holds.set(key, [...(holds.get(key) ?? []), { names: raw.names, members: raw.members, read: done.read }]); }
    } catch (e) { say("unread", `could not be parsed: ${String((e as Error).message ?? e).slice(0, 80)}`); }
  }
  return { packages: found.flatMap((x) => x.packages), reads: found.flatMap((x) => (x.read ? [x.read] : [])) };
}
