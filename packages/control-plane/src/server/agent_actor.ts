// The actor an agent's own credential (lka_..., loki-ts/src/util/agent_identity.ts) stands for. New file: auth.ts holds the run token's actor; an agent's
// credential is another kind, made by the outer process for one session, and it reads and nothing else (scope runs:read only).
import { readAgentToken } from "../../../../loki-ts/src/util/agent_identity.ts";
import type { ScopedActor } from "../db/tenancy.ts";

/** Every audit row an agent causes is named agent:<run>/<session> for <person>, never a user. item is its own run, which the guard holds it to. */
export function agentActorOf(bearer: string, ownerSha256: string | undefined, at: Date): ScopedActor | null {
  // #1056 (a fleet stop that cuts credentials) joins here: the third argument of readAgentToken is the revoked check, today none.
  const c = readAgentToken(ownerSha256, bearer, at);
  if (!c) return null;
  return { kind: "service", label: `agent:${c.run}/${c.session} for ${c.for}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:read"], item: c.run, repos: null, company: null };
}
/** True for the actor agentActorOf makes. */
export const isAgentActor = (a: { label: string } | null | undefined): boolean => !!a && a.label.startsWith("agent:");
