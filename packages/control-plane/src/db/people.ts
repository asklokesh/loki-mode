// People who come from an identity provider (#860): each organisation's sign-in settings, what the provider calls each member, and the session a
// sign-in gets. New file: tenancy.ts owns organisations, roles and tokens; nothing owned the provider side. routes/sso.ts and routes/scim.ts call it.
//
// A session is an API token of the person's own that ends after SESSION_MS, so every rule of a token holds for it: its scopes are its role's at the
// moment of each request, and a removed or deactivated member's stops at once.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, inArray, isNotNull, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import { secretShapedName } from "../../../../loki-ts/src/util/credential_env.ts";
import { hasColumn, hasTable, type Db } from "./migrate.ts";
import { actions, apiTokens, identities, memberships, orgs, ssoProviders, teamMembers, teams, users, orgInvites } from "./schema.ts";
import { teamJoined } from "./company.ts";
import { createToken, OLD_LEASE, removeMembership, setMembership, TenancyError, withdrawConsent, USER_ID, type CreatedToken } from "./tenancy.ts";

export const SESSION_MS = 12 * 3_600_000;
/** The roles a provider can give, strongest first. Owner is never one: only the Hub's owner makes an owner. */
export const GIVEN_ROLES = ["admin", "operator", "member", "viewer"] as const;
type GivenRole = (typeof GIVEN_ROLES)[number];
const isGiven = (r: unknown): r is GivenRole => (GIVEN_ROLES as readonly unknown[]).includes(r);

export interface Provider { orgId: string; kind: "oidc" | "saml"; issuer: string; clientId: string | null; secretRef: string | null; ssoUrl: string | null; idpCert: string | null; baseUrl: string; defaultRole: GivenRole | null; groupClaim: string; groupRoles: Record<string, GivenRole>; /** the group roles could not be read: no group and no default gives a role */ unreadable?: true }

const refuse = (m: string): never => { throw new TenancyError(m); };
const isLoopback = (u: URL): boolean => ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
/** An address of a provider or of this Hub: https, or plain http on this machine only. */
function address(what: string, raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return refuse(`${what} must be a full URL, got '${raw.slice(0, 200)}'`); }
  if (u.username || u.password || u.hash) refuse(`${what} must not carry a user, a password or a fragment`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u))) refuse(`${what} must be https`);
  return raw.replace(/\/+$/, "");
}

// The JSON cells of one organisation's settings. A cell that is not JSON, or not the shape that was written, is null: it never widens anyone's access.
const cell = (v: unknown): unknown => { try { return typeof v === "string" ? JSON.parse(v) as unknown : undefined; } catch { return undefined; } };
const objectCell = (v: unknown): Record<string, unknown> | null => { const o = cell(v); return o && typeof o === "object" && !Array.isArray(o) ? o as Record<string, unknown> : null; };
const rolesCell = (v: unknown): Record<string, GivenRole> | null => { const o = objectCell(v); return o && Object.values(o).every(isGiven) ? o as Record<string, GivenRole> : null; };
const domainsCell = (v: unknown): string[] | null => { const d = cell(v); return Array.isArray(d) && d.every((x) => typeof x === "string") ? d : null; };

export function getProvider(db: Db, orgId: string): Provider | null {
  const r = db.select().from(ssoProviders).where(eq(ssoProviders.orgId, orgId)).get();
  if (!r || r.baseUrl === "") return null; // settings kept for a first test (saveDraft) are no provider yet
  const roles = rolesCell(r.groupRoles), defaultRole = isGiven(r.defaultRole) ? r.defaultRole : null;
  // no role at all is never written (checkProvider), so it is damage too
  const unreadable = !roles || (!defaultRole && Object.keys(roles).length === 0);
  return { ...r, kind: r.kind === "saml" ? "saml" : "oidc", defaultRole, groupRoles: roles ?? {}, ...(unreadable ? { unreadable: true as const } : {}) };
}
export const providerOrgs = (db: Db): string[] => db.select({ o: ssoProviders.orgId }).from(ssoProviders).where(ne(ssoProviders.baseUrl, "")).orderBy(ssoProviders.orgId).all().map((r) => r.o);
export const removeProvider = (db: Db, orgId: string): boolean => db.delete(ssoProviders).where(eq(ssoProviders.orgId, orgId)).returning().all().length > 0;

export interface ProviderIn { kind?: unknown; issuer?: unknown; client_id?: unknown; client_secret?: unknown; sso_url?: unknown; idp_cert?: unknown; base_url?: unknown; default_role?: unknown; group_claim?: unknown; group_roles?: unknown }
/** Checks one organisation's provider settings and returns the row they make. client_secret is a place (env:NAME or file:/path); a secret itself is refused, so none is stored. */
export function checkProvider(orgId: string, b: ProviderIn, at = new Date()) {
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const kind: "oidc" | "saml" = b.kind === "saml" ? "saml" : b.kind === "oidc" ? "oidc" : refuse("kind must be oidc or saml");
  const role = b.default_role === undefined || b.default_role === null || b.default_role === "none" ? null : isGiven(b.default_role) ? b.default_role : refuse(`default_role must be one of ${GIVEN_ROLES.join(", ")}, or none`);
  const given = (b.group_roles ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given) || Object.entries(given).some(([g, r]) => !g || g.length > 200 || !isGiven(r))) refuse(`group_roles must give each group one of ${GIVEN_ROLES.join(", ")}`);
  if (!role && Object.keys(given).length === 0) refuse("give a default role, or a role for at least one group; otherwise nobody could sign in");
  const claim = text(b.group_claim) || "groups";
  if (claim.length > 200) refuse("group_claim is at most 200 characters");
  const baseUrl = address("base_url", text(b.base_url)), row = { orgId, kind, issuer: "", clientId: null as string | null, secretRef: null as string | null, ssoUrl: null as string | null, idpCert: null as string | null, baseUrl, defaultRole: role, groupClaim: claim, groupRoles: JSON.stringify(given), updatedAt: at.toISOString() };
  if (kind === "oidc") {
    row.issuer = address("issuer", text(b.issuer));
    row.clientId = text(b.client_id) || refuse("client_id is required");
    row.secretRef = text(b.client_secret) || null;
    const no = row.secretRef && secretPlaceRefusal(row.secretRef); if (no) refuse(`client_secret: ${no}`);
  } else {
    row.issuer = text(b.issuer) || refuse("issuer (the identity provider's entity id) is required");
    row.ssoUrl = address("sso_url", text(b.sso_url));
    const cert = text(b.idp_cert).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/=]{200,}$/.test(cert)) refuse("idp_cert must be the identity provider's signing certificate (PEM or base64)");
    row.idpCert = cert;
  }
  return row;
}
const providerFrom = (row: ReturnType<typeof checkProvider>): Provider => ({ ...row, groupRoles: JSON.parse(row.groupRoles) as Record<string, GivenRole> });
/** Checks and saves one organisation's provider, live at once. Sign-ins that had no end by time get one: a provider now keeps the people. */
export function setProvider(db: Db, orgId: string, b: ProviderIn, at = new Date()): Provider {
  const row = checkProvider(orgId, b, at);
  // settings written live replace the ones that waited, and a kept test that cannot be read
  db.insert(ssoProviders).values(row).onConflictDoUpdate({ target: ssoProviders.orgId, set: { ...row, draft: null, ...(lastTest(db, orgId) ? {} : { lastTest: null }) } }).run();
  limitSessions(db, orgId, at);
  return getProvider(db, orgId)!;
}

// ---- test before live, domains, required (lane columns of migration 0040, read and written as plain SQL) ----
const sha256 = (v: string): string => createHash("sha256").update(v).digest("hex");
/** What a provider's settings are, as one hash: a test is good for exactly these settings and no other. */
export function printOf(p: Provider): string {
  const roles = Object.fromEntries(Object.entries(p.groupRoles).sort(([a], [b]) => (a < b ? -1 : 1)));
  return sha256(JSON.stringify([p.kind, p.issuer, p.clientId, p.secretRef, p.ssoUrl, p.idpCert, p.baseUrl, p.defaultRole, p.groupClaim, roles]));
}
export interface Tested { at: string; by: string; ok: boolean; email: string | null; name: string | null; groups: string[]; role: string | null; error: string | null; detail: string | null; draft_sha256: string }
interface Facts { base_url: string; domains: unknown; required: unknown; draft: unknown; last_test: unknown }
const factsOf = (db: Db, orgId: string): Facts | null => (db.$client.query("select base_url, domains, required, draft, last_test from sso_providers where org_id = ?").get(orgId) as Facts | null) ?? null;
export const domainsOf = (db: Db, orgId: string): string[] => domainsCell(factsOf(db, orgId)?.domains) ?? [];
/** Anything but a plain "no" holds: a damaged cell never lets people in another way. */
export const isRequired = (db: Db, orgId: string): boolean => { const f = factsOf(db, orgId); return !!f && (f.required === 1 || (f.base_url !== "" && f.required !== 0)); };
/** The draft as it was saved; null when there is none, or when what is stored is no settings any more. */
export function draftOf(db: Db, orgId: string): ProviderIn | null {
  const d = objectCell(factsOf(db, orgId)?.draft) as ProviderIn | null;
  if (!d) return null;
  try { checkProvider(orgId, d); } catch (e) { if (e instanceof TenancyError || e instanceof TypeError) return null; throw e; }
  return d;
}
export function lastTest(db: Db, orgId: string): Tested | null {
  const t = objectCell(factsOf(db, orgId)?.last_test);
  return t && typeof t.ok === "boolean" && typeof t.at === "string" && typeof t.draft_sha256 === "string" && Array.isArray(t.groups) && t.groups.every((g) => typeof g === "string") ? t as unknown as Tested : null;
}
/** What of an organisation's sign-in settings cannot be read, in the words of its settings page. */
export function unreadableSettings(db: Db, orgId: string): string[] {
  const f = factsOf(db, orgId), stored = (v: unknown): boolean => v !== null && v !== undefined;
  if (!f) return [];
  return [
    ...(getProvider(db, orgId)?.unreadable ? ["the roles of the groups"] : []),
    ...(domainsCell(f.domains) ? [] : ["the e-mail domains"]),
    ...(stored(f.draft) && !draftOf(db, orgId) ? ["the settings that wait for a test"] : []),
    ...(stored(f.last_test) && !lastTest(db, orgId) ? ["the last test"] : []),
    ...(f.required === 0 || f.required === 1 ? [] : ["whether everyone must use it, so it is required"]),
  ];
}
/** The provider a draft would make, or null when there is no draft. */
export function draftProvider(db: Db, orgId: string): Provider | null {
  const d = draftOf(db, orgId);
  return d ? providerFrom(checkProvider(orgId, d)) : null;
}
/** Keeps settings to test before they go live; they are checked now, so a typing mistake shows at once. An organisation with no provider yet gets a row
 *  whose address is empty: it holds the draft, and getProvider and providerOrgs do not count it, so nobody's sign-in changes before the test. */
export function saveDraft(db: Db, orgId: string, b: ProviderIn): void {
  const row = checkProvider(orgId, b);
  db.insert(ssoProviders).values({ ...row, issuer: "", clientId: null, secretRef: null, ssoUrl: null, idpCert: null, baseUrl: "", defaultRole: null, groupRoles: "{}" }).onConflictDoNothing().run();
  db.$client.query("update sso_providers set draft = ? where org_id = ?").run(JSON.stringify(b), orgId);
}
export const saveTest = (db: Db, orgId: string, t: Tested): void => { db.$client.query("update sso_providers set last_test = ? where org_id = ?").run(JSON.stringify(t), orgId); };
const goodTest = (db: Db, orgId: string, p: Provider): boolean => { const t = lastTest(db, orgId); return !!t && t.ok && t.draft_sha256 === printOf(p); };
/** Copies the draft live, only when the last test was good for this very draft. */
export function turnOn(db: Db, orgId: string, at = new Date()): Provider {
  const d = draftProvider(db, orgId);
  if (!d) return refuse("there are no settings waiting to go live");
  if (!goodTest(db, orgId, d)) return refuse("these settings have not passed a test sign-in; test them first, and again after any change");
  const p = setProvider(db, orgId, draftOf(db, orgId)!, at);
  db.$client.query("update sso_providers set draft = null where org_id = ?").run(orgId);
  return p;
}
/** Lower case domains of the organisation's people; a domain belongs to one organisation. */
export function setDomains(db: Db, orgId: string, list: unknown): string[] {
  if (!getProvider(db, orgId)) refuse("set up the company sign-in first, then name its e-mail domains");
  if (!Array.isArray(list) || list.length > 200) refuse("domains must be a list of e-mail domains, such as acme.com");
  const clean = [...new Set((list as unknown[]).map((d) => (typeof d === "string" ? d.trim().toLowerCase().replace(/^@/, "") : "")))];
  for (const d of clean) if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(d)) refuse(`'${String(d).slice(0, 80)}' is not an e-mail domain; write it like acme.com`);
  for (const r of db.$client.query("select org_id, domains from sso_providers where org_id <> ?").all(orgId) as { org_id: string; domains: unknown }[]) {
    const held = domainsCell(r.domains), clash = held && clean.find((d) => held.includes(d));
    if (!held && clean.length) refuse("the e-mail domains of another organisation on this Hub could not be read, so no domain can be taken until its admin saves them again");
    if (clash) refuse(`${clash} already belongs to another organisation`);
  }
  db.$client.query("update sso_providers set domains = ? where org_id = ?").run(JSON.stringify(clean), orgId);
  return clean;
}
const everyDomain = (db: Db): { org: string; domains: string[] }[] => (db.$client.query("select org_id, domains from sso_providers order by org_id").all() as { org_id: string; domains: unknown }[]).map((r) => ({ org: r.org_id, domains: domainsCell(r.domains) ?? [] }));
/** True when any organisation named a domain: then the sign-in page asks for a work e-mail. */
export const domainsSet = (db: Db): boolean => everyDomain(db).some((r) => r.domains.length > 0);
const startUrl = (p: Provider): string => `${p.baseUrl}/auth/login?org=${encodeURIComponent(p.orgId)}`;
/** The sign-in an e-mail address belongs to, by its domain only; null for every other address. Nothing else of the address is read. */
export function discover(db: Db, email: string): string | null {
  const at = email.trim().toLowerCase().split("@"), domain = at.length === 2 ? at[1]! : "";
  const hit = domain ? everyDomain(db).find((r) => r.domains.includes(domain)) : undefined, p = hit && getProvider(db, hit.org);
  return p ? startUrl(p) : null;
}
/** The organisations that sign in through their company, with a name and where to start: what the sign-in page offers. */
export function companies(db: Db): { org: string; name: string; url: string }[] {
  const names = new Map(db.select({ id: orgs.id, name: orgs.name }).from(orgs).all().map((o) => [o.id, o.name]));
  return providerOrgs(db).flatMap((org) => { const p = getProvider(db, org); return p ? [{ org, name: names.get(org) ?? org, url: startUrl(p) }] : []; });
}
export const orgName = (db: Db, orgId: string): string => db.select({ n: orgs.name }).from(orgs).where(eq(orgs.id, orgId)).get()?.n ?? orgId;

// ---- sessions ----
/** How a sign-in was made: sso (the provider), or invite, link, setup (the Hub's own). The name of its token says it. */
export type How = "sso" | "invite" | "link" | "setup";
const HUB_MADE = ["invite", "link", "setup"] as const;
/** A sign-in of one person. The provider's keeps SESSION_MS. One the Hub made keeps it only where a provider keeps the people; with none it has no end by time, so
 *  a person who was invited can come back, and what ends it is signing out or an admin. */
export function openSession(db: Db, orgId: string, userId: string, how: How, at = new Date()): CreatedToken {
  const id = randomBytes(8).toString("hex");
  return createToken(db, { orgId, name: how === "sso" ? `signin-${id}` : `signin-${how}-${id}`, userId, ...(how === "sso" || getProvider(db, orgId) ? { expiresMs: SESSION_MS } : {}), at });
}
/** Gives an end to the sign-ins and connected computers that had none, from now on: the organisation has a provider. */
export function limitSessions(db: Db, orgId: string, at = new Date()): void {
  db.update(apiTokens).set({ expiresAt: new Date(at.getTime() + SESSION_MS).toISOString() })
    .where(and(eq(apiTokens.orgId, orgId), or(like(apiTokens.name, "signin-%"), like(apiTokens.name, "computer-%")), isNull(apiTokens.expiresAt), isNull(apiTokens.revokedAt))).run();
}
/** Ends the sign-ins of one person (user), or of every person (none), and the computers they connected. How many were ended. */
export function endSessions(db: Db, orgId: string, userId?: string, at = new Date()): number {
  const mine = [eq(apiTokens.orgId, orgId), isNull(apiTokens.revokedAt), or(like(apiTokens.name, "signin-%"), like(apiTokens.name, "computer-%"))!, ...(userId ? [eq(apiTokens.userId, userId)] : [])];
  return db.update(apiTokens).set({ revokedAt: at.toISOString() }).where(and(...mine)).returning().all().length;
}
/** Why this organisation may not require its provider now, or null. */
export function requireRefusal(db: Db, orgId: string): string | null {
  const p = getProvider(db, orgId);
  if (!p) return "this organisation has no live company sign-in";
  return goodTest(db, orgId, p) ? null : "test the company sign-in first: a good test of the settings that are live is needed before everyone is held to it";
}
/** Turns required on or off. On: ends every sign-in not made by the provider, and every connected computer. Returns how many ended. */
export function setRequired(db: Db, orgId: string, on: boolean, at = new Date()): number {
  if (on) { const no = requireRefusal(db, orgId); if (no) refuse(no); }
  else if (!getProvider(db, orgId)) return 0;
  db.$client.query("update sso_providers set required = ? where org_id = ?").run(on ? 1 : 0, orgId);
  if (!on) return 0;
  return db.update(apiTokens).set({ revokedAt: at.toISOString() }).where(and(eq(apiTokens.orgId, orgId), isNull(apiTokens.revokedAt), or(like(apiTokens.name, "computer-%"), ...HUB_MADE.map((h) => like(apiTokens.name, `signin-${h}-%`)))!)).returning().all().length;
}

/** Why a setting may not name this place for a secret, or null. A variable must read as a secret by its name: that is how Loki keeps it from the model
 *  sessions of runs this Hub starts, which inherit its environment (credential_env.ts). */
export function secretPlaceRefusal(ref: string): string | null {
  if (!/^(env:[A-Za-z_][A-Za-z0-9_]*|file:\/.+)$/.test(ref)) return "name where the secret is, env:NAME or file:/path, never the secret itself";
  return ref.startsWith("env:") && !secretShapedName(ref.slice(4), undefined) ? `${ref.slice(4)} does not read as a secret, so Loki would pass it on to model sessions; give the variable a name that ends in _SECRET, _TOKEN or _KEY` : null;
}
/** The client secret itself, read where the settings say it is, at the moment it is needed. */
export function readSecret(ref: string | null, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!ref) return undefined;
  const v = ref.startsWith("env:") ? env[ref.slice(4)] : readFileSync(ref.slice(5), "utf8").trim();
  return v || refuse(`the client secret is not at ${ref.startsWith("env:") ? ref : "the file the settings name"}`);
}

/** The strongest role the groups give, else the default; null when neither gives one. */
export function roleFor(p: Provider, groups: readonly string[]): GivenRole | null {
  if (p.unreadable) return null; // a group may have given less than the default, so neither is given
  const given = groups.map((g) => (Object.hasOwn(p.groupRoles, g) ? p.groupRoles[g] : undefined));
  return GIVEN_ROLES.find((r) => given.includes(r)) ?? p.defaultRole;
}
/** The names of the provisioned groups a member is in. */
export function groupsOf(db: Db, orgId: string, userId: string): string[] {
  return db.select({ n: teams.name }).from(teamMembers).innerJoin(teams, and(eq(teams.orgId, teamMembers.orgId), eq(teams.id, teamMembers.teamId)))
    .where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.userId, userId), eq(teams.provisioned, 1))).all().map((r) => r.n);
}
const roleNow = (db: Db, orgId: string, userId: string): string | null => db.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId))).get()?.r ?? null;
/** Gives a provisioned member the role their groups give now. An owner stays one, and without group roles a role an admin set stays. */
export function settleRole(db: Db, orgId: string, userId: string, groups: readonly string[] = groupsOf(db, orgId, userId)): string | null {
  const p = getProvider(db, orgId), now = roleNow(db, orgId, userId);
  if (now === "owner" || p?.unreadable || (now && (!p || Object.keys(p.groupRoles).length === 0))) return now;
  const role = p ? roleFor(p, groups) : "viewer";
  if (role) { setMembership(db, { orgId, userId, role }); takeBackInvites(db, orgId, userId); }
  else if (now) endMembership(db, orgId, userId, new Date());
  return role;
}
/** Ends a membership and every token of it at once, and keeps which groups the person is in, so access given back has the same role. */
function endMembership(db: Db, orgId: string, userId: string, at: Date): void {
  const kept = db.select().from(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.userId, userId))).all();
  removeMembership(db, { orgId, userId, at });
  takeBackInvites(db, orgId, userId, at);
  for (const k of kept) db.insert(teamMembers).values(k).onConflictDoNothing().run();
  // a transaction's handle keeps the connection on its session, not as $client
  endWork(db, orgId, userId, at, db.$client ?? (db as unknown as { session: { client: Db["$client"] } }).session.client);
}
/** True once the organisation has given its provider a token to keep people with: then only people the provider added may sign in. */
export const isProvisioned = (db: Db, orgId: string): boolean => !!db.select({ i: apiTokens.id }).from(apiTokens).where(and(eq(apiTokens.orgId, orgId), eq(apiTokens.role, "provisioner"), isNull(apiTokens.revokedAt))).limit(1).get();

/** Makes sure the person exists. What a provider calls them is that organisation's own (identities), so no organisation reads or renames another's people. */
function knowUser(db: Db, id: string, at: Date): void {
  db.insert(users).values({ id, email: null, name: null, createdAt: at.toISOString() }).onConflictDoNothing().run();
}
const calledBy = (u: { email?: string | null; name?: string | null }) => ({ ...(u.email ? { email: u.email.slice(0, 200) } : {}), ...(u.name ? { name: u.name.slice(0, 120) } : {}) });

// ---- Members an admin or the Hub's owner keeps ----
/** Gives a role, and lets back in a person who was removed. add: a person nobody knows yet is added; without it they are refused, so a typing mistake while
 *  changing a role never makes one. */
export function giveRole(db: Db, o: { orgId: string; userId: string; role: string; add?: boolean; at?: Date }): void {
  if (o.add) {
    if (!USER_ID.test(o.userId)) throw new TenancyError(`'${o.userId.slice(0, 80)}' cannot be a user name: use letters, digits and . _ @ + -`);
    knowUser(db, o.userId, o.at ?? new Date());
  }
  setMembership(db, o);
  takeBackInvites(db, o.orgId, o.userId, o.at);
  db.update(identities).set({ active: 1 }).where(and(eq(identities.orgId, o.orgId), eq(identities.userId, o.userId))).run();
}
const GIVES: Record<string, number> = { viewer: 1, member: 2, operator: 3, admin: 4, owner: 5 };
/** The highest role this person may invite someone to now: their own when they are an admin or owner, else none. */
const mayGive = (db: Db, orgId: string, userId: string): number => { const r = roleNow(db, orgId, userId); return r === "admin" || r === "owner" ? GIVES[r]! : 0; };
/** False when whoever made this invite or link (invited_by) was removed or lowered below what it gives: a person's role, or a service token that is revoked or
 *  ended (its name is never given to another). Asked when it is used, so every way a role changes is covered. The Hub's owner carries neither lead. */
export function inviterStill(db: Db, orgId: string, invitedBy: string, role: string): boolean {
  const tail = `@${orgId}`, gives = GIVES[role] ?? 9, lead = /^(user|service):/.exec(invitedBy)?.[1];
  if (!lead || !invitedBy.endsWith(tail)) return true;
  const who = invitedBy.slice(lead.length + 1, -tail.length);
  if (lead === "user") return gives <= mayGive(db, orgId, who);
  const t = db.select().from(apiTokens).where(and(eq(apiTokens.orgId, orgId), eq(apiTokens.name, who), isNull(apiTokens.userId), isNull(apiTokens.revokedAt))).get();
  return !!t && !(t.expiresAt && Date.parse(t.expiresAt) <= Date.now()) && (t.role === "admin" || t.role === "owner") && gives <= GIVES[t.role]!;
}
/** Takes back the open invites a person may no longer give, and the sign-in links for them once they are no member, so access given back later revives none. */
function takeBackInvites(db: Db, orgId: string, userId: string, at = new Date()): void {
  const open = db.select().from(orgInvites).where(and(eq(orgInvites.orgId, orgId), isNull(orgInvites.usedAt), isNull(orgInvites.revokedAt))).all();
  const gone = roleNow(db, orgId, userId) === null, by = `user:${userId}@${orgId}`;
  for (const r of open) if ((gone && r.forUser === userId) || (r.invitedBy === by && !inviterStill(db, orgId, by, r.role))) db.update(orgInvites).set({ revokedAt: at.toISOString() }).where(eq(orgInvites.id, r.id)).run();
}
/** Removes a member and keeps them out: signing in again gives no access until somebody gives a role, or the provider adds them again. */
export function dropMember(db: Db, o: { orgId: string; userId: string; at?: Date }): string[] | null {
  return db.transaction((t) => {
    const tx = t as unknown as Db, at = o.at ?? new Date(), stamp = at.toISOString();
    if (!removeMembership(tx, o)) return null;
    takeBackInvites(tx, o.orgId, o.userId, o.at);
    const out = { orgId: o.orgId, userId: o.userId, active: 0, updatedAt: stamp };
    tx.insert(identities).values({ ...out, subject: null, externalId: null, createdAt: stamp }).onConflictDoUpdate({ target: [identities.orgId, identities.userId], set: out }).run();
    return endWork(tx, o.orgId, o.userId, at, db.$client);
  });
}
/** True when the person is this organisation's already, or nobody's: an admin gives a role to no other organisation's person. */
export function mayTakeIn(db: Db, orgId: string, userId: string): boolean {
  const held = [...db.select({ o: memberships.orgId }).from(memberships).where(eq(memberships.userId, userId)).all(), ...db.select({ o: identities.orgId }).from(identities).where(eq(identities.userId, userId)).all()];
  return held.length === 0 || held.some((h) => h.o === orgId);
}

/** True when an invite may make this typed address: nobody of any organisation of this Hub holds it, active or not, and no company signs its domain in.
 *  A known person comes back by a sign-in link or the company sign-in, never by typing an address. */
export function newToHub(db: Db, email: string): boolean {
  const at = email.toLowerCase(), domain = at.slice(at.lastIndexOf("@") + 1);
  return !db.select({ u: memberships.userId }).from(memberships).where(sql`lower(${memberships.userId}) = ${at}`).get()
    && !db.select({ u: identities.userId }).from(identities).where(sql`lower(${identities.userId}) = ${at} or lower(${identities.email}) = ${at}`).get()
    // asked through db.all, which a transaction has too (everyDomain reads the client)
    // a list that cannot be read may name this domain, so no typed address is taken while one is damaged
    && !db.all<{ domains: unknown }>(sql`select domains from sso_providers`).some((r) => domainsCell(r.domains)?.includes(domain) ?? true);
}

export const SETTINGS_UNREADABLE = "the sign-in settings of this organisation could not be read, so nobody new is let in; ask an admin to save them again";
export interface Assertion { subject: string; email: string; name: string | null; groups: string[] }
/** Lets in the person a provider vouched for, or throws the reason in plain words. The person is known by the provider's own id for them once they have
 *  signed in; the address only decides who they are the first time. */
export function signIn(db: Db, orgId: string, who: Assertion, at = new Date()): { userId: string; role: string; session: CreatedToken } {
  const done = db.transaction((t) => {
    const tx = t as unknown as Db, p = getProvider(tx, orgId) ?? refuse("this organisation has no sign-in set up"), subject = `${p.issuer}|${who.subject}`, stamp = at.toISOString();
    if (!who.subject) refuse("the identity provider named nobody");
    const known = tx.select().from(identities).where(and(eq(identities.orgId, orgId), eq(identities.subject, subject))).get();
    const userId = known?.userId ?? who.email.trim().toLowerCase();
    if (!USER_ID.test(userId)) refuse("the identity provider sent no usable email address");
    const row = known ?? tx.select().from(identities).where(and(eq(identities.orgId, orgId), eq(identities.userId, userId))).get();
    if (!row && isProvisioned(tx, orgId)) refuse(`${userId} has not been given access by the identity provider`);
    if (row && row.active !== 1) refuse(`${userId} no longer has access to this organisation`);
    if (row?.subject && row.subject !== subject) refuse(`${userId} already signs in with another account of the identity provider`);
    if (!row && roleNow(tx, orgId, userId) === "owner") refuse(`${userId} is an owner of this organisation; an owner's sign-in is linked by the Hub's owner`);
    knowUser(tx, userId, at);
    if (row) tx.update(identities).set({ subject, updatedAt: stamp, ...calledBy(who) }).where(and(eq(identities.orgId, orgId), eq(identities.userId, userId))).run();
    else tx.insert(identities).values({ orgId, userId, subject, externalId: null, active: 1, createdAt: stamp, updatedAt: stamp, ...calledBy(who) }).run();
    const role = settleRole(tx, orgId, userId, [...new Set([...who.groups, ...groupsOf(tx, orgId, userId)])]);
    if (!role) return { userId, role, session: null }; // kept: a person whose groups give nothing any more has just lost the access they had
    tx.delete(apiTokens).where(and(eq(apiTokens.orgId, orgId), eq(apiTokens.userId, userId), like(apiTokens.name, "signin-%"), isNotNull(apiTokens.expiresAt), lt(apiTokens.expiresAt, stamp))).run();
    return { userId, role, session: createToken(tx, { orgId, name: `signin-${randomBytes(8).toString("hex")}`, userId, expiresMs: SESSION_MS, at }) };
  });
  if (!done.role || !done.session) return refuse(getProvider(db, orgId)?.unreadable ? SETTINGS_UNREADABLE : `${done.userId} is in no group that has a role in this organisation`);
  return { userId: done.userId, role: done.role, session: done.session };
}

// ---- Members the provider keeps (SCIM) ----
export interface Person { userId: string; externalId: string | null; active: boolean; email: string | null; name: string | null; createdAt: string; updatedAt: string }
export function listPeople(db: Db, orgId: string): Person[] {
  return db.select().from(identities).where(eq(identities.orgId, orgId)).orderBy(identities.userId).all()
    .map((r) => ({ userId: r.userId, externalId: r.externalId, active: r.active === 1, email: r.email, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt }));
}
export const getPerson = (db: Db, orgId: string, userId: string): Person | null => listPeople(db, orgId).find((p) => p.userId === userId) ?? null;
/** Adds or changes one member. active false ends their access at once (membership and every token); true gives it back with the role of their groups. */
export function putPerson(db: Db, orgId: string, p: { userId: string; externalId?: string | null; email?: string | null; name?: string | null; active: boolean }, at = new Date()): Person {
  if (!USER_ID.test(p.userId)) refuse("userName must be 1 to 128 of A-Z a-z 0-9 . _ @ + -");
  db.transaction((t) => {
    const tx = t as unknown as Db, stamp = at.toISOString(), was = tx.select().from(identities).where(and(eq(identities.orgId, orgId), eq(identities.userId, p.userId))).get();
    if (!was && roleNow(tx, orgId, p.userId) === "owner") refuse(`${p.userId} is an owner of this organisation and is not the identity provider's to keep`);
    knowUser(tx, p.userId, at);
    const row = { orgId, userId: p.userId, externalId: p.externalId === undefined ? was?.externalId ?? null : p.externalId, active: p.active ? 1 : 0, updatedAt: stamp, ...calledBy(p) };
    if (was) tx.update(identities).set(row).where(and(eq(identities.orgId, orgId), eq(identities.userId, p.userId))).run();
    else tx.insert(identities).values({ ...row, subject: null, createdAt: stamp }).run();
    if (p.active) settleRole(tx, orgId, p.userId);
    else endAccess(tx, orgId, p.userId, at);
  });
  return getPerson(db, orgId, p.userId)!;
}
/** Ends a member's access; an owner is never removed this way. */
function endAccess(db: Db, orgId: string, userId: string, at: Date): void {
  if (roleNow(db, orgId, userId) === "owner") refuse(`${userId} is an owner of this organisation`);
  endMembership(db, orgId, userId, at);
}
const ACCESS_ENDED = "The person who asked for this, or ran it, no longer has access, and it could not be cancelled. Check what it already did, then cancel it.";
/** Cancels the open work of a person who is losing access. Access ends whatever happens: what cannot be cancelled is held, its runner refused, and returned. */
function endWork(db: Db, orgId: string, userId: string, at: Date, sqlite: Db["$client"]): string[] {
  if (!hasTable(sqlite, "queue_items")) return [];
  // Only pre-migration stores need the audit fallback. The worker name is caller supplied.
  const actor = hasColumn(sqlite, "queue_items", "lease_actor") ? "q.lease_actor"
    : "(select actor from actions where kind = 'queue.lease' and target = q.id order by id desc limit 1)";
  const items = sqlite.query(`select q.id from queue_items q
    where q.org_id = ? and q.state in ('queued', 'leased') and (
      json_extract(case when json_valid(q.request) then q.request end, '$.by') = ? or (q.state = 'leased' and ${actor} = ?)
    )`).all(orgId, userId, `user:${userId}@${orgId}`) as { id: string }[];
  if (!items.length) return [];
  const { cancel } = require("../server/routes/queue.ts") as typeof import("../server/routes/queue.ts");
  const stamp = at.toISOString(), endings = hasColumn(sqlite, "queue_items", "held_reason"), kept: string[] = [];
  for (const { id } of items) {
    // A cancel that is refused or fails changes nothing about the access: the item is held below.
    try { cancel(sqlite, id, { now: at }); } catch { /* read back next */ }
    const left = sqlite.query(`select state, ${endings ? "held_reason" : "null as held_reason"} from queue_items where id = ?`).get(id) as { state: string; held_reason: string | null };
    if (left.state !== "queued" && left.state !== "leased") continue;
    kept.push(id);
    if (left.state === "queued" && left.held_reason !== null) continue; // already held, for this or a stronger reason
    if (!endings) {
      sqlite.query("update queue_items set state = 'failed', lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, last_error = ? where id = ?").run(stamp, stamp, ACCESS_ENDED, id);
      continue;
    }
    const held = sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, updated_at = ?, held_reason = ? || " + OLD_LEASE + ", held_cause = 'unknown_act', held_at = ? where id = ? returning held_reason")
      .get(stamp, ACCESS_ENDED, stamp, id) as { held_reason: string };
    db.insert(actions).values({ ts: stamp, actor: "service:tenancy", orgId, kind: "queue.hold", target: id, result: "held", detail: JSON.stringify({ cause: "unknown_act", reason: held.held_reason }) }).run();
  }
  return kept;
}
export function removePerson(db: Db, orgId: string, userId: string, at = new Date()): boolean {
  return db.transaction((t) => {
    const tx = t as unknown as Db;
    if (!getPerson(tx, orgId, userId)) return false;
    endAccess(tx, orgId, userId, at);
    tx.delete(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.userId, userId))).run();
    tx.delete(identities).where(and(eq(identities.orgId, orgId), eq(identities.userId, userId))).run();
    return true;
  });
}
export interface Group { id: string; name: string; members: string[]; createdAt: string }
export function listGroups(db: Db, orgId: string): Group[] {
  const ms = db.select().from(teamMembers).where(eq(teamMembers.orgId, orgId)).orderBy(teamMembers.userId).all();
  return db.select().from(teams).where(and(eq(teams.orgId, orgId), eq(teams.provisioned, 1))).orderBy(teams.id).all()
    .map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt, members: ms.filter((m) => m.teamId === t.id).map((m) => m.userId) }));
}
/** Creates a group (id null) or replaces its name and members, then settles the role of everyone who was or is in it. Null: no such group. */
export function putGroup(db: Db, orgId: string, id: string | null, g: { name: string; members: string[] }, at = new Date()): Group | null {
  if (!g.name || g.name.length > 200) refuse("displayName must be 1 to 200 characters");
  return db.transaction((t) => {
    const tx = t as unknown as Db, all = listGroups(tx, orgId), was = id ? all.find((x) => x.id === id) : undefined;
    if (id && !was) return null;
    if (all.some((x) => x.name === g.name && x.id !== id)) refuse(`a group named ${g.name} already exists`);
    const key = id ?? `g-${randomBytes(6).toString("hex")}`, known = new Set(listPeople(tx, orgId).map((p) => p.userId)), wanted = [...new Set(g.members)];
    const missing = wanted.find((m) => !known.has(m)); if (missing) refuse(`${missing} is not a member the identity provider has added`);
    if (was) tx.update(teams).set({ name: g.name }).where(and(eq(teams.orgId, orgId), eq(teams.id, key))).run();
    else tx.insert(teams).values({ orgId, id: key, name: g.name, createdAt: at.toISOString(), provisioned: 1 }).run();
    tx.delete(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.teamId, key))).run();
    for (const userId of wanted) tx.insert(teamMembers).values({ orgId, teamId: key, userId }).run();
    for (const userId of was?.members ?? []) if (!wanted.includes(userId)) withdrawConsent(tx, orgId, userId, `removed from group ${g.name}`, at);
    // leaving needs no call: heldTo reads team_members
    for (const userId of wanted) if (!was?.members.includes(userId)) teamJoined(tx, orgId, key, userId, "identity provider");
    settleAll(tx, orgId, [...(was?.members ?? []), ...wanted]);
    return listGroups(tx, orgId).find((x) => x.id === key)!;
  });
}
export function removeGroup(db: Db, orgId: string, id: string): boolean {
  return db.transaction((t) => {
    const tx = t as unknown as Db, was = listGroups(tx, orgId).find((x) => x.id === id);
    if (!was) return false;
    tx.delete(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.teamId, id))).run();
    tx.delete(teams).where(and(eq(teams.orgId, orgId), eq(teams.id, id))).run();
    for (const userId of was.members) withdrawConsent(tx, orgId, userId, `group ${was.name} removed`);
    settleAll(tx, orgId, was.members);
    return true;
  });
}
function settleAll(db: Db, orgId: string, people: string[]): void {
  const ids = [...new Set(people)];
  if (!ids.length) return;
  for (const p of db.select().from(identities).where(and(eq(identities.orgId, orgId), inArray(identities.userId, ids), eq(identities.active, 1))).all()) settleRole(db, orgId, p.userId);
}
