// 13.3.0 grants: what a person has allowed a goal's runs to do on their own, for a while, in named places. The shapes and the pure checks live here;
// the Hub keeps the table (packages/control-plane/src/server/routes/grants.ts) and the engine asks it through askGrant. Imports only builtins and small utils.
import { usdText } from "../measures/compute.ts";
import type { RiskTier } from "./check_result.ts";

export const GRANT_ACTION_RE = /^(pr\.open|deploy\.preview|package\.add)$/;
export interface Grant { id: string; org_id: string | null; goal: string; actions: string[]; repos: string[]; targets: string[]; until: string; limit: number; limit_usd: number | null; used: number; used_usd: number; given_by: string; given_at: string; taken_back_at: string | null; taken_back_by: string | null; /** a host row's reason; null when it is gone */ why?: string | null }
export interface Act { goal: string; action: string; repo: string; target?: string | null; environment?: string | null; usd?: number; run?: string; agent?: string; /** the risk tier of the change, when the caller measured one */ tier?: RiskTier }
/** How far an answer to an ask reaches. */
export type Widen = "this_act" | "this_repository" | "this_goal";
export const PACKAGE_TARGET_RE = /^[a-z0-9]+:[@A-Za-z0-9._\/-]{1,200}$/;
export type GrantAnswer = { allowed: true; grant: string } | { allowed: false; why: string; ask: string; code?: "no_hub" | "no_grants" };

const NEVER: [RegExp, string][] = [
  [/prod/i, "anything in production"],
  [/migrat|schema|\bdata\b|\bdb\b|database|\bsql\b|drop|truncate|delete/i, "a change to data"],
  [/sign.?in|login|log.?in|password|credential|token|secret|\bkey\b/i, "signing in or handling a credential"],
  [/payment|billing|charge|invoice|refund|purchase/i, "a payment"],
  [/permission|\brole\b|\biam\b|\bacl\b|access.?control|\badmin\b/i, "a change to who may do what"],
];
/** What no grant can ever cover: a sentence, or null. An action outside the known list is never granted either. */
export function neverGranted(a: Pick<Act, "action" | "environment">): string | null {
  const text = `${a.action} ${a.environment ?? ""}`;
  for (const [re, what] of NEVER) if (re.test(text)) return `${what} is never granted; a person has to do it`;
  return GRANT_ACTION_RE.test(a.action) ? null : `the action "${String(a.action).slice(0, 60)}" is not one a grant can cover`;
}

/** The act of a row that lets the sessions of one repository reach one host. It is not in GRANT_ACTION_RE: the check route never matches such a row. */
export const HOST_REACH = "host.reach";
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** null for a plain host name a person may allow, else one sentence. */
export function hostRefusal(host: string): string | null {
  const labels = host.split(".");
  const plain = host.length <= 253 && labels.length >= 2 && labels.every((l) => HOST_LABEL.test(l)) && /^[a-z]/.test(labels[labels.length - 1]!) && !/\.(local|internal|localhost)$/.test(host);
  if (!plain) return "Name one host, such as api.example.com. An address, a star or a name without a dot is not a host Loki can allow.";
  const never = NEVER.find(([re]) => re.test(host));
  return never ? `${host} looks like a place for ${never[1]}. That is never allowed from the Hub; the person who runs the machine sets LOKI_SANDBOX_ALLOW_HOSTS there.` : null;
}

// ---------- limits by data class and risk tier ----------
// A repository's data class (production.data_class in its policy file) and the risk tier of a change limit what a grant or the merge policy may
// already do. They only refuse: nothing here allows an act. A repository with no data class has no limit from here.

export const DATA_CLASSES = ["public", "internal", "confidential", "restricted"] as const;
export type DataClass = (typeof DATA_CLASSES)[number];
/** null: none set. "unreadable": one is set and cannot be read. */
export type ClassSetting = DataClass | "unreadable" | null;

const EVERY_ACT: readonly string[] = ["pr.open", "deploy.preview", "package.add", HOST_REACH];
/** actions: what a grant may still cover. alone: the highest risk tier that may go without a person; null for none. */
const CLASS_LIMITS: Record<DataClass, { actions: readonly string[]; alone: RiskTier | null }> = {
  public: { actions: EVERY_ACT, alone: "high" },
  internal: { actions: EVERY_ACT, alone: "medium" },
  confidential: { actions: ["pr.open"], alone: "low" },
  restricted: { actions: [], alone: null },
};
const TIER_ORDER: Record<RiskTier, number> = { low: 0, medium: 1, high: 2 };
const UNREADABLE_CLASS = "the data class of this repository is set and cannot be read, so a person has to do it";

/** The setting as written. A value that is not a known class is unreadable, never "none". */
export function classSetting(v: unknown): ClassSetting {
  if (v === undefined || v === null) return null;
  return (DATA_CLASSES as readonly unknown[]).includes(v) ? (v as DataClass) : "unreadable";
}

/** null: the data class does not stand in the way of a grant for this act; else one sentence. A tier that is stated is held to the class too. */
export function grantLimit(c: ClassSetting, a: Pick<Act, "action" | "tier">): string | null {
  if (c === null) return null;
  if (c === "unreadable") return UNREADABLE_CLASS;
  const l = CLASS_LIMITS[c];
  if (!l.actions.includes(a.action)) return `a ${c} repository does not let a grant cover ${a.action}; a person has to do it`;
  if (a.tier !== undefined && (l.alone === null || !(TIER_ORDER[a.tier] <= TIER_ORDER[l.alone]))) return `a ${c} repository needs a person for a change of this risk`;
  return null;
}

/** null: the data class does not stand in the way of merging without a reviewer; else one sentence. tier null: the risk was not measured. */
export function mergeLimit(c: ClassSetting, tier: RiskTier | null): string | null {
  if (c === null) return null;
  if (c === "unreadable") return UNREADABLE_CLASS;
  const top = CLASS_LIMITS[c].alone;
  if (top === null) return `Every change to a ${c} repository needs a reviewer.`;
  if (top === "high") return null;
  if (tier === null) return `The risk of this change could not be measured, and a ${c} repository needs a reviewer then.`;
  return TIER_ORDER[tier] <= TIER_ORDER[top] ? null : `This is a ${tier} risk change, and a ${c} repository needs a reviewer for it.`;
}

/** null: the grant covers the act now; else the plain reason it does not. The clock is passed in. */
export function covers(g: Grant, a: Act, now: Date): string | null {
  if (g.taken_back_at) return "it was taken back";
  if (Date.parse(g.until) <= now.getTime() || Number.isNaN(Date.parse(g.until))) return "it has ended";
  if (g.goal !== a.goal) return "it is for another goal";
  if (!g.actions.includes(a.action)) return `it does not allow ${a.action}`;
  if (!g.repos.some((r) => r.toLowerCase() === a.repo.toLowerCase())) return `it does not cover the repository ${a.repo}`;
  if (g.targets.length > 0 && !(a.target && g.targets.includes(a.target))) return `it does not cover the target ${a.target ?? "(none)"}`;
  if (g.used >= g.limit) return `all ${g.limit} uses are spent`;
  if (g.limit_usd !== null && g.used_usd + (a.usd ?? 0) > g.limit_usd) return `it would pass the ${usdText(g.limit_usd)} limit`;
  return null;
}

/** The Hub this process reports to, or null when there is none. */
export async function hubBase(env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
    return (await discoverControlUrl(env))?.replace(/\/+$/, "") ?? null;
  } catch { return null; }
}
/** What the act is, in words a person reads. */
export function actWords(a: Pick<Act, "action" | "repo" | "target">): string {
  const inRepo = a.repo ? ` in ${a.repo}` : "";
  if (a.action === "pr.open") return `open a pull request${inRepo}`;
  if (a.action === "deploy.preview") return `deploy a preview${a.repo ? ` of ${a.repo}` : ""}${a.target ? ` (target ${a.target})` : ""}`;
  if (a.action === "package.add") return `add ${a.target ? `the package ${a.target}` : "a package"}${a.repo ? ` to ${a.repo}` : ""}`;
  return `${a.action || "do something"}${inRepo}`;
}
/** The one sentence a refused act asks a person with. */
export const askWords = (a: Pick<Act, "goal" | "action" | "repo" | "target">, why: string): string => `Loki wants to ${actWords(a)} for goal ${a.goal || "(none)"} and has no leave to (${why}). Answer it on the goal's page in the Hub, or with loki control grants give.`;
/** The reason when there is no Hub to ask at all. */
export const NO_HUB = "no Hub to ask";
const noAnswer = (a: Act, why: string, code?: "no_hub" | "no_grants"): GrantAnswer => ({ allowed: false, why, ask: askWords(a, why), ...(code ? { code } : {}) });

/** Asks the Hub's check route, once. No Hub, or any error: not allowed. code says when there was nothing to ask: no Hub (or one too old to keep grants), or a
 *  goal nobody gave a grant. A Hub that is there and does not answer has no code, so a grant that was taken back is never passed over because it was slow. */
export async function askGrant(a: Act, env: NodeJS.ProcessEnv = process.env): Promise<GrantAnswer> {
  const base = await hubBase(env);
  if (!base) return noAnswer(a, NO_HUB, "no_hub");
  try {
    const { hubHeaders } = await import("./credential_env.ts");
    const r = await fetch(`${base}/v1/grants/check`, { method: "POST", headers: { ...hubHeaders(env, base), "content-type": "application/json" }, body: JSON.stringify(a), signal: AbortSignal.timeout(8000) });
    if (r.status === 404) return noAnswer(a, "this Hub keeps no grants", "no_hub");
    const j = (await r.json().catch(() => null)) as GrantAnswer | null;
    if (r.ok && j && typeof j === "object" && typeof j.allowed === "boolean") return j;
    return noAnswer(a, `the Hub answered ${r.status}`);
  } catch { return noAnswer(a, "the Hub did not answer"); }
}
