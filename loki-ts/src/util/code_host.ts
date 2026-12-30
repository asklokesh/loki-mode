// Which GitHub server a command means, for every command that talks to one (#869, #996). github.com, or a company's own server named by GH_HOST: the
// gh command line's setting, which `loki start --host HOST` and `loki verify-pr` share. New module: verify_pr.ts held these for itself, and `loki start`,
// its clone, its push and its pull request need the same answers. No function here reads, prints or stores a token; tokenVars names variables only.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { escapeRegex } from "./regex_escape.ts";

export const GITHUB = "github.com";

/** A host name with an optional port, lowercased; null for anything else (a scheme, user info, a path, a space, an empty label). */
export function cleanHost(v: string): string | null {
  const h = v.trim().toLowerCase();
  const m = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::([1-9]\d{0,4}))?$/.exec(h);
  return m && m[1]!.length <= 253 && Number(m[2] ?? 1) <= 65535 ? h : null;
}

/** Provider identity only. Tenant, operator and enrollment grants belong to the Hub. */
export type IncidentProviderScope = Readonly<{
  host: string; app_id: number; installation_id: number; account_id: number; repository_id: number; repo: string;
}>;
export type IncidentProvider = (expected: IncidentProviderScope, signal: AbortSignal) => Promise<IncidentProviderScope | null>;

export function incidentProviderPin(scope: IncidentProviderScope): IncidentProviderScope | null {
  try {
    const { host, app_id, installation_id, account_id, repository_id, repo } = scope;
    if (typeof host !== "string" || cleanHost(host) !== host || linkLocal(host) ||
        new URL("https://" + host).host !== host || typeof repo !== "string" ||
        !/^[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/.test(repo) ||
        ![app_id, installation_id, account_id, repository_id].every(n => Number.isSafeInteger(n) && n > 0)) return null;
    return Object.freeze({ host, app_id, installation_id, account_id, repository_id, repo });
  } catch { return null; }
}

/** Only a live, exact answer from the configured provider can corroborate an enrollment. */
export async function currentIncidentProvider(provider: IncidentProvider | undefined, scope: IncidentProviderScope): Promise<IncidentProviderScope | null> {
  const expected = incidentProviderPin(scope);
  if (!provider || !expected) return null;
  try {
    const started = performance.now();
    const signal = AbortSignal.timeout(5000);
    const timeout = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
    const observed = await Promise.race([provider(expected, signal), timeout]);
    if (!observed || signal.aborted || performance.now() - started >= 5000 || Object.keys(observed).length !== Object.keys(expected).length ||
        !(Object.keys(expected) as (keyof IncidentProviderScope)[]).every(key =>
          Object.hasOwn(observed, key) && observed[key] === expected[key])) return null;
    return expected;
  } catch { return null; }
}

/** True for an address every machine answers for itself, where a cloud keeps the machine's own keys (169.254.0.0/16, fe80::/10, AWS's fd00:ec2::254), however it is
 *  written: nothing a person names as a server is there, so no code and no key is ever sent to one. */
export function linkLocal(host: string): boolean {
  let h = host.trim();
  try { h = new URL(/^\[|^[^:]*(:\d+)?$/.test(h) ? `http://${h}` : `http://[${h}]`).hostname; } catch { return false; }
  return /^169\.254\./.test(h) || /^\[(fe[89ab][0-9a-f]:|fd00:ec2::254\]|::ffff:a9fe:)/.test(h) || h === "metadata.google.internal";
}

type Env = Record<string, string | undefined>;

/** The GitHub server `o/r#N` means: GH_HOST, the gh command line's own setting, else github.com. Null when GH_HOST is set to something that is not a host name. */
export const ghHost = (env: Env = process.env): string | null => ((env["GH_HOST"] ?? "").trim() === "" ? GITHUB : cleanHost(env["GH_HOST"]!));
export const BAD_GH_HOST = "GH_HOST must be a host name such as ghe.example.com, with an optional port: no scheme, user or path";

/** The variables gh reads a token for `host` from: GH_TOKEN and GITHUB_TOKEN for github.com and ghe.com, the ENTERPRISE pair for a company's own server.
 *  None when they belong to GH_HOST and `host` is another server of the same kind: a token goes only to the server it was given for. */
export function tokenVars(host: string, env: Env): readonly string[] {
  const cloud = (h: string): boolean => h === GITHUB || h.endsWith(".ghe.com");
  const own = ghHost(env) ?? GITHUB;
  if (!cloud(host)) return ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  return host !== own && cloud(own) ? [] : ["GH_TOKEN", "GITHUB_TOKEN"];
}

/** How a person signs gh in to this server. */
export const loginCommand = (host: string | null): string => (host === null || host === GITHUB ? "gh auth login" : `gh auth login --hostname ${host}`);

/** owner/repo of a remote on the GitHub server GH_HOST names (github.com when unset), else null. Taken: https://HOST/O/R, git@HOST:O/R and
 *  ssh://git@HOST[:PORT]/O/R, each with or without .git. A remote on any other server is null: its name would be looked up on the wrong one. */
export function slugOnHost(url: string | null | undefined, env: Env = process.env): string | null {
  const host = ghHost(env);
  const u = (url ?? "").trim();
  if (!host || u === "") return null;
  const name = host.replace(/:\d+$/, "");
  const web = /^https:\/\/(?:[^@/?#\\\s]+@)?([^/]+)\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(u); // a ?, # or \ before the @ ends the host for git
  if (web) return web[1]!.toLowerCase() === host ? web[2]! : null;
  const ssh = /^git@([^/:]+):([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(u) ?? /^ssh:\/\/git@([^/:]+)(?::\d+)?\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(u);
  return ssh && ssh[1]!.toLowerCase() === name ? ssh[2]! : null;
}

/** Execution and approval share an exact endpoint. Ordinary repository
 * discovery may match a host running SSH on a separately configured port. */
export function approvedSlugOnHost(url: string | null | undefined, env: Env = process.env): string | null {
  const host = ghHost(env), origin = url?.trim();
  if (!host || !origin) return null;
  const ssh = /^ssh:\/\/git@([^/]+)\//i.exec(origin)?.[1]?.toLowerCase();
  const scp = /^git@([^/:]+):/i.exec(origin)?.[1]?.toLowerCase();
  if ((ssh && ssh !== host && ssh.replace(/:22$/, "") !== host) || (scp && scp !== host)) return null;
  return slugOnHost(origin, env)?.toLowerCase() ?? null;
}

/** The address of a repository, or of a page of it, on the server GH_HOST names. */
export const hostUrl = (path: string, env: Env = process.env): string => `https://${ghHost(env) ?? GITHUB}/${path}`;

const SLUG = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
/** Matches an issue's or a pull request's address on the server GH_HOST names: group 1 owner/repo, group 2 the number. `whole`: the address and nothing else. */
export function pageRe(kind: "issues" | "pull", whole: boolean, env: Env = process.env): RegExp {
  const page = `https://${escapeRegex(ghHost(env) ?? GITHUB)}/(${SLUG})/${kind}/(\\d+)`;
  return new RegExp(whole ? `^${page}/?$` : page);
}

/** git settings that let a clone sign in with the token its own environment holds, asked for each time git needs it. The setting names the variables, never
 *  a value, so no token is ever written to a git config, put on a command line or kept on disk. With neither set, git falls through to any other helper. */
export function envCredential(env: Env = process.env): { key: string; value: string } {
  const host = ghHost(env) ?? GITHUB;
  const [first, second] = tokenVars(host, { GH_HOST: host });
  return { key: `credential.https://${host}.helper`, value: `!f() { t="\${${first}:-$${second}}"; test -n "$t" || exit 0; echo username=x-access-token; echo "password=$t"; }; f` };
}

const onPath = (cmd: string, env: Env): boolean => (env["PATH"] ?? "").split(":").some((d) => d !== "" && existsSync(join(d, cmd)));
/** git options that add gh's own credential helper for one https address on the server in use, after the person's helpers and on this command only. */
export const credArgs = (url: string, env: Env = process.env): string[] => (/^https:/i.test(url) && slugOnHost(url, env) !== null && onPath("gh", env) ? ["-c", `credential.${hostUrl("", env).replace(/\/$/, "")}.helper=!gh auth git-credential`] : []);
