// Rule of Two (moat P9) on the Bun route: Loki never passes the GitHub token into the agent's environment
// via the IMPLICIT resolution paths this module withholds (env
// vars, gh config store, git credential.helper, SSH agent/ssh command). Not
// an absolute claim -- see the disclosed residuals further down (an explicit
// named-account keyring read, a direct ssh/hosts.yml/keychain read outside
// git); the actual security boundary is a CI job holding no write token and
// no SSH agent while the agent runs.
//
// Ported from _loki_withhold_github_tokens in the former autonomy/run.sh
// (removed in v11.232.0). The engine10 supervisor applies it to a copy of the
// env it hands its workers, which read spec text and spawn agents (claude CLI,
// the Agent SDK query(), opencode, council voters) that all inherit that env,
// so a token left there is one prompt injection away from a push. The
// supervisor's own env, used for its push and PR step, is left untouched.
//
// LOKI_ALLOW_AGENT_GITHUB_TOKEN=1 (exact value) keeps the old inheritance and
// prints one stderr line saying the agent holds the token.
//
// BACKLOG 149 (round 2, REJECT rework): a reviewer confirmed, live against
// real gh 2.92 + a real macOS Keychain-backed `gh auth login`, that scoping
// GH_CONFIG_DIR to an empty directory does NOT close this. Two bypasses,
// reproduced empirically on 2026-09-27 (see the S-18 rework session
// transcript; no real credential value was ever printed during verification):
//
//   1. `GH_CONFIG_DIR=<empty dir> gh auth token` (real $HOME, no env token)
//      still exits 0: gh's resolution is config-dir file, THEN OS keyring
//      fallback (Keychain on macOS, libsecret on Linux). An empty config dir
//      does not stop the keyring lookup.
//   2. git's own `credential.helper` (`gh auth setup-git` wires
//      `credential.https://github.com.helper = !gh auth git-credential`, and
//      a plain `osxkeychain`/`libsecret`/etc. helper may ALSO be configured,
//      unscoped) is invoked directly by git on any `git push`/`git credential
//      fill` over HTTPS -- git-invoked, not GH_CONFIG_DIR-mediated at all.
//
// Fix, verified against `gh help environment` and empirically against both
// bypasses:
//
//   (a) The 4 token vars are no longer deleted -- each is set to a fresh
//       per-process garbage value (SENTINEL). `gh help environment`
//       documents the env token as taking "precedence over previously stored
//       credentials", confirmed live: with the sentinel present, `gh auth
//       token` AND `gh auth git-credential get` both echo back the garbage
//       value rather than falling through to the keyring. `gh auth
//       git-credential get` is a pure read/print in this path -- no write to
//       GH_CONFIG_DIR, no keychain mutation -- so the sentinel has no
//       destructive side effect; a `git push` using it just gets a 401.
//   (b) The sentinel alone does not close a plain unscoped `osxkeychain` (or
//       similar) helper holding its own independently-cached credential --
//       confirmed present as a THIRD, gh-independent store on the
//       verification machine. So `credential.helper` is additionally reset to
//       the empty string via GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/
//       GIT_CONFIG_VALUE_n, appended after any pre-existing GIT_CONFIG_COUNT.
//       Per gitcredentials(7), an empty-string `credential.helper` resets the
//       ACCUMULATED helper list to empty -- this must be unscoped (plain
//       `credential.helper`, not a URL-scoped key) and last (env-var config
//       overrides every config file, and later GIT_CONFIG_KEY_n entries are
//       read after earlier ones) to guarantee no other configured helper
//       still runs. Confirmed live: with this override present, `git
//       credential fill` against github.com fails closed ("could not read
//       Username") with no fallback to any other helper.
//
// GH_CONFIG_DIR is still scoped to a fresh empty directory (unconditionally,
// same as before) -- still correct for a direct plaintext-hosts.yml read or
// any gh subcommand that ignores GH_TOKEN. $HOME itself is untouched, so
// Claude's own OAuth is unaffected. The Bun runner has no trusted post-session
// gh/git call of its own to re-grant this to (see module comment above); if
// one is ever added here, it must restore the operator's original GH_TOKEN
// family values, GH_CONFIG_DIR, and GIT_CONFIG_COUNT/KEY/VALUE state (or their
// absence) around that one call, the same way the former run.sh
// _loki_with_github_tokens did.
//
// BACKLOG 149 (round 3, REJECT rework): round 2's fix is HTTPS-only. Neither
// SSH_AUTH_SOCK nor GIT_SSH_COMMAND/core.sshCommand was touched, so the
// runner's real, untouched environment always has a reachable SSH agent (by
// this design's own stated intent of keeping the environment live for
// Claude's own OAuth) -- an agent can `git remote set-url origin
// git@github.com:<owner>/<repo>.git && git push` and authenticate exactly as
// an unrestricted session. Ported from the former run.sh
// _loki_withhold_github_tokens fix (its header comment, now in git history, held
// the git-docs citation and the full residual-gap list): SSH_AUTH_SOCK is deleted (not
// sentineled -- a present-but-wrong socket does not stop ssh's fallbacks
// either: ssh still tries ~/.ssh/id_* default keys and any ~/.ssh/config
// IdentityAgent, so a sentinel buys nothing over unset), and GIT_SSH_COMMAND
// is set to `false` (a POSIX builtin, ignores all arguments, always exits 1),
// which env-overrides any core.sshCommand per git's own docs. That override is
// what actually closes git's ssh transport, since git then never runs ssh.
// The Bun runner has no trusted post-session git call to re-grant this to,
// same as the token vars above.
//
// Every subprocess this module's callers spawn must pass an explicit `env`:
// in Bun (measured on 1.3.13) a spawn with no `env` option inherits the
// environment from process START and silently undoes everything above
// (round 4; guarded by tests/runner/spawn_env_guard.test.ts, repro in
// tests/runner/spawn_env_fsmonitor.test.ts).
//
// Hygiene against a naive injection, not an isolation boundary: code running
// as the same user can still read another process's environment, the
// hosts.yml file directly off disk (HOME stays live by design), or invoke
// `git -c credential.helper=...` / `gh auth token -u <username>` /
// `env -u GH_TOKEN -u GITHUB_TOKEN gh auth token` / `env -u GIT_SSH_COMMAND
// git push git@...` (ssh falls back to ~/.ssh/id_* and any IdentityAgent) /
// the real `ssh` binary directly with `-i <key>` or a rediscovered agent
// socket (`launchctl getenv SSH_AUTH_SOCK` on macOS) / git's `ext::`
// transport (`git -c protocol.ext.allow=always`, which runs an arbitrary
// command as the transport) / GIT_ASKPASS (VS Code's terminal points it at a
// helper that can answer git's credential prompt; left untouched here)
// explicitly to route around this. The boundary is
// a CI job that holds no write token and no SSH agent while the agent runs.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { safeGit } from "../util/safe_git.ts";
import { GITHUB_TOKEN_VARS, hardenCredentialEnv } from "../util/credential_env.ts";
import { cleanHost, envCredential, GITHUB, linkLocal, tokenVars } from "../util/code_host.ts";

// FC-90: the sentinel, the empty GH_CONFIG_DIR and the credential.helper reset live in util/credential_env.ts, shared with
// tokenFreeEnv and plainTestEnv. The module comment above documents why each leg exists.
export { GITHUB_TOKEN_VARS };

export const AGENT_TOKEN_WARNING_PREFIX =
  "WARNING: LOKI_ALLOW_AGENT_GITHUB_TOKEN=1: the agent session holds the GitHub token";

export const GIT_VERSION_FLOOR_WARNING =
  "WARNING: git < 2.31 detected -- GIT_CONFIG_COUNT/GIT_CONFIG_KEY/GIT_CONFIG_VALUE (used to reset credential.helper) are silently ignored on this git version. The git-invoked credential-helper bypass (BACKLOG 149 round 2) is NOT closed on this host; upgrade git to 2.31+ to close it. The GH_TOKEN-family sentinel, GH_CONFIG_DIR scoping, and the SSH_AUTH_SOCK/GIT_SSH_COMMAND withhold above are unaffected and still apply (GIT_SSH_COMMAND is a plain env var, not a GIT_CONFIG_* mechanism, so it needs no version floor).";

// GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n were introduced in git
// 2.31.0 (2021-03-15); an older git silently ignores them, leaving the
// credential.helper reset a no-op with no error signal. Ported from the
// git-version detection in _loki_gh_capture (former autonomy/run.sh) -- this
// was previously missing on the Bun route entirely (a secondary, non-blocking
// finding from the round-2 rework). Best-effort: any failure to invoke or
// parse `git --version` is treated as "cannot tell", which does not warn
// (matching the former bash route's fail-silent-on-unparseable behavior).
function isGitVersionBelowFloor(): boolean {
  try {
    const out = safeGit(process.cwd(), ["--version"]);
    const m = /git version (\d+)\.(\d+)/.exec(out);
    if (!m) return false;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    return major < 2 || (major === 2 && minor < 31);
  } catch {
    return false;
  }
}

/**
 * Set every GitHub token var to a fresh per-process garbage value (never
 * merely delete them -- see module comment (a)), scope gh's own credential
 * store (GH_CONFIG_DIR) to a fresh empty directory, reset git's own
 * credential.helper chain to empty (module comment (b)), and remove the SSH
 * agent / override the ssh command (round 3, see module comment), unless the
 * operator opted out. Returns the token names that held a real value before
 * this ran (config/credential-helper/SSH scoping is not reflected in the
 * return value -- callers that only care about the 4 env vars, such as the
 * existing tests, keep working unchanged). Under the opt-out nothing is
 * changed and, when a token is present, exactly one warning line goes to
 * `warn`. When git below 2.31 is detected, one additional warning line
 * (GIT_VERSION_FLOOR_WARNING) goes to `warn` naming exactly what stays open.
 */
export function withholdGithubTokens(
  env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = (line) => {
    process.stderr.write(line + "\n");
  },
): string[] {
  const present = GITHUB_TOKEN_VARS.filter((v) => (env[v] ?? "") !== "");
  if (env["LOKI_ALLOW_AGENT_GITHUB_TOKEN"] === "1") {
    if (present.length > 0) {
      warn(
        `${AGENT_TOKEN_WARNING_PREFIX} (${present.join(" ")}); an injected prompt can push with it (Rule of Two exposure).`,
      );
    }
    return [];
  }
  hardenCredentialEnv(env, true);
  if (isGitVersionBelowFloor()) {
    warn(GIT_VERSION_FLOOR_WARNING);
  }
  // SSH sentinel (round 3, BACKLOG 149): no reachable SSH agent, and any
  // ssh-transport git operation fails closed via GIT_SSH_COMMAND=false (env
  // var, so it overrides any core.sshCommand -- see module comment).
  delete env["SSH_AUTH_SOCK"];
  env["GIT_SSH_COMMAND"] = "false";
  return present;
}

// ---- How far the code host sign-in reaches ----
// The host alone can narrow a sign-in to one repository (a fine-grained token, or a GitHub App installation limited to it). Loki cannot narrow
// one after it was made, so it says what can be read of it and, when a person asks, refuses one that reaches further. No token value is read.
export type HostGh = (args: string[]) => { ok: boolean; out: string; err: string };
export interface CodeHostAccess {
  repo: string;
  kind: "classic" | "app_installation" | "not_listed";
  /** the scopes the host states for a classic or sign-in token; null when it states none */
  scopes: string[] | null;
  /** how many repositories an app installation holds; null when the host does not say */
  repository_count: number | null;
  /** the signed-in account's role on the repository, as the host reports it */
  role: string[];
  /** each way the sign-in is known to reach further than this repository */
  wider: string[];
  say: string;
}
/** LOKI_GITHUB_ACCESS=repo: a person asks for a sign-in no wider than the repository being worked on. Unset, nothing is refused. */
export const repoAccessRequired = (env: Record<string, string | undefined> = process.env): boolean => env["LOKI_GITHUB_ACCESS"] === "repo";
export const NARROW_HOW = "To narrow it, make a fine-grained token at the code host limited to that one repository (Contents and Pull requests: read and write; Issues: read), then sign gh in with it: gh auth login --with-token.";

/** Null when the repository cannot be read with this sign-in. */
export function codeHostAccess(repo: string, gh: HostGh): CodeHostAccess | null {
  const r = gh(["api", "-i", `repos/${repo}`]);
  if (!r.ok) return null;
  const cut = /\r?\n\r?\n/.exec(r.out);
  if (!cut) return null;
  const head = r.out.slice(0, cut.index);
  let role: string[] = [];
  try {
    const p = (JSON.parse(r.out.slice(cut.index)) as { permissions?: Record<string, unknown> }).permissions ?? {};
    role = ["admin", "maintain", "push", "triage", "pull"].filter((k) => p[k] === true);
  } catch { return null; }
  const account = role.length ? ` The account's role on it: ${role.join(", ")}.` : "";
  const stated = /^x-oauth-scopes:[ \t]*(.*?)\r?$/im.exec(head);
  if (stated) {
    const scopes = stated[1]!.split(",").map((x) => x.trim()).filter(Boolean);
    const wider = scopes.filter((x) => !x.startsWith("read:")).map((x) => x === "repo" ? "the repo scope reaches every repository this account can reach, public and private"
      : x === "public_repo" ? "the public_repo scope reaches every public repository this account can write"
      : `the ${x} scope is not limited to one repository`);
    return { repo, kind: "classic", scopes, repository_count: null, role, wider,
      say: `The code host sign-in for ${repo} has the scopes: ${scopes.join(", ") || "none"}. A token with scopes is not limited to one repository.${account}` };
  }
  const app = gh(["api", "installation/repositories", "--jq", "[.total_count, .repositories[0].full_name] | @tsv"]);
  const [total, first] = app.ok ? app.out.split("\t") : [];
  if (app.ok && /^\d+$/.test(total ?? "")) {
    const n = Number(total), only = n === 1 && (first ?? "").toLowerCase() === repo.toLowerCase();
    return { repo, kind: "app_installation", scopes: null, repository_count: n, role,
      wider: only ? [] : [`the app installation holds ${n} repositories`],
      say: `The code host sign-in is an app installation token holding ${n} ${n === 1 ? "repository" : "repositories"}${only ? `, which is ${repo} alone` : ""}. The host does not list its permissions here.` };
  }
  return { repo, kind: "not_listed", scopes: null, repository_count: null, role, wider: [],
    say: `The code host states no scopes for this sign-in and does not list which repositories it reaches, so whether it is limited to ${repo} cannot be read. Check the token's settings at the code host.${account}` };
}

// LEASE CREDENTIALS, the worker's side (the Hub's: packages/control-plane/src/server/lease_credential.ts). For one lease the Hub may issue a Hub token and a
// code host token for the item's one repository. They replace the worker's own long-lived ones in the environment of the item's work, and the code host
// token is revoked when the item is let go or lost. The working session gets neither: the engine withholds code host tokens from it as before.

/** The REST address of a code host server. */
export const codeHostApi = (host: string): string => (host === GITHUB || host.endsWith(".ghe.com") ? `https://api.${host}` : `https://${host}/api/v3`);

/** `base` with every code host credential this module knows of taken out, and `token` for `host` put in. null: no code host credential at all.
 *  git reaches the host over https with that token only: helpers, ssh and askpass are off. */
export function leaseGithubEnv(base: NodeJS.ProcessEnv, host: string, token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of ["LOKI_PR_BOT_TOKEN", "SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_ASKPASS", "GIT_CONFIG_PARAMETERS"]) delete env[name];
  env["GIT_SSH_COMMAND"] = "false";
  hardenCredentialEnv(env, true);
  if (token === null) return env;
  for (const name of tokenVars(host, { GH_HOST: host })) env[name] = token;
  const add = (key: string, value: string): void => {
    const n = Number(env["GIT_CONFIG_COUNT"]) || 0;
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    env["GIT_CONFIG_COUNT"] = String(n + 1);
  };
  const helper = envCredential({ GH_HOST: host });
  add(helper.key, helper.value);
  add(`url.https://${host}/.insteadOf`, `git@${host}:`);
  add(`url.https://${host}/.insteadOf`, `ssh://git@${host}/`);
  return env;
}

export interface LeaseCredentialUse {
  /** What to say about this lease's credentials; never holds one. */
  note: string;
  /** The Hub did not say whether it has one: the lease is to be handed back, not worked. */
  unknown: boolean;
  /** The environment for the item's work. */
  apply(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** apply, for the run of the item: its pushes can ask this worker for the code host token in force, which a long run outlives. */
  forRun(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Asks again, for work of this worker that starts late (the code host's token lasts an hour at most). keep: a token still in force stays when the answer carries none. */
  refresh(keep?: boolean): Promise<void>;
  /** Revokes the code host token. Call when the item ends or its lease is lost; calling it again does nothing. */
  end(): Promise<void>;
}

type HubCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
interface Got { hubToken: string | null; host: { host: string; token: string | null; expires?: string } | null; note: string; unreached?: boolean }
/** A token with less than this left is replaced before it is handed out. */
const RENEW_UNDER_MS = 10 * 60_000;

/** Asks the Hub for the credentials of the lease this worker holds. A Hub that offers none leaves the worker's own in place and the note says so; a Hub that
 *  should have and could not leaves the work with no code host credential, never with a wider one. */
export async function leaseCredentialsFor(call: HubCall, itemId: string, lease: { lease_token: string; lease_epoch?: number }, fetchImpl: typeof fetch = fetch): Promise<LeaseCredentialUse> {
  const own = "this work uses the worker's own code host credential";
  const none = (reason: string): Got => ({ hubToken: null, host: { host: GITHUB, token: null }, note: `no code host credential for this lease: ${reason}` });
  const ask = async (): Promise<Got> => {
    let r: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
    for (let k = 0; k < 3 && (r.status === 0 || r.status === 429 || r.status >= 500); k++) {
      if (k) await Bun.sleep(1000);
      try { r = await call("POST", `/v1/queue/items/${encodeURIComponent(itemId)}/credential`, lease); } catch { r = { status: 0, body: {} }; }
    }
    if ((r.status === 404 && r.body["code"] !== "item_not_found") || r.status === 401 || r.status === 403) return { hubToken: null, host: null, note: `this Hub issues no lease credentials; ${own}` };
    if (r.status !== 200) return { ...none(r.status === 0 ? "the Hub did not answer" : `the Hub answered HTTP ${r.status}`), unreached: true };
    const hubToken = typeof r.body["hub_token"] === "string" ? r.body["hub_token"] : null;
    const c = (r.body["code_host"] ?? {}) as { status?: unknown; host?: unknown; token?: unknown; repo?: unknown; expires_at?: unknown; reason?: unknown };
    if (c.status === "not_configured") return { hubToken, host: null, note: `the Hub is not set up to issue code host tokens; ${own}` };
    const host = typeof c.host === "string" ? cleanHost(c.host) : null;
    if (c.status === "issued" && host && !linkLocal(host) && typeof c.token === "string") return { hubToken, host: { host, token: c.token, expires: String(c.expires_at) }, note: `code host token for ${String(c.repo)} only, until the lease ends and ${String(c.expires_at)} at the latest` };
    return { ...none(typeof c.reason === "string" ? c.reason : "the Hub issued none"), hubToken };
  };
  let now = await ask();
  const revoke = async (held: Got): Promise<void> => {
    if (!held.host?.token) return;
    try { await fetchImpl(`${codeHostApi(held.host.host)}/installation/token`, { method: "DELETE", redirect: "error", headers: { authorization: `Bearer ${held.host.token}`, accept: "application/vnd.github+json" } }); } catch { /* the Hub revokes it too, and it expires */ }
  };
  // the run's pushes ask here (autonomy/lib/engine10-push.sh): loopback only, with a key only the run's own process is given
  let door: { env: Record<string, string>; stop(): void } | null = null, renewing: Promise<void> | null = null, ended = false;
  const openDoor = (): Record<string, string> => {
    if (door) return door.env;
    const key = randomBytes(32).toString("hex"), want = Buffer.from(`Bearer ${key}`);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => {
      const got = Buffer.from(req.headers.get("authorization") ?? "");
      if (got.length !== want.length || !timingSafeEqual(got, want)) return new Response("", { status: 401 });
      if (Date.parse(now.host?.expires ?? "") - Date.now() < RENEW_UNDER_MS) await (renewing ??= use.refresh(true).finally(() => { renewing = null; }));
      return now.host?.token ? new Response(now.host.token) : new Response("", { status: 404 });
    } });
    door = { env: { LOKI_LEASE_TOKEN_URL: `http://127.0.0.1:${server.port}/`, LOKI_LEASE_TOKEN_KEY: key }, stop: () => void server.stop(true) };
    return door.env;
  };
  const use: LeaseCredentialUse = {
    note: now.note,
    unknown: now.unreached === true,
    apply: (env) => {
      const out = now.host ? leaseGithubEnv(env, now.host.host, now.host.token) : { ...env };
      if (now.hubToken) out["LOKI_CONTROL_TOKEN"] = now.hubToken;
      return out;
    },
    forRun: (env) => (now.host?.token ? { ...use.apply(env), ...openDoor() } : use.apply(env)),
    refresh: async (keep = false) => {
      const next = await ask(), before = now;
      if (next.unreached) return; // a Hub that did not answer ended nothing: the token in hand stays until the lease ends
      if (ended) return revoke(next); // the item was let go while the Hub answered
      // the run is still pushing: a code host that did not answer the Hub does not take away a token that has time left
      if (keep && !next.host?.token && Date.parse(before.host?.expires ?? "") > Date.now()) return;
      now = next;
      use.note = next.note;
      if (before.host?.token !== next.host?.token) await revoke(before);
    },
    end: async () => {
      ended = true;
      door?.stop();
      door = null;
      const held = now;
      if (!held.host?.token) return;
      now = { ...held, host: { host: held.host.host, token: null } };
      await revoke(held);
    },
  };
  return use;
}
