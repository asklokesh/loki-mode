// Signing in through an organisation's identity provider, OIDC or SAML (#860). New file: auth.ts checks tokens; nothing turned a provider's answer into
// one. The protocols are openid-client's and node-saml's, both maintained: this file starts a sign-in, hands the answer to them, and gives the person
// they vouch for a session (db/people.ts signIn). The session reaches the page the way a sign-in link's token does (auth.ts signedInPage).
//
// A sign-in is one row of sso_requests, used once and gone after ten minutes. The browser holds its name in a cookie; the provider carries only the
// hash of it, so an answer that arrives in another browser, twice, or late is refused.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml";
import * as oidc from "openid-client";
import type { Db } from "../../db/migrate.ts";
import { dropMember, getProvider, GIVEN_ROLES, giveRole, mayTakeIn, providerOrgs, readSecret, removeProvider, setProvider, signIn, type Assertion, type Provider, type ProviderIn } from "../../db/people.ts";
import { ssoRequests } from "../../db/schema.ts";
import { addProjectRepos, createOrg, listOrgs, outsideItem, ownerOrg, tenantOf, TenancyError } from "../../db/tenancy.ts";
import { getRetention, setRetention } from "../../db/prune.ts";
import { audit } from "../audit.ts";
import { checkCaps, listCaps, setCap } from "../../db/caps.ts";
import { heldTo, holdTo } from "../../db/company.ts";
import { listEndpoints, policyFor, setCheckerCount, setEndpoint } from "../../db/endpoints.ts";
import { actorLabel, currentActor, signedInPage } from "../auth.ts";
import type { RouteCtx } from "./index.ts";

const COOKIE = "loki_sign_in", REQUEST_MS = 600_000, MAX_ANSWER = 512_000;
const hash = (v: string): string => createHash("sha256").update(v).digest("base64url");
type Started = { to: string; verifier?: string; nonce?: string; samlId?: string };

// ---- one sign-in ----
function save(db: Db, id: string, orgId: string, data: Started): void {
  const now = Date.now();
  db.delete(ssoRequests).where(lt(ssoRequests.expiresAt, new Date(now).toISOString())).run();
  db.insert(ssoRequests).values({ id, orgId, data: JSON.stringify(data), expiresAt: new Date(now + REQUEST_MS).toISOString() }).run();
}
/** The sign-in this browser started and the provider answers for, taken so it can never be used again; null when it is not one. */
function take(c: Context, db: Db, state: string | undefined): { orgId: string; data: Started } | null {
  const mine = getCookie(c, COOKIE);
  if (!state || !mine || hash(mine) !== state) return null;
  const row = db.delete(ssoRequests).where(and(eq(ssoRequests.id, state), gt(ssoRequests.expiresAt, new Date().toISOString()))).returning().get();
  return row ? { orgId: row.orgId, data: JSON.parse(row.data) as Started } : null;
}

const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : Array.isArray(v) ? textOf(v[0]) : null);
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((x): x is string => typeof x === "string" && x !== "");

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

/** A page of plain words, for a browser. */
const say = (c: Context, status: 400 | 401 | 404 | 502, words: string): Response => c.text(`${words}\n`, status, { "cache-control": "no-store" });

export function mount(ctx: RouteCtx): void {
  if (!ctx.tenancy) return;
  const { app, db } = ctx;
  mountPages(app, db);

  // ---- settings and people, for the Hub's pages ----
  const orgHere = (): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ownerOrg(db) ?? ""; };
  const orgAsked = (c: Context): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : c.req.query("org") || orgHere(); };
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    const t = await c.req.text();
    try { const v: unknown = t.length > 50_000 ? null : JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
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
  const shown = (org: string) => {
    const p = getProvider(db, org);
    return { org, provider: p ? { kind: p.kind, issuer: p.issuer, client_id: p.clientId, client_secret: p.secretRef, sso_url: p.ssoUrl, base_url: p.baseUrl, default_role: p.defaultRole, group_claim: p.groupClaim, group_roles: p.groupRoles, sign_in_url: `${p.baseUrl}/auth/login?org=${p.orgId}`, ...(p.kind === "oidc" ? { redirect_uri: oidcCallback(p) } : { metadata_url: samlEntity(p), acs_url: `${p.baseUrl}/auth/saml/${p.orgId}/acs` }) } : null };
  };
  app.get("/v1/org/sign-in", (c) => c.json(shown(orgAsked(c))));
  app.put("/v1/org/sign-in", async (c) => {
    const b = await json(c), org = orgAsked(c);
    return b ? change(c, "sign_in.set", org, org, () => { setProvider(db, org, b as ProviderIn); return shown(org); }) : c.json({ error: "a JSON object is required" }, 400);
  });
  app.delete("/v1/org/sign-in", (c) => { const org = orgAsked(c); return change(c, "sign_in.remove", org, org, () => { if (!removeProvider(db, org)) throw new TenancyError("this organisation has no sign-in set up"); }); });
  // An admin gives and takes roles; only the Hub's owner makes or removes an owner, or gives a role made for a service (worker, intake, provisioner): those
  // hold scopes no admin has, and a person given one would sign in with them.
  const ownersOnly = (org: string, user: string, role: string | null): void => {
    const a = currentActor(), now = ctx.sqlite!.query("select role from memberships where org_id = ? and user_id = ?").get(org, user) as { role: string } | null;
    if (a && a.kind !== "owner" && (role === "owner" || now?.role === "owner")) throw new TenancyError("only the Hub's owner makes or changes an owner");
    if (a && a.kind !== "owner" && role !== null && !(GIVEN_ROLES as readonly string[]).includes(role)) throw new TenancyError(`role must be one of ${GIVEN_ROLES.join(", ")}`);
    if (a && a.kind !== "owner" && !mayTakeIn(db, org, user)) throw new TenancyError(`no user ${user}`); // another organisation's person, answered as one nobody knows
    const leads = (r: string | null | undefined): boolean => r === "admin" || r === "owner";
    if (a && a.kind !== "owner" && a.userId === user && leads(now?.role) && !leads(role) && !ctx.sqlite!.query("select 1 from memberships where org_id = ? and user_id <> ? and role in ('admin', 'owner') limit 1").get(org, user))
      throw new TenancyError(`You are the last admin of ${org}, so nobody in it could give roles after this. Make somebody else an admin first, or ask the person who runs this Hub to do it.`);
  };
  app.put("/v1/org/members/:user", async (c) => {
    const b = await json(c), org = orgAsked(c), user = c.req.param("user"), role = typeof b?.role === "string" ? b.role : "";
    return change(c, "member.set", org, user, () => { ownersOnly(org, user, role); giveRole(db, { orgId: org, userId: user, role, add: b?.add === true }); return { user, role }; });
  });
  app.delete("/v1/org/members/:user", (c) => {
    const org = orgAsked(c), user = c.req.param("user");
    return change(c, "member.remove", org, user, () => { ownersOnly(org, user, null); if (!dropMember(db, { orgId: org, userId: user })) throw new TenancyError(`${user} is not a member of ${org}`); });
  });
  // ---- a member held to teams or repositories (#1028) ----
  app.put("/v1/org/members/:user/scope", async (c) => {
    const b = await json(c), org = orgAsked(c), user = c.req.param("user"), names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return b ? change(c, "member.scope", org, user, () => { ownersOnly(org, user, null); holdTo(db, { org, userId: user, teams: names(b.teams), repos: names(b.repos), by: actorLabel() }); return { user, held_to: heldTo(db, org, user) }; }) : c.json({ error: "a JSON object is required" }, 400);
  });
  // ---- spend caps (#862) ----
  app.get("/v1/org/caps", (c) => { const org = orgAsked(c); return c.json({ org, ...listCaps(db, org) }); });
  app.put("/v1/org/caps", async (c) => {
    const b = await json(c), org = orgAsked(c);
    return b ? change(c, "cap.set", org, `${String(b.scope)} ${String(b.subject)}`.slice(0, 300), () => { setCap(db, org, b, actorLabel()); return listCaps(db, org); }) : c.json({ error: "a JSON object is required" }, 400);
  });
  app.get("/v1/caps/check", (c) => {
    const repo = c.req.query("repo") || null, a = currentActor();
    // a run token asks for the run of its own item; what another organisation spent is not its to read
    if (repo && a && a.kind !== "owner" && a.item && outsideItem(db, a.item, tenantOf(db, repo))) return c.json({ error: "this run token is for another organisation's work", code: "repo_not_in_org" }, 403);
    const caps = checkCaps(db, { person: c.req.query("person") || null, repo });
    return c.json({ ...caps, policy: policyFor(db, caps.org) });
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
  // ---- retention (#992) ----
  app.get("/v1/org/retention", (c) => { const org = orgAsked(c); return c.json({ org, retention: getRetention(ctx.sqlite!, org) }); });
  app.put("/v1/org/retention", async (c) => {
    const b = await json(c), org = orgAsked(c);
    return b ? change(c, "retention.set", org, JSON.stringify(b).slice(0, 300), () => { const no = setRetention(ctx.sqlite!, org, b, actorLabel()); if (no) throw new TenancyError(no); return { retention: getRetention(ctx.sqlite!, org) }; }) : c.json({ error: "a JSON object is required" }, 400);
  });
  // Signing out: the token this request carries stops working. The owner's token is not a session.
  app.delete("/v1/session", (c) => {
    const a = currentActor();
    if (!a || a.kind === "owner" || !a.tokenId) return c.json({ error: "this is not a sign-in; the Hub's own token is changed by its owner", code: "not_a_session" }, 400);
    ctx.sqlite!.query("update api_tokens set revoked_at = ? where id = ?").run(new Date().toISOString(), a.tokenId);
    audit(db, { kind: "sign_in.end", target: a.label, result: "ok" });
    return c.json({ ok: true });
  });
}

function mountPages(app: Hono, db: Db): void {
  const begin = async (c: Context, orgId: string): Promise<Response> => {
    const p = getProvider(db, orgId);
    if (!p) return say(c, 404, "This Hub has no sign-in set up for that organisation.");
    const cookie = randomBytes(32).toString("base64url"), state = hash(cookie), to = (c.req.query("to") ?? "").slice(0, 500), started: Started = { to };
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
      audit(db, { actor: "service:sign-in", kind: "sign_in", target: orgId, result: "failed", detail: `the identity provider could not be asked: ${(e as Error).message}`, org: orgId });
      return say(c, 502, "The identity provider did not answer. Try again, or ask the person who runs this Hub.");
    }
    save(db, state, orgId, started);
    // A SAML answer is posted from the provider's own page, which only a SameSite=None cookie comes along with; browsers take that one over https only. On
    // this machine over http the attribute is left out, which a browser treats the same way for the first two minutes.
    const https = p.baseUrl.startsWith("https:");
    setCookie(c, COOKIE, cookie, { path: "/auth", httpOnly: true, secure: https, sameSite: p.kind === "oidc" ? "Lax" : https ? "None" : undefined, maxAge: REQUEST_MS / 1000 });
    return c.redirect(url, 302);
  };
  app.get("/auth/login", async (c) => {
    const orgs = providerOrgs(db), asked = c.req.query("org");
    if (asked !== undefined) return begin(c, asked);
    if (orgs.length === 1) return begin(c, orgs[0]!);
    if (orgs.length === 0) return say(c, 404, "This Hub has no sign-in set up. On the machine that runs it, open it with: loki dashboard");
    const links = orgs.map((o) => `<li><a href="/auth/login?org=${encodeURIComponent(o)}">${o}</a></li>`).join(""); // an organisation id is a-z 0-9 and -
    return c.html(`<!doctype html><meta charset="utf-8"><title>Sign in to Loki Hub</title><h1>Sign in to Loki Hub</h1><p>Choose your organisation.</p><ul>${links}</ul>`);
  });
  /** Ends a sign-in: a session for the person, or one plain line why not. Both are in the audit list. */
  const finish = async (c: Context, state: string | undefined, answer: (p: Provider, s: Started) => Promise<Assertion>, only?: string): Promise<Response> => {
    const got = take(c, db, state), p = got && (only === undefined || only === got.orgId) ? getProvider(db, got.orgId) : null;
    if (!got || !p) return say(c, 400, "This sign-in was already used, is too old, or was started in another browser. Start again: /auth/login");
    let who: Assertion;
    try { who = await answer(p, got.data); } catch (e) {
      const why = e instanceof TenancyError ? e.message : `the identity provider's answer was not accepted (${(e as Error).message.split("\n")[0]})`;
      audit(db, { actor: "service:sign-in", kind: "sign_in", target: p.orgId, result: "refused", detail: why, org: p.orgId });
      return say(c, 401, `You are not signed in: ${e instanceof TenancyError ? e.message : "the identity provider's answer was not accepted"}.`);
    }
    try {
      const s = signIn(db, p.orgId, who);
      audit(db, { actor: `user:${s.userId}@${p.orgId}`, kind: "sign_in", target: p.orgId, result: "ok", detail: `${p.kind}, role ${s.role}`, org: p.orgId });
      return signedInPage(c, s.session.token, got.data.to);
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { actor: "service:sign-in", kind: "sign_in", target: p.orgId, result: "refused", detail: e.message, org: p.orgId });
      return say(c, 401, `You are not signed in: ${e.message}.`);
    }
  };
  app.get("/auth/oidc/callback", (c) => { const url = new URL(c.req.url), state = url.searchParams.get("state") ?? undefined; return finish(c, state, (p, s) => (p.kind === "oidc" ? oidcAnswer(p, url, s, state!) : Promise.reject(new TenancyError("this organisation signs in with SAML")))); });
  app.post("/auth/saml/:org/acs", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_ANSWER) return say(c, 400, "The identity provider's answer is too large.");
    const form = new URLSearchParams(text), response = form.get("SAMLResponse") ?? "";
    return finish(c, form.get("RelayState") ?? undefined, (p, s) => (p.kind === "saml" ? samlAnswer(p, response, s) : Promise.reject(new TenancyError("this organisation signs in with OIDC"))), c.req.param("org"));
  });
  app.get("/auth/saml/:org/metadata", (c) => {
    const p = getProvider(db, c.req.param("org"));
    if (!p || p.kind !== "saml") return say(c, 404, "No SAML sign-in is set up for that organisation.");
    return c.body(saml(p).generateServiceProviderMetadata(null, null), 200, { "content-type": "application/samlmetadata+xml; charset=utf-8" });
  });
}
