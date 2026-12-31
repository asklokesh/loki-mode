// Deploy credentials live in the deploy step and nowhere else. A run's build and check sessions (model sessions, `loki verify`, test commands)
// start from the process environment, so the names a provider CLI reads for its login are taken out of it before the build starts and put
// back only into the environment of the provider command the deploy step spawns. They are never written to disk or to a record.
//
// This file imports nothing: check_result.ts loads it, and an adapter imported here would close an import loop back to the adapter table.

export const NEON_KEY = "NEON_API_KEY";
export const POSTGRES_ADMIN_KEY = "POSTGRES_ADMIN_URL";
const HOST_CLI_CREDENTIAL_NAMES: readonly string[] = [
  "VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID",
  "FLY_API_TOKEN", "FLY_ACCESS_TOKEN",
  "NETLIFY_AUTH_TOKEN", "NETLIFY_SITE_ID",
  "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CLOUDFLARE_ACCOUNT_ID", "CF_API_TOKEN", "CF_ACCOUNT_ID",
];
const HOST_CLI_CREDENTIAL_PATTERNS: readonly RegExp[] = [/^WRANGLER_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/, /^LOKI_DEPLOY_[A-Z0-9_]*(TOKEN|KEY|SECRET)$/];
/** True for an environment name that carries a deploy login: the names any adapter reads as one. */
export function isDeployCredential(name: string): boolean {
  return HOST_CLI_CREDENTIAL_NAMES.includes(name) || name === NEON_KEY || name === POSTGRES_ADMIN_KEY || HOST_CLI_CREDENTIAL_PATTERNS.some((p) => p.test(name));
}

const held = new Map<string, string>();

/** Takes every deploy credential out of `env` (default: the process environment) and keeps it for the deploy step. Idempotent. Returns the names held. */
export function holdDeployCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && isDeployCredential(k)) {
      held.set(k, v);
      delete env[k];
    }
  }
  return [...held.keys()].sort();
}

/** The environment for one provider command of the deploy step: the process environment plus the held credentials. The only place they come back. */
export function providerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...Object.fromEntries(held) };
}

/** A copy of `env` with no deploy credential in it: what a build or check session may be started with. */
export function withoutDeployCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !isDeployCredential(k)));
}

/** Test seam: forget what was held. */
export function releaseHeldCredentials(): void {
  held.clear();
}
