// Signing in through an organisation's identity provider, OIDC or SAML (#860). New file: auth.ts checks tokens; nothing turned a provider's answer into
// one. The protocols are openid-client's and node-saml's, both maintained: this file starts a sign-in, hands the answer to them, and gives the person
// they vouch for a session (db/people.ts signIn). The session reaches the page the way a sign-in link's token does (auth.ts signedInPage).
//
// A sign-in is one row of sso_requests, used once and gone after ten minutes. The browser holds its name in a cookie; the provider carries only the
// hash of it, so an answer that arrives in another browser, twice, or late is refused.
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml";
import * as oidc from "openid-client";
import type { Db } from "../../db/migrate.ts";
import { checkProvider, companies, discover, domainsOf, draftOf, draftProvider, dropMember, endSessions, getProvider, GIVEN_ROLES, giveRole, inviterStill, isProvisioned, isRequired, lastTest, mayTakeIn, newToHub, openSession, orgName, printOf, providerOrgs, readSecret, removeProvider, requireRefusal, roleFor, saveDraft, saveTest, setDomains, setProvider, setRequired, signIn, SETTINGS_UNREADABLE, turnOn, unreadableSettings, type Assertion, type Provider, type ProviderIn, type Tested } from "../../db/people.ts";
import { apiTokens, hubBrowsers, memberships, orgInvites, orgs, ssoRequests, teamRepos, teams, users, runs } from "../../db/schema.ts";
import { addProjectRepos, createOrg, createUser, digestEqual, listMembers, listOrgs, outsideItem, ownerOrg, setMembership, tenantOf, TenancyError, tokenScopesNow, USER_ID, leftByPerson, leftByRepos, orgRepos, saveWorkspaceOrgs, storeWorkspaceOrgs, ONE_PLACE, regionPin, regionRefusal, setRegionPin } from "../../db/tenancy.ts";
import { getRetention, setRetention } from "../../db/prune.ts";
import { audit, recordAction } from "../audit.ts";
import { cameTo, hubAddress, mayMakeSignIn } from "./door.ts";
import { checkCaps, itemRun, mayHold, settlePlanning, listCaps, memberNames, ownerMember, releaseReservation, setCap, spent, unmatchedSpent } from "../../db/caps.ts";
import { heldTo, holdTo } from "../../db/company.ts";
import { listEndpoints, policyFor, setCheckerCount, setEndpoint } from "../../db/endpoints.ts";
import { actorLabel, currentActor, signedInPage } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { stopRepoScan } from "./org_ready.ts";

const COOKIE = "loki_sign_in", REQUEST_MS = 600_000, MAX_ANSWER = 512_000;
const hash = (v: string): string => createHash("sha256").update(v).digest("base64url");
type Started = { to: string; verifier?: string; nonce?: string; samlId?: string; test?: { by: string; sha: string; /** the address of the page that asked, where the person goes back to */ back: string } };

// ---- one sign-in ----
function save(db: Db, id: string, orgId: string, data: Started): void {
  const now = Date.now();
  db.delete(ssoRequests).where(lt(ssoRequests.expiresAt, new Date(now).toISOString())).run();
  db.insert(ssoRequests).values({ id, orgId, data: JSON.stringify(data), expiresAt: new Date(now + REQUEST_MS).toISOString() }).run();
}
/** A sign-in as it was stored, or null when the stored row is not one any more: it is then ended, like one that is too old. */
function startedOf(raw: string): Started | null {
  try {
    const d = JSON.parse(raw) as Started | null, t = d?.test;
    return d && typeof d === "object" && typeof d.to === "string" && (t === undefined || (!!t && typeof t.by === "string" && typeof t.sha === "string" && typeof t.back === "string")) ? d : null;
  } catch { return null; }
}
/** The sign-in this browser started and the provider answers for, taken so it can never be used again; null when it is not one. */
function take(c: Context, db: Db, state: string | undefined): { orgId: string; data: Started } | null {
  const mine = getCookie(c, COOKIE);
  if (!state || !mine || hash(mine) !== state) return null;
  const row = db.delete(ssoRequests).where(and(eq(ssoRequests.id, state), gt(ssoRequests.expiresAt, new Date().toISOString()))).returning().get();
  const data = row ? startedOf(row.data) : null;
  return row && data ? { orgId: row.orgId, data } : null;
}

const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : Array.isArray(v) ? textOf(v[0]) : null);
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((x): x is string => typeof x === "string" && x !== "");

/** Every failure a browser meets goes to the sign-in page of the app, which says it in its own words: /#signin?why=<code>&detail=<reason>&to=<page>. */
function back(c: Context, why: "ended" | "invite_used" | "sso_failed" | "sso_old" | "not_allowed" | "setup", detail = "", to = ""): Response {
  const q = new URLSearchParams({ why }); if (detail) q.set("detail", detail.slice(0, 300)); if (to) q.set("to", to.slice(0, 1500));
  return c.redirect(`/#signin?${q.toString()}`, 302);
}
/** What went wrong with a provider's answer, in a plain sentence; the raw text stays with it as detail. */
function plain(e: unknown): { why: string; detail: string } {
  if (e instanceof TenancyError) return { why: /usable email/.test(e.message) ? "the answer names no e-mail address" : e.message, detail: e.message };
  const err = e as { message?: string; error?: string; error_description?: string; cause?: { message?: string; code?: string } }, detail = (err.message ?? String(e)).split("\n")[0]!.slice(0, 300);
  const hay = `${err.error ?? ""} ${err.error_description ?? ""} ${err.message ?? ""} ${err.cause?.message ?? ""} ${err.cause?.code ?? ""}`.toLowerCase();
  const why = /userinfo_endpoint/.test(hay) ? "the answer names no e-mail address" // it carries none, and the provider names no place to ask for it
    : /redirect_uri|redirect uri|redirect address/.test(hay) ? "the redirect address is not registered at the provider"
    : /invalid_client|unauthorized_client|client authentication|invalid client|client secret|invalid_grant/.test(hay) ? "the client secret is wrong"
    : /signature|certificate|\bcert\b/.test(hay) ? "the certificate does not match"
    : /notbefore|notonorafter|not yet valid|expired|clock|"(exp|iat|nbf)"|timestamp/.test(hay) ? "the clocks are too far apart"
    : /fetch failed|econn|enotfound|etimedout|timeout|network|discovery|getaddrinfo|eai_again|socket|abort|unable to connect|connect/.test(hay) ? "the provider was not reached"
    : "the identity provider's answer was not accepted";
  return { why, detail };
}
const readJson = async (c: Context): Promise<Record<string, unknown> | null> => {
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const t = await c.req.text();
  try { const v: unknown = t.length > 50_000 ? null : JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
};

// ---- OIDC ----
async function oidcConfig(p: Provider): Promise<oidc.Configuration> {
  const issuer = new URL(p.issuer), secret = readSecret(p.secretRef);
  const execute = [oidc.enableNonRepudiationChecks, ...(issuer.protocol === "http:" ? [oidc.allowInsecureRequests] : [])]; // http only ever names this machine (people.ts address)
  return oidc.discovery(issuer, p.clientId!, undefined, secret ? oidc.ClientSecretBasic(secret) : oidc.None(), { execute, timeout: 10 });
}
const oidcCallback = (p: Provider): string => `${p.baseUrl}/auth/oidc/callback`;
async function oidcAnswer(p: Provider, url: URL, started: Started, state: string): Promise<Assertion> {
  const config = await oidcConfig(p);
  const tokens = await oidc.authorizationCodeGrant(config, new URL(`${oidcCallback(p)}${url.search}`), { pkceCodeVerifier: started.verifier, expectedState: state, expectedNonce: started.nonce, idTokenExpected: true });
  const claims = tokens.claims()!;
  // some providers put the address in the user info only
  const info: Record<string, unknown> = claims.email === undefined ? { ...await oidc.fetchUserInfo(config, tokens.access_token, claims.sub), ...claims } : claims;
  // some providers send the word, not the value
  if (String(info.email_verified) === "false") throw new TenancyError("the identity provider says this email address is not verified");
  return { subject: claims.sub, email: textOf(info.email) ?? "", name: textOf(info.name), groups: listOf(info[p.groupClaim]) };
}

// ---- SAML ----
const samlEntity = (p: Provider): string => `${p.baseUrl}/auth/saml/${p.orgId}/metadata`;
/** node-saml for one organisation. The id of its request is kept with the sign-in, and only an answer to that id is accepted. */
function saml(p: Provider, kept: { id?: string } = {}): SAML {
  return new SAML({
    issuer: samlEntity(p), audience: samlEntity(p), callbackUrl: `${p.baseUrl}/auth/saml/${p.orgId}/acs`, entryPoint: p.ssoUrl!, idpIssuer: p.issuer, idpCert: p.idpCert!,
    wantAssertionsSigned: true, wantAuthnResponseSigned: false, identifierFormat: null, disableRequestedAuthnContext: true, acceptedClockSkewMs: 60_000, maxAssertionAgeMs: REQUEST_MS,
    validateInResponseTo: ValidateInResponseTo.always, requestIdExpirationPeriodMs: REQUEST_MS,
    cacheProvider: {
      saveAsync: async (key) => { kept.id = key; return { value: new Date().toISOString(), createdAt: Date.now() }; },
      getAsync: async (key) => (key === kept.id ? new Date().toISOString() : null),
      removeAsync: async (key) => { if (key === kept.id) kept.id = undefined; return key; },
    },
  });
}
async function samlAnswer(p: Provider, response: string, started: Started): Promise<Assertion> {
  const { profile } = await saml(p, { id: started.samlId }).validatePostResponseAsync({ SAMLResponse: response });
  if (!profile?.nameID) throw new TenancyError("the identity provider named nobody");
  const at = profile as unknown as Record<string, unknown>;
  const email = textOf(at.email) ?? textOf(at.mail) ?? textOf(at["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"]) ?? textOf(at["urn:oid:0.9.2342.19200300.100.1.3"]) ?? profile.nameID;
  const name = textOf(at.displayName) ?? textOf(at.name) ?? textOf(at["http://schemas.microsoft.com/identity/claims/displayname"]);
  return { subject: profile.nameID, email, name, groups: listOf(at[p.groupClaim]) };
}


// ---- an invite link, made in the Hub where the company has no sign-in (S11) ----
// The link carries the secret; the store keeps only its sha256. One use (the update that sets used_at wins), a role at or below the inviter's own, and
// an end the inviter chooses and sees. Taken back by the person who made it or any admin of the organisation. Every step is in the audit list.
const RANK: Record<string, number> = { viewer: 1, member: 2, operator: 3, admin: 4, owner: 5 };
const LIMITED = "a connected computer, or a token limited to less than its role, makes no invite or sign-in link; use your own sign-in";
const DEFAULT_INVITE_HOURS = 72, MAX_INVITE_HOURS = 720;
const sha = (v: string): string => createHash("sha256").update(v).digest("hex");
const INVITE = /^([0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
type Invite = typeof orgInvites.$inferSelect;
const inviteState = (r: Invite, now: number): "open" | "used" | "taken back" | "ended" => r.usedAt ? "used" : r.revokedAt ? "taken back" : Date.parse(r.expiresAt) <= now ? "ended" : "open";
/** The person a row is a sign-in link for (migration 0040, org_invites.for_user), or null for an invite. */
const forUser = (db: Db, id: string): string | null => (db.$client.query("select for_user from org_invites where id = ?").get(id) as { for_user: string | null } | null)?.for_user ?? null;
/** The invite (link false) or the member's sign-in link (link true) a token names when its secret is right, else null. The comparison is constant time. */
function inviteOf(db: Db, token: string, link = false): Invite | null {
  const m = INVITE.exec(token);
  const row = m ? db.select().from(orgInvites).where(eq(orgInvites.id, m[1]!)).get() : undefined;
  const ok = digestEqual(sha(m?.[2] ?? ""), row?.secretSha256 ?? "0".repeat(64));
  return m && row && ok && (forUser(db, row.id) !== null) === link ? row : null;
}
/** Why an invite cannot be used in this organisation now, in plain words, or null. */
function inviteRefusal(db: Db, org: string): string | null {
  if (!db.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, org)).get()) return "This organisation is not on this Hub any more.";
  if (getProvider(db, org) || isProvisioned(db, org)) return "This organisation signs people in through its company, so people are added there.";
  return null;
}

export function mount(ctx: RouteCtx): void {
  if (!ctx.tenancy) return;
  const { app, db } = ctx;
  mountPages(app, db);

  // ---- settings and people, for the Hub's pages ----
  const orgHere = (): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ownerOrg(db) ?? ""; };
  const orgAsked = (c: Context): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : c.req.query("org") || orgHere(); };
  const json = readJson;
  /** Runs a change to people or settings, writes its audit row, and answers a refusal in plain words. */
  const change = (c: Context, kind: string, org: string, target: string, f: () => unknown): Response => {
    try {
      const out = f();
      audit(db, { kind, target, result: "ok", org });
      return c.json({ ok: true, org, ...(out && typeof out === "object" ? out : {}) });
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { kind, target, result: "refused", detail: e.message, org });
      return c.json({ error: e.message, code: "refused" }, 400);
    }
  };
  /** the address people reach this Hub at, when it has one beyond this computer: what a provider should send them back to */
  const reach = (c: Context): string | null => { const at = hubAddress(ctx, c); return at.here ? null : at.url; };
  const shown = (c: Context, org: string) => {
    const p = getProvider(db, org), lost = unreadableSettings(db, org);
    return {
      unreadable: lost.length ? `These sign-in settings could not be read: ${lost.join(", ")}. Nobody gets more access because of it. Fill them in and save them again.` : null,
      org, org_name: orgName(db, org), hub_address: reach(c), enabled: !!p, domains: domainsOf(db, org), required: isRequired(db, org), draft: draftOf(db, org), last_test: lastTest(db, org),
      provider: p ? { kind: p.kind, issuer: p.issuer, client_id: p.clientId, client_secret: p.secretRef, sso_url: p.ssoUrl, base_url: p.baseUrl, default_role: p.defaultRole, group_claim: p.groupClaim, group_roles: p.groupRoles, sign_in_url: `${p.baseUrl}/auth/login?org=${p.orgId}`, ...(p.kind === "oidc" ? { redirect_uri: oidcCallback(p) } : { metadata_url: samlEntity(p), acs_url: `${p.baseUrl}/auth/saml/${p.orgId}/acs` }) } : null,
    };
  };
  app.get("/v1/org/sign-in", (c) => c.json(shown(c, orgAsked(c))));
  // With a provider live, new settings wait as a draft until a test sign-in has passed. With none yet they go live as they are saved, unless wait is true (the
  // Hub's own page sends it), which keeps them as a draft too. domains and required apply at once. required goes last: it ends sign-ins, so nothing else may refuse after it.
  app.put("/v1/org/sign-in", async (c) => {
    const b = await json(c), org = orgAsked(c);
    if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const { required, domains, wait, expected, ...settings } = b, hasSettings = Object.keys(settings).length > 0, only = !hasSettings && domains === undefined;
    if (settings.kind === "saml" && !settings.idp_cert) settings.idp_cert = draftOf(db, org)?.idp_cert ?? getProvider(db, org)?.idpCert ?? undefined; // left empty: the one that is saved
    if (required !== undefined && typeof required !== "boolean") return c.json({ error: "required is true or false", code: "refused" }, 400);
    const kind = only ? "sign_in.required" : "sign_in.set";
    const save = (): Response => change(c, kind, org, org, () => {
      if (required === true && required !== isRequired(db, org)) { const no = requireRefusal(db, org); if (no) throw new TenancyError(no); }
      // live settings that cannot be read let nobody new in, so there is nothing to keep live while the new ones wait: saving mends them at once
      const live = getProvider(db, org);
      if (hasSettings) { if (!live?.unreadable && (wait === true || live)) saveDraft(db, org, settings as ProviderIn); else setProvider(db, org, settings as ProviderIn); }
      if (domains !== undefined) setDomains(db, org, domains);
      if (required !== undefined && required !== isRequired(db, org)) {
        const ended = setRequired(db, org, required);
        if (!only) audit(db, { kind: "sign_in.required", target: org, result: "ok", detail: required ? `required, ${ended} other sign-ins ended` : "not required", org });
      }
      return shown(c, org);
    });
    if (expected === undefined) return save();
    // optional `expected`: the settings the caller read. Checked under the write lock, so another admin's change since is not overwritten.
    return db.$client.transaction((): Response => {
      const read = (v: unknown) => { const s = (v ?? {}) as Partial<ReturnType<typeof shown>>; return JSON.parse(JSON.stringify([s.provider ?? null, s.draft ?? null, s.domains ?? [], s.required ?? false])) as unknown; };
      const current = shown(c, org);
      if (isDeepStrictEqual(read(current), read(expected))) return save();
      const why = "These sign-in settings changed since you read them, so nothing was saved.";
      audit(db, { kind, target: org, result: "refused", detail: why, org });
      return c.json({ error: why, code: "changed", current }, 409);
    }).immediate();
  });
  // A test sign-in of the settings waiting (or the live ones): the same flow, no session made, the result kept for the page and for turning them on.
  app.post("/v1/org/sign-in/test", (c) => {
    const org = orgAsked(c), p = draftProvider(db, org) ?? getProvider(db, org);
    if (!p) return c.json({ error: "set up the company sign-in first", code: "refused" }, 400);
    const ticket = randomBytes(24).toString("base64url"), data: Started = { to: "", test: { by: actorLabel(), sha: printOf(p), back: cameTo(c) } };
    save(db, `test-${hash(ticket)}`, org, data);
    return c.json({ ok: true, org, url: `${p.baseUrl}/auth/test/${ticket}` }); // at the address the provider answers to: the browser's cookie of this sign-in belongs to it
  });
  app.post("/v1/org/sign-in/on", (c) => {
    const org = orgAsked(c);
    return change(c, "sign_in.on", org, org, () => { turnOn(db, org); return shown(c, org); });
  });
  app.delete("/v1/org/sign-in", (c) => { const org = orgAsked(c); return change(c, "sign_in.remove", org, org, () => { if (!removeProvider(db, org)) throw new TenancyError("this organisation has no sign-in set up"); }); });
  // An admin gives and takes roles; only the Hub's owner makes or removes an owner, or gives a role made for a service (worker, intake, provisioner): those
  // hold scopes no admin has, and a person given one would sign in with them.
  const membershipRole = (org: string, user: string): string | null =>
    db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.orgId, org), eq(memberships.userId, user))).get()?.role ?? null;
  const ownersOnly = (org: string, user: string, role: string | null): void => {
    const a = currentActor(), now = membershipRole(org, user);
    if (a && a.kind !== "owner" && (role === "owner" || now === "owner")) throw new TenancyError("only the Hub's owner makes or changes an owner");
    if (a && a.kind !== "owner" && role !== null && !(GIVEN_ROLES as readonly string[]).includes(role)) throw new TenancyError(`role must be one of ${GIVEN_ROLES.join(", ")}`);
    if (a && a.kind !== "owner" && !mayTakeIn(db, org, user)) throw new TenancyError(`no user ${user}`); // another organisation's person, answered as one nobody knows
    const leads = (r: string | null | undefined): boolean => r === "admin" || r === "owner";
    if (a && a.kind !== "owner" && a.userId === user && leads(now) && !leads(role) && !ctx.sqlite!.query("select 1 from memberships where org_id = ? and user_id <> ? and role in ('admin', 'owner') limit 1").get(org, user))
      throw new TenancyError(`You are the last admin of ${org}, so nobody in it could give roles after this. Make somebody else an admin first, or ask the person who runs this Hub to do it.`);
  };
  app.put("/v1/org/members/:user", async (c) => {
    const b = await json(c), org = orgAsked(c), user = c.req.param("user"), role = typeof b?.role === "string" ? b.role : "";
    try {
      db.$client.transaction(() => {
        ownersOnly(org, user, role);
        const previous_role = membershipRole(org, user);
        giveRole(db, { orgId: org, userId: user, role, add: b?.add === true });
        const current_role = membershipRole(org, user);
        if (current_role !== role) throw new Error("The updated membership could not be confirmed.");
        // the role they already had: a row here would end what was agreed since their access was last set
        if (previous_role !== current_role) recordAction(db.$client, { kind: "member.set", target: user, result: "ok", org,
          detail: JSON.stringify({ previous_role, current_role }) });
      }).immediate();
      return c.json({ ok: true, org, user, role });
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { kind: "member.set", target: user, result: "refused", detail: e.message, org });
      return c.json({ error: e.message, code: "refused" }, 400);
    }
  });
  app.delete("/v1/org/members/:user", (c) => {
    const org = orgAsked(c), user = c.req.param("user");
    return change(c, "member.remove", org, user, () => { ownersOnly(org, user, null); const held = dropMember(db, { orgId: org, userId: user }); if (!held) throw new TenancyError(`${user} is not a member of ${org}`); return { remains: leftByPerson(db, org, user, held) }; });
  });
  // ---- a member held to teams or repositories (#1028) ----
  app.put("/v1/org/members/:user/scope", async (c) => {
    const b = await json(c), org = orgAsked(c), user = c.req.param("user"), names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const save = (): Response => change(c, "member.scope", org, user, () => { ownersOnly(org, user, null); holdTo(db, { org, userId: user, teams: names(b.teams), repos: names(b.repos), by: actorLabel(), approve: true }); return { user, held_to: heldTo(db, org, user) }; });
    if (b.expected === undefined) return save();
    // optional `expected` {teams, repos}: the hold the caller read. Checked under the write lock, so a hold changed since is not overwritten.
    const e = (b.expected ?? {}) as { teams?: unknown; repos?: unknown }, same = (x: string[], y: string[]): boolean => JSON.stringify([...x].sort()) === JSON.stringify([...y].sort());
    return db.$client.transaction((): Response => {
      const held = heldTo(db, org, user), current = { teams: held?.teams ?? [], repos: held?.named ?? [] };
      if (same(names(e.teams), current.teams) && same(names(e.repos).map((r) => r.toLowerCase()), current.repos)) return save();
      const why = "These teams and repositories changed since you read them, so nothing was saved.";
      audit(db, { kind: "member.scope", target: user, result: "refused", detail: why, org });
      return c.json({ error: why, code: "changed", current }, 409);
    }).immediate();
  });
  // ---- spend caps (#862) ----
  app.get("/v1/org/caps", (c) => { const org = orgAsked(c); return c.json({ org, ...listCaps(db, org) }); });
  app.put("/v1/org/caps", async (c) => {
    const b = await json(c), org = orgAsked(c);
    if (b && typeof b.release === "string") return change(c, "cap.release", org, b.release.slice(0, 300), () => { releaseReservation(db, org, b.release as string); return listCaps(db, org); });
    return b ? change(c, "cap.set", org, `${String(b.scope)} ${String(b.subject)}`.slice(0, 300), () => { setCap(db, org, b, actorLabel()); return listCaps(db, org); }) : c.json({ error: "a JSON object is required" }, 400);
  });
  // What a run may spend. GET only reads. POST /v1/caps/hold is asked once the run is about to spend and sets the grant aside: it is keyed on the run,
  // so a repeated request replaces the hold and adds none.
  const capsAsked = (c: Context, asked: { person?: unknown; repo?: unknown; run?: unknown; goal?: unknown; usd?: unknown; spent?: unknown }, holds: boolean) => {
    const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null), id = (v: unknown): string | undefined => (typeof v === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : undefined);
    const repo = text(asked.repo), a = currentActor(), item = a && a.kind !== "owner" && a.item ? a.item : null;
    // a run token asks for the run of its own item; what another organisation spent is not its to read
    if (repo && item && outsideItem(db, item, tenantOf(db, repo))) return c.json({ error: "this run token is for another organisation's work", code: "repo_not_in_org" }, 403);
    // any other token sets money aside in its own organisation only
    if (holds && a && a.kind !== "owner" && !item && tenantOf(db, repo) !== a.orgId) return c.json({ error: "this token is for another organisation", code: "repo_not_in_org" }, 403);
    const caller = !a || a.kind === "owner" ? "owner" : item ? `run:${item}` : a.label;
    // a run token speaks for its item alone: organisation, repository and person come from it (an item that names no person leaves the one asked)
    const own = item ? itemRun(db, item) : null, who = own ? { person: own.by ?? text(asked.person), repo: own.repo, org: own.org } : { person: text(asked.person), repo };
    const notItsRepo = !!own?.repo && (repo?.toLowerCase() !== own.repo.toLowerCase() || (!!own.org && tenantOf(db, own.repo) !== own.org));
    const run = id(asked.run), group = own ? own.group : id(asked.goal) ?? run;
    if (holds && !run) return c.json({ error: "name the run the money is set aside for", code: "run_required" }, 400);
    if (holds && typeof asked.spent === "number" && asked.spent >= 0) { settlePlanning(db, run!, caller, asked.spent); return c.json({ ok: true }); }
    const usd = Number(asked.usd);
    let caps: ReturnType<typeof checkCaps>;
    // answered as a stop, not an error: a run goes on past a refused request, and this one must not spend
    if (holds && caller !== "owner" && !mayHold(db, caller, item, run!)) caps = { org: tenantOf(db, repo), left_usd: 0, warnings: [], stop: `run ${run} belongs to other work than this token's, so nothing was set aside for it` };
    else caps = holds ? checkCaps(db, who, new Date(), { run: run!, usd: usd > 0 && Number.isFinite(usd) ? usd : null, group, caller })
      : checkCaps(db, who, new Date(), undefined, { run, group });
    // where a cap applies, a request that does not name the item's repository, or whose repository left the item's organisation, spends nothing
    if (notItsRepo && caps.left_usd !== null) caps = { org: caps.org, left_usd: 0, warnings: [], stop: "this run token's work is for another repository than the one asked about, so nothing may be spent for it" };
    return c.json({ ...caps, policy: policyFor(db, caps.org) });
  };
  app.get("/v1/caps/check", (c) => capsAsked(c, c.req.query(), false));
  app.post("/v1/caps/hold", async (c) => capsAsked(c, (await json(c)) ?? {}, true));
  // ---- where data goes: where the records are kept, and which models the organisation's runs named ----
  app.get("/v1/org/places", (c) => {
    const org = orgAsked(c), since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const models = db.select({ provider: runs.provider, model: runs.model, runs: sql<number>`count(*)`, last_started_at: sql<string | null>`max(${runs.startedAt})` })
      .from(runs).where(and(eq(runs.orgId, org), gte(runs.startedAt, since))).groupBy(runs.provider, runs.model).orderBy(runs.provider, runs.model).all()
      .map((r) => ({ ...r, runs: Number(r.runs) })); // Postgres answers a count as text
    const hub = (process.env.LOKI_HUB_REGION ?? "").trim() || null;
    return c.json({ org, store: { says: ONE_PLACE, hub_region: hub, pin: regionPin(db.$client, org), refusal: regionRefusal(db, org) }, models });
  });
  app.put("/v1/org/region", async (c) => {
    const b = await json(c), org = orgAsked(c), region = b?.region;
    if (!b || (region !== null && typeof region !== "string")) return c.json({ error: "region is a name, or null to take the pin away" }, 400);
    return change(c, "region.set", org, org, () => { setRegionPin(db, org, region as string | null, actorLabel()); return { pin: regionPin(db.$client, org) }; });
  });
  // ---- the model endpoints code may be sent to, and the counts of an organisation's own checker models (#997) ----
  app.get("/v1/org/endpoints", (c) => { const org = orgAsked(c); return c.json({ org, ...listEndpoints(db, org), policy: policyFor(db, org) }); });
  app.put("/v1/org/endpoints", async (c) => {
    const b = await json(c), org = orgAsked(c);
    if (!b) return c.json({ error: "a JSON object is required" }, 400);
    if (b.model !== undefined) return change(c, "checker.count", org, String(b.model).slice(0, 200), () => { setCheckerCount(db, org, b, actorLabel()); return listEndpoints(db, org); });
    return change(c, b.allowed === false ? "endpoint.remove" : "endpoint.add", org, String(b.host).slice(0, 200), () => { setEndpoint(db, org, b, actorLabel()); return listEndpoints(db, org); });
  });
  // ---- the organisations of this Hub (#1003): the owner sees and makes them; an admin sees their own ----
  const orgsSeen = () => {
    const a = currentActor();
    return listOrgs(db).filter((o) => !a || a.kind === "owner" || o.id === a.orgId);
  };
  app.get("/v1/orgs", (c) => c.json({ orgs: orgsSeen() }));
  app.post("/v1/orgs", async (c) => {
    const b = await json(c);
    const id = typeof b?.id === "string" ? b.id.trim() : "";
    const name = typeof b?.name === "string" && b.name.trim() ? b.name.trim() : id;
    return change(c, "tenancy.org.create", id, id.slice(0, 300), () => { createOrg(db, { id, name }); return { orgs: orgsSeen() }; });
  });
  app.post("/v1/orgs/:id/repos", async (c) => {
    const b = await json(c);
    const org = c.req.param("id");
    const repo = typeof b?.repo === "string" ? b.repo.trim() : "";
    return change(c, "tenancy.org.repos", org, `${org} ${repo}`.slice(0, 300), () => { addProjectRepos(db, { orgId: org, repos: [repo] }); return { orgs: orgsSeen() }; });
  });
  // Disconnects a repository from one organisation. Its queued and running items are held and lose their lease, so a runner stops its run at its
  // next check-in; a scan reading it is ended. The answer lists what stays. The Hub's owner only, as for adding one.
  app.delete("/v1/orgs/:id/repos", (c) => {
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "only the Hub's owner disconnects a repository", code: "role_cannot" }, 403);
    const org = c.req.param("id"), repo = (c.req.query("repo") ?? "").trim().toLowerCase();
    return change(c, "tenancy.org.repos.remove", org, `${org} ${repo}`.slice(0, 300), () => {
      let running = 0;
      db.$client.transaction(() => {
        if (ownerOrg(db) === org) throw new TenancyError(`${org} holds every repository no other organisation has, so taking one out of its list stops none of its work. Cancel its items instead.`);
        const held = storeWorkspaceOrgs(db)?.find((o) => o.id === org);
        if (!held || !orgRepos(db, org).includes(repo)) throw new TenancyError(`${repo || "that"} is not a repository of ${org}`);
        running = Number((ctx.sqlite!.query("select count(*) n from queue_items where org_id = ? and lower(repo) = ? and state = 'leased'").get(org, repo) as { n: number }).n);
        saveWorkspaceOrgs(db, [{ ...held, projects: held.projects.map((p) => ({ ...p, repos: p.repos.filter((r) => r.toLowerCase() !== repo) })) }]);
        // a repository that left the organisation leaves its teams too
        db.delete(teamRepos).where(and(eq(teamRepos.orgId, org), eq(teamRepos.repo, repo))).run();
      }).immediate();
      const scans = stopRepoScan(ctx.sqlite!, org, repo);
      const stopped = [
        ...(running ? [`${running} running item(s) lost their lease: a runner that can reach this Hub stops its run at its next check-in.`] : []),
        ...(scans.stopped ? ["The scan reading it was stopped."] : []),
      ];
      return { orgs: orgsSeen(), repo, stopped, not_reached: scans.missed, remains: leftByRepos(db, org, [repo]) };
    });
  });
  // ---- who is here, last seen and spent this month, for everyone (S14) ----
  app.get("/v1/org/people", (c) => {
    const org = orgAsked(c), at = new Date();
    const seen = new Map<string, string>(), keep = (user: string, ts: string | null): void => { if (ts && (seen.get(user) ?? "") < ts) seen.set(user, ts); };
    for (const t of db.select({ u: apiTokens.userId, at: apiTokens.lastUsedAt }).from(apiTokens).where(and(eq(apiTokens.orgId, org), isNotNull(apiTokens.userId))).all()) keep(t.u!, t.at);
    const tail = `@${org}`;
    for (const r of ctx.sqlite!.query("select actor, max(ts) ts from actions where org_id = ? and actor like 'user:%' group by actor").all(org) as { actor: string; ts: string }[])
      if (r.actor.endsWith(tail)) keep(r.actor.slice(5, -tail.length), r.ts);
    // the Hub's own owner acts under a plain name and signs in by browser, neither of which is a `user:` action or a token
    const own = ownerMember(db, org);
    if (own) {
      keep(own, (ctx.sqlite!.query("select max(ts) ts from actions where org_id = ? and actor = ?").get(org, ctx.owner ?? "owner") as { ts: string | null }).ts);
      keep(own, db.select({ at: sql<string | null>`max(${hubBrowsers.lastUsedAt})` }).from(hubBrowsers).get()?.at ?? null);
    }
    const sum = (x: { micros: number; unpriced: number }) => ({ spent_usd: Math.round(x.micros / 10_000) / 100, unpriced_runs: x.unpriced });
    const names = memberNames(db, org);
    const people = listMembers(db, org).map((m) => ({ ...m, held_to: heldTo(db, org, m.user_id), last_seen: seen.get(m.user_id) ?? null, ...sum(spent(db, org, "person", m.user_id, at, names)) }));
    const named = db.select({ id: teams.id, name: teams.name, provisioned: teams.provisioned }).from(teams).where(eq(teams.orgId, org)).orderBy(teams.name).all();
    return c.json({ org, month: at.toISOString().slice(0, 7), people, unmatched: sum(unmatchedSpent(db, org, at, names)), teams: named });
  });
  // ---- invite links (S11) ----
  app.get("/v1/org/invites", (c) => {
    const org = orgAsked(c), now = Date.now();
    return c.json({ org, invites: db.select().from(orgInvites).where(eq(orgInvites.orgId, org)).orderBy(desc(orgInvites.createdAt)).all().map((r) => ({ id: r.id, role: r.role, invited_by: r.invitedBy, created_at: r.createdAt, expires_at: r.expiresAt, state: inviteState(r, now), used_by: r.usedBy, used_at: r.usedAt, for_user: forUser(db, r.id) })) });
  });
  app.post("/v1/org/invites", async (c) => {
    const b = await json(c), org = orgAsked(c), a = currentActor();
    if (!b) return c.json({ error: "a JSON object is required", code: "bad_body" }, 400);
    const role = typeof b.role === "string" ? b.role : "", hours = b.expires_hours === undefined ? DEFAULT_INVITE_HOURS : b.expires_hours;
    const refuse = (why: string, status: 400 | 403 | 409): Response => { audit(db, { kind: "invite.create", target: org, result: "refused", detail: why, org }); return c.json({ error: why, code: "refused" }, status); };
    if (!mayMakeSignIn(db, a)) return refuse(LIMITED, 403);
    const no = inviteRefusal(db, org); if (no) return refuse(no, 409);
    if (!(GIVEN_ROLES as readonly string[]).includes(role)) return refuse(`role must be one of ${GIVEN_ROLES.join(", ")}`, 400);
    if ((RANK[role] ?? 9) > (RANK[a && a.kind !== "owner" ? a.role : "owner"] ?? 0)) return refuse(`you cannot invite someone as ${role}: that is more than your own role`, 403);
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > MAX_INVITE_HOURS) return refuse(`expires_hours must be a whole number from 1 to ${MAX_INVITE_HOURS}`, 400);
    const id = randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url"), now = new Date(), expires = new Date(now.getTime() + hours * 3_600_000).toISOString();
    db.insert(orgInvites).values({ id, orgId: org, role, invitedBy: actorLabel(), createdAt: now.toISOString(), expiresAt: expires, secretSha256: sha(secret), usedAt: null, usedBy: null, revokedAt: null }).run();
    audit(db, { kind: "invite.create", target: id, result: "ok", detail: `role ${role}, ends ${expires}`, org });
    const path = `/invite/${id}.${secret}`, at = hubAddress(ctx, c);
    return c.json({ ok: true, org, id, role, expires_at: expires, path, url: `${at.url}${path}`, only_here: at.here }); // the only time the link is shown
  });
  app.delete("/v1/org/invites/:id", (c) => {
    const org = orgAsked(c), id = c.req.param("id");
    const r = db.update(orgInvites).set({ revokedAt: new Date().toISOString() }).where(and(eq(orgInvites.orgId, org), eq(orgInvites.id, id), isNull(orgInvites.usedAt), isNull(orgInvites.revokedAt))).returning().get();
    audit(db, { kind: "invite.take_back", target: id, result: r ? "ok" : "refused", detail: r ? undefined : "not an open invite of this organisation", org });
    return r ? c.json({ ok: true }) : c.json({ error: "no open invite with this id in this organisation", code: "invite_not_found" }, 404);
  });
  // ---- retention (#992) ----
  app.get("/v1/org/retention", (c) => { const org = orgAsked(c); return c.json({ org, retention: getRetention(ctx.sqlite!, org) }); });
  app.put("/v1/org/retention", async (c) => {
    const b = await json(c), org = orgAsked(c);
    if (!b) return c.json({ error: "a JSON object is required" }, 400);
    const { expected, ...days } = b;
    const save = (): Response => change(c, "retention.set", org, JSON.stringify(days).slice(0, 300), () => { const no = setRetention(ctx.sqlite!, org, days, actorLabel()); if (no) throw new TenancyError(no); return { retention: getRetention(ctx.sqlite!, org) }; });
    if (expected === undefined) return save();
    // optional `expected`: the retention the caller read. Checked under the write lock, so another admin's change since is not overwritten.
    return db.$client.transaction((): Response => {
      const current = getRetention(ctx.sqlite!, org), e = (expected ?? {}) as Record<string, unknown>;
      if (Object.entries(current).every(([k, v]) => e[k] === v)) return save();
      const why = "These retention settings changed since you read them, so nothing was saved.";
      audit(db, { kind: "retention.set", target: org, result: "refused", detail: why, org });
      return c.json({ error: why, code: "changed", current }, 409);
    }).immediate();
  });
  // ---- the way back, and every sign-in of one person ----
  const rankOf = (): number => { const a = currentActor(); return RANK[a && a.kind !== "owner" ? a.role : "owner"] ?? 0; };
  app.post("/v1/org/members/:user/link", async (c) => {
    const org = orgAsked(c), user = c.req.param("user"), b = (await json(c)) ?? {}, hours = b.expires_hours === undefined ? DEFAULT_INVITE_HOURS : b.expires_hours;
    const refuse = (why: string, status: 400 | 403 | 409): Response => { audit(db, { kind: "link.create", target: user, result: "refused", detail: why, org }); return c.json({ error: why, code: "refused" }, status); };
    if (!mayMakeSignIn(db, currentActor())) return refuse(LIMITED, 403);
    const m = db.select().from(memberships).where(and(eq(memberships.orgId, org), eq(memberships.userId, user))).get();
    if (!m) return refuse(`${user} is not a member of ${org}`, 400);
    if (isRequired(db, org)) return refuse("Company sign-in is required here, so people come in through it and there are no sign-in links.", 409);
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > MAX_INVITE_HOURS) return refuse(`expires_hours must be a whole number from 1 to ${MAX_INVITE_HOURS}`, 400);
    try { ownersOnly(org, user, null); } catch (e) { if (e instanceof TenancyError) return refuse(e.message, 403); throw e; }
    if ((RANK[m.role] ?? 9) > rankOf()) return refuse(`you cannot make a link for someone who is ${m.role}: that is more than your own role`, 403);
    const id = randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url"), now = new Date(), expires = new Date(now.getTime() + hours * 3_600_000).toISOString();
    db.$client.query("insert into org_invites (id, org_id, role, invited_by, created_at, expires_at, secret_sha256, for_user) values (?, ?, ?, ?, ?, ?, ?, ?)").run(id, org, m.role, actorLabel(), now.toISOString(), expires, sha(secret), user);
    audit(db, { kind: "link.create", target: id, result: "ok", detail: `for ${user}, ends ${expires}`, org });
    const path = `/link/${id}.${secret}`, at = hubAddress(ctx, c);
    return c.json({ ok: true, org, id, user, ends_at: expires, path, url: `${at.url}${path}`, only_here: at.here }); // the only time the link is shown
  });
  app.delete("/v1/org/members/:user/sessions", (c) => {
    const org = orgAsked(c), user = c.req.param("user");
    return change(c, "session.end_all", org, user, () => { ownersOnly(org, user, null); return { ended: endSessions(db, org, user) }; });
  });
  // ---- the first administrator, made by the person who installed the Hub ----
  const setupKind = "setup.admin.receipt";
  const setupId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  app.get("/v1/setup/admin", (c) => {
    c.header("Cache-Control", "no-store");
    const a = currentActor(), ids = c.req.queries("request_id") ?? [], id = ids[0];
    if (a?.kind !== "owner") return c.json({ error: "only the owner can check a setup request", code: "owner_only" }, 403);
    if (ids.length !== 1 || !id || !setupId.test(id)) return c.json({ error: "use the original setup request ID" }, 400);
    const receipt = db.$client.transaction(() => {
      const org = ownerOrg(db);
      if (!org || isRequired(db, org)) return null;
      const rows = db.$client.query("select actor,ts,detail from actions where org_id=? and kind=? and target=? and result='accepted' limit 2")
        .all(org, setupKind, id) as { actor: string; ts: string; detail: string }[];
      if (rows.length !== 1 || rows[0]!.actor !== a.label) return null;
      const row = rows[0]!;
      let detail: { user?: string; request_sha256?: string; session_sha256?: string };
      try { detail = JSON.parse(row.detail); } catch { return null; }
      if (!detail || typeof detail.user !== "string" || !USER_ID.test(detail.user) ||
          typeof detail.request_sha256 !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(detail.request_sha256) ||
          typeof detail.session_sha256 !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(detail.session_sha256)) return null;
      const member = db.select({ role: memberships.role }).from(memberships)
        .where(and(eq(memberships.orgId, org), eq(memberships.userId, detail.user))).get();
      if (member?.role !== "admin" && member?.role !== "owner") return null;
      const sessions = db.select({ id: apiTokens.id, name: apiTokens.name }).from(apiTokens)
        .where(and(eq(apiTokens.orgId, org), eq(apiTokens.userId, detail.user), eq(apiTokens.createdAt, row.ts))).all();
      const original = sessions.find(s => s.name.startsWith("signin-setup-") && hash(s.id) === detail.session_sha256);
      if (!original || !tokenScopesNow(db, original.id)?.includes("org:admin")) return null;
      return { ok: true, org, user: detail.user, request_id: id, state: "accepted" };
    })();
    return receipt ? c.json(receipt) : c.json({ error: "No current setup receipt matches that request.", code: "setup_unconfirmed" }, 404);
  });
  app.post("/v1/setup/admin", async (c) => {
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "only the owner of this Hub sets it up", code: "owner_only" }, 403);
    const b = await json(c), org = ownerOrg(db) ?? "", email = typeof b?.email === "string" ? b.email.trim().toLowerCase() : "", name = typeof b?.name === "string" ? b.name.trim().slice(0, 120) : "";
    const make = (tx: Db, at: Date) => {
      if (!org) throw new TenancyError("this Hub has no organisation of its own to give an administrator");
      if (!USER_ID.test(email) || !email.includes("@") || !name) throw new TenancyError("give a name and an email address");
      // asked through db: it reads the client, which a transaction handle does not carry (the same connection, so the same view)
      if (isRequired(db, org)) throw new TenancyError("Company sign-in is required here, so the administrator signs in through it.");
      const now = tx.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, org), eq(memberships.userId, email))).get()?.r;
      if (!mayTakeIn(tx, org, email)) throw new TenancyError(`${email} belongs to another organisation of this Hub`);
      if (!tx.select({ id: users.id }).from(users).where(eq(users.id, email)).get()) createUser(tx, { id: email, email, name, at });
      // giveRole, not setMembership: a person who was removed is let back in, so the company sign-in takes them again
      if (now !== "owner" && now !== "admin") giveRole(tx, { orgId: org, userId: email, role: "admin", at });
      return openSession(tx, org, email, "setup", at);
    };
    const request = b?.request_id;
    if (request !== undefined) {
      if (a?.kind !== "owner") return c.json({ error: "only the owner of this Hub sets it up", code: "owner_only" }, 403);
      if (typeof request !== "string" || !setupId.test(request)) return c.json({ error: "invalid setup request ID", code: "refused" }, 400);
      c.header("Cache-Control", "no-store");
      try {
        const result = db.$client.transaction(() => {
          if (ownerOrg(db) !== org) throw new TenancyError("The owner organisation changed. Check People before trying again.");
          const prior = db.$client.query("select 1 from actions where org_id=? and ((kind=? and target=?) or (kind='setup.admin' and target=? and result='ok')) limit 1")
            .get(org, setupKind, request, email);
          const earlier = db.$client.query("select 1 from api_tokens where org_id=? and user_id=? and name like 'signin-setup-%' limit 1")
            .get(org, email);
          if (prior || earlier) return null;
          const at = new Date(), made = make(db, at), ts = at.toISOString();
          recordAction(db.$client, { ts, actor: a.label, kind: "setup.admin", target: email, result: "ok", org });
          recordAction(db.$client, { ts, actor: a.label, kind: setupKind, target: request, result: "accepted", org,
            detail: JSON.stringify({ user: email, request_sha256: hash(JSON.stringify([org, email, name])), session_sha256: hash(made.id) }) });
          return { ok: true, org, user: email, request_id: request, token: made.token };
        }).immediate();
        return result ? c.json(result) : c.json({ error: "A setup request already exists. Check the original receipt or open People.", code: "setup_already_recorded" }, 409);
      } catch (e) {
        if (!(e instanceof TenancyError)) throw e;
        return c.json({ error: e.message, code: "refused" }, 400);
      }
    }
    return change(c, "setup.admin", org, email.slice(0, 200), () => {
      const made = db.transaction(t => make(t as unknown as Db, new Date()));
      return { token: made.token, user: email };
    });
  });
}


function mountPages(app: Hono, db: Db): void {
  /** Starts a sign-in at the provider p. A test (test) is the same flow; it makes no session and keeps what the provider said. */
  const begin = async (c: Context, p: Provider, test?: Started["test"]): Promise<Response> => {
    const cookie = randomBytes(32).toString("base64url"), state = hash(cookie), to = (c.req.query("to") ?? "").slice(0, 1500), started: Started = { to, ...(test ? { test } : {}) };
    let url: string;
    try {
      if (p.kind === "oidc") {
        started.verifier = oidc.randomPKCECodeVerifier();
        started.nonce = oidc.randomNonce();
        url = oidc.buildAuthorizationUrl(await oidcConfig(p), { redirect_uri: oidcCallback(p), scope: "openid email profile", response_type: "code", code_challenge: await oidc.calculatePKCECodeChallenge(started.verifier), code_challenge_method: "S256", state, nonce: started.nonce }).href;
      } else {
        const kept: { id?: string } = {};
        url = await saml(p, kept).getAuthorizeUrlAsync(state, {});
        started.samlId = kept.id;
      }
    } catch (e) {
      const why = plain(e);
      audit(db, { actor: "service:sign-in", kind: test ? "sign_in.test" : "sign_in", target: p.orgId, result: "failed", detail: `the identity provider could not be asked: ${why.detail}`, org: p.orgId });
      if (test) keepTest(p, test, { ok: false, error: why.why, detail: why.detail });
      return test ? c.redirect(`${test.back}/#settings/access`, 302) : back(c, "sso_failed", "the provider was not reached", to);
    }
    save(db, state, p.orgId, started);
    // A SAML answer is posted from the provider's own page, which only a SameSite=None cookie comes along with; browsers take that one over https only. On
    // this machine over http the attribute is left out, which a browser treats the same way for the first two minutes.
    const https = p.baseUrl.startsWith("https:");
    setCookie(c, COOKIE, cookie, { path: "/auth", httpOnly: true, secure: https, sameSite: p.kind === "oidc" ? "Lax" : https ? "None" : undefined, maxAge: REQUEST_MS / 1000 });
    return c.redirect(url, 302);
  };
  /** Keeps what a test sign-in found, for the page and for turning the settings on. */
  const keepTest = (p: Provider, test: NonNullable<Started["test"]>, r: Partial<Tested> & { ok: boolean }): void => {
    saveTest(db, p.orgId, { at: new Date().toISOString(), by: test.by, email: null, name: null, groups: [], role: null, error: null, detail: null, ...r, draft_sha256: test.sha });
    audit(db, { actor: test.by, kind: "sign_in.test", target: p.orgId, result: r.ok ? "ok" : "failed", detail: r.ok ? `${r.email}, role ${r.role}` : `${r.error}${r.detail && r.detail !== r.error ? ` (${r.detail})` : ""}`, org: p.orgId });
  };
  // ---- an invite link opened in a browser: the app shows a page asking for a name and an address, then this makes the session ----
  app.get("/invite/:token", (c) => c.redirect(`/#join/${encodeURIComponent(c.req.param("token"))}`, 302));
  app.get("/auth/invite/:token", (c) => {
    const inv = inviteOf(db, c.req.param("token")), no = inv ? inviteRefusal(db, inv.orgId) : null;
    if (!inv) return c.json({ state: "ended", org: null, org_name: null, role: null, ends_at: null, by: null }, 200, { "cache-control": "no-store" });
    return c.json({ state: no || !inviterStill(db, inv.orgId, inv.invitedBy, inv.role) ? "ended" : inviteState(inv, Date.now()), org: inv.orgId, org_name: orgName(db, inv.orgId), role: inv.role, ends_at: inv.expiresAt, by: inv.invitedBy, ...(no ? { error: no } : {}) }, 200, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  });
  app.post("/invite/:token", async (c) => {
    const inv = inviteOf(db, c.req.param("token")), now = new Date(), no400 = (error: string, code: string): Response => c.json({ error, code }, 400, { "cache-control": "no-store" });
    if (!inv || inviteState(inv, now.getTime()) !== "open" || !inviterStill(db, inv.orgId, inv.invitedBy, inv.role)) return no400("This invite was already used, taken back, or is too old. Ask the person who invited you for a new one.", "invite_used");
    const no = inviteRefusal(db, inv.orgId);
    if (no) return no400(no, "not_allowed");
    const b = await readJson(c), email = (typeof b?.email === "string" ? b.email : "").trim().toLowerCase(), name = (typeof b?.name === "string" ? b.name : "").trim().slice(0, 120);
    if (!USER_ID.test(email) || !email.includes("@") || !name) return no400("Give your name and an email address.", "bad_input");
    try {
      const made = db.transaction((t) => {
        const tx = t as unknown as Db;
        if (tx.select({ u: memberships.userId }).from(memberships).where(and(eq(memberships.orgId, inv.orgId), eq(memberships.userId, email))).get()) throw new TenancyError(`${email} already has access to ${inv.orgId}`);
        // the address is typed by whoever holds the link, so it takes in nobody the Hub already knows
        if (!newToHub(tx, email)) throw new TenancyError(`this invite cannot add ${email}. Ask an admin of ${inv.orgId} for a sign-in link`);
        // the one update that wins: a second use, or one after a take-back, changes no row
        const won = tx.update(orgInvites).set({ usedAt: now.toISOString(), usedBy: email }).where(and(eq(orgInvites.id, inv.id), isNull(orgInvites.usedAt), isNull(orgInvites.revokedAt), gt(orgInvites.expiresAt, now.toISOString()))).returning().all();
        if (won.length === 0) throw new TenancyError("this invite was already used, taken back, or is too old");
        if (!tx.select({ id: users.id }).from(users).where(eq(users.id, email)).get()) createUser(tx, { id: email, email, name, at: now });
        setMembership(tx, { orgId: inv.orgId, userId: email, role: inv.role, at: now });
        return openSession(tx, inv.orgId, email, "invite", now);
      });
      audit(db, { actor: `user:${email}@${inv.orgId}`, kind: "invite.use", target: inv.id, result: "ok", detail: `role ${inv.role}`, org: inv.orgId });
      return c.json({ token: made.token }, 200, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { actor: "service:invite", kind: "invite.use", target: inv.id, result: "refused", detail: e.message, org: inv.orgId });
      return no400(`You are not in: ${e.message}.`, "refused");
    }
  });
  // ---- a sign-in link for a member who is already in (the way back): one use, taken back like an invite ----
  // Opening it only shows a page: a chat preview or a mail scanner that fetches the address spends nothing. The button on that page posts, and that signs in.
  /** The link's row and person while it can still be used, else why not. */
  const linkOf = (token: string): { inv: Invite; user: string } | { why: "invite_used" | "not_allowed"; detail: string } => {
    const inv = inviteOf(db, token, true), user = inv ? forUser(db, inv.id) : null;
    if (!inv || !user || inviteState(inv, Date.now()) !== "open") return { why: "invite_used", detail: "" };
    // the link signs in with the role the person has now, so the maker is asked about that one
    const has = db.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, inv.orgId), eq(memberships.userId, user))).get()?.r;
    if (has && !inviterStill(db, inv.orgId, inv.invitedBy, has)) return { why: "invite_used", detail: "" };
    return isRequired(db, inv.orgId) ? { why: "not_allowed", detail: "Company sign-in is required here, so there are no sign-in links." } : { inv, user };
  };
  app.get("/link/:token", (c) => {
    const at = linkOf(c.req.param("token"));
    return "why" in at ? back(c, at.why, at.detail) : c.redirect(`/#link/${encodeURIComponent(c.req.param("token"))}`, 302);
  });
  app.post("/link/:token", async (c) => {
    const head = { "cache-control": "no-store", "referrer-policy": "no-referrer" }, no400 = (error: string, code: string): Response => c.json({ error, code }, 400, head);
    if (!(await readJson(c))) return no400("Open the link and press Sign in.", "bad_input");
    const at = linkOf(c.req.param("token")), now = new Date();
    if ("why" in at) return no400(at.detail || "This link was already used, taken back, or is too old.", at.why);
    const { inv, user } = at;
    try {
      const made = db.transaction((t) => {
        const tx = t as unknown as Db;
        const has = tx.select({ r: memberships.role }).from(memberships).where(and(eq(memberships.orgId, inv.orgId), eq(memberships.userId, user))).get();
        if (!has) throw new TenancyError("this person no longer has access");
        const won = tx.update(orgInvites).set({ usedAt: now.toISOString(), usedBy: user }).where(and(eq(orgInvites.id, inv.id), isNull(orgInvites.usedAt), isNull(orgInvites.revokedAt), gt(orgInvites.expiresAt, now.toISOString()))).returning().all();
        if (won.length === 0) throw new TenancyError("this link was already used, taken back, or is too old");
        // the role the person has now, which may differ from the one when the link was made
        return { token: openSession(tx, inv.orgId, user, "link", now).token, role: has.r };
      });
      audit(db, { actor: `user:${user}@${inv.orgId}`, kind: "link.use", target: inv.id, result: "ok", detail: `role ${made.role}`, org: inv.orgId });
      return c.json({ token: made.token }, 200, head);
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { actor: "service:invite", kind: "link.use", target: inv.id, result: "refused", detail: e.message, org: inv.orgId });
      return no400(`You are not in: ${e.message}.`, "refused");
    }
  });
  // ---- the way in, found by the work e-mail address: by domain only, and the answer has one shape for every address ----
  app.post("/auth/discover", async (c) => {
    const b = await readJson(c);
    return c.json({ url: discover(db, typeof b?.email === "string" ? b.email : "") }, 200, { "cache-control": "no-store" });
  });
  app.get("/auth/login", async (c) => {
    const orgs = providerOrgs(db), asked = c.req.query("org");
    if (asked !== undefined) { const p = getProvider(db, asked); return p ? begin(c, p) : back(c, "setup", "", c.req.query("to") ?? ""); }
    if (orgs.length === 1) return begin(c, getProvider(db, orgs[0]!)!);
    // none: this Hub has no company sign-in; several: the app's sign-in page offers each company (GET /auth/door)
    return back(c, orgs.length === 0 ? "setup" : "not_allowed", orgs.length === 0 ? "" : "choose your company on the sign-in page", c.req.query("to") ?? "");
  });
  // A test sign-in is started by the page that was handed its one-time address (POST /v1/org/sign-in/test).
  app.get("/auth/test/:ticket", async (c) => {
    const row = db.delete(ssoRequests).where(and(eq(ssoRequests.id, `test-${hash(c.req.param("ticket"))}`), gt(ssoRequests.expiresAt, new Date().toISOString()))).returning().get();
    const test = row ? startedOf(row.data)?.test : undefined;
    const p = row && test ? [draftProvider(db, row.orgId), getProvider(db, row.orgId)].find((x) => x && printOf(x) === test.sha) : undefined;
    if (!row || !test) return back(c, "sso_old");
    if (!p) return back(c, "sso_failed", "the settings changed after the test was asked for; start it again");
    return begin(c, p, test);
  });
  /** Ends a sign-in: a session for the person, or the page of the app that says why not. Both are in the audit list. */
  const finish = async (c: Context, state: string | undefined, answer: (p: Provider, s: Started) => Promise<Assertion>, only?: string): Promise<Response> => {
    const got = take(c, db, state);
    if (got && (only !== undefined && only !== got.orgId)) return back(c, "sso_old");
    const test = got?.data.test, p = !got ? null : test ? [draftProvider(db, got.orgId), getProvider(db, got.orgId)].find((x) => x && printOf(x) === test.sha) ?? null : getProvider(db, got.orgId);
    if (!got || !p) return back(c, got && test ? "sso_failed" : "sso_old", got && test ? "the settings changed after the test was asked for; start it again" : "", got?.data.to ?? "");
    let who: Assertion;
    try { who = await answer(p, got.data); } catch (e) {
      const why = plain(e);
      if (test) { keepTest(p, test, { ok: false, error: why.why, detail: why.detail }); return c.redirect(`${test.back}/#settings/access`, 302); }
      audit(db, { actor: "service:sign-in", kind: "sign_in", target: p.orgId, result: "refused", detail: `${why.why} (${why.detail})`, org: p.orgId });
      return back(c, "sso_failed", why.why, got.data.to);
    }
    if (test) {
      const groups = who.groups, role = roleFor(p, groups), email = who.email.trim().toLowerCase();
      const wants = Object.keys(p.groupRoles).length > 0;
      const error = !USER_ID.test(email) || !email.includes("@") ? "the answer names no e-mail address" : wants && groups.length === 0 ? "the answer names no groups" : p.unreadable ? SETTINGS_UNREADABLE : !role ? "the answer gives this person no role: their groups match none of the group roles and there is no default role" : null;
      keepTest(p, test, { ok: !error, email: email || null, name: who.name, groups, role, error, detail: error ? `groups claim '${p.groupClaim}'` : null });
      return c.redirect(`${test.back}/#settings/access`, 302);
    }
    try {
      const s = signIn(db, p.orgId, who);
      audit(db, { actor: `user:${s.userId}@${p.orgId}`, kind: "sign_in", target: p.orgId, result: "ok", detail: `${p.kind}, role ${s.role}`, org: p.orgId });
      return signedInPage(c, s.session.token, got.data.to);
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { actor: "service:sign-in", kind: "sign_in", target: p.orgId, result: "refused", detail: e.message, org: p.orgId });
      return back(c, "not_allowed", e.message, got.data.to);
    }
  };
  app.get("/auth/oidc/callback", (c) => { const url = new URL(c.req.url), state = url.searchParams.get("state") ?? undefined; return finish(c, state, (p, s) => (p.kind === "oidc" ? oidcAnswer(p, url, s, state!) : Promise.reject(new TenancyError("this organisation signs in with SAML")))); });
  app.post("/auth/saml/:org/acs", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_ANSWER) return back(c, "sso_failed", "the identity provider's answer is too large");
    const form = new URLSearchParams(text), response = form.get("SAMLResponse") ?? "";
    return finish(c, form.get("RelayState") ?? undefined, (p, s) => (p.kind === "saml" ? samlAnswer(p, response, s) : Promise.reject(new TenancyError("this organisation signs in with OIDC"))), c.req.param("org"));
  });
  app.get("/auth/saml/:org/metadata", (c) => {
    const live = getProvider(db, c.req.param("org")), p = live?.kind === "saml" ? live : draftProvider(db, c.req.param("org"));
    if (!p || p.kind !== "saml") return c.text("No SAML sign-in is set up for that organisation.\n", 404, { "cache-control": "no-store" });
    return c.body(saml(p).generateServiceProviderMetadata(null, null), 200, { "content-type": "application/samlmetadata+xml; charset=utf-8" });
  });
}
