// A session's seat: who it is (run, session, role), who it acts for, and a signed credential the Hub can read. The token is a read-only
// identity: the Hub maps it to a viewer that reads and nothing else.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { hubToken } from "./credential_env.ts";
import { AGENT_ROLES, type AgentRole, type SessionSeat } from "./safe_types.ts";

export const AGENT_TOKEN_PREFIX = "lka_";
export interface AgentClaim { v: 1; run: string; session: string; role: AgentRole; for: string; exp: number /* epoch seconds */ }
const TOKEN_LIFE_S = 2 * 3600;
const STAGE_ROLES: Record<string, AgentRole> = { implement: "builder", fix: "builder", verify: "checker", prove: "checker", wall: "checker", deep: "checker", seal: "checker", xreview: "reviewer", review: "reviewer", intake: "planner", plan: "planner" };
export const roleOfStage = (stage: string): AgentRole => (Object.hasOwn(STAGE_ROLES, stage) ? STAGE_ROLES[stage]! : "judge");
export const agentIdOf = (runId: string, sessionId: string): string => `${runId}/${sessionId}`;
/** The one name an agent carries on its commits, its pull request and what it made. */
export const agentNameOf = (role: AgentRole, agentId: string): string => `${role} ${agentId}`;
const macOf = (ownerSha256: string, part: string): Buffer => createHmac("sha256", ownerSha256).update(`lka1|${part}`).digest();
export function mintAgentToken(ownerSha256: string, c: AgentClaim): string {
  const part = Buffer.from(JSON.stringify(c)).toString("base64url");
  return `${AGENT_TOKEN_PREFIX}${part}.${macOf(ownerSha256, part).toString("hex")}`;
}
const isClaim = (x: unknown): x is AgentClaim => {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return c["v"] === 1 && typeof c["run"] === "string" && typeof c["session"] === "string" && typeof c["for"] === "string" && typeof c["exp"] === "number" && Number.isFinite(c["exp"]) && (AGENT_ROLES as readonly unknown[]).includes(c["role"]);
};
/** null when the prefix, the mac, the shape or the expiry fails, or revoked(claim) says so. The Hub passes revoked: an ended session or an open stop cuts the token. */
export function readAgentToken(ownerSha256: string | undefined, token: string, at: Date, revoked?: (c: AgentClaim) => boolean): AgentClaim | null {
  if (!ownerSha256 || typeof token !== "string" || !token.startsWith(AGENT_TOKEN_PREFIX)) return null;
  const m = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(token.slice(AGENT_TOKEN_PREFIX.length));
  if (!m) return null;
  const got = Buffer.from(m[2]!, "hex"), want = macOf(ownerSha256, m[1]!);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let c: unknown;
  try { c = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")); } catch { return null; }
  if (!isClaim(c) || c.exp * 1000 <= at.getTime()) return null;
  try { if (revoked?.(c)) return null; } catch { return null; }
  return c;
}
/** sessionEnv listener: LOKI_AGENT_ID, LOKI_AGENT_ROLE, LOKI_AGENT_FOR always; LOKI_AGENT_TOKEN (expiry 2 h) only when the outer process holds the Hub owner token (credential_env.ts hubToken; never from a run token lkr_ or an organisation's API token lkt_, whose holder is not the owner). */
export function seatEnv(seat: SessionSeat, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { LOKI_AGENT_ID: seat.agentId, LOKI_AGENT_ROLE: seat.role, LOKI_AGENT_FOR: seat.forPerson };
  const owner = hubToken(env, env["LOKI_CONTROL_HUB_URL"] ?? "");
  if (owner && !/^lk[a-z]_/.test(owner)) {
    out["LOKI_AGENT_TOKEN"] = mintAgentToken(createHash("sha256").update(owner).digest("hex"), { v: 1, run: seat.runId, session: seat.sessionId, role: seat.role, for: seat.forPerson, exp: Math.floor(Date.now() / 1000) + TOKEN_LIFE_S });
  }
  return out;
}
export const agentSeated = (env: NodeJS.ProcessEnv): boolean => (AGENT_ROLES as readonly string[]).includes(env["LOKI_AGENT_ROLE"] ?? "");
