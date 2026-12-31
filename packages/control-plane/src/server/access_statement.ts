// GET /v1/audit/statement: who may do what in one organisation today, as one file for an auditor. It gathers what the Hub's other readers answer and
// holds no secret and no secret reference. Signed with this machine's receipt key when there is one; none is made here.
import type { Database } from "bun:sqlite";
import { loadSigningKey, signDeployRecord, signingKeyProblem } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { heldTo, listCompanies } from "../db/company.ts";
import { listEndpoints } from "../db/endpoints.ts";
import type { Db } from "../db/migrate.ts";
import { getProvider, isRequired } from "../db/people.ts";
import { getRetention } from "../db/prune.ts";
import { listMembers, listTokens, regionPin, ROLE_SCOPES } from "../db/tenancy.ts";
import { auditContinuity } from "./audit_export.ts";
import { listSinks } from "./audit_stream.ts";
import { openStops } from "./stopper.ts";

export const ACCESS_SCHEMA = "loki.access_statement/1";

/** A part that could not be read says so. An empty list would claim there is nothing there. */
function read<T>(f: () => T): T | { unread: string } {
  try { return f(); } catch (e) { return { unread: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200) }; }
}

/** A stream address as far as its host: a path or a query can carry a key. */
const hostOf = (url: string): string => { const u = new URL(url); return `${u.protocol}//${u.host}`; };

/** The company over the organisation, whose people read its runs and figures. They are counted, not named: the names are the company's own to show. */
function companyOver(db: Db, org: string): { id: string; readers: Record<string, number> } | null {
  const c = listCompanies(db).find((x) => x.organisations.some((o) => o.id === org));
  if (!c) return null;
  const readers: Record<string, number> = {};
  for (const m of c.members) readers[m.role] = (readers[m.role] ?? 0) + 1;
  return { id: c.id, readers };
}

export function accessStatement(db: Db, sqlite: Database, org: string, by: string, env: Record<string, string | undefined> = process.env): Record<string, unknown> {
  const body: Record<string, unknown> = {
    schema: ACCESS_SCHEMA, made_at: new Date().toISOString(), made_by: by, org, hub_region: (env["LOKI_HUB_REGION"] ?? "").trim() || null,
    roles: ROLE_SCOPES,
    people: read(() => listMembers(db, org).map((m) => ({ ...m, held_to: read(() => heldTo(db, org, m.user_id)) }))),
    keys: read(() => listTokens(db, { orgId: org, all: true })),
    sign_in: read(() => { const p = getProvider(db, org); return p ? { kind: p.kind, issuer: p.issuer, required: isRequired(db, org) } : null; }),
    retention: read(() => getRetention(sqlite, org)),
    endpoints: read(() => listEndpoints(db, org)),
    region_pin: read(() => regionPin(db.$client, org)),
    company: read(() => companyOver(db, org)),
    streams: read(() => listSinks(sqlite, org).map((s) => ({ id: s.id, url: read(() => hostOf(s.url)), last_ok_at: s.last_ok_at, failures: s.failures }))),
    // streams of the whole Hub also receive this organisation's records; their addresses are the Hub owner's
    hub_streams: read(() => listSinks(sqlite).filter((s) => s.org === null).length),
    stops: read(() => openStops(sqlite, org)),
    audit: read(() => auditContinuity(sqlite, org)),
  };
  const signed = signDeployRecord({ ...body, signed: true }, loadSigningKey(false));
  return signed ?? { ...body, signed: false, why: signingKeyProblem() ?? "this Hub has no signing key" };
}
