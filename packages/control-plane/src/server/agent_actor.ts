// The actor an agent's own credential (lka_..., loki-ts/src/util/agent_identity.ts) stands for. New file: auth.ts holds the run token's actor; an agent's
// credential is another kind, made by the outer process for one session, and it reads and nothing else (scope runs:read only).
import { leaseHubTokenText } from "./lease_credential.ts";
import type { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { claimOf, readAgentToken, type AgentClaim } from "../../../../loki-ts/src/util/agent_identity.ts";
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

const shaHex = (s: string): string => createHash("sha256").update(s).digest("hex");
/** A claim signed by a run token or a worker's queue token. It reads only the run of a work item that is leased now: that item's for a run token, one of
 *  the token's own organisation for a queue token. Anything that cannot be read is null. */
function delegatedClaim(bearer: string, ownerSha256: string | undefined, at: Date, sqlite: Database): AgentClaim | null {
  const c = claimOf(bearer);
  if (!c?.by || !c.key) return null;
  try {
    let signKey: string, column: "id" | "org_id", value: string, leaseKey: string | null = null;
    if (c.by === "run") {
      const m = /^([A-Za-z0-9-]{1,64})\.(\d{10})$/.exec(c.key);
      if (!m || !ownerSha256 || Number(m[2]) * 1000 <= at.getTime()) return null;
      // the run token's own text, as db/tenancy.ts runMac and mintRunToken make it
      signKey = shaHex(`lkr_${m[1]}.${m[2]}.${createHmac("sha256", ownerSha256).update(`lkr1|${m[1]}|${m[2]}`).digest("base64url")}`);
      column = "id";
      value = m[1]!;
      const text = leaseHubTokenText(ownerSha256, m[1]!, m[2]!, sqlite, at);
      leaseKey = text === null ? null : shaHex(text);
    } else {
      if (!/^[0-9a-f]{12}$/.test(c.key)) return null;
      const t = sqlite.query("select secret_sha256 s, role, org_id o, revoked_at r, expires_at e from api_tokens where id = ?").get(c.key) as { s: string; role: string | null; o: string; r: string | null; e: string | null } | null;
      if (!t || t.role !== "worker" || t.r || (t.e && !(Date.parse(t.e) > at.getTime()))) return null;
      signKey = t.s;
      column = "org_id";
      value = t.o;
    }
    const revoked = (x: AgentClaim): boolean => agentRevoked(sqlite, x);
    const claim = readAgentToken(signKey, bearer, at, revoked) ?? (leaseKey === null ? null : readAgentToken(leaseKey, bearer, at, revoked));
    if (!claim) return null;
    const linked = sqlite.query(`select 1 x from runs r join queue_items q on (r.started_by = 'queue:' || q.id or r.run_id = json_extract(case when json_valid(q.request) then q.request end, '$.resume.run_id'))
      where r.run_id = ? and q.${column} = ? and q.state = 'leased' and coalesce(r.org_id, '') = coalesce(q.org_id, '') limit 1`).get(claim.run, value);
    return linked ? claim : null;
  } catch { return null; }
}

/** Every audit row an agent causes is named agent:<run>/<session> for <person>, never a user. item is its own run, which the guard holds it to. */
export function agentActorOf(bearer: string, ownerSha256: string | undefined, at: Date, sqlite?: Database): ScopedActor | null {
  const c = readAgentToken(ownerSha256, bearer, at, sqlite ? (claim) => agentRevoked(sqlite, claim) : undefined) ?? (sqlite ? delegatedClaim(bearer, ownerSha256, at, sqlite) : null);
  if (!c) return null;
  return { kind: "service", label: `agent:${c.run}/${c.session} for ${c.for}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:read"], item: c.run, repos: null, company: null };
}
/** True for the actor agentActorOf makes. */
export const isAgentActor = (a: { label: string } | null | undefined): boolean => !!a && a.label.startsWith("agent:");
