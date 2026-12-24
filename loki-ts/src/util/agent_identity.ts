// A session's seat: who it is (run, session, role), who it acts for, and a signed credential the Hub can read. The token is a read-only
// identity: the Hub maps it to a viewer that reads and nothing else.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { hubToken } from "./credential_env.ts";
import { AGENT_ROLES, type AgentRole, type SessionSeat } from "./safe_types.ts";

export const AGENT_TOKEN_PREFIX = "lka_";
export interface AgentClaim { v: 1; run: string; session: string; role: AgentRole; for: string; exp: number /* epoch seconds */; /** which kind of holder signed it, when not the owner */ by?: "run" | "queue"; /** public parts that name the signing key: <item>.<exp> of a run token, the id of a queue token */ key?: string }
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
  return c["v"] === 1 && typeof c["run"] === "string" && typeof c["session"] === "string" && typeof c["for"] === "string" && typeof c["exp"] === "number" && Number.isFinite(c["exp"]) && (AGENT_ROLES as readonly unknown[]).includes(c["role"]) && (c["by"] === undefined || c["by"] === "run" || c["by"] === "queue") && (c["key"] === undefined || typeof c["key"] === "string");
};
const partsOf = (token: string): RegExpExecArray | null => (typeof token === "string" && token.startsWith(AGENT_TOKEN_PREFIX) ? /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(token.slice(AGENT_TOKEN_PREFIX.length)) : null);
/** The claim as written, with no trust: only for picking the key the mac is then checked with. */
export function claimOf(token: string): AgentClaim | null {
  const m = partsOf(token);
  if (!m) return null;
  try {
    const c: unknown = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8"));
    return isClaim(c) ? c : null;
  } catch { return null; }
}
/** null when the prefix, the mac, the shape or the expiry fails, or revoked(claim) says so. The Hub passes revoked: an ended session or an open stop cuts the token. */
export function readAgentToken(ownerSha256: string | undefined, token: string, at: Date, revoked?: (c: AgentClaim) => boolean): AgentClaim | null {
  const m = ownerSha256 ? partsOf(token) : null;
  if (!m) return null;
  const got = Buffer.from(m[2]!, "hex"), want = macOf(ownerSha256!, m[1]!);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const c = claimOf(token);
  if (!c || c.exp * 1000 <= at.getTime()) return null;
  try { if (revoked?.(c)) return null; } catch { return null; }
  return c;
}
const shaHex = (s: string): string => createHash("sha256").update(s).digest("hex");
/** The key and claim fields the holder's token signs with, or null for a token that signs nothing (a browser's, another agent's, a malformed one). */
function signerOf(token: string): { key: string; claim: Pick<AgentClaim, "by" | "key">; notAfter?: number } | null {
  const run = /^lkr_([A-Za-z0-9-]{1,64})\.(\d{10})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (run) return { key: shaHex(token), claim: { by: "run", key: `${run[1]}.${run[2]}` }, notAfter: Number(run[2]) };
  const queue = /^lkt_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/.exec(token);
  if (queue) return { key: shaHex(queue[2]!), claim: { by: "queue", key: queue[1]! } }; // the Hub keeps only the secret's hash, so that is the key
  return /^lk[a-z]_/.test(token) ? null : { key: shaHex(token), claim: {} };
}
/** sessionEnv listener: LOKI_AGENT_ID, LOKI_AGENT_ROLE, LOKI_AGENT_FOR always; LOKI_AGENT_TOKEN (expiry 2 h, never past a run token's own) when the outer process holds a Hub token (credential_env.ts hubToken): the owner's, a run token or a queue token. */
export function seatEnv(seat: SessionSeat, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { LOKI_AGENT_ID: seat.agentId, LOKI_AGENT_ROLE: seat.role, LOKI_AGENT_FOR: seat.forPerson };
  const held = hubToken(env, env["LOKI_CONTROL_HUB_URL"] ?? "");
  const signer = held ? signerOf(held) : null;
  if (signer) {
    const life = Math.floor(Date.now() / 1000) + TOKEN_LIFE_S;
    out["LOKI_AGENT_TOKEN"] = mintAgentToken(signer.key, { v: 1, run: seat.runId, session: seat.sessionId, role: seat.role, for: seat.forPerson, exp: Math.min(life, signer.notAfter ?? life), ...signer.claim });
  }
  return out;
}
export const agentSeated = (env: NodeJS.ProcessEnv): boolean => (AGENT_ROLES as readonly string[]).includes(env["LOKI_AGENT_ROLE"] ?? "");
