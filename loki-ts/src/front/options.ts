// The options Loki works out from this folder, so nobody has to type them, each with the reason. Local reads only: no network, no model, nothing is written.
// An option that spends, publishes or deploys is never chosen here: those stay with the person.
import { usdText } from "../measures/compute.ts";
import { parseCapUsd } from "../e10ext/budget_cap.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { remoteAddress } from "../integrations/host_names.ts";
import { cleanHost, GITHUB, linkLocal } from "../util/code_host.ts";
import { inferProvider } from "../util/one_line_goal.ts";
import { lokiDir } from "../util/paths.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { escapeRegex } from "../util/regex_escape.ts";

type Env = NodeJS.ProcessEnv;
export interface Origin { url: string | null; host: string; slug: string | null }

/** This checkout's origin: its server and owner/repo. The server is github.com when there is none. */
export function originOf(cwd: string, env: Env = process.env): Origin {
  const r = safeGitSpawn(cwd, ["config", "--get", "remote.origin.url"], { encoding: "utf8" }), url = r.status === 0 ? r.stdout.trim() || null : null, at = url ? remoteAddress(url) : null;
  const slug = at?.path.replace(/^\/|\/$|\.git\/?$/g, "") ?? null;
  return { url, host: at?.host ?? cleanHost(env["GH_HOST"] ?? "") ?? GITHUB, slug: slug && /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug : null };
}

/** True when gh holds a sign-in for this server: its own hosts file names it. The file is only searched for the name; no token is read out of it. */
function ghKnows(host: string, env: Env): boolean {
  const dir = env["GH_CONFIG_DIR"] || join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config"), "gh");
  try { return new RegExp(`^"?${escapeRegex(host)}"?:`, "m").test(readFileSync(join(dir, "hosts.yml"), "utf8")); } catch { return false; }
}

/** The server a start or a check of a pull request talks to (GH_HOST, what `--host` sets) when this checkout's origin is a company's own GitHub server, or
 *  null. Never when the words name an issue or a link of another repository. */
export function hostFor(argv: readonly string[], o: Origin, env: Env = process.env): string | null {
  if (!(["start", "quick", "verify"].includes(argv[0] ?? "") || /\s|#\d+$/.test(argv[0] ?? "")) || o.host === GITHUB || env["GH_HOST"] || cleanHost(o.host) === null || linkLocal(o.host) || !ghKnows(o.host, env)) return null;
  const end = argv.indexOf("--"), flags = end < 0 ? argv : argv.slice(0, end);
  if (flags.some((a) => /^--(?:host|help)(?:=|$)|^-h$/.test(a))) return null;
  const text = argv.join(" "), others = [...text.matchAll(/([\w.-]+\/[\w.-]+)#\d+/g)].some((m) => m[1]!.toLowerCase() !== o.slug?.toLowerCase());
  return others || [...text.matchAll(/https?:\/\/([^/\s]+)/gi)].some((m) => m[1]!.toLowerCase() !== o.host) ? null : o.host;
}

/** Every choice a start here would make by itself, with where it comes from: what `--why` prints. */
export function choices(cwd: string, o: Origin, env: Env = process.env): { name: string; value: string; why: string }[] {
  let saved = "";
  try { saved = readFileSync(join(lokiDir(), "state", "provider"), "utf8").trim(); } catch { /* none saved */ }
  const set = env["LOKI_PROVIDER"] || saved, found = inferProvider(env, set !== ""), host = hostFor(["start"], o, env), cap = env["LOKI_BUDGET_LIMIT"], capUsd = parseCapUsd(cap); // "$5" is a limit too; anything else is shown as it was written
  return [
    { name: "provider", value: set || found?.provider || "claude", why: env["LOKI_PROVIDER"] ? "LOKI_PROVIDER names it" : saved ? "saved for this project" : found ? "claude is not installed and this is the first one that is" : "the default" },
    { name: "host", value: env["GH_HOST"] || (o.url ? o.host : "none"), why: env["GH_HOST"] ? "GH_HOST names it" : host ? "the origin of this checkout, and gh is signed in there" : o.url ? "the origin of this checkout" : "this folder has no origin" },
    { name: "result", value: o.url ? "a pull request when the code host lets Loki in, else a local branch" : "a local branch", why: o.url ? "the checkout has an origin; no pull request: --no-pr" : "there is no origin to open a pull request on" },
    { name: "spend limit", value: cap ? (capUsd === null ? cap : usdText(capUsd)) : existsSync(join(cwd, "loki.yaml")) ? "what loki.yaml sets, else none" : "none", why: cap ? "LOKI_BUDGET_LIMIT sets it" : "only you can decide this one: --max-cost USD" },
  ];
}
