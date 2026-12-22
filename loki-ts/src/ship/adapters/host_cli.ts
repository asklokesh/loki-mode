// A host's own command line tool as a deploy target (provider "cli"): the table of which tool fits which project type, the login names those tools read,
// the one rollback rule, and the provider that runs the tool. Every vendor name of the older `loki deploy --execute` path is meant to live in this file.
import { commandOnPath, detectType } from "../providers.ts";
import type { DeployProvider, DeployRequest, DeployResult } from "../providers.ts";
import type { DeployOpts } from "../deploy.ts";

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


export const HOST_CLI_CREDENTIAL_NAMES: readonly string[] = [
  "VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID",
  "FLY_API_TOKEN", "FLY_ACCESS_TOKEN",
  "NETLIFY_AUTH_TOKEN", "NETLIFY_SITE_ID",
  "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CLOUDFLARE_ACCOUNT_ID", "CF_API_TOKEN", "CF_ACCOUNT_ID",
];
export const HOST_CLI_CREDENTIAL_PATTERNS: readonly RegExp[] = [/^WRANGLER_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/, /^LOKI_DEPLOY_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/];

/** A preview of a target on the allow list: the same preview as an unlisted host's, with the target's own login. */
async function hostPreview(r: DeployRequest): Promise<DeployResult> {
  const p = await import("./hosted_preview.ts");
  const { NO_FLAGS } = await import("../deploy.ts");
  const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: "preview", target: r.target.name };
  const made = await p.createPreview(r.repoDir, p.typeAt(r.repoDir, r.commit), o, r.env, r.commit, { target: r.target.name, environment: "preview", secrets: r.secrets });
  if (!made.state || !made.state.url) return { ok: false, ref: null, url: null, note: "the preview step made none, and the reasons are above", exit: made.rc };
  const live = made.rc === 0;
  return { ok: true, ref: made.state.id, url: made.state.url, note: live ? `it was made as preview ${made.state.id}` : `preview ${made.state.id} was made and is not usable`, exit: made.rc, ...(live ? {} : { unhealthy: true as const }) };
}
/** The provider `cli` of a target: a host's own command line tool. A preview is made of the commit in a checkout of its own (preview.ts); anything else is run by
 *  execute() in the folder that holds the build. */
export const hostTool: DeployProvider = {
  name: "cli",
  rehearsal: false,
  async deploy(r): Promise<DeployResult> {
    const no = (note: string, exit?: number): DeployResult => ({ ok: false, ref: null, url: null, note, ...(exit === undefined ? {} : { exit }) });
    if (r.environment === "preview") return hostPreview(r);
    const { NO_FLAGS, execute, git } = await import("../deploy.ts");
    const at = git(r.repoDir, ["rev-parse", "HEAD"]);
    if (at !== r.commit) return no(`the host's tool ships the folder it runs in, and that is at ${at.slice(0, 12) || "no commit"}, not at ${r.commit.slice(0, 12)}: check the build out first`);
    const type = detectType(r.repoDir);
    if (!type) return no("this folder is no project a host's tool can deploy: name it with --dir");
    const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: r.environment, target: r.target.name };
    const d = await execute(r.repoDir, type, o, r.env, { target: r.target.name, environment: r.environment, secrets: r.secrets });
    if (!d.ran) return no("the deploy step refused it, and the reasons are above: nothing was deployed", d.rc);
    if (d.tookBack) return no("it was not healthy, and the host's own rollback put its previous release back", d.rc);
    if (d.unhealthy && o.canary) return no("the canary was not healthy", d.rc);
    if (d.rc !== 0 && ![4, 5, 6].includes(d.rc)) return no(`the host's tool ended with exit ${d.rc}`, d.rc);
    return { ok: true, ref: null, url: d.url || null, note: d.unhealthy ? "it was deployed and is not healthy" : d.rc === 6 ? "it was deployed, and its domain or certificate is not right" : "it was deployed", exit: d.rc, ...(d.rc !== 0 ? { unhealthy: true as const } : {}) };
  },
  // No host documents a verb that puts one named commit back, so Loki does not claim one: the build stays, held, and a person is told what to do.
  rollback: async (r) => ({ ok: false, ref: null, url: null, note: `the host's tool cannot be told to go back to ${r.commit.slice(0, 12)}: use its own rollback or dashboard, or check that build out and deploy it again` }),
};

