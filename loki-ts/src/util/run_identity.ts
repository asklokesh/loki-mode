// loki-ts/src/util/run_identity.ts -- P12-23 (BP2, E-Q, Q3): the execution identity tuple recorded on run.started.
// New file: no util owns execution identity (engine_origin.ts is the origin URL only; run_outputs.ts runIntent is who/why).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { modelRouteEnv } from "../providers/model_routes.ts";
import { hubTokenFile } from "./credential_env.ts";
import { redactSecrets } from "./redact.ts";
import { safeGit } from "./safe_git.ts";

/** The name of the account this process runs as, asked of the system: os.userInfo reads USER under Bun, which any caller can set. "" when it has none. */
export const accountName = (): string => { try { return execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8", env: {}, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };

/** Who acted, how that is known, and the policy it ran under: on every Hub row and in the receipt. who null: nobody is named, which is printed as it is and
 *  never as "local". proof: named (LOKI_ACTOR says so), github (the login gh is signed in with), git (the repository's user.name) and token (the account
 *  that can read the person's own Hub token file). policy_revision: sha256 of the policies file, null when none was set. */
export interface Actor { who: string | null; proof: "token" | "github" | "named" | "git" | "none"; policy_revision: string | null }
/** The policy a run was under, in words, for the receipt: the revision of the file that was read, or that none was set. */
export const policyWords = (revision: string | null): string => (revision ? `policies file, sha256 ${revision}` : "no policies file was set for this run");
export function actorOf(repoDir: string, policyRevision: string | null, env: NodeJS.ProcessEnv = process.env): Actor {
  const ways: [Actor["proof"], () => string | null | undefined][] = [["named", () => env["LOKI_ACTOR"]], ["github", () => githubLogin(env)], ["git", () => safeGit(repoDir, ["config", "user.name"])],
    ["token", () => { accessSync(hubTokenFile(env), constants.R_OK); return accountName(); }]];
  for (const [proof, read] of ways) {
    let who = ""; try { who = (read() ?? "").trim(); } catch { /* this way names nobody here */ }
    if (who) return { who: redactSecrets(who).slice(0, 200), proof, policy_revision: policyRevision };
  }
  return { who: null, proof: "none", policy_revision: policyRevision };
}
/** The github.com login gh is signed in with, from its own hosts file: no call is made and no token is read. */
function githubLogin(env: NodeJS.ProcessEnv): string | null {
  const dir = env["GH_CONFIG_DIR"] || join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config"), "gh");
  return /^github\.com:\n(?:[ \t]+.*\n)*?[ \t]{1,4}user:[ \t]*([A-Za-z0-9-]{1,39})[ \t]*$/m.exec(readFileSync(join(dir, "hosts.yml"), "utf8"))?.[1] ?? null;
}
/** The name the Hub records for whoever holds its owner token: LOKI_ACTOR, else the account whose token file it is. A token set by LOKI_CONTROL_TOKEN can be
 *  in several hands, so without LOKI_ACTOR its holder is the named service HUB_TOKEN_HOLDER, not a person. */
export const HUB_TOKEN_HOLDER = "service:hub-token";
export function hubOwner(env: NodeJS.ProcessEnv): string {
  return redactSecrets((env["LOKI_ACTOR"] ?? "").trim() || (env["LOKI_CONTROL_TOKEN"] ? "" : accountName())).slice(0, 80) || HUB_TOKEN_HOLDER;
}

export interface RunIdentity { cli_version: string | null; endpoint: string | null; config_digest: string | null; requested_model: string; run_kind: "user" | "eval" | "test" }
/** loki improve: what kind of run this is, for the training export. LOKI_RUN_KIND=eval or bench is "eval", test is "test", anything else (unset included) is "user". */
export const runKindOf = (env: NodeJS.ProcessEnv): RunIdentity["run_kind"] => { const v = (env["LOKI_RUN_KIND"] ?? "").trim().toLowerCase(); return v === "eval" || v === "bench" ? "eval" : v === "test" ? "test" : "user"; };
export interface ModelOutcome { requested_model: string; actual_model: string | null; downgraded: boolean | null }

const STRENGTH = ["opus", "sonnet", "haiku"]; // strongest first; any other family (fable) is not ranked, so never flagged
const family = (m: string): string | null => STRENGTH.find((f) => m.toLowerCase().includes(f)) ?? null;

/** host[:port] of the API base URL the claude child will use (a model route wins, as in childEnv); no scheme, path, credentials or query. Null when unparseable. */
export function endpointHost(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = modelRouteEnv(env)["ANTHROPIC_BASE_URL"] || env.ANTHROPIC_BASE_URL || env.ANTHROPIC_BEDROCK_BASE_URL || env.ANTHROPIC_VERTEX_BASE_URL || env.ANTHROPIC_FOUNDRY_BASE_URL;
  if (!raw) return [env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY].some((v) => /^(1|true|yes|on)$/i.test((v ?? "").trim())) ? null : "api.anthropic.com"; // cloud-provider auth: the endpoint is not ours to name
  try { return new URL(raw).host || null; } catch { return null; }
}

/** Settings content for the digest: key names of `env` only (it carries API keys), everything else verbatim. Unparseable files contribute a marker, never raw text. */
function settingsForDigest(raw: Buffer): string {
  try {
    const { env, ...rest } = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    const names = env && typeof env === "object" ? Object.keys(env).sort() : [];
    return JSON.stringify({ rest, env_keys: names });
  } catch { return "unparseable"; }
}

/** sha256 over CLAUDE.md, settings (env values excluded) and hooks files that exist (name + content), null when none exist. */
export function configDigest(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.HOME ?? "";
  const rel = ["CLAUDE.md", ".claude/CLAUDE.md", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks.json"];
  const files: Array<[string, string]> = rel.map((f) => [f, join(repoDir, f)]);
  if (home) for (const f of [".claude/CLAUDE.md", ".claude/settings.json", ".claude/hooks.json"]) files.push([`~/${f}`, join(home, f)]);
  const h = createHash("sha256"); let any = false;
  for (const [name, path] of files) {
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path);
      h.update(`${name}\0`).update(/settings(\.local)?\.json$/.test(name) ? settingsForDigest(raw) : raw).update("\0"); any = true;
    } catch { /* unreadable: skipped */ }
  }
  return any ? h.digest("hex") : null;
}

let cachedVersion: string | null | undefined;
/** `claude --version`, once per process. The child gets only PATH and HOME: no GH_TOKEN or API key ever reaches it (Rule of Two). */
export function cliVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  let cwd: string | null = null;
  try {
    cwd = mkdtempSync(join(tmpdir(), "loki-cliver-")); // scratch cwd: a wrapper that ignores --version must not write into the repo
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
    cachedVersion = execFileSync("claude", ["--version"], { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env, cwd }).trim().split(/\s+/)[0] || null;
  } catch { cachedVersion = null; }
  if (cwd) try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort */ }
  return cachedVersion;
}

export function runIdentity(repoDir: string, env: NodeJS.ProcessEnv, requestedModel: string, version: () => string | null = cliVersion): RunIdentity {
  return { cli_version: version(), endpoint: endpointHost(env), config_digest: configDigest(repoDir, env), requested_model: requestedModel, run_kind: runKindOf(env) };
}

/** Requested vs provider-reported model. downgraded is null when either family is unknown (including the "claude (provider default)" sentinel); else true only when the actual family is weaker (opus > sonnet > haiku). */
export function modelOutcome(requested: string, actual: string | null | undefined): ModelOutcome {
  const a = actual || null, rf = family(requested), af = a ? family(a) : null;
  return { requested_model: requested, actual_model: a, downgraded: rf === null || af === null ? null : STRENGTH.indexOf(af) > STRENGTH.indexOf(rf) };
}
