// The actor an agent's own credential (lka_..., loki-ts/src/util/agent_identity.ts) stands for. New file: auth.ts holds the run token's actor; an agent's
// credential is another kind, made by the outer process for one session, and it reads and nothing else (scope runs:read only).
import type { Database } from "bun:sqlite";
import { readAgentToken, type AgentClaim } from "../../../../loki-ts/src/util/agent_identity.ts";
import type { ScopedActor } from "../db/tenancy.ts";
import { stoppedFor } from "./stopper.ts"; // used inside a function body only

/** True when an open stop covers the claim's run, its goal or its organisation, or the newest session event of this session says it ended. A session resumed under the same id is alive again. */
export function agentRevoked(sqlite: Database, c: AgentClaim): boolean {
  const orgs = sqlite.query("select distinct org_id o from runs where run_id = ?").all(c.run) as { o: string | null }[];
  if ([{ o: null }, ...orgs].some(({ o }) => stoppedFor(sqlite, { org: o, run: c.run }))) return true;
  const last = sqlite.query("select type from events where run_id = ? and type in ('session.started', 'session.ended') and json_extract(case when json_valid(data) then data end, '$.session_id') = ? order by seq desc limit 1")
    .get(c.run, c.session) as { type: string } | null;
  return last?.type === "session.ended";
}

/** Every audit row an agent causes is named agent:<run>/<session> for <person>, never a user. item is its own run, which the guard holds it to. */
export function agentActorOf(bearer: string, ownerSha256: string | undefined, at: Date, sqlite?: Database): ScopedActor | null {
  const c = readAgentToken(ownerSha256, bearer, at, sqlite ? (claim) => agentRevoked(sqlite, claim) : undefined);
  if (!c) return null;
  return { kind: "service", label: `agent:${c.run}/${c.session} for ${c.for}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:read"], item: c.run, repos: null, company: null };
}
/** True for the actor agentActorOf makes. */
export const isAgentActor = (a: { label: string } | null | undefined): boolean => !!a && a.label.startsWith("agent:");
