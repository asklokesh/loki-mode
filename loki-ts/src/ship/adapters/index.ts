// The one door of the core files to every deploy target and database. Each adapter implements DeployProvider or DatabaseProvider (ship/providers.ts); the open
// defaults (Kubernetes, Postgres) and the stand-in (the rehearsal pair) run anywhere, and the hosted vendors sit beside them. A new one joins here and
// nowhere else, and is judged by conformance.ts.
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { pipelineDeploy } from "../pipeline.ts";
import { rehearsalDatabase, rehearsalDeploy, type DatabaseProvider, type DeployProvider } from "../providers.ts";
import { namedSecretValues, secretStore, secretStoreConformance } from "../secret_stores.ts";
import { productionPolicy } from "../targets.ts";
import { offSentence, partOff } from "../../util/parts_off.ts";
import { HOST_CLI_CREDENTIAL_NAMES, HOST_CLI_CREDENTIAL_PATTERNS, hostTool } from "./host_cli.ts";
import { commandDeploy } from "./command.ts";
import { gitopsDeploy } from "./gitops.ts";
import { kubernetesDeploy } from "./kubernetes.ts";
import { localDeploy } from "./local.ts";
import { NEON_CREDENTIAL_NAMES, neonDatabase } from "./neon.ts";
import { POSTGRES_ADMIN_KEY, postgresDatabase } from "./postgres.ts";

export const DEPLOY_ADAPTERS: Record<string, DeployProvider> = { local: localDeploy, gitops: gitopsDeploy, kubernetes: kubernetesDeploy, command: commandDeploy, pipeline: pipelineDeploy, cli: hostTool, rehearsal: rehearsalDeploy };
export const DATABASE_ADAPTERS: Record<string, DatabaseProvider> = { postgres: postgresDatabase(), neon: neonDatabase(), rehearsal: rehearsalDatabase };

/** True for a name an adapter reads as its login. A function, so the lists are read at the call: host_cli.ts is in an import circle. */
export function isAdapterCredential(name: string): boolean {
  return HOST_CLI_CREDENTIAL_NAMES.includes(name) || NEON_CREDENTIAL_NAMES.includes(name) || name === POSTGRES_ADMIN_KEY || HOST_CLI_CREDENTIAL_PATTERNS.some((p) => p.test(name));
}

/** One sentence for a name Loki has no adapter for, listing the names it has. */
export const unknownSentence = (kind: "deploy" | "database", name: string): string => `Loki has no ${kind} provider ${name} (it has ${Object.keys(kind === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS).join(", ")})`;
/** Why this deploy or database provider cannot be used, or null: a name Loki has not got, or a part that was turned off. A default part is never off. */
export function adapterRefusal(kind: "deploy" | "database", name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!Object.hasOwn(kind === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS, name)) return unknownSentence(kind, name);
  const id = `${kind}/${name}`;
  return name !== "rehearsal" && partOff(id, env) ? offSentence(id) : null;
}

/** The program an adapter starts, by name, when it needs one on this machine. An adapter that is not listed needs none. */
const TOOL_OF: Record<string, string> = { "deploy/kubernetes": "kubectl", "deploy/pipeline": "gh", "deploy/gitops": "git" };
const onPath = (tool: string, env: NodeJS.ProcessEnv): boolean =>
  (env["PATH"] ?? "").split(delimiter).filter(Boolean).some((d) => { try { accessSync(join(d, tool), constants.X_OK); return true; } catch { return false; } });
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const SECRET_STORES = ["file", "keychain", "kubernetes", "command"];

/** One part's own test. Deploy and database: is the program it needs on this machine, and which targets of this repository use it (no outside call).
 *  A secret store: its conformance list. kubernetes-secret: the key names of the Secret a target names. Reads only; never a value. */
export async function shipPartTest(id: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; called?: false; note: string }> {
  const [contract, name] = id.split("/");
  if (!name) return { ok: false, note: `${id} is not a part of this kind (deploy/NAME, database/NAME, secrets/NAME)` };
  if (contract === "deploy" || contract === "database") {
    if (!Object.hasOwn(contract === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS, name)) return { ok: false, note: unknownSentence(contract, name) };
    const tool = TOOL_OF[id];
    let uses: string[] = [];
    try {
      uses = productionPolicy(cwd).targets.filter((t) => (contract === "deploy" ? t.provider : t.database?.provider) === name).map((t) => t.name);
    } catch (e) {
      return { ok: false, note: `this repository's targets could not be read: ${said(e)}` };
    }
    const used = uses.length ? `used by ${uses.length === 1 ? "target" : "targets"} ${uses.join(", ")} of this repository` : "no target of this repository uses it";
    if (tool && !onPath(tool, env)) return { ok: false, note: `${tool} is not on this machine, and ${name} needs it; ${used}` };
    return { ok: true, called: false, note: `${tool ? `${tool} is on this machine; ` : name === "rehearsal" ? "it needs nothing outside this machine; " : "it needs no program on this machine; "}${used}. It was not called, so this does not say that it works` };
  }
  if (contract !== "secrets") return { ok: false, note: `${id} is not a part of this kind (deploy/NAME, database/NAME, secrets/NAME)` };
  if (name === "kubernetes-secret") {
    let from: { name: string; namespace?: string; context?: string; target: string }[] = [];
    try {
      from = productionPolicy(cwd).targets.flatMap((t) => (t.secrets_from ? [{ name: t.secrets_from.kubernetes_secret, ...(t.secrets_from.namespace ? { namespace: t.secrets_from.namespace } : {}), ...(t.secrets_from.context ? { context: t.secrets_from.context } : {}), target: t.name }] : []));
    } catch (e) {
      return { ok: false, note: `this repository's targets could not be read: ${said(e)}` };
    }
    if (!from.length) return { ok: true, called: false, note: "no target of this repository names a Secret to read keys from" };
    const notes: string[] = [];
    let ok = true;
    for (const f of from) {
      try {
        const names = Object.keys(namedSecretValues(f, env)).sort();
        notes.push(`${f.name} (target ${f.target}) holds ${names.length ? names.join(", ") : "no keys"}`);
      } catch (e) {
        ok = false;
        notes.push(`${f.name} (target ${f.target}): ${said(e)}`);
      }
    }
    return { ok, note: notes.join("; ") };
  }
  if (!SECRET_STORES.includes(name)) return { ok: false, note: `Loki has no secret store ${name} (it has ${SECRET_STORES.join(", ")})` };
  try {
    const bad = secretStoreConformance(secretStore({ ...env, LOKI_SECRET_STORE: name }));
    const threw = new Set(bad.map((b) => /: threw "(.*)"$/s.exec(b)?.[1] ?? b)); // a tool that is not there fails every check the same way: said once
    return bad.length ? { ok: false, note: bad.length > 1 && threw.size === 1 ? `the ${name} store did not work: ${[...threw][0]}` : bad.join("; ") } : { ok: true, note: `the ${name} store kept a document, gave it back unchanged, replaced it and forgot it` };
  } catch (e) {
    return { ok: false, note: said(e) };
  }
}

export { deployConformance, databaseConformance } from "./conformance.ts";
export { CURRENT_RELEASE, domainVerb, envFileVerb, firstInstalledCommand, HOST_HELP, installHint, isDestructive, NO_STAGED_ROLLOUT, NO_STAGING_COMMAND, optionsForType, PROJECT_LINKS, ROLLBACK_BY_PROGRAM, rollbackFor, stagedRollout, stagingCommand, type DeployOption, type EnvFileVerb, type StagedRollout } from "./host_cli.ts";
