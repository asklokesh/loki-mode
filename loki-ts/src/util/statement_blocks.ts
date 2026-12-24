// #337 / #916: the facts a reader needs to know what a label means: which agent built the change and at which version, which model and endpoint received the
// code, which isolation tier the sessions really ran in, and which models the checker's own roles used. The adapter, its version and the endpoint come from
// runner/providers.ts adapterIdentity, as in ran_under, so one receipt never names two; the label's definition is the receipt's label_definition_version.
// New file: receipt facts of this kind had no owner (receipt_signer.ts signs, run_outputs.ts ranUnder records who and what confined the run, claude_model.ts
// records the builder's role models); this one builds the blocks the seal spreads into the receipt and the lines receipt.md prints. Every block that cannot
// be filled says { unknown: "<reason>" }; none is left out silently. The schema is schemas/statement.schema.json.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { isClaudeModel, ROLE_FLAG_ENV, roleModel } from "./claude_model.ts";
import { uncalibrated } from "./company_endpoints.ts";
import { adapterIdentity, adapterNameOf, isolationTier, sessionIsolationTier } from "../runner/providers.ts";
import { sessionRuntime } from "../runner/box/open.ts";
import { type CheckerModel, policyInForce } from "../runner/router/policy.ts";
import type { EventEnvelope } from "../engine10/types.ts";

/** The version of schemas/statement.schema.json; a change to the schema file needs a bump here and in the file (tests/min/receipt-roundtrip.sh compares the hash). */
export const STATEMENT_SCHEMA_VERSION = 3;

export interface Unknown { unknown: string }
export type Known<T> = T | Unknown;
export interface AdapterBlock { name: string; version: Known<string>; checksum: Known<string> }
export interface ModelBlock { id: Known<string>; endpoint_host: Known<string> }
export interface IsolationBlock { tier: string; asked: string; /** the runtime class around the container; null: none */ wall?: string | null; dns?: "through the proxy" | "not through the proxy" | "not checked" }
export interface CheckerRole { model: Known<string>; source?: string }
export interface CheckerRoles { proof_session: CheckerRole | Unknown; blind_test_writer: CheckerRole | Unknown; line_mapping: CheckerRole | Unknown; override: string[]; /** #997: why a checker model that is not one Loki ships has not shown it can check; absent when each has */ calibration?: string }
export interface StatementBlocks { adapter: AdapterBlock; model_used: ModelBlock; isolation: IsolationBlock; checker_roles: CheckerRoles }

export const unknownBecause = (reason: string): Unknown => ({ unknown: reason });
export const isUnknown = (v: unknown): v is Unknown => !!v && typeof v === "object" && typeof (v as Unknown).unknown === "string";

type Env = NodeJS.ProcessEnv;
export interface StatementInput {
  provider: string;
  model: string;
  /** No Loki session wrote the code (an external patch): no model received it. */
  external: boolean;
  env?: Env;
  /** The run's events: the sessions that really started, with the model each was given (session.started), name the builder's and the checker's models. */
  events: readonly Pick<EventEnvelope, "type" | "stage" | "data">[];
  /** Blind tests were written in this run; and the line-mapping call's model when it ran. */
  wallRan: boolean;
  lineMappingModel: string | null;
  /** The run was refused before any agent was started: nothing is probed and every block says so. */
  refused?: boolean;
  /** Injected in tests; the default is adapterIdentity's, and providers/<name>.sh is read for the checksum. */
  agentVersion?: () => string | null;
  root?: string;
}

/** The host a session's model requests go to, as ran_under names it, or why Loki cannot tell. */
export function endpointHost(provider: string, env: Env): Known<string> {
  const host = adapterIdentity(provider, env).endpoint;
  if (host !== "unknown") return host;
  return unknownBecause(provider === "claude" ? "the sign-in is through a cloud provider that picks the host, or the base URL that is set is not a URL" : `${provider} sends requests to the endpoint its own configuration names, and Loki found none it can read`);
}
/** The models of the sessions of these stages that really started, in order, each once; null when none is on record. The conflict referee runs under the wall stage and writes no test. */
function startedModels(i: StatementInput, stages: readonly string[]): string | null {
  const out: string[] = [];
  for (const e of i.events) {
    if (e.type !== "session.started" || !stages.includes(String(e.stage)) || /-w[ab]$/.test(String(e.data["session_id"] ?? ""))) continue;
    const m = e.data["model"];
    const name = typeof m === "string" && m !== "" ? m : i.model;
    if (!out.includes(name)) out.push(name);
  }
  return out.length ? out.join(", ") : null;
}

const OVERRIDE_VARS = ["LOKI_E10_WALL_TIER", "LOKI_E10_ISSUE_ACCEPTANCE_MODEL", ROLE_FLAG_ENV.get("--test-model") ?? "", "LOKI_MODELS"].filter(Boolean); // the test role's variable is read from the role table, so its name is written once

const REFUSED = "the run was refused before an agent was started";
function adapterBlock(i: StatementInput, env: Env): AdapterBlock {
  const root = i.root ?? REPO_ROOT, file = join(root, "providers", `${i.provider}.sh`);
  let checksum: Known<string>;
  try { checksum = existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : unknownBecause(`providers/${i.provider}.sh is not in this install`); } catch { checksum = unknownBecause(`providers/${i.provider}.sh could not be read`); }
  if (i.refused) return { name: adapterNameOf(i.provider, env), version: unknownBecause(REFUSED), checksum };
  const who = adapterIdentity(i.provider, env);
  const v = i.agentVersion ? i.agentVersion() : who.adapter_version === "unknown" ? null : who.adapter_version;
  return { name: who.adapter, version: v ?? unknownBecause(`${who.adapter} --version printed nothing usable or the binary was not found`), checksum };
}

/** What chose a checker role's model (runner/router/policy.ts), in words. */
const chosenBy = (c: CheckerModel): string => (c.how === "pinned" ? "pinned by Loki" : c.how === "override" ? `named by ${c.by}` : "this site's own model");

/** The blocks, built from what the run ran under. Never throws: a block that cannot be built is unknown with the reason. */
export function statementBlocks(i: StatementInput): StatementBlocks {
  const env = i.env ?? process.env;
  let isolation: IsolationBlock;
  try {
    const tier = i.refused ? "none: no session ran" : sessionIsolationTier(i.provider, env);
    // nothing reads how a box resolves names, so DNS is never claimed
    isolation = { tier, asked: isolationTier(i.provider, env).asked, wall: tier.startsWith("container") ? sessionRuntime(env) : null, dns: "not checked" };
  } catch (e) { isolation = { tier: `unknown: ${String((e as Error)?.message ?? e).slice(0, 120)}`, asked: "unknown" }; }
  const checker = policyInForce(i.provider, i.model, env).checker;
  const set = OVERRIDE_VARS.filter((n) => (env[n] ?? "").trim() !== "").map((n) => `${n}=${(env[n] ?? "").trim()}`);
  const none = i.refused ? REFUSED : i.external ? "no Loki session wrote this code, so no model received it" : null;
  const proof = startedModels(i, ["prove"]), wall = startedModels(i, ["wall"]);
  const open = uncalibrated([proof, wall, i.lineMappingModel].flatMap((m) => (m ? m.split(", ") : [])), isClaudeModel, env);
  return {
    adapter: adapterBlock(i, env),
    model_used: { id: none ? unknownBecause(none) : startedModels(i, ["implement", "fix"]) ?? i.model, endpoint_host: none ? unknownBecause(none) : endpointHost(i.provider, env) },
    isolation,
    checker_roles: {
      proof_session: proof ? { model: proof, source: chosenBy(checker["proof-session"]) } : unknownBecause("no proof session ran in this run"),
      blind_test_writer: wall || i.wallRan ? { model: wall ?? unknownBecause("the tests were written by a call that left no session record"), source: chosenBy(checker["blind-writer"]) } : unknownBecause("no blind test writer ran in this run"),
      line_mapping: i.lineMappingModel ? { model: i.lineMappingModel, source: chosenBy(checker["line-mapping"]) } : unknownBecause("no line mapping call ran in this run"),
      override: set,
      ...(open === null ? {} : { calibration: open }),
    },
  };
}

const show = (v: Known<string>): string => (isUnknown(v) ? `unknown (${v.unknown})` : v);
const roleLine = (name: string, r: CheckerRole | Unknown): string => (isUnknown(r) ? `${name} unknown (${r.unknown})` : `${name} ${show(r.model)}${r.source ? ` (${r.source})` : ""}`);
/** The lines receipt.md prints about a receipt's blocks; an older receipt without them prints none. */
export function statementLines(r: Partial<StatementBlocks> & { label_definition_version?: number }): string[] {
  if (!r.adapter && !r.model_used && !r.isolation) return [];
  const out: string[] = [];
  if (r.adapter) out.push(`- Adapter: ${r.adapter.name}, version ${show(r.adapter.version)}, checksum ${isUnknown(r.adapter.checksum) ? show(r.adapter.checksum) : r.adapter.checksum.slice(0, 16)}`);
  if (r.model_used) out.push(`- Model: ${show(r.model_used.id)}, sent to ${show(r.model_used.endpoint_host)}`);
  if (r.isolation) out.push(`- Isolation: ${r.isolation.tier} (asked: ${r.isolation.asked})${r.isolation.dns === undefined ? "" : `; wall: ${r.isolation.wall ?? "none"}; DNS: ${r.isolation.dns}`}  Label definition: version ${r.label_definition_version ?? "unknown"}`);
  if (r.checker_roles) {
    const c = r.checker_roles;
    out.push(`- Checker models: ${roleLine("proof session", c.proof_session)}; ${roleLine("blind test writer", c.blind_test_writer)}; ${roleLine("line mapping", c.line_mapping)}`);
    if (c.override.length) out.push(`- Checker model override: ${c.override.join(", ")}`);
    if (c.calibration) out.push(`- ${c.calibration[0]!.toUpperCase()}${c.calibration.slice(1)}`);
  }
  return out;
}
