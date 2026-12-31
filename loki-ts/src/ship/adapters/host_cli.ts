// A host's own command line tool as a deploy target (provider "cli"): the table of which tool fits which project type, the login names those tools read,
// the one rollback rule, and the provider that runs the tool. Every vendor name of the older `loki deploy --execute` path is meant to live in this file.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { commandOnPath, detectType, provenanceRoot } from "../providers.ts";
import type { DeployProvider, DeployRequest, DeployResult, Served } from "../providers.ts";
import type { DeployOpts } from "../deploy.ts";
import { NEON_CREDENTIAL_NAMES } from "./neon.ts";
import { POSTGRES_ADMIN_KEY } from "./postgres.ts";

export interface DeployOption {
  provider: string;
  cli: string;
  command: string;
  docs: string;
  /** A documented rollback verb, or `manual:<note>` when the provider documents none. */
  rollback: string;
}

const NETLIFY_RB = "manual:Netlify documents no CLI rollback; restore the previous deploy from the Netlify dashboard";
const CF_RB = "manual:Cloudflare rollback is not automated here; roll back from the dashboard or with the provider CLI yourself";
const VERCEL: DeployOption = { provider: "Vercel", cli: "vercel", command: "vercel --prod", docs: "https://vercel.com/docs/cli", rollback: "vercel rollback" };
// The Fly binary is flyctl but the canonical deploy verb is `fly deploy`: both are intended.
const FLY: DeployOption = { provider: "Fly.io", cli: "flyctl", command: "fly deploy", docs: "https://fly.io/docs/flyctl/install/", rollback: "fly releases rollback <captured-version>" };
const NETLIFY_APP: DeployOption = { provider: "Netlify", cli: "netlify", command: "netlify deploy --prod", docs: "https://docs.netlify.com/cli/get-started/", rollback: NETLIFY_RB };
const NETLIFY_STATIC: DeployOption = { ...NETLIFY_APP, command: "netlify deploy --prod --dir=<build-output>" };
const WRANGLER_DOCS = "https://developers.cloudflare.com/workers/wrangler/install-and-update/";

/** The ordered candidate rows for a type, idiomatic provider first. Dir-blind and not filtered by what is installed. */
export function optionsForType(type: string): DeployOption[] {
  switch (type) {
    case "nextjs": return [VERCEL, NETLIFY_APP, FLY];
    case "static": return [NETLIFY_STATIC, { provider: "Cloudflare Pages", cli: "wrangler", command: "wrangler pages deploy <build-output>", docs: WRANGLER_DOCS, rollback: CF_RB }, VERCEL];
    case "docker": return [FLY, { provider: "Cloudflare", cli: "wrangler", command: "wrangler deploy", docs: WRANGLER_DOCS, rollback: CF_RB }];
    case "node": return [FLY, VERCEL];
    case "python": return [FLY];
    default: return [];
  }
}

/** The rollback column of the first row whose deploy command is `command`, or "". */
export function rollbackFor(type: string, command: string): string {
  return optionsForType(type).find((o) => o.command === command)?.rollback ?? "";
}

/** The deploy command of the first option whose CLI is installed, or "". */
export function firstInstalledCommand(type: string, env: NodeJS.ProcessEnv = process.env): string {
  return optionsForType(type).find((o) => commandOnPath(o.cli, env))?.command ?? "";
}

const HINTS: Record<string, string> = { vercel: "brew install vercel      ", netlify: "brew install netlify-cli ", flyctl: "brew install flyctl       ", wrangler: "npm i -g wrangler         " };
const HINT_LABEL: Record<string, string> = { vercel: "Vercel:     ", netlify: "Netlify:    ", flyctl: "Fly.io:     ", wrangler: "Cloudflare: " };
/** The line that tells a person how to install the tool of one option. */
export const installHint = (o: DeployOption): string => (HINT_LABEL[o.cli] ? `  ${HINT_LABEL[o.cli]} ${HINTS[o.cli]} |  ${o.docs}` : `  ${o.provider}:  ${o.docs}`);

/** How a domain is attached after a deploy by `command`: the DNS hint, the argv to run (null when there is none to run), and the sentence when a needed URL is missing. */
export function domainVerb(command: string, domain: string, deployedUrl: string): { hint: string; argv: string[] | null; missing: string } | null {
  if (command === "vercel --prod") return { hint: `Vercel needs DNS for ${domain}: A 76.76.21.21 (apex) or CNAME cname.vercel-dns.com`, argv: deployedUrl ? ["vercel", "alias", "set", deployedUrl, domain] : null, missing: deployedUrl ? "" : "  The deploy printed no URL, so 'vercel alias set' has nothing to alias.\n" };
  if (command === "fly deploy") return { hint: `Fly needs DNS for ${domain}: the A/AAAA or CNAME records 'fly certs show ${domain}' prints`, argv: ["fly", "certs", "add", domain], missing: "" };
  return null;
}

/** The rollback verbs that are never destructive. */
const ROLLBACK_VERBS = /^(vercel rollback|fly releases rollback [0-9]+)$/;

/** True when the command names a destructive cloud operation. The two allowlisted rollback verbs never are. */
export function isDestructive(command: string): boolean {
  if (ROLLBACK_VERBS.test(command)) return false;
  return /(^|[^A-Za-z0-9_-])(delete|destroy|teardown|down|drop|rm|remove|purge|prune|wipe|scale-down)([^A-Za-z0-9_-]|$)/i.test(command);
}

/** Where a deploy program keeps which project a folder belongs to. Git ignores them, so a throwaway checkout needs a copy. */
export const PROJECT_LINKS: readonly string[] = [".vercel", ".netlify"];

/** What a person is told to run after a deploy by this program (loki rollback deploy). Only these fixed strings are printed; the record's own command text and any
 *  environment are never echoed. */
export const ROLLBACK_BY_PROGRAM: ReadonlyArray<{ programs: readonly string[]; provider: string; cmd?: string; manual?: string }> = [
  { programs: ["vercel"], provider: "Vercel", cmd: "vercel rollback" },
  { programs: ["fly", "flyctl"], provider: "Fly.io", cmd: "fly releases rollback <previous-version>" },
  { programs: ["netlify"], provider: "Netlify", manual: "Netlify documents no CLI rollback; restore the previous deploy from the Netlify dashboard" },
  { programs: ["wrangler"], provider: "Cloudflare", manual: "roll back from the Cloudflare dashboard or with the provider CLI yourself" },
  { programs: ["heroku"], provider: "Heroku", cmd: "heroku releases:rollback" },
  { programs: ["railway"], provider: "Railway", manual: "Railway documents no CLI rollback; redeploy the previous deployment from the Railway dashboard" },
  { programs: ["render"], provider: "Render", manual: "Render documents no CLI rollback; roll back to a previous deploy from the Render dashboard" },
  { programs: ["gcloud"], provider: "Google Cloud Run", manual: "list revisions with `gcloud run revisions list`, then shift traffic to the previous one with `gcloud run services update-traffic --to-revisions=<revision>=100` (not run by loki)" },
];

/** A deploy that reaches production only when it is healthy. promote: the command makes a preview, and this argv makes that preview live; null: the host rolls it out itself. */
export interface StagedRollout { command: string; promote: ((url: string) => string[]) | null }
export const stagedRollout = (command: string): StagedRollout | null =>
  command === "vercel --prod" ? { command: "vercel", promote: (url) => ["vercel", "promote", url] } : command === "fly deploy" ? { command: "fly deploy --strategy canary", promote: null } : null;
export const NO_STAGED_ROLLOUT = "This provider documents no staged rollout verb (Vercel: deploy then 'vercel promote'; Fly: 'fly deploy --strategy canary').";

/** The command that deploys somewhere other than production, or null. */
export const stagingCommand = (command: string): string | null => (command === "vercel --prod" ? "vercel" : null);
export const NO_STAGING_COMMAND = "No non-production verb is documented for this provider (Vercel: 'vercel' without --prod).";

/** How the lines of an env file reach the host: `before` runs ahead of the deploy, `args` join the deploy command. The texts to print carry names only (K=***). */
export interface EnvFileVerb { before: string[]; beforeText: string; args: string[]; argsText: string }
export function envFileVerb(command: string, file: string, pairs: ReadonlyArray<readonly [string, string]>): EnvFileVerb | null {
  const names = pairs.map(([k]) => ` ${k}=***`).join("");
  switch (command) {
    case "vercel --prod": return { before: [], beforeText: "", args: pairs.flatMap(([k, v]) => ["-e", `${k}=${v}`]), argsText: pairs.map(([k]) => ` -e ${k}=***`).join("") };
    case "fly deploy": return { before: ["fly", "secrets", "set", "--stage", ...pairs.map(([k, v]) => `${k}=${v}`)], beforeText: `fly secrets set --stage${names}`, args: [], argsText: "" };
    case "netlify deploy --prod": return { before: ["netlify", "env:import", file], beforeText: `netlify env:import ${file}`, args: [], argsText: "" };
    case "wrangler deploy": return { before: ["wrangler", "secret", "bulk", file], beforeText: `wrangler secret bulk ${file}`, args: [], argsText: "" };
    default: return null;
  }
}

/** The release that is live now, for a rollback verb that needs its number (<captured-version>): the argv that lists the releases, and how its answer is read ("" when it cannot be). */
export const CURRENT_RELEASE = {
  argv: ["fly", "releases", "--json"] as readonly string[],
  read(stdout: string): string {
    try { const rel = JSON.parse(stdout) as Array<{ Version?: unknown }>; const v = rel[0]?.Version; return v === undefined || v === null ? "" : String(Math.trunc(Number(v))); } catch { return ""; }
  },
  unknown: "could not read the current Fly release before deploying, so no rollback target is known",
};

/** The lines of `loki deploy --help` that name a host (ship/help.ts puts them in their places). */
export const HOST_HELP: Record<"preview" | "rollback" | "canary" | "staging" | "envFile" | "domain", readonly string[]> = {
  preview: [
    "Puts the commit at a live link on Vercel. It may be made of a build that is",
    "not proven yet: it is then labelled 'preview of an unproven build' on its link",
    "page, in its statement and in the Hub. The app is started here first and the",
    "safety list is run on it (loki app-proof safety): any finding stops the preview",
    "until it is fixed or a named person accepts it (loki app-proof accept).",
    "An app that reads DATABASE_URL gets its",
    "own new, empty Neon Postgres database, removed with the preview. What ships is",
  ],
  rollback: [
    "                    'vercel rollback' or 'fly releases rollback <version",
    "                    captured before the deploy>'. Netlify and Cloudflare",
    "                    print a manual note. Needs --health-url. The rolled-back",
  ],
  canary: [
    "  --canary          Vercel: deploy without --prod, health-check the preview",
    "                    URL, then run 'vercel promote <url>'; a failed probe never",
    "                    promotes. Fly: 'fly deploy --strategy canary'. Other",
    "                    providers document no staged path and refuse --canary.",
  ],
  staging: [
    "                 a non-production deploy (both Vercel only); production is refused unless a VERIFIED staging",
  ],
  envFile: [
    "                 .env.example is missing from FILE. Vercel: 'vercel --prod -e K=V'",
    "                 per key; Fly: 'fly secrets set --stage K=V ...' then 'fly deploy';",
    "                 Netlify: 'netlify env:import FILE'; Cloudflare: 'wrangler secret",
    "                 bulk FILE'. Any other provider refuses with nothing run. If the env",
  ],
  domain: [
    "                 attach HOST (Vercel: 'vercel alias set <deployed_url> HOST'; Fly:",
    "                 'fly certs add HOST'; Netlify and Cloudflare print the manual dashboard",
  ],
};

const HOST_CLI_CREDENTIAL_NAMES: readonly string[] = [
  "VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID",
  "FLY_API_TOKEN", "FLY_ACCESS_TOKEN",
  "NETLIFY_AUTH_TOKEN", "NETLIFY_SITE_ID",
  "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CLOUDFLARE_ACCOUNT_ID", "CF_API_TOKEN", "CF_ACCOUNT_ID",
];
const HOST_CLI_CREDENTIAL_PATTERNS: readonly RegExp[] = [/^WRANGLER_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/, /^LOKI_DEPLOY_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/];
/** True for a name any adapter reads as its login. Here and not in index.ts, which loads every adapter and so must not be loaded by credentials.ts; a function, so the lists are read at the call. */
export function isAdapterCredential(name: string): boolean {
  return HOST_CLI_CREDENTIAL_NAMES.includes(name) || NEON_CREDENTIAL_NAMES.includes(name) || name === POSTGRES_ADMIN_KEY || HOST_CLI_CREDENTIAL_PATTERNS.some((p) => p.test(name));
}

/** A preview of a target on the allow list: the same preview as an unlisted host's, with the target's own login. */
async function hostPreview(r: DeployRequest): Promise<DeployResult> {
  const p = await import("./hosted_preview.ts");
  const { NO_FLAGS } = await import("../deploy.ts");
  const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: "preview", target: r.target.name };
  const made = await p.createPreview(r.repoDir, p.typeAt(r.repoDir, r.commit), o, r.env, r.commit, { target: r.target.name, environment: "preview", secrets: r.secrets });
  if (!made.state || !made.state.url) return { ok: false, ref: null, url: null, note: "the preview step made none, and the reasons are above", exit: made.rc };
  const live = made.rc === 0;
  const unread = made.state.binding === "VERIFIED" ? "" : "; which build the link serves is not confirmed";
  return { ok: true, ref: made.state.id, url: made.state.url, note: `${live ? `it was made as preview ${made.state.id}` : `preview ${made.state.id} was made and is not usable`}${unread}`, exit: made.rc, ...(live ? {} : { unhealthy: true as const }) };
}
/** What the target's own address says it serves. The one readback a host's tool leaves is the signed build record that execute() puts in a static root, so it is
 *  asked at the address the target names for real requests; the link a tool prints may be one deployment's own and not that address. */
export async function servedBuild(r: DeployRequest, type: string): Promise<{ note: string; other?: true }> {
  const unread = (why: string) => ({ note: `what serves ${r.environment} is not confirmed: ${why}` });
  const at = r.target.url?.[r.environment];
  if (!at) return unread(`the target names no address for ${r.environment}`);
  const root = provenanceRoot(r.repoDir, type);
  if (!root || !existsSync(join(root, ".well-known", "loki-provenance.json"))) return unread("this build carries no signed record that the address could serve");
  const { probeLiveBinding } = await import("../record.ts");
  // The target's address can move later than the tool's own link, so it is asked as often as configured.
  const got = await probeLiveBinding(r.repoDir, at, r.commit, r.env);
  if (got === 0) return { note: `${at} serves the signed build record of ${r.commit.slice(0, 12)}` };
  if (got === 1) return { note: `${at} serves a build record that is not for ${r.commit.slice(0, 12)}`, other: true };
  return unread(`${at} returned no build record that could be checked`);
}
/** The provider `cli` of a target: a host's own command line tool. A preview is made of the commit in a checkout of its own (preview.ts); anything else is run by
 *  execute() in the folder that holds the build. */
export const hostTool: DeployProvider = {
  name: "cli",
  rehearsal: false,
  // The one readback a host's tool leaves: the signed build record at the address the target names.
  async serving(r): Promise<Served | null> {
    const type = detectType(r.repoDir), at = r.target.url?.[r.environment];
    if (!type || !at) return null;
    const got = await servedBuild(r, type);
    const confirmed = got.note.startsWith(`${at} serves the signed build record`);
    return { ...(confirmed ? { commit: r.commit } : {}), confirmed, ...(got.other ? { other: true as const } : {}), note: got.note };
  },
  async deploy(r): Promise<DeployResult> {
    const no = (note: string, exit?: number): DeployResult => ({ ok: false, ref: null, url: null, note, ...(exit === undefined ? {} : { exit }) });
    // The tool ran and nothing reads the host back, so it may have written part of its change.
    const partial = (note: string, exit: number): DeployResult => ({ ...no(`${note}. Check what the host serves before going on`, exit), unsure: true });
    if (r.environment === "preview") return hostPreview(r);
    const { NO_FLAGS, execute, git } = await import("../deploy.ts");
    const at = git(r.repoDir, ["rev-parse", "HEAD"]);
    if (at !== r.commit) return no(`the host's tool ships the folder it runs in, and that is at ${at.slice(0, 12) || "no commit"}, not at ${r.commit.slice(0, 12)}: check the build out first`);
    const type = detectType(r.repoDir);
    if (!type) return no("this folder is no project a host's tool can deploy: name it with --dir");
    const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: r.environment, target: r.target.name };
    const d = await execute(r.repoDir, type, o, r.env, { target: r.target.name, environment: r.environment, secrets: r.secrets });
    if (!d.ran) return no("the deploy step refused it, and the reasons are above: nothing was deployed", d.rc);
    if (d.tookBack) return partial("it was not healthy, and the host's own rollback command exited 0; what the host serves now is not confirmed", d.rc);
    if (d.unhealthy && o.canary) return partial("the canary was not healthy", d.rc);
    if (d.rc !== 0 && ![4, 5, 6].includes(d.rc)) return partial(`the host's tool ended with exit ${d.rc}`, d.rc);
    const read = d.unhealthy ? { note: `what serves ${r.environment} is not confirmed` } : await servedBuild(r, type);
    const said = d.unhealthy ? "the host's tool ran and the app is not healthy" : d.rc === 6 ? "the host's tool ran, and its domain or certificate is not right" : "the host's tool ran";
    return { ok: true, ref: null, url: d.url || null, note: `${said}; ${read.note}`, exit: d.rc, ...(d.rc !== 0 || read.other ? { unhealthy: true as const } : {}) };
  },
  // No host documents a verb that puts one named commit back, so Loki does not claim one: the build stays, held, and a person is told what to do.
  rollback: async (r) => ({ ok: false, ref: null, url: null, note: `the host's tool cannot be told to go back to ${r.commit.slice(0, 12)}: use its own rollback or dashboard, or check that build out and deploy it again` }),
};

