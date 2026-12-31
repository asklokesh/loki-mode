// The one door of the core files to every deploy target and database. Each adapter implements DeployProvider or DatabaseProvider (ship/providers.ts); the open
// defaults (Kubernetes, Postgres) and the stand-in (the rehearsal pair) run anywhere, and the hosted vendors sit beside them. A new one joins here and
// nowhere else, and is judged by conformance.ts.
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DEPLOY_STEP, pipelineDeploy } from "../pipeline.ts";
import { DatabaseRunFailure, rehearsalDatabase, rehearsalDeploy, type DatabaseProvider, type DeployProvider } from "../providers.ts";
import { namedSecretValues, secretStore, secretStoreConformance } from "../secret_stores.ts";
import { productionPolicy, type TargetSpec } from "../targets.ts";
import { offSentence, partOff } from "../../util/parts_off.ts";
import { hostTool } from "./host_cli.ts";
import { packageDeploy } from "./change_package.ts";
import { commandDeploy } from "./command.ts";
import { gitopsDeploy } from "./gitops.ts";
import { kubernetesDeploy } from "./kubernetes.ts";
import { localDeploy } from "./local.ts";
import { neonDatabase } from "./neon.ts";
import { postgresDatabase, postgresRehearsalDatabase } from "./postgres.ts";

/** A removed database is not touched either. A rollback or a reconciliation reaches it through its provider, not through adapterRefusal, so each call
 *  refuses by itself. A reversal reads first, so it ends held, with the sentence, before any write. One call still goes through: the drop of a copy this
 *  process made, or a part removed during a proof would leave a copy of the data behind. */
function whileOn(name: string, db: DatabaseProvider): DatabaseProvider {
  const guarded = { ...db } as unknown as Record<string, unknown>;
  const copies = new Set<unknown>();
  for (const call of ["create", "snapshot", "copyOf", "drop", "run", "facts", "catalog", "restore", "readback"]) {
    const real = guarded[call] as ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (real) guarded[call] = async (...a: unknown[]) => {
      const off = adapterRefusal("database", name);
      if (off && !(call === "drop" && copies.has(a[1]))) throw new DatabaseRunFailure("aborted", off);
      const got = await real.apply(db, a); // readback reaches the other calls through this
      if (call === "copyOf") copies.add(got);
      return got;
    };
  }
  return guarded as unknown as DatabaseProvider;
}

/** A table whose entries are read at first use: the adapters import files that lead back here, so a command that loads one of them first would
 *  otherwise find it not made yet and end before it starts. An entry can still be replaced. */
function atFirstUse<T>(made: Record<string, () => T>): Record<string, T> {
  const table: Record<string, T> = {};
  const hold = (name: string, value: T): void => { Object.defineProperty(table, name, { value, writable: true, enumerable: true, configurable: true }); };
  for (const [name, make] of Object.entries(made))
    Object.defineProperty(table, name, { enumerable: true, configurable: true, get: () => { hold(name, make()); return table[name]; }, set: (v: T) => hold(name, v) });
  return table;
}

export const DEPLOY_ADAPTERS = atFirstUse<DeployProvider>({ local: () => localDeploy, gitops: () => gitopsDeploy, kubernetes: () => kubernetesDeploy, command: () => commandDeploy, pipeline: () => pipelineDeploy, package: () => packageDeploy, cli: () => hostTool, rehearsal: () => rehearsalDeploy });
export const DATABASE_ADAPTERS = atFirstUse<DatabaseProvider>({ postgres: () => whileOn("postgres", postgresDatabase()), neon: () => whileOn("neon", neonDatabase()), rehearsal: () => rehearsalDatabase });

let postgresRehearsal: DatabaseProvider | undefined;
/** The provider of one database block: the adapter it names, or for a rehearsal that says engine "postgres" the rehearsal on a Postgres of this machine. */
export function databaseAdapter(spec: { provider: string; engine?: string }): DatabaseProvider | null {
  if (spec.provider === "rehearsal" && spec.engine === "postgres") return postgresRehearsal ??= whileOn("rehearsal", postgresRehearsalDatabase());
  return Object.hasOwn(DATABASE_ADAPTERS, spec.provider) ? DATABASE_ADAPTERS[spec.provider]! : null;
}

/** One sentence for a name Loki has no adapter for, listing the names it has. */
const unknownSentence = (kind: "deploy" | "database", name: string): string => `Loki has no ${kind} provider ${name} (it has ${Object.keys(kind === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS).join(", ")})`;
/** Why this deploy or database provider cannot be used, or null: a name Loki has not got, or a part that was turned off. A default part is never off. */
export function adapterRefusal(kind: "deploy" | "database", name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!Object.hasOwn(kind === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS, name)) return unknownSentence(kind, name);
  const id = `${kind}/${name}`;
  return name !== "rehearsal" && partOff(id, env) ? offSentence(id) : null;
}

/** The programs an adapter starts, by name, when it needs them on this machine. One that is not listed, and whose target names none, needs none. */
const TOOL_OF: Record<string, string[]> = { "deploy/kubernetes": ["kubectl"], "deploy/pipeline": ["gh"], "deploy/gitops": ["git"], "deploy/package": ["git"], "deploy/local": ["git", "tar", "ps"] };
const onPath = (tool: string, env: NodeJS.ProcessEnv): boolean =>
  (env["PATH"] ?? "").split(delimiter).filter(Boolean).some((d) => { try { accessSync(join(d, tool), constants.X_OK); return true; } catch { return false; } });
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const SECRET_STORES = ["file", "keychain", "kubernetes", "command"];

/** What a failed run of this workflow will do, said before one fails. Reads the file in this checkout only; nothing is called. */
function deployStepNote(cwd: string, workflow: string | undefined, repo: string | undefined): string {
  if (!workflow) return "";
  let text = "";
  try { if (!repo && /^[\w.-]+\.ya?ml$/.test(workflow)) text = readFileSync(join(cwd, ".github", "workflows", workflow), "utf8"); } catch { /* not here */ }
  const named = new RegExp(`^\\s*(?:-\\s+)?name:\\s*["']?${DEPLOY_STEP}["']?\\s*$|^  ${DEPLOY_STEP}:\\s*$`, "m").test(text);
  if (named) return "";
  return `. ${text ? `${workflow} names no job or step ${DEPLOY_STEP}` : `${workflow} could not be read here`}: name the job or step that writes to the target ${DEPLOY_STEP}, or a failed run is held as possibly written`;
}

/** What each configured target's provider cannot do or show, in the words of docs/DEPLOYMENT.md, so it is read before a failure. */
export function providerLimits(cwd: string): string[] {
  let targets: TargetSpec[];
  try { targets = productionPolicy(cwd).targets; }
  catch { return []; }
  return targets.map((t) => {
    const signs = t.provider === "kubernetes" ? t.kubernetes : t.provider === "gitops" ? t.gitops : t.provider === "pipeline" ? t.pipeline : undefined;
    const undoes = t.provider === "kubernetes" || t.provider === "rehearsal" || (t.provider === "pipeline" && t.pipeline?.guarded_rollback === true);
    const limits = [
      signs?.image_signer ? "" : "no one signed image moves through the environments",
      t.provider === "rehearsal" ? "it is a simulation" : "Loki does not read the bytes that serve a request",
      undoes ? "" : t.provider === "local" || (t.provider === "command" && t.command?.serving?.length)
        ? "a failed deploy is not taken back by itself until a named person runs loki deploy recovery --on" : "a failed deploy is not taken back by itself",
      t.database && t.database.provider !== "rehearsal" ? "a schema write with an unknown outcome is held for a person" : "",
    ].filter(Boolean);
    return `${t.name} (${t.provider}${t.database ? `, database ${t.database.provider}` : ""}): ${limits.join("; ")}`;
  });
}

/** One part's own test. Deploy and database: is the program it needs on this machine, and which targets of this repository use it (no outside call).
 *  A secret store: its conformance list. kubernetes-secret: the key names of the Secret a target names. Reads only; never a value. */
export async function shipPartTest(id: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; called?: false; note: string }> {
  const [contract, name] = id.split("/");
  if (!name) return { ok: false, note: `${id} is not a part of this kind (deploy/NAME, database/NAME, secrets/NAME)` };
  if (contract === "deploy" || contract === "database") {
    if (!Object.hasOwn(contract === "deploy" ? DEPLOY_ADAPTERS : DATABASE_ADAPTERS, name)) return { ok: false, note: unknownSentence(contract, name) };
    const tools = TOOL_OF[id] ?? [];
    let uses: string[] = [];
    let steps = "";
    try {
      const targets = productionPolicy(cwd).targets.filter((t) => (contract === "deploy" ? t.provider : t.database?.provider) === name);
      uses = targets.map((t) => t.name);
      if (id === "deploy/pipeline") steps = targets.map((t) => deployStepNote(cwd, t.pipeline?.workflow, t.pipeline?.repo)).filter(Boolean).join("");
    } catch (e) {
      return { ok: false, note: `this repository's targets could not be read: ${said(e)}` };
    }
    const used = uses.length ? `used by ${uses.length === 1 ? "target" : "targets"} ${uses.join(", ")} of this repository` : "no target of this repository uses it";
    const missing = tools.find((t) => !onPath(t, env));
    if (missing) return { ok: false, note: `${missing} is not on this machine, and ${name} needs it; ${used}` };
    const needs = tools.length ? `${tools.join(" and ")} ${tools.length > 1 ? "are" : "is"} on this machine; `
      : name === "rehearsal" ? "it needs nothing outside this machine; "
      : id === "deploy/cli" || id === "deploy/command" ? "the program it starts is the target's own and was not looked for; " : "it needs no program on this machine; ";
    return { ok: true, called: false, note: `${needs}${used}. It was not called, so this does not say that it works${steps}` };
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
export { CURRENT_RELEASE, envFileVerb, firstInstalledCommand, HOST_HELP, installHint, isDestructive, NO_STAGED_ROLLOUT, NO_STAGING_COMMAND, optionsForType, PROJECT_LINKS, ROLLBACK_BY_PROGRAM, rollbackFor, stagedRollout, stagingCommand, type EnvFileVerb, type StagedRollout } from "./host_cli.ts";
