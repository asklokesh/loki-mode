// FC-90 (P9, D86): the ONE place a child env is stripped of the user's ambient GitHub credential. Deleting GH_TOKEN and
// friends is not enough: with no env token gh falls back to ~/.config/gh/hosts.yml and then the OS keyring, and git
// calls its configured credential helpers (osxkeychain, `gh auth git-credential`) on any HTTPS push. So the hardened env has:
//   - the 4 token vars set to a non-working sentinel (gh then never consults the keyring: a token in env wins, and is invalid),
//   - GH_CONFIG_DIR pointing at an empty per-process directory (mode 700, so a hosts.yml read finds nothing),
//   - credential.helper reset to empty through GIT_CONFIG_COUNT/KEY/VALUE (env only, the user's gitconfig is never edited; an
//     empty value resets the accumulated helper list; appended after any existing entries so the user's identity keys survive),
//   - GIT_TERMINAL_PROMPT=0 and GCM_INTERACTIVE=never, so nothing falls back to a prompt.
// Measured with gh on this host: GH_CONFIG_DIR alone leaves `gh auth token` exit 0 (keyring); the sentinel alone leaves a
// direct hosts.yml read; both together make `gh auth status` report a failed login. The pure-git leg needs the helper reset.
import { closeSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, lstatSync, readdirSync, realpathSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { blindPaths } from "./withheld.ts";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { protocolKeyName } from "../runner/types.ts";
import { escapeRegex } from "./regex_escape.ts";
import secretPaths from "../../../autonomy/lib/secret-paths.json" with { type: "json" };

export const GITHUB_TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;
/** The worker's assertWorkerEnv accepts a token var only when it starts with this. Alphanumeric after the prefix so the
 *  proof redactor (gh[pousr]_[A-Za-z0-9]{20,}) still catches it if it ever leaks into an artifact. */
export const SENTINEL_PREFIX = "ghp_LOKIWITHHELDsentinel";

let sentinel: string | null = null;
let configDir: string | null = null;
let exitHooked = false;
let sigtermHooked = false;

/** One fresh garbage value per process. */
export function withheldSentinel(fresh = false): string {
  if (fresh) sentinel = null;
  return (sentinel ??= `${SENTINEL_PREFIX}${process.pid}${randomBytes(8).toString("hex")}INVALID`);
}

const isDir = (p: string): boolean => { try { return !lstatSync(p).isSymbolicLink() && statSync(p).isDirectory(); } catch { return false; } };

const ownedDirs = new Set<string>(); // GUARD-CONFIG: other per-process private folders (runner/host_guard.ts), removed by the same handlers
function removeConfigDir(): void {
  for (const d of [configDir, ...ownedDirs]) if (d) try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
}
function hookRemoval(): void {
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", removeConfigDir);
  }
  // prependListener: we run before any host handler, so a host process.once handler (removed just before it is called) still counts as a listener. A SIGTERM kill skips "exit" handlers. Remove the dirs, then exit 143 only when ours is the sole SIGTERM listener (an
  // installed listener replaces the default action, so without this the process would stop dying); other handlers keep control.
  if (!sigtermHooked) {
    sigtermHooked = true;
    process.prependListener("SIGTERM", () => { removeConfigDir(); if (process.listenerCount("SIGTERM") === 1) process.exit(143); });
  }
}
/** A private folder (mkdtemp, mode 700) under the run's LOKI_RUN_TMP when that is a real directory, else the OS temp dir, removed by exact path
 *  when this process exits or takes SIGTERM. A caller that drains its worker on signals can defer removal to exit. null on failure. */
export function ownedTempDir(prefix: string, env: NodeJS.ProcessEnv = process.env, removeAt: "signal" | "exit" = "signal"): string | null {
  const runTmp = env["LOKI_RUN_TMP"] ?? "", root = runTmp !== "" && isDir(runTmp) ? runTmp : tmpdir();
  let d: string;
  try { d = mkdtempSync(join(root, prefix)); } catch { return null; }
  if (removeAt === "exit") process.once("exit", () => { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
  else { ownedDirs.add(d); hookRemoval(); }
  return d;
}

/** The per-process empty GH_CONFIG_DIR. Lives under the run's own LOKI_RUN_TMP when that is a real directory, else under the
 *  OS temp dir; created by mkdtemp (mode 700) and removed, by exact path only, when the process exits. Best-effort: null on failure. */
export function emptyGhConfigDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (configDir && isDir(configDir)) return configDir;
  const runTmp = env["LOKI_RUN_TMP"] ?? "";
  const root = runTmp !== "" && isDir(runTmp) ? runTmp : tmpdir();
  try {
    configDir = mkdtempSync(join(root, "loki-gh-config-"));
  } catch {
    return null;
  }
  hookRemoval();
  return configDir;
}

/** Mutates env: withholds every ambient GitHub credential (see the header). Idempotent. Does not touch SSH.
 *  fresh: mint a new sentinel for this call (the worker env); the default reuses the per-process one. */
export function hardenCredentialEnv(env: NodeJS.ProcessEnv, fresh = false): void {
  const s = withheldSentinel(fresh);
  for (const v of GITHUB_TOKEN_VARS) env[v] = s;
  const dir = emptyGhConfigDir(env);
  if (dir) env["GH_CONFIG_DIR"] = dir;
  const existing = Number(env["GIT_CONFIG_COUNT"]);
  const n = Number.isInteger(existing) && existing >= 0 ? existing : 0;
  const alreadyLast = n > 0 && env[`GIT_CONFIG_KEY_${n - 1}`] === "credential.helper" && env[`GIT_CONFIG_VALUE_${n - 1}`] === "";
  if (!alreadyLast) {
    env[`GIT_CONFIG_KEY_${n}`] = "credential.helper";
    env[`GIT_CONFIG_VALUE_${n}`] = "";
    env["GIT_CONFIG_COUNT"] = String(n + 1);
  }
  // GIT_CONFIG_PARAMETERS is read after GIT_CONFIG_COUNT, so a parent value carrying credential.helper would win over the
  // reset above. Append the reset last, in git's own quoting ('key'='value', space separated).
  const params = env["GIT_CONFIG_PARAMETERS"];
  if (params && !params.trimEnd().endsWith("'credential.helper'=''")) env["GIT_CONFIG_PARAMETERS"] = `${params} 'credential.helper'=''`;
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GCM_INTERACTIVE"] = "never";
}

// SESSION-SECRETS (#827, fleet lane 3): the one filter that keeps secret-shaped environment names out of an agent session at the default (process)
// tier. Everything else is kept (PATH, HOME, toolchain and proxy variables such as JAVA_HOME, GOPATH, VIRTUAL_ENV, NVM_DIR, CARGO_HOME, HTTPS_PROXY,
// NODE_EXTRA_CA_CERTS), so a session builds and tests in the environment the run's own checks use, minus the secrets. The GitHub token family is not
// touched here: hardenCredentialEnv above replaces it with a sentinel (deleting it would let gh fall back to its keyring).
const SECRET_PARTS: ReadonlySet<string> = new Set(["KEY", "SECRET", "SECRETS", "TOKEN", "PASSWORD", "PASSWORDS", "PASSWD", "PASS", "CREDENTIAL", "CREDENTIALS",
  "APIKEY", "PRIVATEKEY", "AUTHTOKEN", "ACCESSTOKEN", "ACCESSKEY", "SECRETKEY", "CLIENTSECRET", "PAT", "PWD"]); // singular TOKEN and KEY only: MAX_OUTPUT_TOKENS and PUBKEYS are settings; PAT: GH_PAT; PWD: MYSQL_PWD (PWD and OLDPWD themselves are the shell's folders)
const SECRET_WORDS = /PASSWORD|PASSWD|SECRET|CREDENTIAL/; // anywhere in the name: PGPASSWORD, CLIENTSECRET_X
const SECRET_PREFIX = /^((AWS|AZURE)_|(LOKI_TRACE|OTEL_EXPORTER_OTLP(_TRACES)?)_HEADERS$)/i; // cloud account credentials and their profiles; a collector's login headers
const URL_NAME = /(^|_)(URL|URI|DSN|CONNECTION_STRING|CONN_STR)$/i, URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@:]*:[^/\s@]+@/i; // DATABASE_URL-style names that carry user:password@
const SWITCH_VALUE = /^(0|1|true|false|on|off|yes|no)$/i; // a switch carries no secret (LOKI_COST_PIPELINE_KEY=0, AWS_SDK_LOAD_CONFIG=1)
const NEVER_WITHHELD = /^(GIT_CONFIG_(KEY|VALUE)_\d+|LOKI_RECEIPT_SIGNING_KEY_FILE|E2E_[A-Z0-9_]+)$/; // the credential-helper reset above, a key PATH the session child needs to deny reads of it, and the hermetic suites' own stub settings (E2E_*: tests/min hands its stub session values such as E2E_STUB_SECRET, a fake secret it must plant)
// A name whose last part says what kind of value it holds names a place or a setting, not a secret: a folder, a path, a socket, a terminal, a
// cache, an id, a host, a port, a duration or a type (PASSWORD_STORE_DIR, SSH_AUTH_SOCK, GPG_TTY, TOKEN_TTL, CLIENT_ID). A URL suffix is still
// read by its value below, so DATABASE_URL with a password is withheld.
const PLACE_OR_SETTING = new Set(["DIR", "DIRS", "HOME", "PATH", "SOCK", "SOCKET", "TTY", "CACHE", "ID", "NAME", "HOST", "PORT", "REGION", "TTL", "TIMEOUT",
  "TYPE", "MODE", "LENGTH", "SIZE", "URL", "URI", "ENDPOINT"]);
/** True when an environment name (with its value) looks like a secret a session has no use for. Names are split on every non-alphanumeric
 *  character, case-insensitive, and a part must equal one of SECRET_PARTS (so MONKEY_PATH and MAX_OUTPUT_TOKENS are kept); AWS_* and AZURE_*
 *  are withheld whole; a name ending in a place or setting word (PLACE_OR_SETTING) is kept unless it is a URL that carries a password. */
export function secretShapedName(name: string, value: string | undefined): boolean {
  if (NEVER_WITHHELD.test(name) || (GITHUB_TOKEN_VARS as readonly string[]).includes(name) || name === "PWD" || name === "OLDPWD") return false; // PWD and OLDPWD are the shell's folders
  if (value !== undefined && SWITCH_VALUE.test(value.trim())) return false;
  if ((URL_NAME.test(name) || name === "LOKI_CONTROL_DB") && URL_WITH_PASSWORD.test(value ?? "")) return true; // the Hub's store may be a postgres:// URL
  if (SECRET_PREFIX.test(name)) return true;
  const up = name.toUpperCase(), parts = up.split(/[^A-Z0-9]+/).filter(Boolean);
  if (PLACE_OR_SETTING.has(parts[parts.length - 1] ?? "")) return false;
  return SECRET_WORDS.test(up) || parts.some((p) => SECRET_PARTS.has(p));
}
/** Model-provider keys an opencode session may need (opencode reads the key of whichever provider its model names). */
export const MODEL_PROVIDER_KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY",
  "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY"] as const;
const CLAUDE_AUTH = /^(ANTHROPIC_[A-Z0-9_]+|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_CLIENT_(CERT|KEY|KEY_PASSPHRASE))$/;
const truthy = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test((v ?? "").trim());
/** The provider's own auth names, the one exception to secretShapedName: what the session needs to reach its model. claude: the Anthropic and
 *  Claude Code login names, AWS_* only on Bedrock (CLAUDE_CODE_USE_BEDROCK), AZURE_* only on Foundry (CLAUDE_CODE_USE_FOUNDRY), GOOGLE_* only on
 *  Vertex (CLAUDE_CODE_USE_VERTEX), and routeVars (the configured model route's token, providers/model_routes.ts). opencode: the model-provider keys
 *  above. An agent reached through the Agent Client Protocol, and Loki's own loop: the one variable its key is read from. env is where the switches are read: the caller passes the user's Claude settings env (providers.ts userAuthSettings) under the process env. */
export function providerAuthName(name: string, provider: string, env: NodeJS.ProcessEnv, routeVars: readonly string[] = []): boolean {
  if (routeVars.includes(name)) return true;
  if (provider === "opencode") return (MODEL_PROVIDER_KEY_VARS as readonly string[]).includes(name);
  if (provider !== "claude") return name === protocolKeyName(provider, env);
  if (CLAUDE_AUTH.test(name)) return true;
  if (truthy(env["CLAUDE_CODE_USE_BEDROCK"]) && /^AWS_[A-Z0-9_]+$/.test(name)) return true;
  if (truthy(env["CLAUDE_CODE_USE_FOUNDRY"]) && /^AZURE_[A-Z0-9_]+$/.test(name)) return true;
  return truthy(env["CLAUDE_CODE_USE_VERTEX"]) && /^(GOOGLE_[A-Z0-9_]+|CLOUD_ML_REGION|VERTEX_REGION_[A-Z0-9_]+)$/.test(name);
}
// PACKAGE-REGISTRY CREDENTIALS (lead decision, #827): at the process tier a session keeps the credentials its package manager needs to install
// from a private registry, so `npm ci`, `pip install`, `cargo build` and the like still work inside the session on a repository with one. This is
// the one list. The container tier (later lane) replaces it with a proxy that injects these credentials outside the session, so they never
// enter it. Everything else secret-shaped stays withheld (publish tokens such as TWINE_* included).
const REGISTRY_CREDENTIALS: readonly RegExp[] = [
  /^(NPM_TOKEN|NODE_AUTH_TOKEN|BUN_AUTH_TOKEN|COMPOSER_AUTH|GOAUTH|CARGO_REGISTRY_TOKEN|PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|UV_INDEX_URL|UV_EXTRA_INDEX_URL)$/,
  /^npm_config_.*(auth|password|token)/i, // npm and pnpm: npm_config__auth, npm_config_//host/:_authToken
  /^YARN_NPM_AUTH_(TOKEN|IDENT)$/, // yarn berry
  /^UV_INDEX_[A-Z0-9_]+_(USERNAME|PASSWORD)$/, /^POETRY_(HTTP_BASIC_[A-Z0-9_]+_(USERNAME|PASSWORD)|PYPI_TOKEN_[A-Z0-9_]+)$/, // Python
  /^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/, // Rust
  /^ORG_GRADLE_PROJECT_[A-Za-z0-9_]+$/, /^MAVEN_[A-Z0-9_]*(USERNAME|USER|PASSWORD|TOKEN)$/, // Java
  /^BUNDLE_[A-Z0-9_]+__[A-Z0-9_]+$/, // Ruby: per-host credentials (BUNDLE_GEMS__EXAMPLE__COM)
  /^(NUGET_[A-Z0-9_]*(TOKEN|PASSWORD|KEY)|NuGetPackageSourceCredentials_[A-Za-z0-9_]+)$/, // .NET
  /^(ARTIFACTORY|JFROG|NEXUS|CODEARTIFACT|GEMFURY|CLOUDSMITH)_[A-Z0-9_]+$/, // registry services
];
/** True for a package-registry credential the session keeps at the process tier (REGISTRY_CREDENTIALS). */
export const registryCredentialName = (name: string): boolean => REGISTRY_CREDENTIALS.some((r) => r.test(name));
// SESSION-KEEP (#827): the names the PERSON keeps in every session of a run although they look like secrets (a database password or a cloud key
// their tests need). Read only from the person's own Loki settings file, ~/.config/loki-mode/settings.json (the store `loki config set --global`
// writes), key session.keep_env: a list or a comma string of exact names or prefix globs (PG*). Never from the repository: its loki.yaml,
// .loki/config.yaml, .loki/config/settings.json or .env could otherwise list AWS keys, so none of them is read here, and a settings file that
// resolves inside the working directory is refused.
const KEEP_ENTRY = /^[A-Za-z_][A-Za-z0-9_]*\*?$/;
const keepWarned = new Set<string>();
const keepNote = (line: string): void => { if (!keepWarned.has(line)) { keepWarned.add(line); process.stderr.write(`loki: ${line}\n`); } };
/** The user settings file that holds session.keep_env, from HOME only (as `loki config set --global` resolves it). */
export const userSettingsPath = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".config", "loki-mode", "settings.json");
const keepLists = new Map<string, string[]>();
/** The person's keep list: exact names and NAME* prefixes. Read once per process (per file and working directory), so a session that writes the
 *  file cannot widen the list for a later session of the same run. A missing file or key is an empty list; a malformed entry prints one line (once
 *  per process) and is skipped; nothing here ever fails a run. */
export function userSessionKeepList(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const key = `${userSettingsPath(env)}\0${cwd}`, got = keepLists.get(key) ?? readKeepList(env, cwd);
  keepLists.set(key, got);
  return got;
}
function readKeepList(env: NodeJS.ProcessEnv, cwd: string): string[] {
  const file = userSettingsPath(env);
  let raw: unknown;
  try {
    const real = realpathSync(file), here = realpathSync(cwd);
    if (real === here || real.startsWith(`${here}/`)) { keepNote(`ignoring ${file}: it is inside the working directory, so session.keep_env is not read from it`); return []; }
    raw = (JSON.parse(readFileSync(real, "utf8")) as { session?: { keep_env?: unknown } } | null)?.session?.keep_env;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") keepNote(`ignoring session.keep_env in ${file}: the file could not be read as JSON`);
    return [];
  }
  if (raw === undefined || raw === null) return [];
  const items = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : null;
  if (!items) { keepNote(`ignoring session.keep_env in ${file}: expected a list of names or a comma-separated string`); return []; }
  const out: string[] = [];
  for (const it of items) {
    const s = typeof it === "string" ? it.trim() : "";
    if (s === "" && typeof it === "string") continue;
    if (KEEP_ENTRY.test(s)) out.push(s); else keepNote(`ignoring session.keep_env entry ${JSON.stringify(it)} in ${file}: use an exact variable name or a prefix ending in * (PG*)`);
  }
  return out;
}
/** True when the person's list (default: their settings file) names this variable, exactly or by a NAME* prefix. */
export const userKeepsName = (name: string, list: readonly string[] = userSessionKeepList()): boolean => list.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
export const KEEP_HINT_WAY = "add its name to session.keep_env in ~/.config/loki-mode/settings.json";
let keepHintTaken = false;
export interface SessionSecretsResult { withheld: number; registryKept: number; keptByUser: number; keptByUserNames: string[]; hint?: string }
const sessionSecrets = new WeakMap<NodeJS.ProcessEnv, SessionSecretsResult>();
/** What withholdSessionSecrets did to this env (undefined for an env it did not filter). */
export const sessionSecretsOf = (env: NodeJS.ProcessEnv): SessionSecretsResult | undefined => sessionSecrets.get(env);
/** The hint sentence for this env, the first time in this process it is asked for (once per run); undefined after that, or when nothing was withheld
 *  or the person has a list. The session.started emitter claims it, so an env built for another use never spends it. */
export function takeKeepHint(env: NodeJS.ProcessEnv): string | undefined {
  const h = sessionSecrets.get(env)?.hint;
  if (!h || keepHintTaken) return undefined;
  keepHintTaken = true;
  return h;
}
/** Mutates env: deletes every secret-shaped name that keep() does not claim, that is not a package-registry credential and that the person did not
 *  list in session.keep_env (userKeep, read from their settings file by default). Returns counts, the NAMES the person's list kept (never a value),
 *  and, when something is withheld while the person's list is empty, hint: one sentence saying how to keep a name (takeKeepHint gives it once). */
export function withholdSessionSecrets(env: NodeJS.ProcessEnv, keep: (name: string) => boolean, userKeep: readonly string[] = userSessionKeepList(), alreadyWithheld = 0): SessionSecretsResult {
  let withheld = alreadyWithheld, registryKept = 0; // alreadyWithheld: secret-shaped names the caller removed before calling (session.ts connection settings)
  const keptByUserNames: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!secretShapedName(k, v) || keep(k)) continue;
    if (registryCredentialName(k)) { registryKept++; continue; }
    if (userKeepsName(k, userKeep)) { keptByUserNames.push(k); continue; }
    delete env[k]; withheld++;
  }
  keptByUserNames.sort();
  const out: SessionSecretsResult = { withheld, registryKept, keptByUser: keptByUserNames.length, keptByUserNames };
  if (withheld > 0 && userKeep.length === 0) {
    out.hint = `${withheld} secret-looking variable${withheld === 1 ? " is" : "s are"} not passed to agent sessions; to pass one, ${KEEP_HINT_WAY}`;
  }
  sessionSecrets.set(env, out);
  return out;
}

/** The environment for a repository's own code that Loki runs outside a session (the check of a fact, an indexer, the recorded cases of a transformation):
 *  no GitHub sign-in, no SSH agent and no secret-shaped name, except the package-registry class and what the person keeps (session.keep_env). A copy. */
export function repoCodeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out["SSH_AUTH_SOCK"];
  hardenCredentialEnv(out);
  withholdSessionSecrets(out, () => false);
  return out;
}

/** The environment for a model call that is not an agent session (a tool-less judge or consult, the patch protocol, the review agent): every
 *  secret-shaped name leaves except the provider's own login (authEnv: where the Bedrock, Vertex and Foundry switches are read) and the package-registry
 *  class. The person's keep list does not apply: such a call has no use for their project secrets. A copy; env is not changed. */
export function modelCallEnv(env: NodeJS.ProcessEnv, provider = "claude", authEnv: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
  const out = { ...env };
  withholdSessionSecrets(out, (k) => providerAuthName(k, provider, authEnv), []);
  return out;
}
/** modelCallEnv for a Claude call, with the Bedrock, Vertex and Foundry switches also read from the person's Claude settings (as childEnv does).
 *  Loaded lazily: runner/providers.ts imports this module. */
export async function claudeCallEnv(env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const { modelEndpoint, userAuthSettings } = await import("../runner/providers.ts"), { endpointRefusal } = await import("./company_endpoints.ts");
  const refused = endpointRefusal(modelEndpoint("claude", env), env); // #997: these calls carry code too
  if (refused !== null) throw new Error(refused);
  return modelCallEnv(env, "claude", { ...userAuthSettings(env).env, ...env }) as Record<string, string>;
}
/** claudeCallEnv(process.env) as an overlay for util/shell.ts run(), which lays opts.env over process.env: every withheld name is present with the
 *  value undefined, which removes it from the child (Bun.spawn drops an undefined value). */
export async function claudeCallOverlay(): Promise<Record<string, string>> {
  const kept = await claudeCallEnv(process.env), out: Record<string, string | undefined> = { ...kept };
  for (const k of Object.keys(process.env)) if (!(k in kept)) out[k] = undefined;
  return out as Record<string, string>;
}

// SESSION-SECRETS item 2: the user's credential stores a session never reads, as absolute paths. One list, three readers: the Read deny rules of both
// Claude routes and the OS sandbox's denyRead (runner/providers.ts), and the command guard's credential rule (validate-bash.sh, through the guard
// config file runner/host_guard.ts writes). Home-anchored on purpose: a repository's own .npmrc or .docker folder stays readable.
// The list itself is autonomy/lib/secret-paths.json (its home rules), which the permission rules, the bash-side sandbox and the conformance suite's
// planted tokens read too. ~/.config/loki-mode/settings.json is on it for session.keep_env (SESSION-KEEP), so a session can neither read nor widen it.
export const HOME_CREDENTIAL_STORES: readonly string[] = (secretPaths.rules as { kind: string; path?: string }[]).flatMap((r) => (r.kind === "home" && r.path ? [r.path] : []));
/** The credential paths for this env (HOME, the receipt key file, the Claude config dir, the Hub database) plus the run's own Hub token file under cwd and
 *  what a build session may not open (util/withheld.ts).
 *  Each path also by its real path when that differs, since a deny rule does not follow links. */
export function credentialStorePaths(env: NodeJS.ProcessEnv = process.env, cwd?: string): string[] {
  const home = env["HOME"] || homedir(), out = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p || !isAbsolute(p)) return;
    out.add(p);
    try { const r = realpathSync(p); if (r !== p) out.add(r); } catch { /* not there yet: the path as written */ }
  };
  for (const rel of HOME_CREDENTIAL_STORES) add(join(home, rel));
  add(env["LOKI_RECEIPT_SIGNING_KEY_FILE"]?.trim());
  for (const k of ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]) if (env[k]) add(join(env[k], ".credentials.json"));
  add(env["LOKI_CONTROL_DB"]?.trim());
  if (cwd) add(join(resolve(cwd), ".loki", "dashboard", "control-token"));
  for (const p of blindPaths(env)) add(p); // #935, #931: the tests and the proof an independent session wrote, and what they printed
  return [...out];
}

const nameRules = secretPaths.rules as { kind: string; glob?: string; name?: string }[];
/** The names of the shared list that mark a file, or everything in a folder, as a secret anywhere, a checkout included. */
export const SECRET_FILE_GLOBS = nameRules.flatMap((r) => (r.kind === "file" && r.glob ? [r.glob] : [])), SECRET_DIRS = nameRules.flatMap((r) => (r.kind === "dir" && r.name ? [r.name] : []));
/** The secret-named files of a checkout that git does not track (.env*, *.pem, anything in .aws/ or .ssh/: the file and dir rules of the same list), as absolute
 *  paths. A tracked one is the project's own text and is in every clone; an untracked one is a person's, so a confined session never reads it. */
export function untrackedSecretFiles(cwd: string): string[] {
  const file = SECRET_FILE_GLOBS.map((g) => new RegExp(`^${g.split("*").map(escapeRegex).join("[^/]*")}$`)), dirs = new Set(SECRET_DIRS);
  const r = spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", "ls-files", "-z", "--others", "--", ":(exclude,glob)**/node_modules/**"], { encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (r.status !== 0) return [];
  return r.stdout.split("\0").filter((p) => {
    const parts = p.split("/"), base = parts.pop() ?? "";
    return base !== "" && (file.some((x) => x.test(base)) || parts.some((d) => dirs.has(d)));
  }).map((p) => join(resolve(cwd), p));
}

// HUB TOKEN: the Loki Hub answers no call without a token. On this machine it is one file only its owner can read, made when the Hub first starts.
/** The person's own Hub token file. */
export const hubTokenFile = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".loki", "control", "token");
/** The token in `file`, made once and then reused, so a restarted Hub keeps its open pages signed in. The file is created 0600 (temp file, then rename).
 *  A symlink or anything not a regular file is refused, never followed. Reused only when it is this user's, holds a 64 hex digit token and can be set to
 *  0600; otherwise it is replaced (a bind mount can show another owner, so that is never a hard failure). Its folder is closed to other users too: an
 *  older install could leave it open, and the Hub's database beside the token holds every run. */
export function keptToken(file: string): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(file), 0o700); } catch { /* another owner's folder: the file below is still private */ }
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (st) {
    if (!st.isFile()) throw new Error(`${file} is not a regular file; remove it`);
    const uid = process.getuid?.();
    if (uid === undefined || st.uid === uid) {
      let t = "";
      try { t = readFileSync(file, "utf8").trim(); chmodSync(file, 0o600); } catch { t = ""; }
      if (/^[0-9a-f]{64}$/.test(t)) return t;
    }
  }
  const token = randomBytes(32).toString("hex"), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return token;
}
const hubAt = (u: unknown): string => String(u ?? "").trim().replace(/\/+$/, ""), LOOPBACK_HUB = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i;
/** The addresses of the Hubs this person started on this machine: the one that started this run, and the running ones recorded under ~/.loki/control. */
export const ownHubs = (env: NodeJS.ProcessEnv): string[] => [hubAt(env["LOKI_CONTROL_HUB_URL"]), ...["instance.json", "instance.throwaway.json"].map((n) => {
  try { const r = JSON.parse(readFileSync(join(dirname(hubTokenFile(env)), n), "utf8")) as { pid?: unknown; url?: unknown }; return Number.isInteger(r.pid) && process.kill(r.pid as number, 0) ? hubAt(r.url) : ""; } catch { return ""; }
})].filter((u) => LOOPBACK_HUB.test(u));
/** Where a call to `url` goes: the recorded address when `url` is this person's own Hub under another loopback name, else `url` itself. localhost can also
 *  mean [::1], where another user's program may listen, so the token is sent to the recorded address and never to the name. */
export function hubUrl(env: NodeJS.ProcessEnv, url: string): string {
  const u = hubAt(url), port = LOOPBACK_HUB.exec(u)?.[1];
  return (port && ownHubs(env).find((h) => LOOPBACK_HUB.exec(h)?.[1] === port)) || u;
}
/** Where the network switch is kept (share.json, beside the token, 0600): the Hub's keeper hands this path, never a token, to the server. */
export const hubShareFile = (env: NodeJS.ProcessEnv = process.env): string => join(dirname(hubTokenFile(env)), "share.json");
/** The Hub this computer was connected to with `loki dashboard connect` (the record is a 0600 file under ~/.loki/credentials, a withheld path). */
export const hubRecordFile = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".loki", "credentials", "hub.json");
/** The connected Hub's address, the personal token the Hub gave this computer and the person it acts as, or null when none is kept or it is not whole. */
export function hubRecord(env: NodeJS.ProcessEnv = process.env): { url: string; token: string; person: string | null } | null {
  try {
    const r = JSON.parse(readFileSync(hubRecordFile(env), "utf8")) as { url?: unknown; token?: unknown; person?: unknown };
    return typeof r.url === "string" && /^https?:\/\/[^\s/]+/i.test(r.url) && typeof r.token === "string" && r.token ? { url: hubAt(r.url), token: r.token, person: typeof r.person === "string" ? r.person : null } : null;
  } catch { return null; }
}
/** The Hub a person named for this computer: LOKI_CONTROL_URL, else the shared Hub it was connected to; null when they named none (then a command looks for
 *  the Hub running here). For commands that ask a Hub something as a person. What ships a run or starts a Hub does not ask this: runs stay with this computer's own. */
export const namedHub = (env: NodeJS.ProcessEnv): string | null => (env["LOKI_CONTROL_URL"] ? hubUrl(env, env["LOKI_CONTROL_URL"]) : hubRecord(env)?.url ?? null);
/** What to add when that Hub answers 401 to this computer: its sign-in there ended, and how to get a new one. Empty for any other Hub or answer. */
export const connectAgain = (env: NodeJS.ProcessEnv, url: string, status: number): string => (status === 401 && !env["LOKI_CONTROL_TOKEN"] && hubRecord(env)?.url === hubAt(url) ? `. This computer's sign-in to ${url} ended. Get a new one: loki dashboard connect ${url}` : "");
/** The token a call to the Hub at `url` carries: LOKI_CONTROL_TOKEN when set (a Hub on another machine, or a run token), else the token kept by
 *  `loki dashboard connect` for exactly that address, else the person's own token, and that one only for a Hub this person started on this machine
 *  (ownHubs), at the address hubUrl gives. Any other address gets nothing, so a program another user left listening on the Hub's port never receives it. */
export function hubToken(env: NodeJS.ProcessEnv, url: string): string | undefined {
  if (env["LOKI_CONTROL_TOKEN"]) return env["LOKI_CONTROL_TOKEN"];
  const kept = hubRecord(env);
  if (kept && hubAt(url) === kept.url) return kept.token;
  if (!ownHubs(env).includes(hubAt(url))) return undefined;
  try { return readFileSync(hubTokenFile(env), "utf8").trim() || undefined; } catch { return undefined; }
}
/** hubToken as the request header every Hub call spreads in. */
export const hubHeaders = (env: NodeJS.ProcessEnv, url: string): Record<string, string> => { const t = hubToken(env, url); return t ? { authorization: `Bearer ${t}` } : {}; };

// SECRETS OUT OF /proc (#955). A process shows the environment it was started with to every other process of its user (/proc/<pid>/environ, `ps -E`), whatever
// it does with it afterwards, and a build session is a process of the same user. So what an always-on runner holds is not in the environment it and its runs
// are started with: it comes over a pipe (descriptor HANDED_FD_ENV names) that is read once, and lives in this process's memory only.
/** The descriptor a process reads the rest of its environment from, once, as one JSON object. */
export const HANDED_FD_ENV = "LOKI_HANDED_FD";
/** An environment in two parts: what the child may be started with, and what it reads from the pipe. */
export function splitForHandOver(env: NodeJS.ProcessEnv): { open: NodeJS.ProcessEnv; handed: Record<string, string> } {
  const open: NodeJS.ProcessEnv = {}, handed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name === HANDED_FD_ENV) continue;
    if (secretShapedName(name, value) || (GITHUB_TOKEN_VARS as readonly string[]).includes(name) || name === "LOKI_CONTROL_TOKEN") handed[name] = value;
    else open[name] = value;
  }
  return { open, handed };
}
/** One line of a descriptor, or all of it when it ends without one. */
function lineFrom(fd: number): string {
  const parts: Buffer[] = [], part = Buffer.alloc(65_536);
  for (;;) {
    let n = 0;
    try { n = readSync(fd, part); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      Bun.sleepSync(5); // nothing there yet
      continue;
    }
    const end = part.subarray(0, n).indexOf(10);
    parts.push(Buffer.from(part.subarray(0, end < 0 ? n : end)));
    if (n === 0 || end >= 0) return Buffer.concat(parts).toString("utf8");
  }
}
/** Reads what was handed over into `env`; a name the process was started with keeps its value. Says why when the pipe held nothing that can be read. */
export function takeHandedOver(env: NodeJS.ProcessEnv = process.env): string | null {
  const fd = Number(env[HANDED_FD_ENV]);
  if (env[HANDED_FD_ENV] === undefined) return null;
  delete env[HANDED_FD_ENV];
  if (!Number.isInteger(fd) || fd < 3) return `${HANDED_FD_ENV} does not name a descriptor`;
  try {
    const got = JSON.parse(lineFrom(fd)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(got)) if (env[name] === undefined && typeof value === "string") env[name] = value;
    return null;
  } catch {
    return "the settings that were handed to this process could not be read";
  } finally {
    try { closeSync(fd); } catch { /* the read closed it */ }
  }
}
/** Closes this process's own /proc entry (its first environment, its memory, its descriptors) to every other process of its user, for as long as it runs.
 *  Linux only; false anywhere else and where the call is not possible. A child it starts is not covered: that one's environment has to be clean. */
export async function closeProcView(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const { dlopen } = await import("bun:ffi");
  const PR_SET_DUMPABLE = 4, arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  for (const lib of ["libc.so.6", `libc.musl-${arch}.so.1`]) {
    try {
      const c = dlopen(lib, { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } });
      const ok = c.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
      c.close();
      return ok;
    } catch { /* another libc */ }
  }
  return false;
}
/** The processes of this user, other than this one, that show `secret` in the environment they were started with (Linux). */
export function shownInProc(secret: string, proc: string = "/proc"): number[] {
  let pids: string[] = [];
  if (secret === "") return [];
  try { pids = readdirSync(proc).filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid); } catch { return []; }
  return pids.filter((p) => { try { return readFileSync(join(proc, p, "environ"), "latin1").includes(secret); } catch { return false; } }).map(Number);
}

// Named here and not in engine10/session.ts: check_result.ts needs it, and importing the session from there closed a circle that left modules unable to load first.
/** Connection settings a session that runs the product must not inherit (it starts its own throwaway services under its scratch directory). */
export const CONNECTION_ENV = /^(DATABASE_UR[LI]|DB_(URL|URI|HOST|PORT|USER|USERNAME|PASSWORD|PASS|NAME|DATABASE)|REDIS_(URL|URI|HOST|PORT|PASSWORD)|MONGO(DB)?_(URL|URI|HOST)|PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|SERVICE|SERVICEFILE|PASSFILE)|MYSQL_(HOST|TCP_PORT|PWD|USER|PASSWORD|DATABASE)|POSTGRES(QL)?_(URL|URI|HOST|PORT|USER|PASSWORD|DB|DATABASE)|ELASTICSEARCH_(URL|HOST)|AMQP_URL|RABBITMQ_URL)$/;
