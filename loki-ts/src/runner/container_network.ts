// What a container session may reach, whatever agent runs it: its model's endpoint and the package registries, through a filtering proxy that runs
// outside the session (autonomy/sandbox.sh _session_egress). A login for a private registry stays with that proxy: the session asks it for a package and the
// proxy adds the login, on reads only. So does the model's own login, where it is a header: the session holds a stand-in, and the proxy puts the real one in. New file: session.ts starts sessions and sandbox.sh runs the proxy; nothing owned which hosts and logins it gets.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { githubRepoFromUrl, readOriginUrl } from "../util/engine_origin.ts";
import { hostRefusal, hubBase } from "../util/grants.ts";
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
/** Where the session image holds its own Loki (docker/Dockerfile.sandbox). */
export const IMAGE_ROOT = "/opt/loki-mode";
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
/** The run's Hub token, which the supervisor handed this process over a pipe: held here and taken out of the environment, so no check and no session is started with it. */
export function holdHubToken(env: NodeJS.ProcessEnv = process.env): void {
  runToken = env["LOKI_CONTROL_TOKEN"];
  delete env["LOKI_CONTROL_TOKEN"];
}
/** Asks the Hub what is allowed now. No Hub, no remote, or any failure: nothing, so a take-back is never outlived by a Hub that does not answer. */
export async function readAllowedHosts(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<AllowedHost[]> {
  let next: AllowedHost[] = [];
  try {
    const repo = githubRepoFromUrl(readOriginUrl(repoDir)), base = repo ? await hubBase(env) : null;
    if (repo && base) {
      const r = await fetch(`${base}/v1/grants/hosts`, { method: "POST", headers: { ...hubHeaders(runToken ? { ...env, LOKI_CONTROL_TOKEN: runToken } : env, base), "content-type": "application/json" }, body: JSON.stringify({ repo }), signal: AbortSignal.timeout(8000) });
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
export function egressUp(name: string, plan: EgressPlan, image: string, env: NodeJS.ProcessEnv = process.env): { args: string[]; proxy: string } {
  const labels = labelArgs({ install: installId(env), org: "local", run: env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`, attempt: "0", role: "gate" }, Math.floor(Date.now() / 1000) + 86_400); // the proxy container carries the box labels, role gate, so a stop finds it first
  const r = script(["session-egress-up", name, ...labels], {
    ...env, LOKI_SANDBOX_IMAGE: image, LOKI_SANDBOX_ALLOW_HOSTS: plan.hosts.join(","), LOKI_EGRESS_ENDPOINT: plan.endpoint,
    LOKI_EGRESS_UPSTREAMS: JSON.stringify(Object.fromEntries(plan.logins.map((l) => [l.name, { url: l.url, auth: l.auth }]))),
    LOKI_EGRESS_MODEL: plan.gateway ? JSON.stringify(plan.gateway) : "",
  });
  const args = r.out.split("\n").filter(Boolean), proxy = args.find((a) => a.startsWith("HTTP_PROXY="))?.slice("HTTP_PROXY=".length);
  if (r.status !== 0 || !proxy || !args.some((a) => a.startsWith("--network="))) throw new Error(`container session refused: its filtering proxy did not start${r.err ? ` (${r.err.split("\n").pop()!.slice(0, 200)})` : ""}`);
  return { args, proxy };
}
/** Removes them; what the proxy refused, as "host:port". */
export function egressDown(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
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
