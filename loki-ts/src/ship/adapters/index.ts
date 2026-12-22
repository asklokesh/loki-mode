// The one door of the core files to every deploy target and database. Each adapter implements DeployProvider or DatabaseProvider (ship/providers.ts); the open
// defaults (Kubernetes, Postgres) and the stand-in (the rehearsal pair) run anywhere, and the hosted vendors sit beside them. A new one joins here and
// nowhere else, and is judged by conformance.ts.
import { pipelineDeploy } from "../pipeline.ts";
import { rehearsalDatabase, rehearsalDeploy, type DatabaseProvider, type DeployProvider } from "../providers.ts";
import type { TargetSpec } from "../targets.ts";
import { HOST_CLI_CREDENTIAL_NAMES, HOST_CLI_CREDENTIAL_PATTERNS, hostTool } from "./host_cli.ts";
import { kubernetesDeploy } from "./kubernetes.ts";
import { NEON_CREDENTIAL_NAMES, neonDatabase } from "./neon.ts";
import { POSTGRES_ADMIN_KEY, postgresDatabase } from "./postgres.ts";

export const DEPLOY_ADAPTERS: Record<TargetSpec["provider"], DeployProvider> = { kubernetes: kubernetesDeploy, pipeline: pipelineDeploy, cli: hostTool, rehearsal: rehearsalDeploy };
export const DATABASE_ADAPTERS: Record<string, DatabaseProvider> = { postgres: postgresDatabase(), neon: neonDatabase(), rehearsal: rehearsalDatabase };
export const CREDENTIAL_NAMES: ReadonlySet<string> = new Set([...HOST_CLI_CREDENTIAL_NAMES, ...NEON_CREDENTIAL_NAMES, POSTGRES_ADMIN_KEY]);
export const CREDENTIAL_PATTERNS: readonly RegExp[] = HOST_CLI_CREDENTIAL_PATTERNS;

export { deployConformance, databaseConformance } from "./conformance.ts";
export { domainVerb, firstInstalledCommand, installHint, isDestructive, optionsForType, rollbackFor, type DeployOption } from "./host_cli.ts";
