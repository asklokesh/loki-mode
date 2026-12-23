// MODEL POLICY (#932, #933, #934): which models each role may use on each adapter, in order of strength, weakest first. This is the one place that picks a
// model for the build, moves stalled work to the next allowed one, and names the checker's own models. The person writes it in loki.yaml (model_policy); without
// one the default of providers/model_catalog.json applies. A role runs on the first model of its list; only the build moves along it.
// The supervisor decides it once, before anything runs, and carries it to every worker in MODEL_POLICY_ENV, so an edit of loki.yaml by a build session changes nothing.
import { createHash } from "node:crypto";
import { builtByLine, type Choice } from "../../measures/choose.ts";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { catalogTierRank, chooseSessionModel, claudeModelsNamedElsewhere, PROVIDER_DEFAULT_MODEL, resolveClaudeModel, resolveLabelModel, roleModel, unknownClaudeModel, type Role } from "../../util/claude_model.ts";
import type { RunContext, SessionResult, SessionRunOptions } from "../../engine10/types.ts";
import { agentModelVar, endpointHostOf } from "../types.ts";
import { REDO_CHALLENGE } from "../../util/conflict_resume.ts";
import { REPO_ROOT } from "../../util/paths.ts";
import { redactSecrets, sanitizeReason } from "../../util/redact.ts";
import { findConfig, loadSchema, validate, type Json } from "../../workspace/config.ts";
import { presetExecutor, routerEnabled } from "./flag.ts";
import { repoHistoryFloor } from "./history.ts";

type Env = Record<string, string | undefined>;
export const CHECKER_ROLES = ["proof-session", "blind-writer", "line-mapping"] as const;
export type CheckerRole = (typeof CHECKER_ROLES)[number];
export const POLICY_ROLES = ["build", "what-next", ...CHECKER_ROLES] as const;
export type PolicyRole = (typeof POLICY_ROLES)[number];
/** The resolved policy, from the supervisor to its workers. Never a setting: a start always writes its own. */
export const MODEL_POLICY_ENV = "LOKI_E10_MODEL_POLICY";
export const NOT_CALIBRATED = "checker model not calibrated";

export interface CheckerModel {
  /** The model the role runs on. On a site that names its models itself this is the name the site knows. */
  model: string;
  /** pinned: Loki's own choice, the same for every builder. override: a person named another. own: the site can only use its own model. */
  how: "pinned" | "override" | "own";
  /** What named it, for an override. */
  by?: string;
  /** True once a held-out count of this model is on record (model_catalog.json checker_models.calibrated). */
  calibrated: boolean;
}
export interface ModelPolicy {
  adapter: string;
  /** file: loki.yaml. named: the models the person named for this run. default: Loki's own. */
  source: "file" | "named" | "default";
  file?: string;
  sha256?: string;
  basis: string;
  /** The models the build may use, weakest first. It starts on the first; stalled work moves to the next. */
  build: string[];
  /** null: the model that judges the run's other questions. */
  what_next: string | null;
  checker: Record<CheckerRole, CheckerModel>;
  /** The models the policy file lists for each role, in its order: who steps in when one of them stops. Absent with no file. */
  order?: Partial<Record<PolicyRole, string[]>>;
  /** Set at the start of a run on a Hub where Loki may choose the model (choose_start.ts): what was picked and why. */
  chosen?: Choice | null;
}

/** True when the person's LOKI_MAX_TIER, if any, allows this model. */
export const withinCeiling = (env: Env, model: string): boolean => { const cap = ceilingOf(env); return cap === null || tierOf(model) <= cap; };

/** The names that pin a whole run to one model, in the order the session runner reads them. */
export function envOverride(env: Env): string | null {
  for (const k of ["LOKI_MODEL_OVERRIDE", "LOKI_CLAUDE_MODEL_DEVELOPMENT", "LOKI_MODEL_DEVELOPMENT", "LOKI_SESSION_MODEL"]) {
    const v = (env[k] ?? "").trim();
    if (v) return v;
  }
  return null;
}

const catalogClaude = (env: Env): Json => {
  try {
    const path = env["LOKI_MODEL_CATALOG"] || resolve(REPO_ROOT, "providers/model_catalog.json");
    return (JSON.parse(readFileSync(path, "utf8")) as { providers?: { claude?: Json } }).providers?.claude ?? {};
  } catch {
    return {};
  }
};
/** Two names of one model: an alias and its id are the same. */
export const sameModel = (a: string, b: string): boolean => a === b || resolveClaudeModel(a) === resolveClaudeModel(b);

/** The roles that are one call with no tools: they run on a Claude model whatever agent the adapter starts. */
const PLAIN_CALL_ROLES: ReadonlySet<string> = new Set(["what-next", "line-mapping"]);
export type PolicyFile = Partial<Record<string, Partial<Record<PolicyRole, string[]>>>>;
/** The model_policy block of a loki.yaml text: {} when it has none, or why it cannot be used. A block that cannot be read is an error, never no policy. */
export function parseModelPolicy(text: string): { policy: PolicyFile } | { error: string } {
  if (!/(?:^|[{,])\s*["']?model_policy["']?\s*:/m.test(text)) return { policy: {} }; // the key in any form YAML allows, so a quoted one is never read as no policy
  let data: unknown;
  try {
    data = (globalThis as unknown as { Bun: { YAML: { parse(s: string): unknown } } }).Bun.YAML.parse(text);
  } catch (e) {
    return { error: `the file is not valid YAML (${(e as Error).message.split("\n")[0]})` };
  }
  const block = (data as Json | null)?.["model_policy"] ?? {};
  const schema = (loadSchema()["properties"] as Json)["model_policy"] as Json;
  const errors = validate(block, schema, "model_policy");
  if (errors.length > 0) return { error: errors.join("; ") };
  const policy = block as PolicyFile;
  for (const [adapter, roles] of Object.entries(policy)) {
    for (const [role, models] of Object.entries(roles ?? {})) {
      const at = `model_policy.${adapter}.${role}`;
      if (!models || models.length === 0) return { error: `${at} allows no model; name at least one, or remove the line to use the default` };
      const plainCall = PLAIN_CALL_ROLES.has(role);
      if (adapter !== "claude" && !plainCall) continue;
      const bad = models.map((m) => (adapter === "claude" && !plainCall && endpointHostOf(m) !== null ? `${m} is on another host, and Claude Code runs Claude models only; to build with it, start with --provider opencode and name the models under model_policy.opencode` : unknownClaudeModel(m))).find((x) => x !== null);
      if (bad) return { error: `${at}: ${bad}${adapter === "claude" ? "" : "; this role is a call with no tools, which runs on a Claude model on every adapter"}` };
      const down = models.findIndex((m, i) => i > 0 && (catalogTierRank(m) ?? 0) > (catalogTierRank(models[i - 1]!) ?? 0));
      if (down > 0) return { error: `${at} must list the weakest model first, and ${models[down]} is weaker than ${models[down - 1]} before it` };
    }
  }
  return { policy };
}

const TIERS = ["haiku", "sonnet", "opus", "fable"];
const tierOf = (m: string): number => TIERS.findIndex((t) => resolveClaudeModel(m).toLowerCase().includes(t));
/** The person's LOKI_MAX_TIER as a rank, or null when it names none. */
const ceilingOf = (env: Env): number | null => {
  const i = TIERS.indexOf((env["LOKI_MAX_TIER"] ?? "").trim().toLowerCase());
  return i < 0 ? null : i;
};

const CHECKER_NAMED_BY: Readonly<Record<CheckerRole, { vars: readonly string[]; role: Role }>> = {
  "proof-session": { vars: [], role: "test" },
  "blind-writer": { vars: ["LOKI_E10_WALL_TIER"], role: "test" },
  "line-mapping": { vars: ["LOKI_E10_ISSUE_ACCEPTANCE_MODEL"], role: "review" },
};
/** The model one checker role runs on. It never reads the builder's model, except where the site has no other. */
function checkerFor(role: CheckerRole, env: Env, adapter: string, runModel: string, named: string[] | undefined): CheckerModel {
  const e = env as NodeJS.ProcessEnv;
  const block = (catalogClaude(env)["checker_models"] ?? {}) as Json;
  const counted = (block["calibrated"] ?? {}) as Json;
  const pick = (model: string, how: CheckerModel["how"], by?: string): CheckerModel => ({ model, how, ...(by ? { by } : {}), calibrated: how !== "own" && typeof counted[model] === "string" });
  const from = CHECKER_NAMED_BY[role];
  for (const v of from.vars) {
    const m = (env[v] ?? "").trim();
    if (m) return pick(resolveLabelModel(m), "override", v);
  }
  const set = roleModel(from.role, e, adapter);
  if (set) return pick(set, "override", `the ${from.role} role`);
  if (named?.[0]) return pick(resolveLabelModel(named[0]), "override", "loki.yaml");
  const reading = role === "line-mapping"; // a reading with no tools: a plain call to a Claude model on every adapter, never a session of the agent
  if ((adapter !== "claude" && !reading) || (env["LOKI_MODEL_ROUTE"] ?? "").trim() !== "") return pick(runModel, "own");
  const pinned = typeof block[role] === "string" ? (block[role] as string) : resolveLabelModel("sonnet");
  const family = TIERS[tierOf(pinned)] ?? "sonnet";
  if (claudeModelsNamedElsewhere(family, e)) {
    const siteName = adapter === "claude" && runModel !== "" && runModel !== PROVIDER_DEFAULT_MODEL && unknownClaudeModel(runModel) !== null;
    if (siteName) return pick(runModel, "own"); // the run is on a name only this gateway or cloud knows: it may serve no other
    return pick(reading ? pinned : family, "own"); // a plain call needs a full id, a session takes the family name
  }
  const cap = ceilingOf(env);
  if (cap !== null && tierOf(pinned) > cap) return pick(resolveLabelModel(TIERS[cap]!), "override", `LOKI_MAX_TIER=${TIERS[cap]}`);
  return pick(pinned, "pinned");
}
export function checkerModels(env: Env, adapter: string, runModel: string, file: Partial<Record<PolicyRole, string[]>> = {}): Record<CheckerRole, CheckerModel> {
  const of = (role: CheckerRole): CheckerModel => checkerFor(role, env, adapter, runModel, file[role]);
  return { "proof-session": of("proof-session"), "blind-writer": of("blind-writer"), "line-mapping": of("line-mapping") };
}

/** The build list with no policy file: what the person named for this run, else the catalog's ladder from the start model up. */
function listWithoutFile(env: Env, adapter: string, runModel: string, repoDir: string | null): Pick<ModelPolicy, "source" | "basis" | "build"> {
  const e = env as NodeJS.ProcessEnv;
  const dev = roleModel("dev", e, adapter);
  const next = roleModel("escalate", e, adapter);
  const then = next ? [next] : [];
  if (dev) return { source: "named", basis: "the models you named for this run", build: [dev, ...then] };
  if (adapter !== "claude" || (env["LOKI_MODEL_ROUTE"] ?? "").trim() !== "") return { source: "named", basis: "the one model this run was given", build: [runModel, ...then] };
  const all = (((catalogClaude(env)["model_policy"] ?? {}) as Json)["build"] as string[] | undefined) ?? [];
  const cap = ceilingOf(env);
  const ladder = all.filter((m) => cap === null || tierOf(m) <= cap); // the person's LOKI_MAX_TIER bounds where stalled work may move
  const upFrom = (m: string): string[] => {
    if (tierOf(m) >= 0) return ladder.filter((x) => tierOf(x) > tierOf(m));
    return m === PROVIDER_DEFAULT_MODEL ? ladder.slice(-1) : [];
  };
  if (routerEnabled(env) && envOverride(env) === null) {
    const start = presetExecutor(env);
    const fixed = (env["LOKI_ROUTER_EXECUTOR"] ?? "").trim() !== "";
    const lost = !fixed && tierOf(start.model) === 0 && repoDir !== null && repoHistoryFloor(repoDir) === "sonnet";
    const first = lost ? "sonnet" : start.model;
    const why = lost ? "measured: Haiku lost 2 of its last 3 runs in this repository, so Sonnet starts" : start.reason;
    return { source: "default", basis: why, build: [first, ...(next ? then : upFrom(first))] };
  }
  let explicit = false;
  try { explicit = chooseSessionModel(e).source === "explicit"; } catch { /* the start refuses a bad pin itself */ }
  if (explicit) return { source: "named", basis: "the model you named for this run", build: [runModel, ...then] };
  const basis = ((catalogClaude(env)["model_policy"] ?? {}) as Json)["basis"];
  return { source: "default", basis: typeof basis === "string" ? basis : "Loki's own default", build: [runModel, ...(next ? then : upFrom(runModel))] };
}

/** The model the person named for this run's build, by any of the ways there are, or undefined. */
function namedModel(env: Env, adapter: string): string | undefined {
  const e = env as NodeJS.ProcessEnv;
  const dev = roleModel("dev", e, adapter);
  if (dev) return dev;
  if (adapter !== "claude") return (env[agentModelVar(adapter) ?? ""] ?? "").trim() || undefined;
  try {
    if (chooseSessionModel(e).source !== "explicit") return undefined;
  } catch { /* the start refuses a bad pin itself */ }
  return envOverride(env) ?? undefined;
}
/** The models a person named that the policy file does not allow, in one line, or null. */
function notAllowed(env: Env, adapter: string, file: string, roles: Partial<Record<PolicyRole, string[]>>, runModel: string): string | null {
  const e = env as NodeJS.ProcessEnv;
  const no = (what: string, m: string, role: PolicyRole): string => `${what} ${m} is not allowed for ${role} on ${adapter} by ${file} (model_policy.${adapter}.${role}: ${roles[role]!.join(", ")})`;
  const has = (role: PolicyRole, m: string): boolean => !roles[role] || roles[role]!.some((x) => sameModel(x, m) || resolveLabelModel(x) === m);
  const dev = namedModel(env, adapter);
  if (dev && !has("build", dev)) return no("the model", dev, "build");
  const next = roleModel("escalate", e, adapter);
  if (next && !has("build", next)) return no("the escalate model", next, "build");
  for (const role of CHECKER_ROLES) {
    const c = checkerFor(role, env, adapter, runModel, undefined);
    if (c.how === "override" && !(c.by ?? "").startsWith("LOKI_MAX_TIER") && !has(role, c.model)) return no("the model", c.model, role);
  }
  return null;
}

/** The policy a run starts under, or why it cannot start. runModel: the model the run's settings resolve to. */
export function resolveModelPolicy(o: { env: Env; adapter: string; runModel: string; repoDir: string | null; file?: string | null }): ModelPolicy | { error: string } {
  const { env, adapter, runModel, repoDir } = o;
  const path = o.file !== undefined ? o.file : repoDir === null ? null : findConfig(repoDir);
  let text = "";
  if (path) {
    try { text = readFileSync(path, "utf8"); } catch (e) { return { error: `cannot read ${path} (${(e as NodeJS.ErrnoException).code ?? "error"})` }; }
  }
  const read = parseModelPolicy(text);
  if ("error" in read) return { error: `${path}: ${read.error}` };
  const roles = read.policy[adapter];
  const checker = checkerModels(env, adapter, runModel, roles);
  const what_next = roles?.["what-next"]?.[0] ?? null;
  const own = listWithoutFile(env, adapter, runModel, repoDir);
  if (!roles || !path) return { adapter, ...own, what_next, checker };
  const name = basename(path);
  const refused = notAllowed(env, adapter, name, roles, runModel);
  if (refused) return { error: refused };
  const facts = { adapter, what_next, checker, order: roles, file: name, sha256: createHash("sha256").update(JSON.stringify(read.policy)).digest("hex") };
  if (!roles.build) return { ...facts, ...own };
  const cap = adapter === "claude" ? ceilingOf(env) : null;
  const allowed = cap === null ? roles.build : roles.build.filter((m) => tierOf(m) <= cap);
  if (allowed.length === 0) return { error: `no model is left for build on ${adapter}: ${name} allows ${roles.build.join(", ")} and LOKI_MAX_TIER=${env["LOKI_MAX_TIER"]} is below them` };
  const start = namedModel(env, adapter);
  const asked = start ? allowed.findIndex((m) => sameModel(m, start)) : -1;
  return { ...facts, source: "file", basis: `${name} model_policy`, build: allowed.slice(Math.max(0, asked)) };
}

/** The settings that make a run start on the first model of a policy file, applied by the supervisor before it reads the run's model. {} when they do already. */
export function startSettings(p: ModelPolicy, env: Env, runModel: string): Env {
  if (p.source !== "file" || sameModel(p.build[0]!, runModel) || roleModel("dev", env as NodeJS.ProcessEnv, p.adapter)) return {};
  const own = agentModelVar(p.adapter); // an agent other than Claude Code takes its model from its own variable only
  if (own) return { [own]: p.build[0]! };
  return { LOKI_SESSION_MODEL: undefined, LOKI_CLAUDE_MODEL_DEVELOPMENT: p.build[0]!, LOKI_SESSION_MODEL_SOURCE: "policy" };
}
/** The policy a start here would run under, for `loki start --dry-run`: its lines, or why the start would be refused. */
export function policyPreview(env: Env, adapter: string, repoDir: string): { lines: string[] } | { error: string } {
  let pin: string | null = null;
  try { pin = chooseSessionModel(env as NodeJS.ProcessEnv).pin; } catch (e) { return { error: (e as Error).message }; }
  const runModel = adapter === "claude" ? (env["LOKI_MODEL_ROUTE"] ?? "").trim() || envOverride(env) || pin || PROVIDER_DEFAULT_MODEL : (env[agentModelVar(adapter) ?? ""] ?? "").trim() || `${adapter} default (unreported)`;
  const p = resolveModelPolicy({ env, adapter, runModel, repoDir });
  return "error" in p ? p : { lines: policyLines(p) };
}

/** The policy this process works under: the one the supervisor decided, else the one the settings alone give (a worker started by hand, a test). */
export function policyInForce(adapter: string, runModel: string, env: Env = process.env): ModelPolicy {
  const raw = env[MODEL_POLICY_ENV];
  if (raw) {
    try {
      const p = JSON.parse(raw) as ModelPolicy;
      if (p.adapter === adapter && Array.isArray(p.build) && p.build.length > 0 && p.checker) return p;
    } catch { /* not the supervisor's: read the settings */ }
  }
  return { adapter, ...listWithoutFile(env, adapter, runModel, null), what_next: null, checker: checkerModels(env, adapter, runModel) };
}
/** The next stronger model the person allowed after `current`, or null when there is none. */
export function nextAllowed(p: Pick<ModelPolicy, "build">, current: string): string | null {
  const at = p.build.findIndex((m) => sameModel(m, current));
  return p.build[at + 1] ?? null;
}
/** The model that steps in when `current` stops answering in `role`: the next one the policy lists after it, or null when it names none. */
export function standInFor(p: ModelPolicy, role: PolicyRole, current: string): string | null {
  const list = role === "build" ? p.build : p.order?.[role] ?? (role === "what-next" ? (p.what_next ? [p.what_next] : []) : [p.checker[role].model]);
  const at = list.findIndex((m) => sameModel(m, current));
  return at < 0 ? null : list[at + 1] ?? null;
}
/** One change of model during a run because a model stopped answering. */
export interface StandInChange { stage: string; role: PolicyRole; from: string; to: string | null; reason: "rate_limit" | "outage"; waits_for_yes?: string }
const STOP_WORDS: Readonly<Record<StandInChange["reason"], string>> = { rate_limit: "it hit its rate limit", outage: "its provider was not available" };
export const standInLine = (c: StandInChange): string => {
  const head = `The model changed during the run: ${c.from} stopped answering (${STOP_WORDS[c.reason]}) at ${c.stage}, and`;
  return c.waits_for_yes && c.to ? `${head} ${c.to} needs a yes for ${c.waits_for_yes} before it may take over.` : c.to ? `${head} ${c.to} took over.` : `${head} the policy names no other model for it.`;
};
/** The stand-ins a run's events record: a provider.failover event that carries the role it was for. */
export function standInsOf(events: readonly CostEvent[]): StandInChange[] {
  const out: StandInChange[] = [];
  for (const e of events) {
    const d = e.data;
    if (e.type !== "provider.failover" || typeof d["role"] !== "string" || typeof d["from_model"] !== "string") continue;
    const waits = typeof d["waits_for_yes"] === "string" ? d["waits_for_yes"] : null;
    out.push({ stage: String(e.stage ?? d["stage"] ?? ""), role: d["role"] as PolicyRole, from: d["from_model"], to: typeof d["to_model"] === "string" ? d["to_model"] : null, reason: d["reason"] === "rate_limit" ? "rate_limit" : "outage", ...(waits ? { waits_for_yes: waits } : {}) });
  }
  return out;
}

/** The model options of a session the policy picked: exact, so no later rule caps, routes or replaces it. {} where the site names its own model. */
export const policyPin = (model: string | null, provider: string): { model: string; pinSource: "policy" } | Record<string, never> =>
  model === null || model === PROVIDER_DEFAULT_MODEL || (provider !== "claude" && (provider === "opencode" ? !model.includes("/") : model.endsWith("(unreported)"))) ? {} : { model, pinSource: "policy" };
/** The checker role's model, as options of the session that runs it. */
export function checkerPin(role: CheckerRole, provider: string, runModel: string, env: Env = process.env): ReturnType<typeof policyPin> {
  const c = policyInForce(provider, runModel, env).checker[role];
  return c.how === "own" && (provider !== "claude" || (env["LOKI_MODEL_ROUTE"] ?? "").trim() !== "") ? {} : policyPin(c.model, provider);
}

const HOW_WORDS: Readonly<Record<CheckerModel["how"], string>> = { pinned: "pinned by Loki", override: "named by", own: "this site's own model" };
const checkerWords = (c: CheckerModel): string => `${c.model} (${c.how === "override" ? `${HOW_WORDS.override} ${c.by}` : HOW_WORDS[c.how]}${c.calibrated ? "" : c.how === "pinned" ? "; its held-out count is not on record yet" : `; ${NOT_CALIBRATED}`})`;
/** The checker's models in words, roles that share one model said together. */
export function checkerLine(checker: ModelPolicy["checker"]): string {
  const by = new Map<string, string[]>();
  for (const role of CHECKER_ROLES) {
    const w = checkerWords(checker[role]);
    by.set(w, [...(by.get(w) ?? []), role]);
  }
  return `checker model: ${[...by].map(([w, roles]) => (by.size === 1 ? w : `${roles.join(" and ")} ${w}`)).join("; ")}`;
}
/** What a run prints when it starts: the build list and why, and the checker's models. */
export function policyLines(p: ModelPolicy): string[] {
  const after = p.build.length > 1 ? `, then ${p.build.slice(1).join(", then ")} when the work stalls` : "; no stronger model is allowed";
  return [`model policy: build on ${p.build[0]}${after} (${p.basis})${p.what_next ? `; what next: ${p.what_next}` : ""}`, checkerLine(p.checker)];
}

type BuildCtx = Pick<RunContext, "provider" | "model" | "build" | "emit">;
/** The model the build is on now: the policy's first one until the work was moved. */
export const buildModelNow = (ctx: Pick<BuildCtx, "provider" | "model" | "build">): string => ctx.build?.model ?? policyInForce(ctx.provider, ctx.model).build[0]!;
/** The model the build moves to next, or null when the person allowed no stronger one. */
export const nextBuildModel = (ctx: Pick<BuildCtx, "provider" | "model" | "build">): string | null => nextAllowed(policyInForce(ctx.provider, ctx.model), buildModelNow(ctx));
/** The options of a build session on the model it is on now; {} while that is the run's own model, so such a session starts as it always did. */
export const buildPin = (ctx: Pick<BuildCtx, "provider" | "model" | "build">): ReturnType<typeof policyPin> => (sameModel(buildModelNow(ctx), ctx.model) ? {} : policyPin(buildModelNow(ctx), ctx.provider));
/** Moves the build to the next allowed model and records it. Null, and nothing recorded, when there is none. */
export function escalateBuild(ctx: BuildCtx, stage: "implement" | "fix", reason: string, by: Escalation["by"], trigger = "stall"): Escalation | null {
  const from = buildModelNow(ctx);
  const to = nextBuildModel(ctx);
  if (to === null) return null;
  const moved: Escalation = { from, to, reason: sanitizeReason(redactSecrets(reason)).slice(0, 300), by, stage };
  if (ctx.build) ctx.build.model = to;
  ctx.emit("route.escalated", stage, { unit: "run", trigger, ...moved });
  return moved;
}
/** One redo of the first build session on the next allowed model, when it ended without doing the work: stopped at its limit, a conflict, its own ask for a
 *  stronger model, or a claim that nothing is left while nothing changed. Only where the person asked to start on a cheaper model. */
export async function redoOnNext(ctx: RunContext, first: SessionRunOptions, session: SessionResult, ids: string[], changedNothing: () => boolean): Promise<{ session: SessionResult; trigger: string | null }> {
  const m = session.markers;
  const claim = !session.killed && m.alreadyDone !== null && changedNothing();
  const found: [string, string] | null = session.killed ? ["limit_kill", "the session was stopped at its limit"]
    : m.escalate ? ["escalate_marker", m.escalate]
    : m.specConflict ? ["spec_conflict", m.specConflict]
    : claim ? ["already_done_claim", `it said the work was done and changed nothing: ${m.alreadyDone}`]
    : null;
  const cheaperFirst = routerEnabled() || policyInForce(ctx.provider, ctx.model).source === "file";
  const moved = found && cheaperFirst ? escalateBuild(ctx, "implement", found[1], "rule", found[0]) : null;
  if (!found || !moved) return { session, trigger: null };
  Object.assign(first, policyPin(moved.to, ctx.provider), { iterationId: `${first.iterationId}-esc` });
  ids.push(first.iterationId);
  return { session: await ctx.sessions.run(claim ? { ...first, brief: `${first.brief}\n\n${REDO_CHALLENGE}` } : first), trigger: found[0] };
}

/** One move of the build to a stronger model. */
export interface Escalation { from: string; to: string; reason: string; by: "model" | "rule"; stage: string }
export interface EscalationCost extends Escalation { usd_before: number | null; usd_after: number | null }
type CostEvent = { type: string; stage?: string | null; data: Record<string, unknown> };
const BUILD_STAGES: ReadonlySet<string> = new Set(["implement", "fix"]);
/** Each escalation of a run with what the build cost on the model before it and on the model after it, from the run's own events. null: not measured. */
export function escalationCosts(events: readonly CostEvent[]): EscalationCost[] {
  const moves: Escalation[] = [];
  const spent: (number | null)[] = [0];
  const seen = [0];
  for (const e of events) {
    if (e.type === "route.escalated") {
      moves.push({ from: String(e.data["from"] ?? ""), to: String(e.data["to"] ?? ""), reason: String(e.data["reason"] ?? ""), by: e.data["by"] === "model" ? "model" : "rule", stage: String(e.stage ?? "") });
      spent.push(0);
      seen.push(0);
    }
    if (e.type !== "cost" || !BUILD_STAGES.has(String(e.stage ?? ""))) continue;
    const at = spent.length - 1;
    const usd = e.data["usd"];
    seen[at] = seen[at]! + 1;
    spent[at] = typeof usd === "number" && spent[at] !== null ? spent[at]! + usd : null;
  }
  const costOf = (i: number): number | null => (seen[i] ? spent[i]! : null);
  return moves.map((m, i) => ({ ...m, usd_before: costOf(i), usd_after: costOf(i + 1) }));
}
/** The policy as the run's statement carries it, with every escalation. */
export type PolicyStatement = Omit<ModelPolicy, "what_next" | "chosen"> & { chosen: Choice | null; what_next: string; escalations: EscalationCost[]; stand_ins: StandInChange[] };
export const policyStatement = (p: ModelPolicy, judge: string | null, events: readonly CostEvent[]): PolicyStatement => ({ ...p, chosen: p.chosen ?? null, what_next: p.what_next ?? judge ?? "none: the rule decides", escalations: escalationCosts(events), stand_ins: standInsOf(events) });
const money = (v: number | null): string => (v === null ? "not measured" : `$${v.toFixed(2)}`);
export const escalationLine = (e: EscalationCost): string => `${e.from} (${money(e.usd_before)}) to ${e.to} (${money(e.usd_after)}): ${e.reason}`;
/** Who built it and why. A chosen model that stopped answering did not build it all, and the line says who took over. */
function choiceLine(s: PolicyStatement): string | null {
  const c = s.chosen;
  if (!c) return null;
  const over = (s.stand_ins ?? []).find((x) => x.role === "build" && x.to !== null && !x.waits_for_yes && sameModel(x.from, c.model));
  return builtByLine(over ? { ...c, model: over.to!, because: `${c.model}, picked first, stopped answering` } : c);
}
/** The statement's lines for a person. */
export const policyStatementLines = (s: PolicyStatement): string[] => [
  `- Models: build ${s.build.join(", then ")} (${s.basis})`,
  ...(s.chosen ? [`- ${choiceLine(s)!.replace(/^b/, "B")}`] : []),
  `- ${checkerLine(s.checker).replace(/^c/, "C")}`,
  `- Escalations: ${s.escalations.length === 0 ? "none" : s.escalations.map(escalationLine).join("; ")}`,
  ...((s.stand_ins ?? []).length ? [`- Stand-ins: ${s.stand_ins.map(standInLine).join(" ")}`] : []),
];
/** The same for a pull request, only when there is something a reader has to know: a move to a stronger model, or a checker that is not Loki's pinned one. */
export function policyPrLine(s: PolicyStatement): string | null {
  const moved = s.escalations.map(escalationLine);
  const other = CHECKER_ROLES.some((r) => s.checker[r].how !== "pinned");
  // A stand-in that is also the checker's model checked its own work, which a reader of the change has to know.
  const own = [...new Set((s.stand_ins ?? []).flatMap((c) => (c.to && !c.waits_for_yes && CHECKER_ROLES.some((r) => sameModel(s.checker[r].model, c.to!)) ? [c.to] : [])))];
  const by = choiceLine(s);
  const parts = [...(by ? [by.replace(/^b/, "B")] : []), ...(moved.length ? [`Models: ${moved.join("; ")}`] : []), ...(s.stand_ins ?? []).map((c) => standInLine(c).replace(/\.$/, "")), ...own.map((m) => `${m} then both built and checked this change`), ...(other ? [checkerLine(s.checker).replace(/^c/, "C")] : [])];
  return parts.length ? parts.join(". ") : null;
}
