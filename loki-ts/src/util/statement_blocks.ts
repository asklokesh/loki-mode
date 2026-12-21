// #337 / #916: the facts a reader needs to know what a label means: which agent built the change and at which version, which model and endpoint received the
// code, which isolation tier the sessions really ran in, which label definition decided the label, and which models the checker's own roles used.
// New file: receipt facts of this kind had no owner (receipt_signer.ts signs, run_outputs.ts ranUnder records who and what confined the run, claude_model.ts
// records the builder's role models); this one builds the blocks the seal spreads into the receipt and the lines receipt.md prints. Every block that cannot
// be filled says { unknown: "<reason>" }; none is left out silently. The schema is schemas/statement.schema.json.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "./paths.ts";
import { plainTestEnv } from "./check_result.ts";
import { ROLE_FLAG_ENV, roleModel } from "./claude_model.ts";
import { wallModel } from "../engine10/sizing.ts";
import { isolationTier, sessionIsolationTier } from "../runner/providers.ts";

/** The definition of the labels in force: bump it when what a label means changes (its words are read from the label definitions of that version). */
export const LABEL_VERSION = 1;
/** The version of schemas/statement.schema.json; a change to the schema file needs a bump here and in the file (tests/min/receipt-roundtrip.sh compares the hash). */
export const STATEMENT_SCHEMA_VERSION = 1;

export interface Unknown { unknown: string }
export type Known<T> = T | Unknown;
export interface AdapterBlock { name: string; version: Known<string>; checksum: Known<string> }
export interface ModelBlock { id: Known<string>; endpoint_host: Known<string> }
export interface IsolationBlock { tier: string; asked: string }
export interface CheckerRole { model: Known<string>; source?: string }
export interface CheckerRoles { proof_session: CheckerRole | Unknown; blind_test_writer: CheckerRole | Unknown; line_mapping: CheckerRole | Unknown; override: string[] }
export interface StatementBlocks { adapter: AdapterBlock; model_used: ModelBlock; isolation: IsolationBlock; label_version: number; checker_roles: CheckerRoles }

export const unknownBecause = (reason: string): Unknown => ({ unknown: reason });
export const isUnknown = (v: unknown): v is Unknown => !!v && typeof v === "object" && typeof (v as Unknown).unknown === "string";

type Env = NodeJS.ProcessEnv;
export interface StatementInput {
  provider: string;
  model: string;
  /** No Loki session wrote the code (an external patch): no model received it. */
  external: boolean;
  env?: Env;
  /** Whether each checker role ran in this run, and the line-mapping call's model when it ran. */
  proofRan: boolean;
  wallRan: boolean;
  lineMappingModel: string | null;
  /** Injected in tests; the default asks the agent binary and reads providers/<name>.sh. */
  agentVersion?: (bin: string) => string | null;
  root?: string;
}

const versionMemo = new Map<string, string | null>();
/** First version-looking token of `<bin> --version`, probed once per process; null when the binary is missing or prints nothing usable. */
export function agentVersionOf(bin: string): string | null {
  if (versionMemo.has(bin)) return versionMemo.get(bin) ?? null;
  let v: string | null = null;
  try {
    const r = spawnSync(bin, ["--version"], { env: plainTestEnv(), encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    if (r.status === 0) v = /\d+(\.\d+)+\S*/.exec(String(r.stdout))?.[0] ?? null;
  } catch { /* stays null */ }
  versionMemo.set(bin, v);
  return v;
}

/** The host a session's model requests go to: the base URL the run was given, else the model route's host, else the provider's own. */
export function endpointHost(provider: string, env: Env): Known<string> {
  const base = (env["ANTHROPIC_BASE_URL"] ?? "").trim();
  const hostOf = (u: string): string | null => { try { return new URL(u).host || null; } catch { return null; } };
  if (base) return hostOf(base) ?? unknownBecause("ANTHROPIC_BASE_URL is set but is not a URL");
  const route = (env["LOKI_MODEL_ROUTE"] ?? "").trim().split("/")[0] ?? "";
  const routed: Record<string, string> = { openrouter: "openrouter.ai", ollama: "localhost:11434", lmstudio: "localhost:1234", llamacpp: "localhost:8080", vllm: "localhost:8000" };
  if (route in routed) return routed[route]!;
  if (route === "custom") return hostOf((env["LOKI_MODEL_BASE_URL"] ?? "").trim()) ?? unknownBecause("LOKI_MODEL_ROUTE is custom and LOKI_MODEL_BASE_URL is not a URL");
  if (provider === "claude") return "api.anthropic.com";
  return unknownBecause(`${provider} sends requests to the endpoint its own configuration names; Loki does not read it`);
}

const OVERRIDE_VARS = ["LOKI_E10_WALL_TIER", ROLE_FLAG_ENV.get("--test-model") ?? "", "LOKI_MODELS", "LOKI_MODEL_OVERRIDE"].filter(Boolean); // the test role's variable is read from the role table, so its name is written once

function adapterBlock(i: StatementInput, env: Env): AdapterBlock {
  const root = i.root ?? REPO_ROOT, file = join(root, "providers", `${i.provider}.sh`);
  let checksum: Known<string>;
  try { checksum = existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : unknownBecause(`providers/${i.provider}.sh is not in this install`); } catch { checksum = unknownBecause(`providers/${i.provider}.sh could not be read`); }
  const override = (env[i.provider === "claude" ? "LOKI_CLAUDE_CLI" : i.provider === "opencode" ? "LOKI_OPENCODE_CLI" : ""] ?? "").trim(), bin = override || i.provider;
  const v = (i.agentVersion ?? agentVersionOf)(bin);
  const version: Known<string> = v ?? unknownBecause(env["ANTHROPIC_API_KEY"] && i.provider === "claude" ? "the claude CLI is not on PATH or did not print a version (the Agent SDK route has no CLI)" : `${bin} --version printed nothing usable or the binary was not found`);
  return { name: i.provider, version, checksum };
}

/** The blocks, built from what the run ran under. Never throws: a block that cannot be built is unknown with the reason. */
export function statementBlocks(i: StatementInput): StatementBlocks {
  const env = i.env ?? process.env;
  let isolation: IsolationBlock;
  try { isolation = { tier: sessionIsolationTier(i.provider, env), asked: isolationTier(i.provider, env).asked }; } catch (e) { isolation = { tier: `unknown: ${String((e as Error)?.message ?? e).slice(0, 120)}`, asked: "unknown" }; }
  const testPin = roleModel("test", env);
  const set = OVERRIDE_VARS.filter((n) => (env[n] ?? "").trim() !== "").map((n) => `${n}=${(env[n] ?? "").trim()}`);
  return {
    adapter: adapterBlock(i, env),
    model_used: { id: i.external ? unknownBecause("no Loki session wrote this code, so no model received it") : i.model, endpoint_host: i.external ? unknownBecause("no Loki session wrote this code") : endpointHost(i.provider, env) },
    isolation,
    label_version: LABEL_VERSION,
    checker_roles: {
      proof_session: i.proofRan ? { model: testPin ?? i.model, source: testPin ? "role setting test" : "follows the builder" } : unknownBecause("no proof session ran in this run"),
      blind_test_writer: i.wallRan ? { model: wallModel(env), source: (env["LOKI_E10_WALL_TIER"] ?? "").trim() ? "LOKI_E10_WALL_TIER" : testPin ? "role setting test" : "default" } : unknownBecause("no blind test writer ran in this run"),
      line_mapping: i.lineMappingModel ? { model: i.lineMappingModel, source: "judge call" } : unknownBecause("no line mapping call ran in this run"),
      override: set,
    },
  };
}

const show = (v: Known<string>): string => (isUnknown(v) ? `unknown (${v.unknown})` : v);
const roleLine = (name: string, r: CheckerRole | Unknown): string => (isUnknown(r) ? `${name} unknown (${r.unknown})` : `${name} ${show(r.model)}${r.source ? ` (${r.source})` : ""}`);
/** The lines receipt.md prints about a receipt's blocks; an older receipt without them prints none. */
export function statementLines(r: Partial<StatementBlocks>): string[] {
  if (!r.adapter && !r.model_used && !r.isolation) return [];
  const out: string[] = [];
  if (r.adapter) out.push(`- Adapter: ${r.adapter.name}, version ${show(r.adapter.version)}, checksum ${isUnknown(r.adapter.checksum) ? show(r.adapter.checksum) : r.adapter.checksum.slice(0, 16)}`);
  if (r.model_used) out.push(`- Model: ${show(r.model_used.id)}, sent to ${show(r.model_used.endpoint_host)}`);
  if (r.isolation) out.push(`- Isolation: ${r.isolation.tier} (asked: ${r.isolation.asked})  Label version: ${r.label_version ?? "unknown"}`);
  if (r.checker_roles) {
    const c = r.checker_roles;
    out.push(`- Checker models: ${roleLine("proof session", c.proof_session)}; ${roleLine("blind test writer", c.blind_test_writer)}; ${roleLine("line mapping", c.line_mapping)}`);
    if (c.override.length) out.push(`- Checker model override: ${c.override.join(", ")}`);
  }
  return out;
}
