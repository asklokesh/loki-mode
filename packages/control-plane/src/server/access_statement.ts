// GET /v1/audit/statement: who may do what in one organisation today, as one file for an auditor. It gathers what the Hub's other readers answer and
// holds no secret and no secret reference. Signed with this machine's receipt key when there is one; none is made here.
import type { Database } from "bun:sqlite";
import { and, eq, gt, isNull } from "drizzle-orm";
import { loadSigningKey, signDeployRecord, signingKeyProblem } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { heldTo, listCompanies } from "../db/company.ts";
import { listEndpoints } from "../db/endpoints.ts";
import type { Db } from "../db/migrate.ts";
import { domainsOf, getProvider, isProvisioned, isRequired, unreadableSettings } from "../db/people.ts";
import { getRetention } from "../db/prune.ts";
import { hubBrowsers, orgInvites } from "../db/schema.ts";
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

/** The Hub's owner is a member of no organisation and may do everything in each. The paired browsers and phones that sign in as the owner are counted. */
const hubOwner = (db: Db) => ({
  may: "everything in every organisation of this Hub",
  paired_browsers: db.select({ id: hubBrowsers.id }).from(hubBrowsers).where(isNull(hubBrowsers.revokedAt)).all().length,
});

/** Invites and sign-in links that are not used, taken back or ended: each can still let a person in. Never their ids or secrets. */
const openInvites = (db: Db, org: string) => db.select({ role: orgInvites.role, expires_at: orgInvites.expiresAt, for_user: orgInvites.forUser }).from(orgInvites)
  .where(and(eq(orgInvites.orgId, org), isNull(orgInvites.usedAt), isNull(orgInvites.revokedAt), gt(orgInvites.expiresAt, new Date().toISOString()))).all();

/** The company sign-in, with what decides who gets a role by signing in. */
function signIn(db: Db, org: string): Record<string, unknown> | null {
  const p = getProvider(db, org);
  if (!p) return null;
  return {
    kind: p.kind, issuer: p.issuer, required: isRequired(db, org), default_role: p.defaultRole, group_claim: p.groupClaim, group_roles: p.groupRoles,
    // a damaged list reads as empty, so it says unread
    domains: unreadableSettings(db, org).includes("the e-mail domains") ? { unread: "the e-mail domains could not be read" } : domainsOf(db, org),
    provisioned_only: isProvisioned(db, org), ...(p.unreadable ? { unreadable: true } : {}),
  };
}

export function accessStatement(db: Db, sqlite: Database, org: string, by: string, env: Record<string, string | undefined> = process.env): Record<string, unknown> {
  const body: Record<string, unknown> = {
    schema: ACCESS_SCHEMA, made_at: new Date().toISOString(), made_by: by, org, hub_region: (env["LOKI_HUB_REGION"] ?? "").trim() || null,
    roles: ROLE_SCOPES,
    people: read(() => listMembers(db, org).map((m) => ({ ...m, held_to: read(() => heldTo(db, org, m.user_id)) }))),
    keys: read(() => listTokens(db, { orgId: org, all: true })),
    hub_owner: read(() => hubOwner(db)),
    invites: read(() => openInvites(db, org)),
    sign_in: read(() => signIn(db, org)),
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
