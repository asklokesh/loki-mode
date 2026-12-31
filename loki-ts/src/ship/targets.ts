// The deploy targets of a repository and the policy decision for one deploy (#1006, #1013). The list lives in .loki/policies.json under `production`
// and is read and judged by the policy engine (src/policies/engine.js), which `loki deploy --execute` asks too, so there is one allow list and one reader.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import type { Environment } from "./ledger.ts";
import type { HoldClass } from "./holds.ts";
import type { CommandSpec } from "./adapters/command.ts";
import type { GitopsSpec } from "./adapters/gitops.ts";
import type { LocalSpec } from "./adapters/local.ts";
import type { Step } from "./secrets.ts";

export interface PipelineSpec { workflow: string; image?: string; image_signer?: string; ref?: string; repo?: string; watch_s?: number; poll_s?: number; guarded_rollback?: true }
export interface DrainSpec { schema: string; compatible_schemas?: string[]; partitions: string[]; table: string; column: string }
export interface DatabaseSpec { drain?: DrainSpec; engine?: "postgres" /* a column retirement rehearsal on a Postgres of this machine instead of a SQLite file */; provider: string /* a name of DATABASE_ADAPTERS (adapters/index.ts); the open default is postgres */; project?: string; database?: string; role?: string }
export interface KubernetesSpec { namespace: string; deployment: string; container?: string; image: string /* holds {commit}; {environment} is allowed in unsigned images */; image_signer?: string /* raw Ed25519 public key in lowercase hex */; context?: string; rollout_s?: number }
export interface ErrorsSpec { url: string; field: string; window_s?: number; max_new?: number }
/** Read the keys of a step from a Kubernetes Secret the team named (read only; values are never printed). steps default to ["deploy"]. */
export interface SecretsFromSpec { kubernetes_secret: string; namespace?: string; context?: string; steps?: Step[] }
/** A number read with a plain GET from the team's own address. direction "max": the value must not go above limit; "min": not below it.
 * An address that gives no number is unknown, never within the limit. */
export interface WatchedNumberSpec { name: string; url: string; field: string; direction: "max" | "min"; limit: number; kind?: "latency" | "integrity" | "cost" | "affected"; window_s?: number; unit?: string }
/** The share of health samples that must answer, from 0 to 1. */
export interface AvailabilitySpec { target: number; window_s?: number }
/** The most users a limited stage before production may reach, in percent. Declaring it turns the stage on. */
export interface ExposureSpec { limit_percent: number; window_s?: number }
/** Who answers for a service and what keeps it running. A missing part is shown as missing. */
export interface ServiceSpec {
  owner?: string;
  budget?: { amount: number; currency: string; period?: string; url?: string; field?: string };
  recovery?: { plan: string; exercised_at?: string };
  review_at?: string;
}
/** Where failing request traces are read from: an address read with GET, or an export file in the repository. */
export interface TracesSpec { url?: string; file?: string }
export interface ServiceReading {
  owner: string | null;
  recovery: { plan: string; exercised_at: string | null } | null;
  review_at: string | null;
  /** due: the date has come. unreadable: a date is written that is not one. */
  review: "due" | "later" | "missing" | "unreadable";
  missing: ("owner" | "budget" | "cost source" | "availability target" | "recovery plan" | "recovery exercise" | "review date")[];
}
/** A date as written (YYYY-MM-DD, or with a time) in ms; null when it is not a calendar date. */
function dateOf(v: string | undefined): number | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}($|T)/.test(v)) return null;
  const day = Date.parse(`${v.slice(0, 10)}T00:00:00Z`), at = Date.parse(v);
  return Number.isFinite(day) && Number.isFinite(at) && new Date(day).toISOString().startsWith(v.slice(0, 10)) ? at : null;
}
/** What a target says about who answers for its service. A part that is absent, or a date that cannot be true, is listed as missing. */
export function serviceReading(t: TargetSpec, now: number = Date.now()): ServiceReading {
  const s = t.service ?? {};
  const exercised = dateOf(s.recovery?.exercised_at), reviewAt = dateOf(s.review_at);
  const review = !s.review_at ? "missing" : reviewAt === null ? "unreadable" : reviewAt <= now ? "due" : "later";
  const missing: ServiceReading["missing"] = [];
  if (!s.owner?.trim()) missing.push("owner");
  if (!s.budget) missing.push("budget");
  if (!s.budget?.url || !s.budget.field) missing.push("cost source");
  if (!t.availability) missing.push("availability target");
  if (!s.recovery) missing.push("recovery plan");
  if (exercised === null || exercised > now) missing.push("recovery exercise");
  if (review === "missing" || review === "unreadable") missing.push("review date");
  return {
    owner: s.owner?.trim() || null,
    recovery: s.recovery ? { plan: s.recovery.plan, exercised_at: exercised !== null && exercised <= now ? s.recovery.exercised_at! : null } : null,
    review_at: s.review_at ?? null, review, missing,
  };
}

export interface ReportKeys { sender: string; receiver: string }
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
  /** Commit-specific signed yes from one of these service owners. */
  approvers?: string[];
  change_windows?: { start: string; end: string }[];
  /** Signed journey reports for a live staging or production deployment. */
  journey_monitor?: { version: 1; public_key: string; max_age_s: number; auto_rollback: boolean };
  /** A local application reports reconciled effects at completed phased rehearsal boundaries. */
  phase_effects?: {
    version: 1; max_age_s: number; match_operations?: true; expected_operations_sha256?: string;
    expected_outcomes_sha256?: string; report_keys?: ReportKeys;
  };
  database?: DatabaseSpec;
  read_only_checks?: string[];
  /** Only the exact handler and HTTP checks approved by the operator, on disposable local data. */
  preview_writes?: { handler: string; sha256: string; checks: string[] };
  errors?: ErrorsSpec;
  numbers?: WatchedNumberSpec[];
  availability?: AvailabilitySpec;
  exposure?: ExposureSpec;
  service?: ServiceSpec;
  traces?: TracesSpec;
}
export const simpleRehearsal = (t: TargetSpec, phased = false) => t.provider === "rehearsal" &&
  Object.keys(t).every(k => ["name", "provider", "environments", "url", "health_path"].includes(k) || (phased && k === "phase_effects"));
export function loopbackRehearsal(t: TargetSpec | undefined, phased = false): t is TargetSpec {
  if (!t || !simpleRehearsal(t, phased) || t.health_path !== "/health" || !t.url ||
      new Set(t.environments).size !== 3 || Object.keys(t.url).length !== 3 ||
      !t.environments.every((e) => /^http:\/\/127\.0\.0\.1:[0-9]+\/[a-zA-Z0-9_/-]+$/.test(t.url?.[e] ?? ""))) return false;
  return true;
}

/** Automatic rehearsal must not use one installation as proof for two stages.
 * Health and journey checks join paths after trimming a trailing slash. */
export function distinctRehearsals(t: TargetSpec | undefined): t is TargetSpec {
  if (!loopbackRehearsal(t) || t.environments.length !== 3) return false;
  try {
    const bases = t.environments.map(e => {
      const url = new URL(t.url![e]!);
      if (url.port === "0") throw new Error("invalid port");
      return url.href.replace(/\/$/, "");
    });
    return new Set(bases).size === 3;
  } catch { return false; }
}

export interface Approver { name: string; team?: string; classes?: HoldClass[] }
export interface ProductionPolicy { targets: TargetSpec[]; approvers: Approver[]; merge_without_review: string[]; team: string | null; /** limits grants and merge rules (util/grants.ts) */ data_class?: string }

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

/** The checkout whose policy file governs this folder: the main one for a linked worktree. It asks git. */
export function policyRoot(repoDir: string): string {
  const { PolicyEngine } = createRequire(ENGINE)(ENGINE) as { PolicyEngine: { policyRoot(dir: string): string } };
  return PolicyEngine.policyRoot(repoDir);
}

export type AddedTarget = { ok: true } | { ok: false; code: "agent_refused" | "policy_unreadable" | "policy_not_json" | "has_target" | "bad_target"; error: string };
/** Writes one target under production.targets through the engine, which judges it first. */
export function addTarget(repoDir: string, spec: TargetSpec): AddedTarget {
  const load = createRequire(ENGINE);
  const { PolicyEngine } = load(ENGINE) as { PolicyEngine: new (dir: string) => { addTarget(t: TargetSpec): AddedTarget } };
  return new PolicyEngine(repoDir).addTarget(spec);
}

export const FIRST_PLACE = "this-computer";
const FIRST_PORT = 4300;
/** The start command an app proof found for this repository: the app runner's own record, else that of the newest run that has one. Empty when there is none. */
function startFound(repoDir: string): string {
  const read = (dir: string): { command: string; at: number } | null => {
    const file = join(dir, ".loki", "app-runner", "detection.json");
    try {
      const command = (JSON.parse(readFileSync(file, "utf8")) as { command?: unknown }).command;
      return typeof command === "string" && command.trim() ? { command, at: statSync(file).mtimeMs } : null;
    } catch {
      return null;
    }
  };
  const own = read(repoDir);
  if (own) return own.command;
  let runs: string[] = [];
  try { runs = readdirSync(join(repoDir, ".loki", "runs")); } catch { /* no run here */ }
  const found = runs.map((id) => read(join(repoDir, ".loki", "runs", id, "app-proof", "checkout"))).filter((x) => x !== null);
  return found.sort((a, b) => b.at - a.at)[0]?.command ?? "";
}
/** The first place of an app, as it would be written: on this computer, in preview (staging takes only a build that is on preview, and a local target has one
 *  environment). `lines` is the text a person reads and says yes to; `sha256` is of it. `used`: the ports other places on this computer have. */
export function firstPlace(repoDir: string, given?: { start: string; port: number }, used: readonly number[] = []): { spec: TargetSpec; start: string; port: number; found: boolean; lines: string; sha256: string } {
  const found = given ? "" : startFound(repoDir);
  const start = given ? given.start : found;
  let port = given ? given.port : FIRST_PORT;
  while (!given && used.includes(port)) port++;
  const spec: TargetSpec & { local: LocalSpec } = { name: FIRST_PLACE, environments: ["preview"], provider: "local", local: { start: ["sh", "-c", start], port } };
  const lines = JSON.stringify(spec, null, 2);
  return { spec, start, port, found: found !== "", lines, sha256: createHash("sha256").update(lines).digest("hex") };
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

/** Same decision as check.js before it consumes approvals or records events. Never authority to deploy. */
export function inspectDeployPolicy(repoDir: string, d: { target: string; environment: Environment; commit: string }): string | null {
  const { PolicyEngine } = createRequire(ENGINE)(ENGINE) as { PolicyEngine: new (dir: string) => {
    hasLoadErrors(): boolean;
    decide(point: string, context: object): { result: { allowed: boolean; requiresApproval: boolean }; record?: { approval?: unknown } };
  } };
  const engine = new PolicyEngine(repoDir);
  if (engine.hasLoadErrors()) return "the deployment policy could not be read";
  const { result, record } = engine.decide("pre_deployment", deployContext(d));
  if (result.requiresApproval) return "the deployment policy requires approval";
  if (!result.allowed) return "the deployment policy denies this step";
  // The policy subprocess does not inherit an inline signing key. Do not presume it will accept this decision.
  if (record?.approval && process.env["LOKI_RECEIPT_SIGNING_KEY"]) return "the deployment policy approval needs confirmation at execution";
  return null;
}

const deployContext = (d: { target: string; environment: Environment; commit: string }) =>
  ({ action: "deploy", subject: d.commit, target: d.target, environment: d.environment });

/** Pin the policy engine's candidate files around a consumed decision without evaluating it again. */
export function deployPolicyInputs(repoDir: string, env: NodeJS.ProcessEnv): () => boolean {
  const { PolicyEngine } = createRequire(ENGINE)(ENGINE) as { PolicyEngine: { policyRoot: (dir: string) => string } };
  const roots = [join(repoDir, ".loki"), join(PolicyEngine.policyRoot(repoDir), ".loki"),
    env["LOKI_DATA_DIR"] || join(env["HOME"] || userInfo().homedir, ".loki")];
  const files = [...new Set(roots.flatMap(root => [join(root, "policies.json"), join(root, "policies.yaml")]))];
  const read = (): (string | null)[] => files.map(file => {
    try {
      if (!statSync(file).isFile()) throw new Error("The deployment policy is not a regular file.");
      return createHash("sha256").update(readFileSync(file)).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  const pin = read();
  return () => read().every((digest, index) => digest === pin[index]);
}

export function windowOpen(target: TargetSpec): boolean {
  return createRequire(ENGINE)(ENGINE).windowOpen(target, Date.now());
}

export function preflightPolicy(repoDir: string, d: { target: string; environment: Environment; commit: string }, env: NodeJS.ProcessEnv = process.env): string | null {
  // Use the same isolated environment and signing key as the consuming check.
  const script = `
    const { PolicyEngine } = require(process.argv[1]);
    const engine = new PolicyEngine(process.env.LOKI_PROJECT_DIR);
    const result = engine.preflightDeploy(JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify(result));
    process.exitCode = result.allowed ? 0 : 1;
  `;
  return askPolicy(repoDir, env, ["-e", script, ENGINE, JSON.stringify(deployContext(d))]);
}

/** Record the decision, consuming approvals only at execution. */
export function policyRefusal(repoDir: string, d: { target: string; environment: Environment; commit: string }, env: NodeJS.ProcessEnv = process.env): string | null {
  return askPolicy(repoDir, env, [CHECK, "pre_deployment", JSON.stringify(deployContext(d))]);
}

type DeployUse = { id: string; scope: string; approvals: string[]; entries: string[] };
type ObservedPolicy = { id: string | null; use: DeployUse | null };

/** One closure per reserved move. Never load its state from a request or from disk.
 * The first live write consumes one decision. Later writes only inspect that same use. */
export function movePolicy(repoDir: string, d: { target: string; environment: Environment; commit: string }, env: NodeJS.ProcessEnv) {
  const context = JSON.stringify(deployContext(d));
  const inputs = deployPolicyInputs(repoDir, env);
  let observation: ObservedPolicy | undefined, attempted = false;
  const changed = "The deployment policy or its original approval changed or expired. Review this move.";
  const current = (): string | null => {
    if (!observation || context !== JSON.stringify(deployContext(d)) || !inputs()) return changed;
    const script = `
      const { PolicyEngine } = require(process.argv[1]);
      const engine = new PolicyEngine(process.env.LOKI_PROJECT_DIR);
      const ctx = JSON.parse(process.argv[2]), initial = JSON.parse(process.argv[3]);
      const same = () => {
        if (engine.hasLoadErrors()) return false;
        if (initial.use) return initial.use.id === initial.id && engine.stillRecordsDeployUse(ctx, initial.use);
        const { result, record } = engine.decide("pre_deployment", ctx);
        return result.allowed === true && !record?.approval && (record?.id ?? null) === initial.id;
      };
      if (same()) process.stdout.write("current");
    `;
    const r = spawnSync("node", ["-e", script, ENGINE, context, JSON.stringify(observation)],
      { env: policyEnv(repoDir, env), encoding: "utf8", timeout: 30_000 });
    return !r.error && r.status === 0 && r.stdout === "current" && inputs() ? null : changed;
  };
  const authorize = (): string | null => {
    if (attempted) return current();
    if (context !== JSON.stringify(deployContext(d)) || !inputs()) return changed;
    attempted = true;
    const refusal = askPolicy(repoDir, env, [CHECK, "pre_deployment", context, "--observe-deploy-use"], value => { observation = value; });
    return refusal ?? current();
  };
  return { authorize, current, started: () => attempted };
}

function askPolicy(repoDir: string, env: NodeJS.ProcessEnv, args: string[], observe?: (value: ObservedPolicy) => void): string | null {
  const r = spawnSync("node", args, { env: policyEnv(repoDir, env), encoding: "utf8", timeout: 30_000 });
  if (r.error || r.status === null) return "the policy could not be asked (node did not answer), so nothing is deployed";
  if (r.status === 0) {
    if (observe) {
      try {
        const { allowed, record, deployment_use: use } = JSON.parse(r.stdout);
        const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
        if (allowed !== true || (record && (!digest(record.id) || record.action !== "deploy" || record.decision !== "allow")) ||
            !!record?.approval !== !!use || (use && (use.id !== record.id || !digest(use.scope) || !Array.isArray(use.approvals) ||
              !use.approvals.length || !use.approvals.every(digest) || !Array.isArray(use.entries) ||
              use.entries.length !== use.approvals.length || !use.entries.every(digest)))) throw new Error();
        observe({ id: record?.id ?? null, use: use ?? null });
      } catch { return "The deployment decision could not be confirmed."; }
    }
    return null;
  }
  try {
    const j = JSON.parse(r.stdout) as { reason?: string; requiresApproval?: boolean; record?: { id?: string } };
    const how = j.requiresApproval && j.record?.id ? `; approve it with: loki policy approve ${j.record.id}` : "";
    return `${j.reason ?? "the policy refused it"}${how}`;
  } catch {
    return "the policy gave no readable answer, so nothing is deployed";
  }
}
