// T10 (redesign): supply-chain guard v2. The model DECLARES the new third-party registry dependencies it added
// (.loki/supply-declared.json in the repo, bounded reader); the harness PROVES each one with the ecosystem's own resolver under the
// user's config (npm view, pip index versions, cargo search, go list). The harness never parses manifest or
// lockfile formats (FC-36); the one exception is supply/lock_read.ts, which reads the packages out of a lockfile for the known-holes proof (hole_proof.ts). Only a declared registry dep that does not resolve is FAILED; everything the
// tooling cannot answer is NOT PROVEN. The last part holds the agent itself to the version and checksum its adapter was tested with.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { agentChecksums, agentPins } from "../util/claude_model.ts";
import { run } from "../util/shell.ts";
import { holeProof, type HoleProofBlock, type HoleProofAsk } from "./hole_proof.ts";

export type SupplyStatus = "ok" | "nonexistent" | "too_new" | "allowlisted" | "unreachable" | "unsupported" | "capped";
export interface SupplyEntry { ecosystem: string; name: string; version_spec: string; registry: string; status: SupplyStatus; age_days?: number }
export interface SupplyBlock { guard: "v2"; warn_age_days: number; fail_age_days: number | null; declared: number; entries: SupplyEntry[]; holes?: HoleProofBlock }
export interface SupplyResult { block: SupplyBlock | null; notProven: string[]; blocked: boolean; lowers?: "NOT_PROVEN" | "FAILED" }
export interface DeclaredDep { ecosystem: string; name: string; version_spec: string; registry: string }
export type Resolution = { status: "exists"; firstPublish?: number } | { status: "missing" } | { status: "unproven" };
export type Resolver = (dep: DeclaredDep, cwd: string, env: NodeJS.ProcessEnv) => Promise<Resolution>;

export const MIN_AGE_DAYS = 7; // warning threshold; a hard fail on age needs LOKI_SUPPLY_MIN_AGE_DAYS
export const DECLARED_FILE = "supply-declared.json";
const MAX_CHECKED = 50, MAX_DECLARED = 200, MAX_FILE_BYTES = 64 * 1024, DAY_MS = 86400000;
const MANIFESTS = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements.*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile|Pipfile\.lock|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile|Gemfile\.lock|composer\.json|composer\.lock|pom\.xml|build\.gradle(\.kts)?)$/;

/** A positive LOKI_SUPPLY_MIN_AGE_DAYS makes a younger package a hard fail; otherwise age only warns. */
export function failAgeDays(env: NodeJS.ProcessEnv): number | null { const n = Number(env["LOKI_SUPPLY_MIN_AGE_DAYS"]); return Number.isFinite(n) && n > 0 ? n : null; }
/** Only a nonexistent declared dependency (or an opted-in age fail) changes the verdict; VERIFIED becomes FAILED, nothing else moves. */
export function supplyVerdict<V extends string>(verdict: V, r: SupplyResult): V { return verdict !== "VERIFIED" ? verdict : r.blocked || r.lowers === "FAILED" ? ("FAILED" as V) : r.lowers === "NOT_PROVEN" ? ("NOT_PROVEN" as V) : verdict; } // lowers comes from the known-holes proof (hole_proof.ts) and only ever lowers VERIFIED
export function isManifestPath(path: string): boolean { return MANIFESTS.test(basename(path)); }

const ECO: Record<string, string> = { npm: "npm", node: "npm", pypi: "pypi", pip: "pypi", python: "pypi", cargo: "cargo", crates: "cargo", go: "go", golang: "go" };
const NAME = /^[A-Za-z0-9@][A-Za-z0-9@._/~+-]{0,213}$/;

/** Bounded, validating reader: null means no usable declaration (absent, oversized or malformed), never a throw. */
export function readDeclared(repoDir: string): { deps: DeclaredDep[]; problem: string | null } {
  const p = join(repoDir, ".loki", DECLARED_FILE);
  if (!existsSync(p)) return { deps: [], problem: null };
  try {
    if (statSync(p).size > MAX_FILE_BYTES) return { deps: [], problem: "declaration file too large" };
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!Array.isArray(j)) return { deps: [], problem: "declaration is not a JSON array" };
    const deps: DeclaredDep[] = [];
    for (const o of j.slice(0, MAX_DECLARED)) {
      if (!o || typeof o !== "object") continue;
      const r = o as Record<string, unknown>;
      const eco = ECO[String(r["ecosystem"] ?? "").toLowerCase()] ?? String(r["ecosystem"] ?? "").toLowerCase().slice(0, 30);
      const name = String(r["name"] ?? "");
      if (!eco || !NAME.test(name)) continue;
      deps.push({ ecosystem: eco, name, version_spec: String(r["version_spec"] ?? "").slice(0, 100), registry: String(r["registry"] ?? "default").slice(0, 200) });
    }
    return { deps, problem: null };
  } catch { return { deps: [], problem: "declaration unreadable" }; }
}

export function readAllowlist(repoDir: string): Set<string> {
  const p = join(repoDir, ".loki", "supply-allowlist");
  if (!existsSync(p)) return new Set();
  try { return new Set(readFileSync(p, "utf8").split("\n").map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean)); } catch { return new Set(); }
}

/** Pure classifier for a resolver command's outcome. Anything not clearly "absent" is unproven. */
export function classify(eco: string, name: string, exitCode: number, stdout: string, stderr: string): Resolution {
  const err = `${stderr}\n${stdout}`;
  if (eco === "npm") {
    if (exitCode === 0) { const m = /"?(\d{4}-\d\d-\d\dT[\d:.]+Z)"?/.exec(stdout); return m ? { status: "exists", firstPublish: Date.parse(m[1]!) } : { status: "exists" }; }
    return /E404|404 Not Found|is not in this registry/i.test(err) ? { status: "missing" } : { status: "unproven" };
  }
  if (eco === "pypi") {
    if (exitCode === 0) return /Available versions/i.test(stdout) ? { status: "exists" } : { status: "unproven" };
    return /No matching distribution|from versions: none/i.test(err) ? { status: "missing" } : { status: "unproven" };
  }
  if (eco === "cargo") {
    if (exitCode !== 0) return { status: "unproven" };
    const norm = (x: string): string => x.toLowerCase().replace(/_/g, "-");
    return stdout.split("\n").some((l) => norm(l).startsWith(`${norm(name)} = `)) ? { status: "exists" } : { status: "missing" };
  }
  if (eco === "go") {
    if (exitCode === 0) return { status: "exists" };
    return /no matching versions|not found|404|410/i.test(err) && !/dial tcp|timeout|no such host|connection/i.test(err) ? { status: "missing" } : { status: "unproven" };
  }
  return { status: "unproven" };
}

/** INTERIM FALLBACK: a fixed per-ecosystem command table. Upgrade path: resolver commands sourced from the Project Model (slice for 11.3.3 L4). */
/** Default resolver: the ecosystem's own tool, run in the repo so the user's .npmrc / pip.conf / cargo config apply. */
export const defaultResolver: Resolver = async (dep, cwd) => {
  const argv: Record<string, string[]> = {
    npm: ["npm", "view", dep.name, "time.created", "--json"],
    pypi: ["pip", "index", "versions", "--pre", "--ignore-requires-python", dep.name],
    cargo: ["cargo", "search", dep.name, "--limit", "5"],
    go: ["go", "list", "-m", "-json", `${dep.name}@latest`],
  };
  const cmd = argv[dep.ecosystem];
  if (!cmd || dep.name.startsWith("-")) return { status: "unproven" };
  try {
    const r = await run(cmd, { cwd, timeoutMs: 10000 });
    return classify(dep.ecosystem, dep.name, r.exitCode, r.stdout, r.stderr);
  } catch { return { status: "unproven" }; } // tool absent or timed out
};

export const PUBLIC_HOSTS = new Set(["registry.npmjs.org", "registry.npmjs.com", "registry.yarnpkg.com", "npmjs.com", "npmjs.org", "pypi.org", "pypi.python.org", "files.pythonhosted.org", "crates.io", "index.crates.io", "static.crates.io", "proxy.golang.org", "golang.org", "pkg.go.dev"]);
export const hostOf = (u: string): string => u.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "").split(/[/?#\s]/)[0]!.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
const privateUrl = (u: string): boolean => /[a-z0-9]/i.test(u) && !PUBLIC_HOSTS.has(hostOf(u));
const readSmall = (p: string): string => { try { return statSync(p).size <= MAX_FILE_BYTES ? readFileSync(p, "utf8") : ""; } catch { return ""; } };

/** The ecosystem decides the default registry; only the USER's own config may move it. The model's declared `registry` text is never consulted. */
export function userConfigPrivate(eco: string, repoDir: string, env: NodeJS.ProcessEnv, goEnv: Record<string, string> = {}, name = ""): boolean {
  const home = env["HOME"] ?? "";
  const files = (...p: string[]): string[] => p.filter((x) => x !== "").map((x) => readSmall(x));
  if (eco === "npm") {
    if (privateUrlList([env["npm_config_registry"] ?? "", env["NPM_CONFIG_REGISTRY"] ?? ""])) return true;
    return files(join(repoDir, ".npmrc"), home ? join(home, ".npmrc") : "").some((t) => t.split("\n").some((l) => { const m = /^\s*(?:(@[^:\s]+):)?registry\s*=\s*(\S+)/.exec(l); return !!m && privateUrl(m[2]!) && (m[1] === undefined || name.startsWith(`${m[1]}/`)); })); // a scoped line applies only to its own scope
  }
  if (eco === "pypi") {
    if (privateUrlList([env["PIP_INDEX_URL"] ?? "", env["PIP_EXTRA_INDEX_URL"] ?? ""])) return true;
    const cfg = [env["PIP_CONFIG_FILE"] ?? "", home ? join(home, ".config", "pip", "pip.conf") : "", home ? join(home, ".pip", "pip.conf") : "", join(repoDir, "pip.conf")];
    return files(...cfg).some((t) => t.split("\n").some((l) => { const m = /^\s*(?:extra-)?index-url\s*[=:]\s*(.+)$/.exec(l); return !!m && m[1]!.split(/\s+/).some(privateUrl); }));
  }
  if (eco === "cargo") {
    if (Object.keys(env).some((k) => /^CARGO_REGISTRIES_.+_INDEX$/.test(k) || /^CARGO_SOURCE_/.test(k))) return true;
    return files(join(repoDir, ".cargo", "config.toml"), join(repoDir, ".cargo", "config"), home ? join(home, ".cargo", "config.toml") : "", home ? join(home, ".cargo", "config") : "").some((t) => /^\s*\[(registries\.|source\.)/m.test(t) || /replace-with\s*=/.test(t));
  }
  if (eco === "go") {
    const gp = goEnv["GOPROXY"] ?? env["GOPROXY"] ?? "";
    return gp.split(/[,|]/).map((x) => x.trim()).filter((x) => x && x !== "direct" && x !== "off").some(privateUrl);
  }
  return false;
}
const privateUrlList = (v: string[]): boolean => v.some((x) => x.split(/\s+/).some((u) => u !== "" && privateUrl(u)));

/** Go module path matched by GOPRIVATE / GONOPROXY (comma-separated globs on path prefixes). */
export function goPrivate(d: DeclaredDep, env: NodeJS.ProcessEnv): boolean {
  if (d.ecosystem !== "go") return false;
  const pats = `${env["GOPRIVATE"] ?? ""},${env["GONOPROXY"] ?? ""}`.split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean); // the go tool ignores a trailing slash too
  const parts = d.name.split("/");
  return pats.some((pat) => { const n = pat.split("/").length; const re = new RegExp(`^${pat.split("/").map((seg) => seg.replace(/[.+^${}()|\\[\]]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join("/")}$`); return re.test(parts.slice(0, n).join("/")); });
}

/** The go tool's own settings, `go env -w` values included. With no go tool here, the file those values are kept in, under the environment. */
export async function readGoEnv(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  try {
    const clean = Object.fromEntries(Object.entries(env).filter((kv): kv is [string, string] => typeof kv[1] === "string"));
    const r = await run(["go", "env", "-json", "GOPRIVATE", "GONOPROXY", "GOPROXY"], { cwd, timeoutMs: 10000, env: clean });
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, String(v)]));
  } catch {
    const home = env["HOME"] ?? "", out: Record<string, string> = {};
    const kept = [env["GOENV"] ?? "", env["XDG_CONFIG_HOME"] ? join(env["XDG_CONFIG_HOME"], "go", "env") : "", ...(home ? [join(home, ".config", "go", "env"), join(home, "Library", "Application Support", "go", "env")] : [])];
    for (const l of kept.filter(Boolean).map(readSmall).join("\n").split("\n")) { const m = /^(GOPRIVATE|GONOPROXY|GOPROXY)=(.*)$/.exec(l.trim()); if (m) out[m[1]!] ??= m[2]!; }
    for (const k of ["GOPRIVATE", "GONOPROXY", "GOPROXY"]) if (env[k]) out[k] = env[k]!;
    return out;
  }
}

let injected: Resolver | null = null;

export async function supplyGuard(repoDir: string, changedFiles: string[], declared: { deps: DeclaredDep[]; problem: string | null }, env: NodeJS.ProcessEnv, opts: { resolver?: Resolver; now?: number; goEnv?: Record<string, string>; holes?: Omit<HoleProofAsk, "repoDir" | "changed" | "env"> } = {}): Promise<SupplyResult> {
  const holes = opts.holes ? await holeProof({ ...opts.holes, repoDir, changed: changedFiles, env }).catch(() => null) : null; // known holes: the proof that a fix worked and that nothing came with it
  const held = holes && holes.lowers !== "none" ? { lowers: holes.lowers } : {}, holeNote = holes && holes.lowers !== "none" ? [`known holes ${holes.lowers === "FAILED" ? "FAILED" : "NOT PROVEN"}: ${holes.why}`] : [];
  const none: SupplyResult = holes ? { block: { guard: "v2", warn_age_days: MIN_AGE_DAYS, fail_age_days: failAgeDays(env), declared: 0, entries: [], holes }, notProven: holeNote, blocked: false, ...held } : { block: null, notProven: [], blocked: false };
  const touched = changedFiles.filter(isManifestPath);
  if (touched.length === 0) return none; // the diff adds or changes no dependency file
  const resolver = opts.resolver ?? injected ?? defaultResolver, now = opts.now ?? Date.now(), failAge = failAgeDays(env);
  // `go env` so values set with `go env -w` count; only asked when a go dependency is declared and the real resolver is in use
  const goEnv = opts.goEnv ?? (declared.deps.some((x) => x.ecosystem === "go") && !opts.resolver && !injected ? await readGoEnv(repoDir) : {});
  const notProven: string[] = []; let blocked = false;
  if (declared.problem) notProven.push(`supply guard NOT PROVEN: ${declared.problem}`);
  if (declared.deps.length === 0) {
    if (!declared.problem) notProven.push(`supply guard WARNING: dependencies changed (${[...new Set(touched)].slice(0, 5).join(", ")}) but none declared; not checked`);
    return { block: { guard: "v2", warn_age_days: MIN_AGE_DAYS, fail_age_days: failAge, declared: 0, entries: [], ...(holes ? { holes } : {}) }, notProven: [...notProven, ...holeNote], blocked: false, ...held };
  }
  const allow = readAllowlist(repoDir), cache = new Map<string, Promise<Resolution>>();
  let checked = 0;
  const entries: SupplyEntry[] = [];
  for (const d of declared.deps) {
    const base = { ecosystem: d.ecosystem, name: d.name, version_spec: d.version_spec, registry: d.registry };
    if (!["npm", "pypi", "cargo", "go"].includes(d.ecosystem)) { entries.push({ ...base, status: "unsupported" }); continue; }
    if (allow.has(d.name)) { entries.push({ ...base, status: "allowlisted" }); continue; }
    if (++checked > MAX_CHECKED) { entries.push({ ...base, status: "capped" }); continue; }
    const key = `${d.ecosystem}:${d.name}`;
    let h = cache.get(key); if (!h) { h = resolver(d, repoDir, env).catch((): Resolution => ({ status: "unproven" })); cache.set(key, h); }
    let res = await h;
    if (res.status === "missing" && (userConfigPrivate(d.ecosystem, repoDir, env, goEnv, d.name) || goPrivate(d, { ...env, ...goEnv }))) res = { status: "unproven" }; // user config points elsewhere than the public default
    if (res.status === "missing") entries.push({ ...base, status: "nonexistent" });
    else if (res.status === "unproven") entries.push({ ...base, status: "unreachable" });
    else if (res.firstPublish === undefined || !Number.isFinite(res.firstPublish)) entries.push({ ...base, status: "ok" });
    else { const age = Math.floor((now - res.firstPublish) / DAY_MS); entries.push({ ...base, status: age < MIN_AGE_DAYS || (failAge !== null && age < failAge) ? "too_new" : "ok", age_days: age }); }
  }
  for (const e of entries) {
    const id = `${e.ecosystem}:${e.name}`;
    if (e.status === "nonexistent") { blocked = true; notProven.push(`supply guard FAILED: declared dependency ${id} does not resolve in the registry (possible hallucinated package)`); }
    else if (e.status === "too_new") {
      if (failAge !== null && (e.age_days ?? 0) < failAge) { blocked = true; notProven.push(`supply guard FAILED: ${id} first published ${e.age_days} days ago (LOKI_SUPPLY_MIN_AGE_DAYS=${failAge}); allowlist in .loki/supply-allowlist to accept`); }
      else notProven.push(`supply guard WARNING: ${id} first published ${e.age_days} days ago (under ${MIN_AGE_DAYS}); verdict unchanged`);
    }
    else if (e.status === "unreachable") notProven.push(`supply guard NOT PROVEN: resolver could not answer for ${id}`);
    else if (e.status === "capped") notProven.push(`supply guard: not checked: cap ${MAX_CHECKED} exceeded: ${id}`);
    else if (e.status === "unsupported") notProven.push(`supply guard: not checked (ecosystem unsupported in v1): ${id}`);
    else if (e.status === "allowlisted") notProven.push(`supply guard: allowlisted, not checked: ${id}`);
  }
  return { block: { guard: "v2", warn_age_days: MIN_AGE_DAYS, fail_age_days: failAge, declared: declared.deps.length, entries, ...(holes ? { holes } : {}) }, notProven: [...notProven, ...holeNote], blocked, ...held };
}

// ---- the agent itself (#945) -------------------------------------------------------------------------------------------------
/** Which program ran, against the one its adapter was conformance-tested with. pinned: version and checksum match. version: the version matches and the
 *  catalog has no checksum for this platform. unpinned agent: another version or another program, allowed by the person's flag. */
export type PinState = "pinned" | "version" | "unpinned agent";
export interface AgentSeen { adapter: string; version: string; sha256: string | null; pin: PinState }
export const ALLOW_UNPINNED_ENV = "LOKI_ALLOW_UNPINNED_AGENT", AGENT_SEEN_ENV = "LOKI_AGENT_SEEN";
export const unpinnedAllowed = (env: Readonly<Record<string, string | undefined>>): boolean => /^(1|true|yes|on)$/i.test((env[ALLOW_UNPINNED_ENV] ?? "").trim());

/** The sha256 of a program, kept by its real path, size and time of change: an agent is hundreds of megabytes, and it is asked for at every start. */
export function programSha256(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const path = realpathSync(bin), st = statSync(path), key = `${path}|${st.size}|${st.mtimeMs}|${st.ino}`;
    const store = join(env["HOME"] || homedir(), ".loki", "agent-checksums.json");
    const kept = ((): Record<string, string> => { try { return JSON.parse(readFileSync(store, "utf8")) as Record<string, string>; } catch { return {}; } })();
    if (/^[0-9a-f]{64}$/.test(kept[key] ?? "")) return kept[key]!;
    const h = createHash("sha256"), fd = openSync(path, "r"), buf = Buffer.allocUnsafe(8 * 1024 * 1024);
    try {
      for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
    } finally {
      closeSync(fd);
    }
    const sha = h.digest("hex");
    try {
      mkdirSync(join(store, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(store, `${JSON.stringify({ ...Object.fromEntries(Object.entries(kept).slice(-20)), [key]: sha }, null, 2)}\n`, { mode: 0o600 });
    } catch { /* read again next time */ }
    return sha;
  } catch {
    return null;
  }
}
/** One program held against the pin of its adapter. platform: "<platform>-<arch>" of the machine it runs on, a container's own included. */
export function comparePin(adapter: string, provider: string, seen: { version: string | null; sha256: readonly string[] }, platform: string): AgentSeen {
  const want = agentPins()[adapter] ?? "", sum = agentChecksums(provider)[platform], version = seen.version ?? "unknown";
  const sha256 = (sum && seen.sha256.includes(sum) ? sum : seen.sha256[0]) ?? null;
  const pin: PinState = version !== want ? "unpinned agent" : sum === undefined ? "version" : seen.sha256.includes(sum) ? "pinned" : "unpinned agent";
  return { adapter, version, sha256, pin };
}
/** Why a run may not start on this agent, in one line, or null. */
export function pinRefusal(seen: AgentSeen, where: string, fix: string, env: Readonly<Record<string, string | undefined>>): string | null {
  if (seen.pin !== "unpinned agent" || unpinnedAllowed(env)) return null;
  const want = agentPins()[seen.adapter] ?? "unknown";
  const what = seen.version === want ? `is ${seen.version} but not the program Loki was tested with (its checksum differs)` : `is ${seen.version}, and Loki was tested with ${want}`;
  return `${where} ${what}. ${fix}, or run with --allow-unpinned-agent, and the statement then says unpinned agent. Nothing was run.`;
}
const IMAGE_PROBE = 'bin="$(command -v "$1")" || exit 3; "$1" --version 2>/dev/null | head -n 1; uname -m; { readlink -f "$bin"; find /usr/lib/node_modules -type f \\( -name "claude*" -o -name "opencode*" \\) -size +20M 2>/dev/null; } | sort -u | while IFS= read -r f; do sha256sum "$f" 2>/dev/null || shasum -a 256 "$f"; done | cut -d" " -f1';
/** The agent an image holds: its version, and the checksum of every program its launcher may start. program: what the adapter starts, the provider's own
 *  name for most. */
export function agentInImage(adapter: string, provider: string, image: string, dockerEnv: NodeJS.ProcessEnv, program: string = provider): AgentSeen {
  const r = spawnSync("docker", ["run", "--rm", "--network", "none", "--read-only", "--entrypoint", "sh", image, "-c", IMAGE_PROBE, "loki-pin", program], { env: dockerEnv, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "ignore"] });
  const [said = "", arch = "", ...sums] = (r.stdout ?? "").split("\n").map((l) => l.trim());
  return comparePin(adapter, provider, { version: /\d+\.\d+\.\d+/.exec(said)?.[0] ?? null, sha256: sums.filter((x) => /^[0-9a-f]{64}$/.test(x)) }, `linux-${/^(aarch64|arm64)$/.test(arch) ? "arm64" : "x64"}`);
}
/** The version a program says it is. */
export function versionOf(bin: string): string | null {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
  return /\d+\.\d+\.\d+/.exec(r.stdout ?? "")?.[0] ?? null;
}
/** The agent of a program on this machine. */
export const agentOnHost = (adapter: string, provider: string, bin: string, version: string | null, env: NodeJS.ProcessEnv = process.env): AgentSeen => {
  const sha = programSha256(bin, env);
  return comparePin(adapter, provider, { version, sha256: sha ? [sha] : [] }, `${process.platform}-${process.arch}`);
};
