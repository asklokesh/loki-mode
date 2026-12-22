// The deploy targets of a repository and the policy decision for one deploy (#1006, #1013). The list lives in .loki/policies.json under `production`
// and is read and judged by the policy engine (src/policies/engine.js), which `loki deploy --execute` asks too, so there is one allow list and one reader.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import type { Environment } from "./ledger.ts";
import type { HoldClass } from "./holds.ts";
import type { CommandSpec } from "./adapters/command.ts";
import type { GitopsSpec } from "./adapters/gitops.ts";
import type { LocalSpec } from "./adapters/local.ts";
import type { Step } from "./secrets.ts";

export interface PipelineSpec { workflow: string; ref?: string; repo?: string; watch_s?: number; poll_s?: number }
export interface DatabaseSpec { provider: string /* a name of DATABASE_ADAPTERS (adapters/index.ts); the open default is postgres */; project?: string; database?: string; role?: string }
export interface KubernetesSpec { namespace: string; deployment: string; container?: string; image: string /* holds {commit}; {environment} in any of these is the environment of the move */; context?: string; rollout_s?: number }
export interface ErrorsSpec { url: string; field: string; window_s?: number; max_new?: number }
/** Read the keys of a step from a Kubernetes Secret the team named (read only; values are never printed). steps default to ["deploy"]. */
export interface SecretsFromSpec { kubernetes_secret: string; namespace?: string; context?: string; steps?: Step[] }
export interface TargetSpec {
  name: string;
  environments: Environment[];
  provider: string; // a name of DEPLOY_ADAPTERS (adapters/index.ts); cli: a host's own command line tool, run here (adapters/host_cli.ts)
  pipeline?: PipelineSpec;
  kubernetes?: KubernetesSpec;
  gitops?: GitopsSpec;
  command?: CommandSpec;
  local?: LocalSpec;
  secrets_from?: SecretsFromSpec;
  url?: Partial<Record<Environment, string>>;
  health_path?: string;
  database?: DatabaseSpec;
  read_only_checks?: string[];
  errors?: ErrorsSpec;
}
export interface Approver { name: string; team?: string; classes?: HoldClass[] }
export interface ProductionPolicy { targets: TargetSpec[]; approvers: Approver[]; merge_without_review: string[]; team: string | null }

const ENGINE = join(REPO_ROOT, "src", "policies", "engine.js");
const CHECK = join(REPO_ROOT, "src", "policies", "check.js");
export const POLICY_FILE = ".loki/policies.json";

/** The production block of the repository's policy file. An empty one when the file has none. Throws, naming why, when the file cannot be read whole. */
export function productionPolicy(repoDir: string): ProductionPolicy {
  const load = createRequire(ENGINE);
  const { PolicyEngine } = load(ENGINE) as { PolicyEngine: new (dir: string) => { production(): ProductionPolicy | null } };
  const got = new PolicyEngine(repoDir).production() ?? { targets: [], approvers: [], merge_without_review: [], team: null };
  for (const t of got.targets) if (t.database && !t.database.provider) t.database.provider = t.provider === "rehearsal" ? "rehearsal" : "postgres"; // a target that names a database and no provider gets the open default, a rehearsal the stand-in
  return got;
}

/** The environment a policy child runs in: no secret of the person reaches it. */
const policyEnv = (repoDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  PATH: env["PATH"],
  HOME: env["HOME"],
  LOKI_PROJECT_DIR: repoDir,
  LOKI_POLICY_RECORD: "1",
  ...(env["LOKI_DATA_DIR"] ? { LOKI_DATA_DIR: env["LOKI_DATA_DIR"] } : {}),
  ...(env["LOKI_RECEIPT_SIGNING_KEY_FILE"] ? { LOKI_RECEIPT_SIGNING_KEY_FILE: env["LOKI_RECEIPT_SIGNING_KEY_FILE"] } : {}),
});

/** Why the policy refuses this deploy, or null when it allows it. A policy that cannot be asked refuses. The decision is recorded by the engine. */
export function policyRefusal(repoDir: string, d: { target: string; environment: Environment; commit: string }, env: NodeJS.ProcessEnv = process.env): string | null {
  const context = JSON.stringify({ action: "deploy", subject: d.commit, target: d.target, environment: d.environment });
  const r = spawnSync("node", [CHECK, "pre_deployment", context], { env: policyEnv(repoDir, env), encoding: "utf8", timeout: 30_000 });
  if (r.error || r.status === null) return "the policy could not be asked (node did not answer), so nothing is deployed";
  if (r.status === 0) return null;
  try {
    const j = JSON.parse(r.stdout) as { reason?: string; requiresApproval?: boolean; record?: { id?: string } };
    const how = j.requiresApproval && j.record?.id ? `; approve it with: loki policy approve ${j.record.id}` : "";
    return `${j.reason ?? "the policy refused it"}${how}`;
  } catch {
    return "the policy gave no readable answer, so nothing is deployed";
  }
}
