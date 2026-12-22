// 13.2.0 grants: what a person has allowed a goal's runs to do on their own, for a while, in named places. The shapes and the pure checks live here;
// the Hub keeps the table (packages/control-plane/src/server/routes/grants.ts) and the engine asks it through askGrant. Imports only builtins and small utils.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const GRANT_ACTION_RE = /^(pr\.open|deploy\.preview|package\.add|merge:[a-z0-9_-]{1,40})$/;
export interface Grant { id: string; org_id: string | null; goal: string; actions: string[]; repos: string[]; targets: string[]; until: string; limit: number; limit_usd: number | null; used: number; used_usd: number; given_by: string; given_at: string; taken_back_at: string | null; taken_back_by: string | null }
export interface Act { goal: string; action: string; repo: string; target?: string | null; environment?: string | null; usd?: number; run?: string; agent?: string }
export type GrantAnswer = { allowed: true; grant: string } | { allowed: false; why: string; ask: string };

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

/** null: the grant covers the act now; else the plain reason it does not. The clock is passed in. */
export function covers(g: Grant, a: Act, now: Date): string | null {
  if (g.taken_back_at) return "it was taken back";
  if (Date.parse(g.until) <= now.getTime() || Number.isNaN(Date.parse(g.until))) return "it has ended";
  if (g.goal !== a.goal) return "it is for another goal";
  if (!g.actions.includes(a.action)) return `it does not allow ${a.action}`;
  if (!g.repos.some((r) => r.toLowerCase() === a.repo.toLowerCase())) return `it does not cover the repository ${a.repo}`;
  if (g.targets.length > 0 && !(a.target && g.targets.includes(a.target))) return `it does not cover the target ${a.target ?? "(none)"}`;
  if (g.used >= g.limit) return `all ${g.limit} uses are spent`;
  if (g.limit_usd !== null && g.used_usd + (a.usd ?? 0) > g.limit_usd) return `it would pass the $${g.limit_usd} limit`;
  return null;
}

/** The Hub to ask: LOKI_CONTROL_URL, else the running instance this install recorded; null when there is none. */
export async function hubBase(env: NodeJS.ProcessEnv): Promise<string | null> {
  const { hubUrl } = await import("./credential_env.ts");
  if (env["LOKI_CONTROL_URL"]) return hubUrl(env, env["LOKI_CONTROL_URL"]).replace(/\/+$/, "");
  if (env["LOKI_CONTROL"] === "0") return null;
  try {
    const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
    return (await discoverControlUrl(env))?.replace(/\/+$/, "") ?? null;
  } catch { return null; }
}
const noHub = (a: Act, why: string): GrantAnswer => ({ allowed: false, why, ask: `Loki wants to ${a.action} for goal ${a.goal} and has no grant to do it (${why}). Give one with loki control grants give, or open it yourself.` });

/** Asks the Hub's check route. No Hub, or any error: not allowed. */
export async function askGrant(a: Act, env: NodeJS.ProcessEnv = process.env): Promise<GrantAnswer> {
  const base = await hubBase(env);
  if (!base) return noHub(a, "no Hub to ask");
  try {
    const { hubHeaders } = await import("./credential_env.ts");
    const r = await fetch(`${base}/v1/grants/check`, { method: "POST", headers: { ...hubHeaders(env, base), "content-type": "application/json" }, body: JSON.stringify(a), signal: AbortSignal.timeout(8000) });
    const j = (await r.json().catch(() => null)) as GrantAnswer | null;
    if (r.ok && j && typeof j === "object" && "allowed" in j) return j;
    return noHub(a, `the Hub answered ${r.status}`);
  } catch { return noHub(a, "the Hub did not answer"); }
}

/** Does the goal have any grant at all (listed with ended and taken back ones)? Errors read as no. */
export async function goalHasGrants(goal: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const base = await hubBase(env);
  if (!base) return false;
  try {
    const { hubHeaders } = await import("./credential_env.ts");
    const r = await fetch(`${base}/v1/grants?goal=${encodeURIComponent(goal)}`, { headers: hubHeaders(env, base), signal: AbortSignal.timeout(8000) });
    const j = (await r.json().catch(() => null)) as { grants?: unknown[] } | null;
    return r.ok && Array.isArray(j?.grants) && j.grants.length > 0;
  } catch { return false; }
}

/** For the synchronous prGate: one child runs the two asks above and prints a GrantAnswer, or "none" when the goal has no grant. Only called for a run that has a goal. */
export function grantGateSync(a: Act, env: NodeJS.ProcessEnv = process.env): GrantAnswer | "none" {
  const self = fileURLToPath(import.meta.url);
  const script = `const m = await import(${JSON.stringify(self)}); const a = JSON.parse(await Bun.stdin.text()); process.stdout.write(JSON.stringify((await m.goalHasGrants(a.goal)) ? await m.askGrant(a) : "none"));`;
  const r = spawnSync(process.execPath, ["-e", script], { input: JSON.stringify(a), env, encoding: "utf8", timeout: 20_000 });
  try { return JSON.parse(r.stdout) as GrantAnswer | "none"; } catch { return noHub(a, "the grant check did not finish"); }
}
