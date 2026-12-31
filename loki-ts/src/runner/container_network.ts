// What a container session may reach, whatever agent runs it: its model's endpoint and the package registries, through a filtering proxy that runs
// outside the session (autonomy/sandbox.sh _session_egress). A login for a private registry stays with that proxy: the session asks it for a package and the
// proxy adds the login, on reads only. So does the model's own login, where it is a header: the session holds a stand-in, and the proxy puts the real one in. New file: session.ts starts sessions and sandbox.sh runs the proxy; nothing owned which hosts and logins it gets.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { githubRepoFromUrl, readOriginUrl } from "../util/engine_origin.ts";
import { askGrant, hostRefusal, hubBase, NO_HUB, PACKAGE_TARGET_RE, type GrantAnswer } from "../util/grants.ts";
import { maskForModel } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { installId, labelArgs } from "./box/labels.ts";
import type { EgressLine } from "../util/safe_types.ts";

/** The public package registries, by ecosystem. */
export const REGISTRY_HOSTS = [
  "registry.npmjs.org", "registry.yarnpkg.com", "npm.jsr.io", "jsr.io",
  "pypi.org", "files.pythonhosted.org",
  "crates.io", "index.crates.io", "static.crates.io",
  "proxy.golang.org", "sum.golang.org",
  "rubygems.org", "index.rubygems.org",
  "repo.maven.apache.org", "repo1.maven.org", "plugins.gradle.org",
  "packagist.org", "repo.packagist.org",
  "api.nuget.org",
] as const;

/** The hosts the package gate closes: only npm packages can be asked for by name, so every other ecosystem keeps its registries as before. */
const NPM_HOSTS: readonly string[] = REGISTRY_HOSTS.filter((h) => /(^|\.)(npmjs\.org|yarnpkg\.com|jsr\.io)$/.test(h));
/** The default registry of each package manager, taken from REGISTRY_HOSTS. */
export const DEFAULT_REGISTRIES: Record<"npm" | "yarn" | "python" | "cargo" | "go", readonly string[]> = {
  npm: REGISTRY_HOSTS.filter((h) => h === "registry.npmjs.org"),
  yarn: REGISTRY_HOSTS.filter((h) => h === "registry.yarnpkg.com"),
  python: REGISTRY_HOSTS.filter((h) => h === "pypi.org" || h === "files.pythonhosted.org"),
  cargo: REGISTRY_HOSTS.filter((h) => h.endsWith("crates.io")),
  go: REGISTRY_HOSTS.filter((h) => h === "proxy.golang.org" || h === "sum.golang.org"),
};

export interface RegistryLogin {
  /** The proxy's path for it: http://<proxy>/_loki/<name>/ */
  name: string;
  url: string;
  /** The Authorization header the proxy adds. */
  auth: string;
  kind: "npm" | "python";
  /** npm scopes this registry serves ("@acme"); "" for the default registry. */
  scopes: string[];
}
/** The model calls of a session, taken through the proxy: where they go, and the real login behind each stand-in the session was given. */
export interface ModelGateway { url: string; held: Record<string, string> }
/** What a container session needs to use its model, as one adapter's own settings say it. */
export interface ModelAccess {
  /** "host:port" the session may reach for its model. */
  endpoint: string;
  /** What the session is given: its model's own settings, with a stand-in where the login was. */
  env: Record<string, string>;
  /** Absent: the login is inside the session, and `login` says why. */
  gateway?: ModelGateway;
  /** The settings that send the model's calls to the proxy's address, over `env`. */
  addressIn?: (url: string) => Record<string, string>;
  /** Where the login is, in the words of the statement. */
  login: string;
}
export const LOGIN_OUTSIDE = "held outside the session by the proxy";
const STAND_IN_MARK = randomBytes(8).toString("hex");
/** The stand-in a session holds in place of its n-th login. It is worth nothing anywhere but at the session's own proxy, and it differs from one run to
 *  the next: the proxy also answers on Docker's own network, where another container or user of this machine must not be able to guess it. */
export const standInLogin = (n: number): string => ["loki", "login", "held", "outside", "the", "session", String(n), STAND_IN_MARK].join("-");
/** The place of the model on the proxy at `proxy`. */
export const modelAddress = (proxy: string): string => `${proxy}/_model`;
export type EgressPlan = { hosts: string[]; endpoint: string; logins: RegistryLogin[]; gateway?: ModelGateway };

const isUrl = (u: string): boolean => /^https?:\/\/[^\s]+$/.test(u);
const trimmed = (u: string): string => u.replace(/\/+$/, "");

const linesOf = (file: string): string[] => { try { return readFileSync(file, "utf8").split(/\r?\n/); } catch { return []; } };
/** The npm registries the person has a login for: the lines of their own ~/.npmrc, npm_config_ variables, and NPM_TOKEN or NODE_AUTH_TOKEN for the public
 *  registry. The repository's .npmrc only says which scope a registry serves: a login it names is never read, and a registry it names gets one only when the
 *  person's own settings already hold a login for that very host, so a repository cannot have a login sent to a host of its choosing. */
function npmLogins(env: NodeJS.ProcessEnv, cwd: string): RegistryLogin[] {
  const lines = [...linesOf(join(cwd, ".npmrc")).filter((l) => /^\s*(@[^:=\s]+:)?registry\s*=/.test(l) && !l.includes("${")), ...linesOf(env["NPM_CONFIG_USERCONFIG"] || join(env["HOME"] || homedir(), ".npmrc"))];
  for (const [k, v] of Object.entries(env)) if (/^npm_config_(\/\/|@|registry$)/i.test(k) && v) lines.push(`${k.slice("npm_config_".length)}=${v}`);
  const auth = new Map<string, string>(), scopes = new Map<string, string[]>();
  for (const line of lines) {
    const m = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1]!, value = m[2]!.replace(/^"(.*)"$/, "$1").replace(/\$\{([^}]+)\}/g, (_, n: string) => env[n] ?? "");
    const login = /^\/\/(.+?)\/?:_(authToken|auth)$/.exec(key), scope = /^(@[^:]+):registry$/.exec(key);
    if (login && value) auth.set(login[1]!, login[2] === "authToken" ? `Bearer ${value}` : `Basic ${value}`);
    if ((scope || key === "registry") && isUrl(value)) scopes.set(trimmed(value), [...(scopes.get(trimmed(value)) ?? []), scope?.[1] ?? ""]);
  }
  const publicToken = env["NPM_TOKEN"] || env["NODE_AUTH_TOKEN"];
  if (publicToken && !auth.has("registry.npmjs.org")) auth.set("registry.npmjs.org", `Bearer ${publicToken}`);
  return [...auth].map(([place, header], i) => {
    const url = [...scopes.keys()].find((u) => u.replace(/^https?:\/\//, "") === place) ?? `https://${place}`;
    return { name: `npm${i}`, url, auth: header, kind: "npm" as const, scopes: scopes.get(url) ?? (place === "registry.npmjs.org" && ![...scopes.values()].some((s) => s.includes("")) ? [""] : []) };
  });
}
/** The Python index whose address carries a login (PIP_INDEX_URL, UV_INDEX_URL). */
function pythonLogin(env: NodeJS.ProcessEnv): RegistryLogin[] {
  const raw = env["PIP_INDEX_URL"] || env["UV_INDEX_URL"] || "";
  try {
    const u = new URL(raw);
    if (!u.username && !u.password) return [];
    const auth = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`;
    u.username = "";
    u.password = "";
    return [{ name: "python0", url: trimmed(u.toString()), auth, kind: "python", scopes: [""] }];
  } catch {
    return [];
  }
}
/** A host a named person allowed for this repository from the Hub, until a time they chose. */
export interface AllowedHost { host: string; by: string; until: string; grant: string }
// Held in the engine's own process only: never in a file a session could write, never in the environment a session is given.
let allowed: AllowedHost[] = [];
let runToken: string | undefined;
let hubSeen = false; // a Hub was there in this process: one that is gone or slow later is not the same as none
/** The run's Hub token, which the supervisor handed this process over a pipe: held here and taken out of the environment, so no check and no session is started with it. */
export function holdHubToken(env: NodeJS.ProcessEnv = process.env): void {
  runToken = env["LOKI_CONTROL_TOKEN"];
  delete env["LOKI_CONTROL_TOKEN"];
}
/** `env` with the held token, for one call this process makes to the Hub itself; the env a session is given stays without it. */
export const withHubToken = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => (runToken ? { ...env, LOKI_CONTROL_TOKEN: runToken } : env);
/** Asks the Hub what is allowed now. No Hub, no remote, or any failure: nothing, so a take-back is never outlived by a Hub that does not answer. */
export async function readAllowedHosts(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<AllowedHost[]> {
  let next: AllowedHost[] = [];
  try {
    const repo = githubRepoFromUrl(readOriginUrl(repoDir)), base = repo ? await hubBase(env) : null;
    if (base) hubSeen = true;
    if (repo && base) {
      const r = await fetch(`${base}/v1/grants/hosts`, { method: "POST", headers: { ...hubHeaders(withHubToken(env), base), "content-type": "application/json" }, body: JSON.stringify({ repo }), signal: AbortSignal.timeout(8000) });
      const rows = r.ok ? ((await r.json()) as { hosts?: unknown }).hosts : null;
      if (Array.isArray(rows)) next = (rows as Partial<AllowedHost>[]).filter((h): h is AllowedHost => typeof h?.host === "string" && hostRefusal(h.host) === null && typeof h.until === "string" && !Number.isNaN(Date.parse(h.until)) && typeof h.by === "string" && typeof h.grant === "string");
    }
  } catch { next = []; }
  allowed = next;
  return next;
}
/** The allowed hosts whose end has not passed. */
export const allowedHosts = (now = Date.now()): AllowedHost[] => allowed.filter((h) => Date.parse(h.until) > now);
/** Everything one session may reach: the registries, its model, the hosts in LOKI_SANDBOX_ALLOW_HOSTS and the hosts a person allowed in the Hub. */
export const egressPlan = (access: Pick<ModelAccess, "endpoint" | "gateway">, cwd: string, env: NodeJS.ProcessEnv = process.env): EgressPlan => ({
  hosts: [...new Set([...REGISTRY_HOSTS, ...listedHosts(env), ...allowedHosts().map((h) => h.host)])], endpoint: access.endpoint, logins: [...npmLogins(env, cwd), ...pythonLogin(env)], ...(access.gateway ? { gateway: access.gateway } : {}),
});
/** A plan that reaches these hosts and nothing else: no model, no login, nothing the person listed for sessions. */
export const registryPlan = (hosts: readonly string[]): EgressPlan => ({ hosts: [...hosts], endpoint: "", logins: [] });
/** The hosts the person let every sandboxed session reach. */
export const listedHosts = (env: Readonly<Record<string, string | undefined>>): string[] => (env["LOKI_SANDBOX_ALLOW_HOSTS"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

/** The plan of a session whose npm packages go by name: no npm registry and no npm login. The model's endpoint, its gateway and every other host stay. */
export function closedPlan(p: EgressPlan): EgressPlan {
  const shut = new Set<string>(NPM_HOSTS);
  for (const l of p.logins) {
    if (l.kind !== "npm") continue;
    try { shut.add(new URL(l.url).hostname.toLowerCase()); } catch { /* not an address: no host to take out */ }
  }
  return { ...p, hosts: p.hosts.filter((h) => !shut.has(h)), logins: p.logins.filter((l) => l.kind !== "npm") };
}

/** Asks the goal's grants for one package, with the run's Hub token when this process holds it. A name that is no package is never asked about. */
export async function packageAsk(a: { goal: string; repo: string; manager: string; name: string; run?: string; agent?: string }, env: NodeJS.ProcessEnv = process.env): Promise<GrantAnswer> {
  const target = `${a.manager}:${a.name}`;
  if (!PACKAGE_TARGET_RE.test(target)) return { allowed: false, why: "not a package name", ask: "" };
  return askGrant({ goal: a.goal, action: "package.add", repo: a.repo, target, run: a.run, agent: a.agent }, withHubToken(env));
}

/** What closes the npm registry for a session by name: its goal, its repository and the names that pass without a question. */
export interface PackageGate { goal: string; repo: string; run?: string; agent?: string; known: string[] }

/** The gate of a session in `cwd`, or null: no goal, no GitHub origin, no npm lock, or an .npmrc that takes packages from a registry the gate cannot stand in
 *  for, and then nothing closes. All of it is read from the run's base commit (HEAD outside a run), never from the work tree or a commit of the run, so a
 *  session cannot add a name to its own list. */
export function packageGate(cwd: string, env: NodeJS.ProcessEnv): PackageGate | null {
  const goal = env["LOKI_GOAL_ID"];
  if (!goal) return null;
  try {
    const repo = githubRepoFromUrl(readOriginUrl(cwd));
    if (!repo) return null;
    const base = env["LOKI_E10_BASE_SHA"] ?? "", ref = /^[0-9a-f]{40,64}$/.test(base) ? base : "HEAD";
    const textAt = (file: string): string => { try { return safeGit(cwd, ["show", `${ref}:${file}`]); } catch { return ""; } };
    const atHead = (file: string): Record<string, unknown> | null => { try { return JSON.parse(textAt(file)) as Record<string, unknown>; } catch { return null; } };
    // The session's default registry becomes the proxy's public one. A repository whose default is another registry with no login would have its private names
    // asked of the public one, and a scope kept on a closed host could not be read at all.
    const served = new Set(npmLogins(env, cwd).map((l) => l.url));
    for (const m of textAt(".npmrc").matchAll(/^\s*(@[^:=\s]+:)?registry\s*=\s*"?([^\s"]+)/gm)) {
      if (served.has(trimmed(m[2]!))) continue;
      let host = "";
      try { host = new URL(m[2]!).hostname.toLowerCase(); } catch { /* not an address: read as another registry */ }
      if (m[1] ? NPM_HOSTS.includes(host) : host !== "registry.npmjs.org") return null;
    }
    const packages = (atHead("package-lock.json") ?? atHead("npm-shrinkwrap.json"))?.["packages"];
    if (!packages || typeof packages !== "object") return null;
    const known = new Set<string>();
    for (const [key, row] of Object.entries(packages as Record<string, { name?: unknown } | null>)) {
      const at = key.lastIndexOf("node_modules/");
      if (at < 0) continue;
      known.add(key.slice(at + "node_modules/".length));
      if (typeof row?.name === "string") known.add(row.name); // an alias: the lock keeps the real name beside the place
    }
    const manifest = atHead("package.json");
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) for (const n of Object.keys((manifest?.[field] ?? {}) as object)) known.add(n);
    const run = env["LOKI_E10_RUN_ID"];
    return { goal, repo, known: [...known], ...(run ? { run } : {}) };
  } catch {
    return null;
  }
}

export interface PackageAsked { target: string; allowed: boolean; grant?: string; why?: string }
// One per session name. The proxy writes q-<n>.json in the session's own folder and this process, outside the session, answers with a-<n>.json.
const asking = new Map<string, { dir: string; timer: ReturnType<typeof setInterval>; rows: PackageAsked[] }>();
/** What was asked for session `name`; read before egressDown. */
export const packageAsks = (name: string): PackageAsked[] => asking.get(name)?.rows ?? [];

function answerAsks(name: string, dir: string, gate: PackageGate, env: NodeJS.ProcessEnv): void {
  const rows: PackageAsked[] = [], seen = new Set<string>();
  const put = (file: string, body: string): void => { writeFileSync(join(dir, `${file}.tmp`), body, { mode: 0o600 }); renameSync(join(dir, `${file}.tmp`), join(dir, file)); };
  const one = async (file: string): Promise<void> => {
    const q = JSON.parse(readFileSync(join(dir, file), "utf8")) as { manager?: unknown; name?: unknown };
    const manager = String(q.manager), pkg = String(q.name).slice(0, 200), target = `${manager}:${pkg}`;
    const g = await packageAsk({ goal: gate.goal, repo: gate.repo, manager, name: pkg, run: gate.run, agent: gate.agent }, env);
    rows.push({ target, allowed: g.allowed, ...(g.allowed ? { grant: g.grant } : { why: g.why }) });
    // A Hub that was there, or that this run was started from, and is not found now did not say there is no grant: refused, and asked again the next time.
    const hub = g.allowed || g.why !== NO_HUB, lost = !hub && env["LOKI_CONTROL"] !== "0" && (hubSeen || !!env["LOKI_CONTROL_HUB_URL"]);
    if (hub) hubSeen = true;
    const answer = g.allowed ? { pass: true, grant: g.grant } : g.code && !lost ? { open: true } : { pass: false, say: maskForModel(g.ask || "This registry request names no package, so it was refused.") };
    put(`a-${file.slice(2)}`, JSON.stringify(answer));
  };
  const tick = (): void => {
    try {
      put("alive", String(Date.now()));
      for (const file of readdirSync(dir)) {
        if (!/^q-\d+\.json$/.test(file) || seen.has(file)) continue;
        seen.add(file);
        one(file).catch(() => { // the proxy waits as long as `alive` moves, so a question that cannot be read still gets its answer
          try { put(`a-${file.slice(2)}`, JSON.stringify({ pass: false })); } catch { /* the folder is gone or full */ }
        });
      }
    } catch { /* the folder is gone or full: `alive` goes stale and the proxy refuses */ }
  };
  tick();
  const timer = setInterval(tick, 500);
  timer.unref();
  asking.set(name, { dir, timer, rows });
}

function stopAsks(name: string): void {
  const a = asking.get(name);
  if (!a) return;
  clearInterval(a.timer);
  asking.delete(name);
  rmSync(a.dir, { recursive: true, force: true }); // only the folder this process made
}

/** The package-manager settings that send a session's private packages through the proxy at `proxy` (http://name:port). Holds no login. */
export function registryEnv(logins: readonly RegistryLogin[], proxy: string): Record<string, string> {
  const out: Record<string, string> = {}, host = new URL(proxy).hostname;
  for (const l of logins) {
    const at = `${proxy}/_loki/${l.name}/`;
    if (l.kind === "python") Object.assign(out, { PIP_INDEX_URL: at, PIP_TRUSTED_HOST: host, UV_INDEX_URL: at, UV_INSECURE_HOST: host });
    else for (const s of l.scopes) out[s === "" ? "npm_config_registry" : `npm_config_${s}:registry`] = at;
  }
  if (logins.some((l) => l.kind === "npm" && l.scopes.length > 0)) out["npm_config_replace_registry_host"] = "always"; // a package's own download address points at the registry, which only the proxy may ask
  return out;
}

const script = (args: string[], env: NodeJS.ProcessEnv): { status: number | null; out: string; err: string } => {
  const r = spawnSync("bash", [join(REPO_ROOT, "autonomy", "sandbox.sh"), ...args], { encoding: "utf8", timeout: 120_000, env, stdio: ["ignore", "pipe", "pipe"] });
  return { status: r.error ? null : r.status, out: r.stdout ?? "", err: (r.stderr ?? "").trim() };
};
/** Starts the proxy and the internal network of session `name`; the docker run fragments the session needs. Throws when either cannot start: a session never
 *  runs with an open network instead. */
export function egressUp(name: string, plan: EgressPlan, image: string, env: NodeJS.ProcessEnv = process.env, s?: { gate: PackageGate | null }): { args: string[]; proxy: string } {
  const labels = labelArgs({ install: installId(env), org: "local", run: env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`, attempt: "0", role: "gate" }, Math.floor(Date.now() / 1000) + 86_400); // the proxy container carries the box labels, role gate, so a stop finds it first
  const gate = s?.gate ?? null, hosts = gate ? closedPlan(plan).hosts : plan.hosts;
  const upstreams: Record<string, { url: string; auth: string }> = Object.fromEntries(plan.logins.map((l) => [l.name, { url: l.url, auth: l.auth }]));
  const open = gate && !plan.logins.some((l) => l.kind === "npm" && l.scopes.includes("")); // no login serves the public names: they pass by the gateway too
  if (open) upstreams["pub"] = { url: "https://registry.npmjs.org", auth: "" };
  let asks = "", packages = "";
  if (gate) {
    asks = mkdtempSync(join(realpathSync(tmpdir()), "loki-asks-"));
    writeFileSync(join(asks, "known"), gate.known.join("\n"), { mode: 0o600 });
    packages = JSON.stringify({ npm: [...plan.logins.filter((l) => l.kind === "npm").map((l) => l.name), "pub"], registries: plan.hosts.filter((h) => !hosts.includes(h)) });
    answerAsks(name, asks, gate, env);
  }
  const r = script(["session-egress-up", name, ...labels], {
    ...env, LOKI_SANDBOX_IMAGE: image, LOKI_SANDBOX_ALLOW_HOSTS: hosts.join(","), LOKI_EGRESS_ENDPOINT: plan.endpoint,
    LOKI_EGRESS_UPSTREAMS: JSON.stringify(upstreams), LOKI_EGRESS_PACKAGES: packages, LOKI_EGRESS_ASKS: asks,
    LOKI_EGRESS_MODEL: plan.gateway ? JSON.stringify(plan.gateway) : "",
  });
  const args = r.out.split("\n").filter(Boolean), proxy = args.find((a) => a.startsWith("HTTP_PROXY="))?.slice("HTTP_PROXY=".length);
  if (r.status !== 0 || !proxy || !args.some((a) => a.startsWith("--network="))) {
    stopAsks(name);
    throw new Error(`container session refused: its filtering proxy did not start${r.err ? ` (${r.err.split("\n").pop()!.slice(0, 200)})` : ""}`);
  }
  if (gate) args.push("--env", "npm_config_replace_registry_host=always", ...(open ? ["--env", `npm_config_registry=${proxy}/_loki/pub/`] : []));
  return { args, proxy };
}
/** Removes them; what the proxy refused, as "host:port". */
export function egressDown(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  stopAsks(name);
  return script(["session-egress-down", name], env).out.split("\n").map((l) => l.trim()).filter(Boolean);
}
/** What the proxy served or refused for session `name`, one line per request (host, port, method, outcome, bytes; never a path or a header). Read before egressDown removes the proxy. A line that does not parse, or lacks a host, is dropped. */
export function egressLog(name: string, env: NodeJS.ProcessEnv = process.env): EgressLine[] {
  const out: EgressLine[] = [];
  for (const line of script(["session-egress-log", name], env).out.split("\n")) {
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (typeof r["host"] !== "string" || r["host"] === "" || typeof r["ok"] !== "boolean") continue;
      const row: EgressLine = { ts: typeof r["ts"] === "string" ? r["ts"] : "", host: r["host"], port: typeof r["port"] === "number" ? r["port"] : 0, method: typeof r["method"] === "string" ? r["method"] : "", allowed: r["ok"], bytes: typeof r["bytes"] === "number" && r["bytes"] >= 0 ? r["bytes"] : 0 };
      if (typeof r["why"] === "string") row.why = r["why"].slice(0, 120);
      out.push(row);
    } catch { /* a malformed line is dropped */ }
  }
  return out;
}
