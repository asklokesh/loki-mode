// loki deploy: what a project is, which provider verbs fit it, and which CLIs are installed.
// Ported from the _deploy_detect_type, _deploy_options_for_type and _deploy_detect_cicd blocks of autonomy/loki.
// Detection reads files and looks for a CLI on PATH only; no provider CLI is ever run here.

import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export type ProjectType = "nextjs" | "static" | "docker" | "node" | "python";

export interface DeployOption {
  provider: string;
  cli: string;
  command: string;
  docs: string;
  /** A documented rollback verb, or `manual:<note>` when the provider documents none. */
  rollback: string;
}

const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

/** The primary project type of a directory, or "" when none is detected. First match wins. */
export function detectType(dir: string): ProjectType | "" {
  const pkgPath = join(dir, "package.json");
  const pkg = isFile(pkgPath) ? read(pkgPath) : null;
  if (pkg !== null && pkg.includes('"next"')) return "nextjs";
  if (["next.config.js", "next.config.mjs", "next.config.ts"].some((f) => isFile(join(dir, f)))) return "nextjs";
  if ((isDir(join(dir, "dist")) && isFile(join(dir, "dist", "index.html"))) || (isDir(join(dir, "build")) && isFile(join(dir, "build", "index.html")))) return "static";
  if (pkg !== null && (pkg.includes('"vite"') || pkg.includes('"react-scripts"'))) return "static";
  if (isFile(join(dir, "Dockerfile"))) return "docker";
  if (pkg !== null && (pkg.includes('"start"') || pkg.includes('"dev"'))) return "node";
  if (isFile(join(dir, "requirements.txt")) || isFile(join(dir, "pyproject.toml"))) return "python";
  return "";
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

/** `command -v`: true when an executable of that name is on PATH. Nothing is run. */
export function commandOnPath(cli: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const d of (env["PATH"] ?? "").split(delimiter)) {
    if (!d) continue;
    const p = join(d, cli);
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return true; } catch { /* not here */ }
  }
  return false;
}

/** The deploy command of the first option whose CLI is installed, or "". */
export function firstInstalledCommand(type: string, env: NodeJS.ProcessEnv = process.env): string {
  return optionsForType(type).find((o) => commandOnPath(o.cli, env))?.command ?? "";
}

/** The CI/CD systems whose config is present, space separated; "" when none. */
export function detectCicd(dir: string): string {
  const found: string[] = [];
  const wf = join(dir, ".github", "workflows");
  try { if (readdirSync(wf).some((f: string) => /\.ya?ml$/.test(f) && existsSync(join(wf, f)))) found.push("GitHub-Actions"); } catch { /* none */ }
  const files: Array<[string, string]> = [[".gitlab-ci.yml", "GitLab-CI"], ["Jenkinsfile", "Jenkins"], [join(".circleci", "config.yml"), "CircleCI"], ["azure-pipelines.yml", "Azure-Pipelines"], ["bitbucket-pipelines.yml", "Bitbucket-Pipelines"]];
  for (const [f, name] of files) if (isFile(join(dir, f))) found.push(name);
  return found.join(" ");
}

/** True when the command names a destructive cloud operation. The two allowlisted rollback verbs never are. */
export function isDestructive(command: string): boolean {
  if (/^(vercel rollback|fly releases rollback [0-9]+)$/.test(command)) return false;
  return /(^|[^A-Za-z0-9_-])(delete|destroy|teardown|down|drop|rm|remove|purge|prune|wipe|scale-down)([^A-Za-z0-9_-]|$)/i.test(command);
}

/** The static root that ships with the deploy and may carry /.well-known/, or "" when the type has none. */
export function provenanceRoot(dir: string, type: string): string {
  if (type === "nextjs") return join(dir, "public");
  if (type !== "static") return "";
  if (isFile(join(dir, "dist", "index.html"))) return join(dir, "dist");
  if (isFile(join(dir, "build", "index.html"))) return join(dir, "build");
  if (isFile(join(dir, "package.json")) && read(join(dir, "package.json")).includes('"vite"')) return join(dir, "public");
  return "";
}
