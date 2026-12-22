// People who come from an identity provider (#860): each organisation's sign-in settings, what the provider calls each member, and the session a
// sign-in gets. New file: tenancy.ts owns organisations, roles and tokens; nothing owned the provider side. routes/sso.ts and routes/scim.ts call it.
//
// A session is an API token of the person's own that ends after SESSION_MS, so every rule of a token holds for it: its scopes are its role's at the
// moment of each request, and a removed or deactivated member's stops at once.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, inArray, isNotNull, isNull, like, lt } from "drizzle-orm";
import { secretShapedName } from "../../../../loki-ts/src/util/credential_env.ts";
import type { Db } from "./migrate.ts";
import { apiTokens, identities, memberships, ssoProviders, teamMembers, teams, users } from "./schema.ts";
import { createToken, removeMembership, setMembership, TenancyError, USER_ID, type CreatedToken } from "./tenancy.ts";

export const SESSION_MS = 12 * 3_600_000;
/** The roles a provider can give, strongest first. Owner is never one: only the Hub's owner makes an owner. */
export const GIVEN_ROLES = ["admin", "operator", "member", "viewer"] as const;
type GivenRole = (typeof GIVEN_ROLES)[number];
const isGiven = (r: unknown): r is GivenRole => (GIVEN_ROLES as readonly unknown[]).includes(r);

export interface Provider { orgId: string; kind: "oidc" | "saml"; issuer: string; clientId: string | null; secretRef: string | null; ssoUrl: string | null; idpCert: string | null; baseUrl: string; defaultRole: GivenRole | null; groupClaim: string; groupRoles: Record<string, GivenRole> }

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

export function getProvider(db: Db, orgId: string): Provider | null {
  const r = db.select().from(ssoProviders).where(eq(ssoProviders.orgId, orgId)).get();
  if (!r) return null;
  const roles = JSON.parse(r.groupRoles) as Record<string, unknown>;
  return { ...r, kind: r.kind === "saml" ? "saml" : "oidc", defaultRole: isGiven(r.defaultRole) ? r.defaultRole : null, groupRoles: Object.fromEntries(Object.entries(roles).filter((x): x is [string, GivenRole] => isGiven(x[1]))) };
}
export const providerOrgs = (db: Db): string[] => db.select({ o: ssoProviders.orgId }).from(ssoProviders).orderBy(ssoProviders.orgId).all().map((r) => r.o);
export const removeProvider = (db: Db, orgId: string): boolean => db.delete(ssoProviders).where(eq(ssoProviders.orgId, orgId)).returning().all().length > 0;

export interface ProviderIn { kind?: unknown; issuer?: unknown; client_id?: unknown; client_secret?: unknown; sso_url?: unknown; idp_cert?: unknown; base_url?: unknown; default_role?: unknown; group_claim?: unknown; group_roles?: unknown }
/** Checks and saves one organisation's provider. client_secret is a place (env:NAME or file:/path); a secret itself is refused, so none is stored. */
export function setProvider(db: Db, orgId: string, b: ProviderIn, at = new Date()): Provider {
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const kind = b.kind === "saml" ? "saml" : b.kind === "oidc" ? "oidc" : refuse("kind must be oidc or saml");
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
  db.insert(ssoProviders).values(row).onConflictDoUpdate({ target: ssoProviders.orgId, set: row }).run();
  return getProvider(db, orgId)!;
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
  if (now === "owner" || (now && (!p || Object.keys(p.groupRoles).length === 0))) return now;
  const role = p ? roleFor(p, groups) : "viewer";
  if (role) setMembership(db, { orgId, userId, role });
  else if (now) endMembership(db, orgId, userId, new Date());
  return role;
}
/** Ends a membership and every token of it at once, and keeps which groups the person is in, so access given back has the same role. */
function endMembership(db: Db, orgId: string, userId: string, at: Date): void {
  const kept = db.select().from(teamMembers).where(and(eq(teamMembers.orgId, orgId), eq(teamMembers.userId, userId))).all();
  removeMembership(db, { orgId, userId, at });
  for (const k of kept) db.insert(teamMembers).values(k).onConflictDoNothing().run();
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
  db.update(identities).set({ active: 1 }).where(and(eq(identities.orgId, o.orgId), eq(identities.userId, o.userId))).run();
}
/** Removes a member and keeps them out: signing in again gives no access until somebody gives a role, or the provider adds them again. */
export function dropMember(db: Db, o: { orgId: string; userId: string; at?: Date }): boolean {
  return db.transaction((t) => {
    const tx = t as unknown as Db, stamp = (o.at ?? new Date()).toISOString();
    if (!removeMembership(tx, o)) return false;
    const out = { orgId: o.orgId, userId: o.userId, active: 0, updatedAt: stamp };
    tx.insert(identities).values({ ...out, subject: null, externalId: null, createdAt: stamp }).onConflictDoUpdate({ target: [identities.orgId, identities.userId], set: out }).run();
    return true;
  });
}
/** True when the person is this organisation's already, or nobody's: an admin gives a role to no other organisation's person. */
export function mayTakeIn(db: Db, orgId: string, userId: string): boolean {
  const held = [...db.select({ o: memberships.orgId }).from(memberships).where(eq(memberships.userId, userId)).all(), ...db.select({ o: identities.orgId }).from(identities).where(eq(identities.userId, userId)).all()];
  return held.length === 0 || held.some((h) => h.o === orgId);
}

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
  if (!done.role || !done.session) return refuse(`${done.userId} is in no group that has a role in this organisation`);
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
    settleAll(tx, orgId, was.members);
    return true;
  });
}
function settleAll(db: Db, orgId: string, people: string[]): void {
  const ids = [...new Set(people)];
  if (!ids.length) return;
  for (const p of db.select().from(identities).where(and(eq(identities.orgId, orgId), inArray(identities.userId, ids), eq(identities.active, 1))).all()) settleRole(db, orgId, p.userId);
}
