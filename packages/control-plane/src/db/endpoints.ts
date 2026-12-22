// The model endpoints an organisation lets its runs send code to (#1003, PLAN-FINAL section 3: in company mode only listed endpoints). New file: caps.ts
// owns money. No list, no limit: Loki has none of its own. A run says where it would send its code before it starts (GET /v1/caps/check, loki-ts
// e10ext/budget_cap.ts), and one that would send it anywhere else, or cannot say, does not start.
import { eq } from "drizzle-orm";
import type { Db } from "./migrate.ts";
import { allowedEndpoints } from "./schema.ts";
import { tenantOf, TenancyError } from "./tenancy.ts";

/** A host, or "*." and the end of one ("*.amazonaws.com"). Never an address with a path or a login in it. */
const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const MAX = 100;

export interface AllowedEndpoint { host: string; set_by: string; set_at: string }
export const listEndpoints = (db: Db, org: string): AllowedEndpoint[] =>
  db.select({ host: allowedEndpoints.host, set_by: allowedEndpoints.setBy, set_at: allowedEndpoints.setAt }).from(allowedEndpoints).where(eq(allowedEndpoints.orgId, org)).orderBy(allowedEndpoints.host).all();

/** Replaces the organisation's list; an empty one lifts the limit. An endpoint that stays keeps who set it and when. */
export function setEndpoints(db: Db, org: string, hosts: unknown, by: string, at = new Date()): void {
  if (!Array.isArray(hosts) || hosts.length > MAX) throw new TenancyError(`hosts must be a list of at most ${MAX} endpoints`);
  const want = [...new Set(hosts.map((h) => String(h).trim().toLowerCase().replace(/:\d{1,5}$/, "")))]; // a run says its host without the port, so a rule with one would stop every run
  const bad = want.find((h) => h.length > 253 || !HOST.test(h));
  if (bad !== undefined) throw new TenancyError(`'${bad.slice(0, 80)}' is not a host name: give one such as api.example.com, or *.example.com for every host under it`);
  const had = new Map(listEndpoints(db, org).map((e) => [e.host, e]));
  db.transaction((tx) => {
    tx.delete(allowedEndpoints).where(eq(allowedEndpoints.orgId, org)).run();
    for (const host of want) {
      const old = had.get(host);
      tx.insert(allowedEndpoints).values({ orgId: org, host, setBy: old?.set_by ?? by, setAt: old?.set_at ?? at.toISOString() }).run();
    }
  });
}

const allows = (rule: string, host: string): boolean => (rule.startsWith("*.") ? host.endsWith(rule.slice(1)) : host === rule);
/** Why a run in this repository may not start, or null. endpoint: the host its code would go to, as the run says it; null when it did not say. */
export function endpointStop(db: Db, repo: string | null, endpoint: string | null): string | null {
  const org = tenantOf(db, repo);
  const rules = org ? listEndpoints(db, org).map((e) => e.host) : [];
  if (rules.length === 0) return null;
  const host = (endpoint ?? "").trim().toLowerCase();
  const named = rules.join(", ");
  if (!host || host === "unknown") return `an admin of ${org} lets code go only to ${named}, and this run cannot say where it would send it`;
  return rules.some((r) => allows(r, host)) ? null : `it would send code to ${host}, and an admin of ${org} lets it go only to ${named}`;
}
