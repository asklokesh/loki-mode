// The Claude Agent SDK's platform binary (391 MB) is not in the default install (#901). A machine with a Claude Code CLI new enough runs that one; any other fetches the binary once, on first use. The SDK's own code is
// bundled into loki-ts/dist, so only the binary is fetched.
// New file: no existing module owns fetching a pinned package; doctor.ts (where the SDK is searched for) and providers.ts and sdk_invoker.ts (where it is loaded) call this one.
// The pin is loki-ts/data/agent-sdk/package-lock.json: every platform package in it has a version and a sha512, and `npm ci` refuses a tarball that does not match; npm installs only the one for this machine. Nothing here
// runs when the Claude Code CLI path is used.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, accessSync, constants } from "node:fs";
import { homedir, platform, arch } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { SDK_BUNDLED_CLAUDE_CODE } from "./providers.ts";

const PIN_DIR = (root: string): string => resolve(root, "loki-ts/data/agent-sdk");

/** The version the lock pins (every platform package carries the same one); null when the pin file is unreadable. */
export function agentSdkVersion(root: string = REPO_ROOT): string | null {
  try {
    const o = JSON.parse(readFileSync(join(PIN_DIR(root), "package.json"), "utf8"))?.optionalDependencies as Record<string, unknown> | undefined;
    const v = Object.values(o ?? {})[0];
    return typeof v === "string" && v !== "" ? v : null;
  } catch { return null; }
}
/** Where the fetched copy lives: one folder per pinned version under the user's own home, so a Loki upgrade that moves the pin fetches again and the old copy is left alone. */
export function agentSdkHome(env: Record<string, string | undefined>, root: string = REPO_ROOT): string {
  return join(env["HOME"] || homedir(), ".loki", "agent-sdk", agentSdkVersion(root) ?? "unpinned");
}
/** The first executable platform binary in a node_modules folder, or null. */
export function platformBinaryIn(nodeModules: string): string | null {
  const scope = join(nodeModules, "@anthropic-ai");
  let names: string[] = [];
  try { names = readdirSync(scope); } catch { return null; }
  for (const n of names) {
    if (!n.startsWith("claude-agent-sdk-")) continue;
    const bin = join(scope, n, "claude");
    try { accessSync(bin, constants.X_OK); return bin; } catch { /* keep looking */ }
  }
  return null;
}
export const fetchedNodeModules = (env: Record<string, string | undefined>, root: string = REPO_ROOT): string => join(agentSdkHome(env, root), "node_modules");

/** npm is the one tool that fetches; a machine without it cannot fetch. */
export function npmOnPath(env: Record<string, string | undefined>): boolean {
  try { return spawnSync("npm", ["--version"], { env: { ...process.env, ...env } as NodeJS.ProcessEnv, stdio: "ignore", timeout: 10_000 }).status === 0; } catch { return false; }
}

/** The one line a person reads when the download cannot happen. */
export const FETCH_REFUSAL = "The Agent SDK path needs a one-time download of about 400 MB and could not reach the network: connect, then run `loki doctor --fetch-agent` (the Claude Code CLI path does not need it).";

export interface FetchDeps {
  /** Runs npm with these arguments and returns its exit code; the test seam, a stub that stands in for the network. */
  npm?: (args: string[], env: Record<string, string | undefined>) => Promise<number>;
  say?: (line: string) => void;
  root?: string;
}
const runNpm = (args: string[], env: Record<string, string | undefined>): Promise<number> =>
  new Promise((done) => { try { const c = spawn("npm", args, { env: { ...process.env, ...env } as NodeJS.ProcessEnv, stdio: ["ignore", "ignore", "ignore"] }); const t = setTimeout(() => c.kill("SIGKILL"), 15 * 60_000); c.on("error", () => { clearTimeout(t); done(127); }); c.on("close", (code) => { clearTimeout(t); done(code ?? 1); }); } catch { done(127); } });

const inflight = new Map<string, Promise<string>>();
/** Fetches the pinned SDK and the platform binary for this machine into the user's home, once, and returns the node_modules folder that holds them. A copy that is already there is
 *  used as it is. It installs into a side folder and moves it into place, so two sessions that start together never see a half copy. Prints what it fetched and its size. Throws
 *  an Error whose message is FETCH_REFUSAL when npm could not fetch. */
export function fetchAgentSdk(env: Record<string, string | undefined> = process.env, deps: FetchDeps = {}): Promise<string> {
  const root = deps.root ?? REPO_ROOT, home = agentSdkHome(env, root), nm = join(home, "node_modules");
  const have = (): boolean => platformBinaryIn(nm) !== null;
  if (have()) return Promise.resolve(nm);
  const key = home, pending = inflight.get(key);
  if (pending) return pending;
  const run = (async (): Promise<string> => {
    const say = deps.say ?? ((l: string) => { process.stderr.write(`${l}\n`); });
    const version = agentSdkVersion(root);
    if (!version) throw new Error("The Agent SDK pin (loki-ts/data/agent-sdk/package.json) cannot be read; reinstall Loki.");
    say(`Fetching the Claude Agent SDK binary ${version} for ${platform()}-${arch()} (about 400 MB, once)...`);
    const part = `${home}.part-${process.pid}`;
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { recursive: true });
    for (const f of ["package.json", "package-lock.json"]) copyFileSync(join(PIN_DIR(root), f), join(part, f));
    const code = await (deps.npm ?? runNpm)(["ci", "--prefix", part, "--ignore-scripts", "--no-audit", "--no-fund"], env);
    const bin = platformBinaryIn(join(part, "node_modules"));
    if (code !== 0 || !bin) { rmSync(part, { recursive: true, force: true }); throw new Error(FETCH_REFUSAL); }
    const mb = Math.round(statSync(bin).size / 1_000_000);
    try { renameSync(part, home); } catch { if (!have()) { rmSync(part, { recursive: true, force: true }); throw new Error(FETCH_REFUSAL); } rmSync(part, { recursive: true, force: true }); } // another session moved its copy in first
    say(`Fetched the Claude Agent SDK binary ${version} (${platform()}-${arch()}), ${mb} MB, kept in ${home}. This happens once.`);
    return nm;
  })().finally(() => { inflight.delete(key); });
  inflight.set(key, run);
  return run;
}

/** The installed Claude Code CLI, when the Agent SDK can run it: on PATH (or LOKI_CLAUDE_CLI) and at least the version the pinned SDK was built with. Null
 *  otherwise. Every default run drives Claude Code through the SDK, so a person who has the CLI never downloads a second 400 MB copy of it. */
const installedCache = new Map<string, { bin: string; version: string } | null>();
export function installedClaudeCode(env: Record<string, string | undefined> = process.env, min: string = SDK_BUNDLED_CLAUDE_CODE): { bin: string; version: string } | null {
  const bin = Bun.which((env["LOKI_CLAUDE_CLI"] ?? "").trim() || "claude", { PATH: env["PATH"] ?? "" });
  if (!bin) return null;
  const hit = installedCache.get(bin);
  if (hit !== undefined) return hit;
  let found: { bin: string; version: string } | null = null;
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    const version = r.status === 0 ? /\d+\.\d+\.\d+/.exec(r.stdout ?? "")?.[0] : undefined;
    if (version && atLeast(version, min)) found = { bin, version };
  } catch { /* no usable CLI: the pinned copy is fetched */ }
  installedCache.set(bin, found);
  return found;
}
/** The person's own Claude Code is a later release than the one Loki was tested with. */
export const newerThanTested = (version: string): boolean => /^\d+\.\d+\.\d+$/.test(version) && version !== SDK_BUNDLED_CLAUDE_CODE && atLeast(version, SDK_BUNDLED_CLAUDE_CODE);
function atLeast(have: string, min: string): boolean {
  const h = have.split(".").map(Number), m = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (h[i] !== m[i]) return (h[i] ?? 0) > (m[i] ?? 0);
  return true;
}

let told = false;
/** The platform binary the SDK should run: the one the test seam names, else one installed beside Loki (a source checkout, an image that installed the SDK), else the
 *  installed Claude Code CLI, else the fetched copy, fetching it first when it is not there. A failure prints its one line once and throws, so the caller fails closed. */
export async function agentBinary(env: Record<string, string | undefined> = process.env, deps: FetchDeps & { installed?: () => string | null } = {}): Promise<string> {
  const seen = deps.installed ? deps.installed() : (await import("../commands/doctor.ts")).sdkBinaryPath(env, deps.root); // loaded here, not at the top: doctor.ts imports this file
  if (seen) return seen;
  const cli = deps.installed || env["LOKI_SDK_NODE_MODULES"] ? null : installedClaudeCode(env);
  if (cli) return cli.bin;
  try {
    const bin = platformBinaryIn(await fetchAgentSdk(env, deps));
    if (!bin) throw new Error(FETCH_REFUSAL);
    return bin;
  } catch (e) {
    if (!told) { told = true; process.stderr.write(`${(e as Error).message}\n`); }
    throw e;
  }
}
