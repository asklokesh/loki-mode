import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: signing in through an identity provider, roles and SCIM (#860). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-tenancy.ts owns tokens and organisations; nothing drove an identity provider. The two providers here are made up and run in this
// process on 127.0.0.1: an OIDC one that signs real RS256 tokens, and a SAML one that signs real assertions with a certificate made for the run.
// Usage: bun control-people.ts <repo root> <temp dir>
//
// Plants (each alone, its leg red, then restored): sso.ts take() without the cookie check (another browser); sso.ts take() leaving the row (used
// twice); sso.ts expectedNonce dropped (a token of another sign-in); sso.ts validateInResponseTo never (an answer nobody asked for); people.ts signIn
// without the active check, and without the provisioned check; people.ts settleRole ignoring owner; auth.ts org:provision on viewer; queue.ts enqueue
// without the organisation check. Second reading: people.ts listPeople reading users again (unknown to another); sso.ts without mayTakeIn; people.ts dropMember
// without the identities row (stays out); queue.ts refusal without sameOrigin, without request.by, with the other organisation's item shown; sso.ts
// email_verified compared with === false; people.ts secretPlaceRefusal without the name rule.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts")), people = await import(join(CP, "db/people.ts"));
const { SignedXml } = await import(join(ROOT, "packages/control-plane/node_modules/xml-crypto"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const OWNER = "people-suite-owner", b64 = (v: unknown): string => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const SECRET = randomBytes(16).toString("hex"); // made for this run
process.env.PEOPLE_SUITE_SECRET = SECRET;

// ---- the Hub, served for real so redirects and cookies are a browser's ----
let n = 0;
const hub = (o: { loopback?: boolean; queue?: boolean } = {}) => {
  const dir = join(T, `hub-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  const app = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: o.loopback ?? false, token: OWNER, tenancy: true, queue: o.queue, owner: "ana" });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch });
  return { ...app, url: `http://127.0.0.1:${s.port}`, stop: () => { s.stop(true); app.close(); } };
};
type Hub = ReturnType<typeof hub>;
const api = async (h: Hub, method: string, path: string, tok: string, body?: unknown) => {
  const r = await fetch(`${h.url}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }), text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
};
/** A browser: follows one step at a time and keeps the Hub's cookie. */
class Browser {
  cookie = "";
  async go(url: string, init: RequestInit = {}): Promise<Response> {
    const r = await fetch(url, { redirect: "manual", ...init, headers: { ...(init.headers as Record<string, string>), ...(this.cookie ? { cookie: this.cookie } : {}) } });
    const set = r.headers.get("set-cookie"); if (set) this.cookie = set.split(";")[0]!;
    return r;
  }
}
const tokenIn = (page: string): string => /"loki-control-token", "(lkt_[^"]+)"/.exec(page)?.[1] ?? "";
/** Opens a sign-in link and presses its button, as the page does. */
const press = async (url: string) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); return { status: r.status, token: ((await r.json()) as { token?: string }).token ?? "" }; };
const audits = (h: Hub, kind: string) => h.db.$client.query("select actor, target, result, detail, org_id from actions where kind = ? order by id").all(kind) as { actor: string; target: string; result: string; detail: string | null; org_id: string }[];

// ---- the OIDC provider ----
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }), other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const idp = { claims: {} as Record<string, unknown>, signWith: key.privateKey, codes: new Map<string, URLSearchParams>(), url: "", tokenCalls: 0 };
const jwt = (claims: object): string => { const head = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64(claims)}`; return `${head}.${sign("sha256", Buffer.from(head), idp.signWith).toString("base64url")}`; };
const idpServer = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const u = new URL(req.url);
  if (u.pathname === "/.well-known/openid-configuration") return Response.json({ issuer: idp.url, authorization_endpoint: `${idp.url}/authorize`, token_endpoint: `${idp.url}/token`, jwks_uri: `${idp.url}/jwks`, userinfo_endpoint: `${idp.url}/me`, response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] });
  if (u.pathname === "/jwks") return Response.json({ keys: [{ ...createPublicKey(key.privateKey).export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
  if (u.pathname === "/authorize") { const code = randomBytes(8).toString("hex"); idp.codes.set(code, u.searchParams); const back = new URL(u.searchParams.get("redirect_uri")!); back.searchParams.set("code", code); back.searchParams.set("state", u.searchParams.get("state")!); return new Response(null, { status: 302, headers: { location: back.href } }); }
  if (u.pathname === "/token") {
    idp.tokenCalls++;
    const f = new URLSearchParams(await req.text()), asked = idp.codes.get(f.get("code") ?? "");
    const pkce = asked && createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === asked.get("code_challenge"), auth = req.headers.get("authorization") === `Basic ${Buffer.from(`hub:${SECRET}`).toString("base64")}`;
    if (!asked || !pkce || !auth) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    return Response.json({ access_token: "at", token_type: "Bearer", id_token: jwt({ iss: idp.url, aud: "hub", iat: now, exp: now + 300, nonce: asked.get("nonce"), ...idp.claims }) });
  }
  if (u.pathname === "/me") return Response.json({ sub: idp.claims.sub }); // a provider that has the user info and names no address there either
  return new Response("no", { status: 404 });
} });
idp.url = `http://127.0.0.1:${idpServer.port}`;
const oidcOn = (h: Hub, org: string, more: Record<string, unknown> = {}) => api(h, "PUT", `/v1/org/sign-in?org=${org}`, OWNER, { kind: "oidc", issuer: idp.url, client_id: "hub", client_secret: "env:PEOPLE_SUITE_SECRET", base_url: h.url, default_role: "viewer", ...more });
/** One whole sign-in: the Hub, the provider, the Hub. */
async function oidcIn(h: Hub, claims: Record<string, unknown>, o: { org?: string; to?: string; browser?: Browser } = {}) {
  idp.claims = claims;
  const b = o.browser ?? new Browser(), first = await b.go(`${h.url}/auth/login?${o.org ? `org=${o.org}&` : ""}to=${encodeURIComponent(o.to ?? "")}`), at = await fetch(first.headers.get("location")!, { redirect: "manual" }), back = at.headers.get("location")!, last = await b.go(back), page = await last.text();
  return { status: last.status, page, token: tokenIn(page), back, browser: b, cookie: first.headers.get("set-cookie") ?? "", where: last.headers.get("location") ?? "" };
}
const ORG = (h: Hub) => { ten.createOrg(h.db, { id: "acme" }); ten.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/api"] }); ten.createOrg(h.db, { id: "beta" }); ten.addProjectRepos(h.db, { orgId: "beta", repos: ["beta/web"] }); };

await leg("OIDC: a person signs in through their organisation's provider and is that person everywhere: a session of their own, their role's reach, their name on what they do", async () => {
  const h = hub(); ORG(h);
  eq((await oidcOn(h, "acme", { group_roles: { "hub-admins": "admin", devs: "operator" } })).status, 200, "set by the owner");
  const s = await oidcIn(h, { sub: "u-1", email: "Mia@Acme.example", name: "Mia", email_verified: true, groups: ["devs"] }, { to: "/runs/a/b" });
  ok(s.status === 200 && s.token && s.page.includes('location.replace("/#/runs/a/b")') && /HttpOnly/i.test(s.cookie) && /SameSite=Lax/i.test(s.cookie), `signed in: ${s.status} ${s.page.slice(0, 200)} ${s.cookie}`);
  const me = await api(h, "GET", "/v1/whoami", s.token);
  eq([me.json.kind, me.json.user, me.json.org, me.json.role, me.json.scopes], ["user", "mia@acme.example", "acme", "operator", ["runs:read", "runs:write", "org:read", "work:start", "fleet:stop"]], "whoami"); // fleet:stop: the one stop for every runner (13.4.0)
  const row = h.db.$client.query("select expires_at e, name from api_tokens where user_id = 'mia@acme.example'").get() as { e: string; name: string };
  ok(Math.abs(Date.parse(row.e) - Date.now() - people.SESSION_MS) < 60_000 && row.name.startsWith("signin-"), `a session of 12 hours: ${JSON.stringify(row)}`);
  eq((await api(h, "GET", "/v1/audit", s.token)).json.code, "scope_missing", "an operator reads no audit rows");
  eq(audits(h, "sign_in").map((x) => [x.actor, x.result, x.org_id]), [["user:mia@acme.example@acme", "ok", "acme"]], "the sign-in is in the audit list under the person");
  const up = await oidcIn(h, { sub: "u-1", email: "mia@acme.example", groups: ["devs", "hub-admins"] });
  eq([(await api(h, "GET", "/v1/whoami", up.token)).json.role, (await api(h, "GET", "/v1/whoami", s.token)).json.role, (await api(h, "GET", "/v1/audit", up.token)).status], ["admin", "admin", 200], "a new group at the provider: the strongest role, in every session of theirs");
  eq([(await api(h, "DELETE", `/v1/sessions/${up.token.split("_")[1]}`, up.token)).status, (await api(h, "GET", "/v1/whoami", up.token)).status, (await api(h, "GET", "/v1/whoami", s.token)).status], [200, 401, 200], "signing out ends that session only");
  ok(!JSON.stringify([h.db.$client.query("select * from actions").all(), h.db.$client.query("select * from sso_providers").all(), h.db.$client.query("select * from sso_requests").all(), (await api(h, "GET", "/v1/org/sign-in?org=acme", OWNER)).json]).includes(SECRET), "the client secret is nowhere in the store or an answer");
  eq((await (await fetch(`${h.url}/health`)).json() as { sign_in: string }).sign_in, "/auth/login", "the page can offer it"); h.stop();
});
await leg("OIDC: an answer is refused when it was used before, comes to another browser, belongs to another sign-in, is signed by another key, or has an unverified address", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme"); const good = { sub: "u-1", email: "mia@acme.example" };
  const s = await oidcIn(h, good); ok(s.token, "signed in once");
  const again = await s.browser.go(s.back); eq([again.status, tokenIn(await again.text()), (again.headers.get("location") ?? "").startsWith("/#signin?why=sso_old")], [302, "", true], "the same answer again");
  idp.claims = good;
  const b = new Browser(), at = await fetch((await b.go(`${h.url}/auth/login`)).headers.get("location")!, { redirect: "manual" }), back = at.headers.get("location")!, calls = idp.tokenCalls;
  eq([(await new Browser().go(back)).status, (await s.browser.go(back)).status, idp.tokenCalls], [302, 302, calls], "another browser, with no cookie and with its own: the provider is not even asked"); eq((await b.go(back)).status, 200, "the browser that started it");
  const refused = async (claims: Record<string, unknown>, w: string) => { const r = await oidcIn(h, claims); eq([r.status, r.token, r.where.startsWith("/#signin?why=")], [302, "", true], `${w}: ${r.where}`); };
  await refused({ ...good, nonce: "of-another-sign-in" }, "nonce"); await refused({ ...good, aud: "another-client" }, "audience"); await refused({ ...good, iss: "https://elsewhere.example" }, "issuer"); await refused({ ...good, email_verified: false }, "unverified address"); await refused({ ...good, email_verified: "false" }, "unverified address, said as a word"); await refused({ sub: "u-2" }, "no address");
  idp.signWith = other.privateKey; try { await refused(good, "another key"); } finally { idp.signWith = key.privateKey; }
  await refused({ sub: "u-9", email: "mia@acme.example" }, "the address of someone who signs in with another account");
  eq(audits(h, "sign_in").filter((x) => x.result === "refused").length, 8, "each refusal is in the audit list"); h.stop();
});
await leg("the sign-in reaches only its own organisation: an admin there reads and changes nothing of another, and cannot touch the provider's settings or an owner", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme", { default_role: "admin" });
  const a = await oidcIn(h, { sub: "u-1", email: "root@acme.example" }), ev = (run: string, repo: string) => ({ v: 1, seq: 0, ts: "2026-12-01T00:00:00.000Z", run, type: "run.started", stage: null, data: { origin_repo: repo } });
  for (const [run, repo] of [["r1", "acme/api"], ["r2", "beta/web"], ["r3", "ana/own"]]) await api(h, "POST", "/v1/ingest", OWNER, { source: "s", run_id: run, events: [ev(run!, repo!)] });
  eq((await api(h, "GET", "/v1/runs", a.token)).json.runs.map((r: { run_id: string }) => r.run_id), ["r1"], "runs");
  eq([(await api(h, "GET", "/v1/org/members?org=beta", a.token)).json.org, (await api(h, "GET", "/v1/org/sign-in?org=beta", a.token)).json.org], ["acme", "acme"], "asking for another organisation answers with their own");
  eq([(await oidcOn({ ...h, url: h.url } as Hub, "acme")).status, (await api(h, "PUT", "/v1/org/sign-in", a.token, {})).json.code], [200, "scope_missing"], "the provider's settings are the owner's");
  ten.createUser(h.db, { id: "bo" }); ten.setMembership(h.db, { orgId: "acme", userId: "bo", role: "owner" });
  eq([(await api(h, "PUT", "/v1/org/members/bo", a.token, { role: "viewer" })).status, (await api(h, "DELETE", "/v1/org/members/bo", a.token)).status, (await api(h, "PUT", "/v1/org/members/root@acme.example", a.token, { role: "owner" })).status], [400, 400, 400], "owners");
  ten.createUser(h.db, { id: "cy" }); eq((await api(h, "PUT", "/v1/org/members/cy", a.token, { role: "operator" })).json, { ok: true, org: "acme", user: "cy", role: "operator" }, "gives a role");
  // a role made for a service holds scopes no admin has; given to a person it would come back at their next sign-in (plant: sso.ts ownersOnly without GIVEN_ROLES)
  for (const role of ["worker", "intake", "provisioner"]) { const r = await api(h, "PUT", "/v1/org/members/cy", a.token, { role }); eq([r.status, r.json.error, ten.listMembers(h.db, "acme").find((m: { user_id: string }) => m.user_id === "cy")?.role], [400, "role must be one of admin, operator, member, viewer", "operator"], `not the role ${role}`); }
  eq(audits(h, "member.set").map((x) => [x.actor, x.target, x.result]), [["user:root@acme.example@acme", "bo", "refused"], ["user:root@acme.example@acme", "root@acme.example", "refused"], ["user:root@acme.example@acme", "cy", "ok"], ...[1, 2, 3].map(() => ["user:root@acme.example@acme", "cy", "refused"])], "each under the person who did it"); h.stop();
});
await leg("the last admin of an organisation cannot remove or lower themselves, and the answer says why and what to do; with a second admin they can", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme", { default_role: "admin" }); const a = await oidcIn(h, { sub: "u-1", email: "root@acme.example" }), me = "/v1/org/members/root@acme.example";
  const say = "You are the last admin of acme, so nobody in it could give roles after this. Make somebody else an admin first, or ask the person who runs this Hub to do it.";
  const gone = await api(h, "DELETE", me, a.token), low = await api(h, "PUT", me, a.token, { role: "viewer" });
  eq([gone.status, gone.json.error, low.status, low.json.error, (await api(h, "GET", "/v1/whoami", a.token)).json.role], [400, say, 400, say, "admin"], "refused with the reason, and nothing changed");
  ten.createUser(h.db, { id: "cy" }); eq((await api(h, "PUT", "/v1/org/members/cy", a.token, { role: "admin" })).status, 200, "a second admin");
  eq([(await api(h, "PUT", me, a.token, { role: "viewer" })).status, (await api(h, "GET", "/v1/whoami", a.token)).json.role], [200, "viewer"], "then it goes"); h.stop();
});
await leg("a person of one organisation is unknown to another: its provider neither reads nor renames them, and its admin cannot take them in", async () => {
  const h = hub(); ORG(h); const mk = (org: string, name: string, role: string) => ten.createToken(h.db, { orgId: org, name, role }).token as string, a = mk("acme", "okta", "provisioner"), b = mk("beta", "okta", "provisioner"), adm = mk("acme", "adm", "admin");
  await api(h, "POST", "/scim/v2/Users", b, { userName: "bob@beta.example", displayName: "Bob Private", emails: [{ value: "bob@home.example", primary: true }] });
  const own = async () => { const x = (await api(h, "GET", "/scim/v2/Users/bob@beta.example", b)).json; return [x.displayName, x.emails[0].value]; };
  eq([(await api(h, "PUT", "/v1/org/members/bob@beta.example", adm, { role: "viewer" })).json.error, (await api(h, "PUT", "/v1/org/members/nobody@x.example", adm, { role: "viewer" })).json.error], ["no user bob@beta.example", "no user nobody@x.example"], "the same answer as for a name nobody has");
  const seen = await api(h, "POST", "/scim/v2/Users", a, { userName: "bob@beta.example" }); eq([seen.status, seen.text.includes("Bob Private"), seen.text.includes("home.example")], [201, false, false], "acme's provider adds the same address and learns nothing");
  await api(h, "PATCH", "/scim/v2/Users/bob@beta.example", a, { Operations: [{ op: "replace", path: "displayName", value: "Renamed" }] }); eq(await own(), ["Bob Private", "bob@home.example"], "beta's person keeps their name");
  eq([ten.listMembers(h.db, "acme"), ten.listMembers(h.db, "beta")].map((ms: { user_id: string; name: string }[]) => ms.find((m) => m.user_id === "bob@beta.example")?.name), ["Renamed", "Bob Private"], "each member list has its own"); h.stop();
});
await leg("a person an admin removes stays out: signing in again gives nothing until somebody gives a role", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme"); const adm = ten.createToken(h.db, { orgId: "acme", name: "adm", role: "admin" }).token as string, mia = { sub: "u-1", email: "mia@acme.example" };
  const s = await oidcIn(h, mia); ok(s.token, "in"); eq((await api(h, "DELETE", "/v1/org/members/mia@acme.example", adm)).status, 200, "removed");
  eq([(await api(h, "GET", "/v1/whoami", s.token)).status, (await oidcIn(h, mia)).status, ten.listMembers(h.db, "acme").length], [401, 302, 0], "out, and still out after a new sign-in");
  eq((await api(h, "PUT", "/v1/org/members/mia@acme.example", adm, { role: "member" })).status, 200, "given back"); const again = await oidcIn(h, mia); eq((await api(h, "GET", "/v1/whoami", again.token)).json.role, "member", "with the role the admin gave");
  let said = ""; const io = { out: (x: string) => { said += x; }, err: (x: string) => { said += x; } }; eq([ten.runTenancyCommand(h.db, ["member", "remove", "acme", "mia@acme.example"], io), (await oidcIn(h, mia)).status], [0, 302], `the command does the same: ${said}`); h.stop();
});
await leg("the Hub's own page starts and cancels work for an operator, another site's page does not; the work is theirs, whoever's machine runs it, and nobody can say it is somebody else's", async () => {
  const h = hub({ queue: true }); ORG(h); await oidcOn(h, "acme", { group_roles: { devs: "operator" } }); const op = (await oidcIn(h, { sub: "o", email: "op@acme.example", groups: ["devs"] })).token;
  const from = async (origin: string, path: string, body: unknown) => { const r = await fetch(`${h.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${op}`, "content-type": "application/json", origin }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() as any }; };
  const mine = await from(h.url, "/v1/start", { target: "acme/api#7" }); eq([mine.status, (await from("https://evil.example", "/v1/start", { target: "acme/api#8" })).status], [200, 403], "start");
  const { itemStartFlags } = await import(join(ROOT, "loki-ts/src/commands/queue.ts")), item = (await api(h, "GET", `/v1/queue/items/${mine.json.item_id}`, op)).json.item;
  eq([item.request.by, (await itemStartFlags(item.request)).env.LOKI_ACTOR, (await itemStartFlags({ ...item.request, budget: "5" })).env.LOKI_ACTOR], ["op@acme.example", "op@acme.example", "op@acme.example"], "the worker's run is recorded, and held to a cap, under the person who asked");
  const intake = (org: string) => ten.createToken(h.db, { orgId: org, name: "in", role: "intake" }).token as string, ia = intake("acme"), ib = intake("beta"), add = (tok: string, ref: string, key: string) => api(h, "POST", "/v1/queue/items", tok, { kind: "start", ref, repo: ref.split("#")[0], dedupe_key: key, request: { by: "op@acme.example" } });
  eq((await add(ib, "beta/web#1", "k1")).json.item.request, {}, "a request cannot name a person");
  const clash = await add(ia, "acme/api#1", "k1"); eq([clash.status, clash.text.includes("beta/web")], [409, false], "a key another organisation used: refused without showing its item");
  await add(ia, "acme/api#2", "k2"); eq((await add(ia, "acme/api#3", "k2")).json.item.ref, "acme/api#2", "its own item is shown");
  eq([(await from("https://evil.example", `/v1/queue/items/${mine.json.item_id}/cancel`, {})).status, (await from(h.url, `/v1/queue/items/${mine.json.item_id}/cancel`, {})).status], [403, 200], "cancel"); h.stop();
});
await leg("operators start and cancel work of their organisation's repositories on a Hub that hands work out; viewers cannot, and nobody can on a loopback Hub, where a start is a process of its machine", async () => {
  const h = hub({ queue: true }); ORG(h); await oidcOn(h, "acme", { group_roles: { devs: "operator" } });
  const op = (await oidcIn(h, { sub: "o", email: "op@acme.example", groups: ["devs"] })).token, view = (await oidcIn(h, { sub: "v", email: "v@acme.example" })).token;
  const go = (tok: string, target: string) => api(h, "POST", "/v1/start", tok, { target });
  const mine = await go(op, "acme/api#7"), theirs = await go(op, "beta/web#7");
  eq([mine.status, mine.json.state, theirs.status, theirs.json.code, (await go(view, "acme/api#8")).json.code], [200, "queued", 403, "repo_not_in_org", "scope_missing"], "start");
  const b = await go(OWNER, "beta/web#9");
  eq([(await api(h, "GET", "/v1/queue/items", op)).json.items.map((x: { ref: string }) => x.ref), (await api(h, "GET", `/v1/queue/items/${b.json.item_id}`, op)).status, (await api(h, "POST", `/v1/queue/items/${b.json.item_id}/cancel`, op, {})).status, (await api(h, "POST", `/v1/queue/items/${mine.json.item_id}/cancel`, view, {})).json.code], [["acme/api#7"], 404, 404, "scope_missing"], "another organisation's item is unknown; a viewer cancels nothing");
  eq((await api(h, "POST", `/v1/queue/items/${mine.json.item_id}/cancel`, op, {})).json.item.state, "cancelled", "cancel");
  eq(audits(h, "queue.enqueue").map((x) => [x.actor, x.org_id]), [["user:op@acme.example@acme", "acme"], ["ana", "beta"]], "who started what"); h.stop();
  const l = hub({ loopback: true, queue: true }); ORG(l); await oidcOn(l, "acme", { default_role: "admin" }); const adm = (await oidcIn(l, { sub: "a", email: "a@acme.example" })).token;
  eq((await api(l, "POST", "/v1/start", adm, { target: "acme/api#7" })).json.code, "scope_missing", "loopback"); l.stop();
});

// ---- the SAML provider ----
const crt = join(T, "idp.crt"), pem = join(T, "idp.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", pem, "-out", crt, "-days", "2", "-subj", "/CN=made-up-idp"], { stdio: "ignore" });
const samlOn = (h: Hub, more: Record<string, unknown> = {}) => api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { kind: "saml", issuer: "https://idp.example/entity", sso_url: "https://idp.example/sso", idp_cert: readFileSync(crt, "utf8"), base_url: h.url, default_role: "viewer", ...more });
/** The provider's signed answer to one request, as its page would post it. */
function samlAnswer(h: Hub, o: { inResponseTo: string; email: string; groups?: string[]; audience?: string; signWith?: string; ageMs?: number; tamper?: (x: string) => string }): string {
  const at = (ms: number) => new Date(Date.now() - (o.ageMs ?? 0) + ms).toISOString(), acs = `${h.url}/auth/saml/acme/acs`, id = `_${randomBytes(8).toString("hex")}`;
  const attr = (name: string, vs: string[]) => `<saml:Attribute Name="${name}">${vs.map((v) => `<saml:AttributeValue>${v}</saml:AttributeValue>`).join("")}</saml:Attribute>`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="r${id}" Version="2.0" IssueInstant="${at(0)}" Destination="${acs}" InResponseTo="${o.inResponseTo}"><saml:Issuer>https://idp.example/entity</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="${id}" Version="2.0" IssueInstant="${at(0)}"><saml:Issuer>https://idp.example/entity</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${o.email.split("@")[0]}-id</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${at(300_000)}" Recipient="${acs}" InResponseTo="${o.inResponseTo}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? `${h.url}/auth/saml/acme/metadata`}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement>${attr("email", [o.email])}${attr("groups", o.groups ?? [])}</saml:AttributeStatement></saml:Assertion></samlp:Response>`;
  const s = new SignedXml({ privateKey: readFileSync(o.signWith ?? pem), signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#" });
  s.addReference({ xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256", transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"] });
  s.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  return Buffer.from((o.tamper ?? ((x: string) => x))(s.getSignedXml())).toString("base64");
}
async function samlStart(h: Hub, b: Browser) {
  const to = new URL((await b.go(`${h.url}/auth/login?org=acme&to=/work`)).headers.get("location")!), { inflateRawSync } = await import("node:zlib");
  return { relay: to.searchParams.get("RelayState")!, id: / ID="([^"]+)"/.exec(inflateRawSync(Buffer.from(to.searchParams.get("SAMLRequest")!, "base64")).toString())![1]!, at: to.origin + to.pathname };
}
const post = (h: Hub, b: Browser, relay: string, SAMLResponse: string) => b.go(`${h.url}/auth/saml/acme/acs`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ SAMLResponse, RelayState: relay }).toString() });
await leg("SAML: a person signs in with a signed assertion that answers this browser's own request, and gets the role of their groups", async () => {
  const h = hub(); ORG(h); const set = await samlOn(h, { group_roles: { "hub-admins": "admin" } }); eq(set.status, 200, `set: ${set.text}`);
  const b = new Browser(), s = await samlStart(h, b); eq(s.at, "https://idp.example/sso", "sent to the provider");
  const r = await post(h, b, s.relay, samlAnswer(h, { inResponseTo: s.id, email: "sam@acme.example", groups: ["hub-admins", "x"] })), page = await r.text();
  eq([r.status, (await api(h, "GET", "/v1/whoami", tokenIn(page))).json], [200, { ...(await api(h, "GET", "/v1/whoami", tokenIn(page))).json, user: "sam@acme.example", org: "acme", role: "admin" }], `signed in: ${page.slice(0, 200)}`);
  const meta = await (await fetch(`${h.url}/auth/saml/acme/metadata`)).text(); ok(meta.includes(`${h.url}/auth/saml/acme/acs`) && meta.includes("AssertionConsumerService"), `metadata: ${meta.slice(0, 200)}`); h.stop();
});
await leg("SAML: refused when used before, when nobody asked for it, when it answers another request, for another service, too old, unsigned, changed after signing, or signed by someone else", async () => {
  const h = hub(); ORG(h); await samlOn(h); const mail = "sam@acme.example";
  const attempt = async (w: string, want: number, make: (s: { id: string }) => string, relay?: string) => { const b = new Browser(), s = await samlStart(h, b), r = await post(h, b, relay ?? s.relay, make(s)), page = await r.text(); eq([r.status, tokenIn(page), (r.headers.get("location") ?? "").startsWith("/#signin?why=")], [302, "", true], `${w} (was ${want}): ${r.headers.get("location")}`); };
  const b = new Browser(), s = await samlStart(h, b), a = samlAnswer(h, { inResponseTo: s.id, email: mail }); ok(tokenIn(await (await post(h, b, s.relay, a)).text()), "good once"); eq((await post(h, b, s.relay, a)).status, 302, "again");
  eq((await post(h, new Browser(), s.relay, a)).status, 302, "with no sign-in started");
  await attempt("another relay", 400, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail }), "made-up"); await attempt("another request", 401, () => samlAnswer(h, { inResponseTo: "_someone-elses", email: mail })); await attempt("another service", 401, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail, audience: "https://other.example" }));
  await attempt("too old", 401, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail, ageMs: 3_600_000 })); await attempt("changed", 401, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail, tamper: (t) => t.replaceAll("sam@acme.example", "boss@acme.example") }));
  await attempt("unsigned", 401, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail, tamper: (t) => t.replace(/<(ds:)?Signature[\s\S]*<\/(ds:)?Signature>/, "") }));
  const own = join(T, "own.pem"); writeFileSync(own, other.privateKey.export({ type: "pkcs8", format: "pem" })); await attempt("another key", 401, (x) => samlAnswer(h, { inResponseTo: x.id, email: mail, signWith: own })); h.stop();
});
await leg("SCIM: the provider adds, changes, deactivates and removes people and groups; a role follows the groups; a deactivated person is out at once and cannot sign in", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme", { default_role: "none", group_roles: { "Hub Admins": "admin", Devs: "operator" } });
  const tok = ten.createToken(h.db, { orgId: "acme", name: "okta", role: "provisioner" }).token as string, scim = (m: string, p: string, b?: unknown) => api(h, m, `/scim/v2${p}`, tok, b);
  const mia = await scim("POST", "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "Mia@acme.example", externalId: "00u1", name: { givenName: "Mia", familyName: "Ng" }, emails: [{ value: "mia@acme.example", primary: true }], active: true });
  eq([mia.status, mia.json.id, mia.json.active, mia.json.name.formatted, (await scim("POST", "/Users", { userName: "mia@acme.example" })).status], [201, "mia@acme.example", true, "Mia Ng", 409], "added once");
  eq([(await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "mia@acme.example"')}`)).json.totalResults, (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "no@acme.example"')}`)).json.totalResults, (await scim("GET", "/Users?filter=active%20pr")).status, (await scim("GET", "/Users/none")).status], [1, 0, 400, 404], "found by filter");
  eq((await oidcIn(h, { sub: "m", email: "mia@acme.example" })).status, 302, "in no group with a role yet");
  const g = await scim("POST", "/Groups", { displayName: "Devs", members: [{ value: "mia@acme.example" }] }); eq([g.status, g.json.members], [201, [{ value: "mia@acme.example" }]], "group");
  const s = await oidcIn(h, { sub: "m", email: "mia@acme.example" }), role = async () => (await api(h, "GET", "/v1/whoami", s.token)).json.role ?? "out"; eq(await role(), "operator", "the group's role");
  const adm = await scim("POST", "/Groups", { displayName: "Hub Admins", members: [] }); await scim("PATCH", `/Groups/${adm.json.id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Add", path: "members", value: [{ value: "mia@acme.example" }] }] }); eq(await role(), "admin", "a stronger group");
  await scim("PATCH", `/Groups/${adm.json.id}`, { Operations: [{ op: "remove", path: 'members[value eq "mia@acme.example"]' }] }); eq(await role(), "operator", "and out of it again");
  eq((await oidcIn(h, { sub: "z", email: "zed@acme.example", groups: ["Devs"] })).status, 302, "someone the provider never added cannot sign in, whatever their token says");
  eq((await scim("PATCH", "/Users/mia@acme.example", { Operations: [{ op: "Replace", path: "active", value: "False" }] })).json.active, false, "deactivated");
  eq([(await api(h, "GET", "/v1/whoami", s.token)).status, (await oidcIn(h, { sub: "m", email: "mia@acme.example" })).status], [401, 302], "their session ended and they cannot sign in");
  await scim("PATCH", "/Users/mia@acme.example", { Operations: [{ op: "replace", value: { active: true, displayName: "Mia N." } }] }); const s2 = await oidcIn(h, { sub: "m", email: "mia@acme.example" }); eq([(await api(h, "GET", "/v1/whoami", s2.token)).json.role, (await api(h, "GET", "/v1/whoami", s.token)).status, (await scim("GET", "/Users/mia@acme.example")).json.displayName], ["operator", 401, "Mia N."], "given back: the same role, no old session");
  eq([(await scim("DELETE", "/Users/mia@acme.example")).status, (await scim("GET", "/Users/mia@acme.example")).status, (await api(h, "GET", "/v1/whoami", s2.token)).status, (await scim("GET", `/Groups/${g.json.id}`)).json.members], [204, 404, 401, []], "removed");
  eq([(await scim("DELETE", `/Groups/${g.json.id}`)).status, (await scim("GET", "/Groups")).json.totalResults], [204, 1], "group removed");
  ok(audits(h, "people.change").every((x) => x.actor === "service:okta@acme" && x.org_id === "acme") && audits(h, "people.add").length === 2, "each change is the named service's"); h.stop();
});
await leg("SCIM: its token opens nothing else, no other token opens it, it reaches its own organisation only and never an owner", async () => {
  const h = hub(); ORG(h); const mk = (org: string, name: string, role: string) => ten.createToken(h.db, { orgId: org, name, role }).token as string, a = mk("acme", "okta", "provisioner"), b = mk("beta", "okta", "provisioner"), adm = mk("acme", "bot", "admin");
  eq([(await api(h, "GET", "/v1/runs", a)).json.code, (await api(h, "GET", "/v1/org/members", a)).json.code, (await api(h, "GET", "/scim/v2/Users", adm)).json.code, (await api(h, "GET", "/scim/v2/Users", "none")).status], ["scope_missing", "scope_missing", "scope_missing", 401], "reach");
  await api(h, "POST", "/scim/v2/Users", a, { userName: "x@acme.example" }); eq([(await api(h, "GET", "/scim/v2/Users", b)).json.totalResults, (await api(h, "DELETE", "/scim/v2/Users/x@acme.example", b)).status], [0, 404], "another organisation's people are unknown");
  ten.createUser(h.db, { id: "bo@acme.example" }); ten.setMembership(h.db, { orgId: "acme", userId: "bo@acme.example", role: "owner" }); eq((await api(h, "POST", "/scim/v2/Users", a, { userName: "bo@acme.example", active: false })).status, 400, "an owner is not the provider's to keep");
  const bo = () => ten.listMembers(h.db, "acme").find((m: { user_id: string }) => m.user_id === "bo@acme.example")?.role; eq([bo(), (await api(h, "POST", "/scim/v2/Users", a, { userName: "bo@acme.example" })).status, bo()], ["owner", 400, "owner"], "still an owner");
  // someone the provider added and the Hub's owner made an owner since: its groups and its deactivation change nothing
  await oidcOn(h, "acme", { group_roles: { Devs: "operator" } }); ten.setMembership(h.db, { orgId: "acme", userId: "x@acme.example", role: "owner" }); const role = () => ten.listMembers(h.db, "acme").find((m: { user_id: string }) => m.user_id === "x@acme.example")?.role;
  eq([(await api(h, "POST", "/scim/v2/Groups", a, { displayName: "Devs", members: [{ value: "x@acme.example" }] })).status, role(), (await api(h, "PATCH", "/scim/v2/Users/x@acme.example", a, { Operations: [{ op: "replace", path: "active", value: false }] })).status, (await api(h, "DELETE", "/scim/v2/Users/x@acme.example", a)).status, role()], [201, "owner", 400, 400, "owner"], "made an owner later"); h.stop();
});
await leg("the settings refuse a secret, a plain-http address of another machine, a role nobody may be given, and settings that would let nobody in; loki control tenancy sign-in does the same", async () => {
  const h = hub(); ORG(h);
  for (const [bad, why] of [[{ client_secret: "s3cr3t-itself" }, /never the secret itself/], [{ client_secret: "env:HUB_OIDC_CLIENT" }, /does not read as a secret/], [{ issuer: "http://idp.example" }, /must be https/], [{ base_url: "http://hub.example" }, /must be https/], [{ default_role: "owner" }, /must be one of/], [{ group_roles: { g: "worker" } }, /group_roles/], [{ default_role: "none" }, /nobody could sign in/], [{ client_id: "" }, /client_id is required/]] as const) { const r = await oidcOn(h, "acme", bad); ok(r.status === 400 && why.test(r.json.error), `${JSON.stringify(bad)}: ${r.status} ${r.text}`); }
  eq((await api(h, "GET", "/v1/org/sign-in?org=acme", OWNER)).json.provider, null, "nothing was saved"); { const no = await fetch(`${h.url}/auth/login`, { redirect: "manual" }); eq([no.status, no.headers.get("location")], [302, "/#signin?why=setup"], "no sign-in set up: the app says so"); }
  let said = ""; const run = (...a: string[]) => { said = ""; return ten.runTenancyCommand(h.db, a, { out: (x: string) => { said += x; }, err: (x: string) => { said += x; } }); };
  eq(run("sign-in", "set", "acme", "saml", "--issuer", "https://idp.example/entity", "--sso-url", "https://idp.example/sso", "--idp-cert", crt, "--base-url", "https://hub.example.com/", "--default-role", "none", "--group-role", "Hub Admins=admin", "--group-role", "Devs=operator"), 0, `set: ${said}`);
  ok(said.includes("https://hub.example.com/auth/saml/acme/acs") && said.includes("Hub Admins = admin, Devs = operator; nobody else"), said);
  eq([run("sign-in", "set", "acme", "oidc", "--issuer", "https://idp.example", "--client-id", "x", "--client-secret", "s3cr3t", "--base-url", "https://hub.example.com", "--default-role", "viewer"), run("sign-in", "show", "acme"), run("sign-in", "remove", "acme"), run("sign-in", "remove", "acme")], [1, 0, 0, 1], "refused, shown, removed once"); h.stop();
});
await leg("an invite link made in the Hub: one use, a role at or below the inviter's own, ends when the inviter said, kept as a hash, audited, taken back", async () => {
  const h = hub(); ORG(h); const mk = (name: string, role: string) => ten.createToken(h.db, { orgId: "acme", name, role }).token as string, adm = mk("adm", "admin"), op = mk("op", "operator");
  const made = await api(h, "POST", "/v1/org/invites", adm, { role: "operator", expires_hours: 5 });
  eq(made.status, 200, "an admin invites"); ok(made.json.url.startsWith(h.url) && /\/invite\/[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/.test(made.json.url), "the link is shown once"); ok(Math.abs(Date.parse(made.json.expires_at) - Date.now() - 5 * 3_600_000) < 60_000, "it ends when the inviter said");
  const secret = made.json.path.split(".")[1] as string; ok(!JSON.stringify(h.db.$client.query("select * from org_invites").all()).includes(secret), "only a hash is kept");
  eq((await api(h, "GET", "/v1/org/invites", adm)).json.invites.map((i: { state: string }) => i.state), ["open"], "listed as open, never with a secret"); ok(!(await api(h, "GET", "/v1/org/invites", adm)).text.includes(secret), "the list holds no secret");
  eq([(await api(h, "POST", "/v1/org/invites", adm, { role: "owner" })).status, (await api(h, "POST", "/v1/org/invites", adm, { role: "worker" })).status, (await api(h, "POST", "/v1/org/invites", adm, { role: "viewer", expires_hours: 0 })).status, (await api(h, "POST", "/v1/org/invites", op, { role: "viewer" })).status], [400, 400, 400, 403], "no role above the inviter's, none made for a service, a bad end refused, an operator holds no org:admin");
  const tokenOf = (url: string) => url.split("/invite/")[1]!, go = await fetch(made.json.url, { redirect: "manual" }); eq([go.status, go.headers.get("location")], [302, `/#join/${tokenOf(made.json.url)}`], "the link opens the app's join page"); const look = (await (await fetch(`${h.url}/auth/invite/${tokenOf(made.json.url)}`)).json()) as Record<string, unknown>; eq([look.state, look.org, look.org_name, look.role], ["open", "acme", "acme", "operator"], "which names the organisation");
  const join = (url: string, body: string) => fetch(`${h.url}/invite/${url.split("/invite/")[1]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.fromEntries(new URLSearchParams(body))) });
  const first = await join(made.json.url, "name=Nia+Okafor&email=Nia%40Acme.example"); const sess = ((await first.json()) as { token: string }).token; ok(sess.startsWith("lkt_"), "the person is signed in");
  const who = await api(h, "GET", "/v1/me", sess); eq([who.json.name, who.json.role, who.json.org, who.json.org_name], ["Nia Okafor", "operator", "acme", "acme"], "with the role invited, in the organisation by its name");
  eq([(await join(made.json.url, "name=Eve&email=eve%40acme.example")).status, ((await (await fetch(`${h.url}/auth/invite/${tokenOf(made.json.url)}`)).json()) as { state: string }).state], [400, "used"], "a second use is refused");
  eq((await api(h, "GET", "/v1/org/invites", adm)).json.invites[0].state, "used", "and the list says used");
  const two = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }); eq((await api(h, "DELETE", `/v1/org/invites/${two.json.id}`, adm)).status, 200, "taken back"); eq((await join(two.json.url, "name=Eve&email=eve%40acme.example")).status, 400, "a taken-back link opens nothing");
  const three = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }); h.db.$client.query("update org_invites set expires_at = ? where id = ?").run(new Date(Date.now() - 1000).toISOString(), three.json.id); eq((await join(three.json.url, "name=Eve&email=eve%40acme.example")).status, 400, "an ended link opens nothing");
  const four = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }); eq((await join(four.json.url.replace(/.$/, "x"), "name=Eve&email=eve%40acme.example")).status, 400, "a wrong secret opens nothing");
  eq((await join(four.json.url, "name=Nia&email=nia%40acme.example")).status, 400, "a person who already has access is refused"); eq((await api(h, "GET", "/v1/org/invites", adm)).json.invites.find((i: { id: string }) => i.id === four.json.id).state, "open", "and the invite was not used up by it");
  eq((await api(h, "GET", "/v1/org/invites?org=beta", adm)).json.org, "acme", "an admin sees their own organisation's invites only");
  eq(["invite.create", "invite.use", "invite.take_back"].map((k) => audits(h, k).length > 0), [true, true, true], "each step is in the audit list"); ok(!JSON.stringify(h.db.$client.query("select detail, target from actions").all()).includes(secret), "no secret in the audit list");
  await oidcOn(h, "acme"); eq([(await api(h, "POST", "/v1/org/invites?org=acme", OWNER, { role: "viewer" })).json.code, ((await join(four.json.url, "name=Zed&email=zed%40acme.example")).status)], ["refused", 400], "where the company has a sign-in, no invite is made and none opens"); h.stop();
});
await leg("an invite or sign-in link ends with the access of whoever made it: a revoked token's invite, a link for somebody since raised above its maker", async () => {
  const h = hub(); ORG(h); const mk = (name: string, o: { role?: string; userId?: string }) => ten.createToken(h.db, { orgId: "acme", name, ...o }).token as string;
  const post = (url: string, body: unknown) => fetch(`${h.url}${url.slice(url.indexOf(url.includes("/link/") ? "/link/" : "/invite/"))}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const bot = mk("bot", { role: "admin" }), inv = await api(h, "POST", "/v1/org/invites", bot, { role: "admin" }); eq(inv.status, 200, "made");
  ten.revokeToken(h.db, { ref: "bot", orgId: "acme" });
  eq([(await post(inv.json.url, { name: "Eve", email: "eve@acme.example" })).status, (await api(h, "GET", `/auth/invite/${inv.json.url.split("/invite/")[1]}`, "")).json.state], [400, "ended"], "the revoked token's invite opens nothing");
  const adm = mk("adm", { role: "admin" }), first = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }); eq((await post(first.json.url, { name: "Ivy", email: "ivy@acme.example" })).status, 200, "a live token's invite works (control)");
  const link = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", adm, {}); eq(link.status, 200, "a link for a viewer");
  eq((await api(h, "PUT", "/v1/org/members/ivy@acme.example?org=acme", OWNER, { role: "owner" })).status, 200, "made an owner");
  eq((await post(link.json.url, {})).status, 400, "the admin's link no longer signs in the owner");
  const own = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", OWNER, {}); eq((await post(own.json.url, {})).status, 200, "the Hub owner's link does (control)"); h.stop();
});
await leg("people: last seen and spent this month for everyone, and a person's own views, density and theme", async () => {
  const h = hub(); ORG(h); ten.createUser(h.db, { id: "ann@acme.example", name: "Ann Lee" }); ten.createUser(h.db, { id: "bob@acme.example" }); ten.setMembership(h.db, { orgId: "acme", userId: "ann@acme.example", role: "admin" }); ten.setMembership(h.db, { orgId: "acme", userId: "bob@acme.example", role: "member" });
  const ann = ten.createToken(h.db, { orgId: "acme", name: "ann", userId: "ann@acme.example" }).token as string, bob = ten.createToken(h.db, { orgId: "acme", name: "bob", userId: "bob@acme.example" }).token as string;
  const now = new Date().toISOString(); h.db.$client.query("insert into runs (source_id, run_id, started_at, org_id, origin_repo, actor, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', 'r1', ?, 'acme', 'acme/api', 'bob@acme.example', 2.5, 0, 1, 1, 10, 10, 1, 0)").run(now);
  await api(h, "GET", "/v1/runs", bob); const people = (await api(h, "GET", "/v1/org/people", ann)).json.people as { user_id: string; last_seen: string | null; spent_usd: number }[], by = (u: string) => people.find((p) => p.user_id === u)!;
  ok(by("bob@acme.example").last_seen !== null && by("ann@acme.example").last_seen !== null, "last seen comes from what they did"); eq([by("bob@acme.example").spent_usd, by("ann@acme.example").spent_usd], [2.5, 0], "everyone has a spent figure, with or without a cap"); eq((await api(h, "GET", "/v1/org/people", bob)).json.code, "scope_missing", "a member does not read it");
  eq((await api(h, "GET", "/v1/me", ann)).json.name, "Ann Lee", "the viewer's name is the person's"); eq((await api(h, "GET", "/v1/me", bob)).json.name, "bob@acme.example", "else their address"); eq((await api(h, "GET", "/v1/me", OWNER)).json.name, "Local owner", "the Hub's own token is Local owner");
  eq((await api(h, "PUT", "/v1/me", bob, { density: "compact", theme: "dark" })).status, 200, "own choices saved"); eq([(await api(h, "GET", "/v1/me", bob)).json.density, (await api(h, "GET", "/v1/me", ann)).json.density], ["compact", "comfortable"], "and only theirs"); eq((await api(h, "PUT", "/v1/me", bob, { density: "huge" })).status, 400, "a bad choice is refused");
  const mine = await api(h, "PUT", "/v1/views", bob, { page: "work", name: "Mine", query: { state: "waiting" } }), shared = await api(h, "PUT", "/v1/views", bob, { page: "work", name: "Team", query: { repo: "acme/api" }, shared: true });
  eq((await api(h, "GET", "/v1/views?page=work", ann)).json.views.map((v: { name: string }) => v.name), ["Team"], "another person sees only the shared one"); eq((await api(h, "GET", "/v1/views?page=work", bob)).json.views.length, 2, "its owner sees both");
  eq([(await api(h, "DELETE", `/v1/views/${mine.json.view.id}`, ann)).status, (await api(h, "PUT", "/v1/views", ann, { id: shared.json.view.id, page: "work", name: "Stolen", query: {} })).status, (await api(h, "PUT", "/v1/views", bob, { page: "work", name: "Mine", query: {} })).status], [404, 404, 409], "nobody changes another person's view; a name is used once");
  const other = ten.createToken(h.db, { orgId: "beta", name: "zed", role: "admin" }).token as string; eq((await api(h, "GET", "/v1/views?page=work", other)).json.views, [], "a shared view stays in its organisation"); eq((await api(h, "DELETE", `/v1/views/${shared.json.view.id}`, bob)).status, 200, "removed"); h.stop();
});
await leg("every error carries plain, who_fixes, action and the raw text apart, and the raw text is masked", async () => {
  const h = hub(); ORG(h); const adm = ten.createToken(h.db, { orgId: "acme", name: "adm", role: "admin" }).token as string;
  const miss = await api(h, "GET", "/v1/runs/x/none", OWNER); eq([miss.status, miss.json.code, typeof miss.json.error], [404, "run_not_found", "string"], "the route's own error and code stay");
  for (const r of [miss, await api(h, "GET", "/v1/runs", "lkt_nope"), await api(h, "POST", "/v1/org/invites", adm, { role: "owner" }), await api(h, "PUT", "/v1/views", adm, [])]) {
    ok(typeof r.json.plain === "string" && r.json.plain.length > 0 && ["you", "admin", "owner", "loki"].includes(r.json.who_fixes) && typeof r.json.action === "string" && typeof r.json.raw === "string", `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
    ok(!/\b(HTTP|JSON|404|403|400)\b/.test(r.json.plain) && !r.json.plain.includes(r.json.code ?? "\u0000"), "plain holds no machine word: " + r.json.plain);
  }
  eq((await api(h, "GET", "/v1/runs", "lkt_nope")).json.who_fixes, "you", "a sign-in failure is the person's");
  const bad = await api(h, "PUT", "/v1/views", adm, { page: "work", name: "x", query: { note: "lkt_aaaaaaaaaaaa_" + "b".repeat(43) } }); eq(bad.status, 400, "a view holds filters, not secrets"); ok(!bad.text.includes("b".repeat(43)), "and the secret never comes back");
  const { errorWords } = await import(join(CP, "server/error_words.ts")); ok(!errorWords(500, undefined, "failed with token lkt_abcdef123456_" + "c".repeat(43)).raw.includes("c".repeat(43)), "raw is masked"); h.stop();
});

// ---- the company side of opening the Hub: where a failure goes, test before live, domains, required, the way back, the first administrator ----
const SIGN = (h: Hub, org = "acme") => api(h, "GET", `/v1/org/sign-in?org=${org}`, OWNER).then((r) => r.json);
/** A test sign-in of what is waiting (or live): the page the browser lands on, and what the Hub kept. */
async function testIn(h: Hub, claims: Record<string, unknown>) {
  idp.claims = claims;
  const t = await api(h, "POST", "/v1/org/sign-in/test?org=acme", OWNER, {}); ok(t.status === 200 && typeof t.json.url === "string", `a test starts: ${t.text}`);
  const b = new Browser(), first = await b.go(t.json.url), at = await fetch(first.headers.get("location")!, { redirect: "manual" }), last = await b.go(at.headers.get("location")!);
  return { status: last.status, where: last.headers.get("location") ?? "", kept: (await SIGN(h)).last_test, session: h.db.$client.query("select count(*) n from api_tokens where name like 'signin-%'").get() as { n: number } };
}
const why = (where: string): URLSearchParams => new URLSearchParams(where.replace(/^\/#signin\?/, ""));
await leg("every failure a browser meets is a redirect into the app: /#signin?why=<code>&detail=<reason>&to=<page>; an invite link goes to /#join/<token>", async () => {
  const h = hub(); ORG(h);
  const none = await fetch(`${h.url}/auth/login?to=%23work`, { redirect: "manual" }); eq([none.status, why(none.headers.get("location")!).get("why"), why(none.headers.get("location")!).get("to")], [302, "setup", "#work"], "no sign-in set up");
  await oidcOn(h, "acme", { default_role: "viewer" });
  const s = await oidcIn(h, { sub: "u-1", email: "mia@acme.example" }); ok(s.token, "in");
  const replay = await s.browser.go(s.back); eq([replay.status, why(replay.headers.get("location")!).get("why")], [302, "sso_old"], "an answer used before");
  const bad = await oidcIn(h, { sub: "u-2", email: "x@acme.example", nonce: "of-another-sign-in" }, { to: "#runs" }), q = why(bad.where);
  eq([bad.status, q.get("why"), q.get("to"), (q.get("detail") ?? "").length > 0], [302, "sso_failed", "#runs", true], `a provider answer that is not accepted: ${bad.where}`);
  // the return address is kept as long as the page keeps it (ui lib/router.ts, 1500)
  const long = `#work?q=${"a".repeat(1200)}`, far = await oidcIn(h, { sub: "u-3", email: "y@acme.example", nonce: "of-another-sign-in" }, { to: long }); eq(why(far.where).get("to"), long, "a long return address is not cut");
  eq((await api(h, "DELETE", "/v1/org/members/mia@acme.example?org=acme", OWNER)).status, 200, "removed"); const out = await oidcIn(h, { sub: "u-1", email: "mia@acme.example" });
  eq([out.status, why(out.where).get("why"), (why(out.where).get("detail") ?? "").includes("no longer has access")], [302, "not_allowed", true], "a person an admin removed");
  const bogus = await fetch(`${h.url}/link/aaaaaaaaaaaa.${"A".repeat(43)}`, { redirect: "manual" }); eq(why(bogus.headers.get("location")!).get("why"), "invite_used", "a link that opens nothing");
  ten.createUser(h.db, { id: "gus@acme.example" }); ten.setMembership(h.db, { orgId: "acme", userId: "gus@acme.example", role: "viewer" });
  const l = await api(h, "POST", "/v1/org/members/gus@acme.example/link?org=acme", OWNER, {}); ten.removeMembership(h.db, { orgId: "acme", userId: "gus@acme.example" });
  eq((await press(l.json.url)).status, 400, "a link for a person who no longer has access");
  // two admins: a save that names what it read is refused once another has saved since
  const read = await SIGN(h), expected = { provider: read.provider, draft: read.draft, domains: read.domains, required: read.required }, put = (body: object) => api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, body);
  eq((await put({ domains: ["acme.example", "two.example"], expected })).status, 200, "what was read still stands");
  const stale = await put({ domains: ["three.example"], expected }); eq([stale.status, stale.json.code, (await SIGN(h)).domains.includes("three.example")], [409, "changed", false], "changed since: nothing saved");
  h.stop();
});
await leg("a draft does not change the live sign-in; turning it on is refused without a good test of this very draft, and the test makes no session", async () => {
  const h = hub(); ORG(h); eq((await oidcOn(h, "acme", { default_role: "viewer" })).status, 200, "live");
  const d = await oidcOn(h, "acme", { default_role: "admin" }); eq([d.status, d.json.provider.default_role, d.json.draft.default_role, d.json.enabled], [200, "viewer", "admin", true], "saved as a draft");
  eq((await oidcIn(h, { sub: "u-1", email: "mia@acme.example" })).token !== "", true, "people still sign in"); eq((await api(h, "GET", "/v1/whoami", (await oidcIn(h, { sub: "u-1", email: "mia@acme.example" })).token)).json.role, "viewer", "with the live role");
  const no = await api(h, "POST", "/v1/org/sign-in/on?org=acme", OWNER, {}); eq([no.status, /passed a test/.test(no.json.error)], [400, true], "no test yet");
  const before = (h.db.$client.query("select count(*) n from api_tokens where name like 'signin-%'").get() as { n: number }).n, t = await testIn(h, { sub: "u-9", email: "tess@acme.example", groups: ["x"] });
  eq([t.status, t.where, t.kept.ok, t.kept.email, t.kept.role, t.kept.by.length > 0, t.session.n], [302, `${h.url}/#settings/access`, true, "tess@acme.example", "admin", true, before], "a good test: the page it lands on, who the provider said, the role, no session");
  eq(audits(h, "sign_in.test").map((x) => x.result), ["ok"], "audited");
  await oidcOn(h, "acme", { default_role: "operator" }); const stale = await api(h, "POST", "/v1/org/sign-in/on?org=acme", OWNER, {}); eq(stale.status, 400, "a change after the test: the test is not for this draft");
  const t2 = await testIn(h, { sub: "u-9", email: "tess@acme.example" }); ok(t2.kept.ok, "tested again");
  const on = await api(h, "POST", "/v1/org/sign-in/on?org=acme", OWNER, {}); eq([on.status, on.json.provider.default_role, on.json.draft], [200, "operator", null], "now live");
  eq(audits(h, "sign_in.on").map((x) => x.result).sort(), ["ok", "refused", "refused"], "audited, the two refusals too"); h.stop();
});
await leg("the page saves a first provider aside too (wait): nothing is offered at the door until it was tested and turned on; a SAML certificate left empty stays the saved one; a link says who can open it", async () => {
  const h = hub(); ORG(h); const lib = await import(join(CP, "db/people.ts"));
  const first = await oidcOn(h, "acme", { wait: true }); eq([first.status, first.json.provider, first.json.enabled, first.json.draft.client_id, lib.companies(h.db).length], [200, null, false, "hub", 0], "kept aside, and no company sign-in is offered");
  const none = await fetch(`${h.url}/auth/login?org=acme`, { redirect: "manual" }); eq(why(none.headers.get("location")!).get("why"), "setup", "and none starts");
  const t = await testIn(h, { sub: "u-1", email: "mia@acme.example" }); ok(t.kept.ok, `tested: ${JSON.stringify(t.kept)}`);
  const on = await api(h, "POST", "/v1/org/sign-in/on?org=acme", OWNER, {}); eq([on.status, on.json.enabled, on.json.draft, lib.companies(h.db).length], [200, true, null, 1], "on");
  h.stop();
  const s = hub(); ORG(s); await samlOn(s); const kept = await samlOn(s, { idp_cert: "", default_role: "operator" }); eq([kept.status, kept.json.draft.default_role], [200, "operator"], `an empty certificate field keeps the saved one: ${kept.text.slice(0, 200)}`);
  s.stop();
  const own = await import(join(CP, "server/routes/door.ts")), at = (o: Record<string, unknown>) => own.hubAddress({ publicUrl: null, shareFile: null, loopback: true, ...o }, { req: { header: (k: string) => (k === "host" ? "127.0.0.1:47821" : undefined), url: "http://127.0.0.1:47821/v1/org/invites" } } as never);
  eq([at({}).here, at({ publicUrl: "https://loki.example.com" })], [true, { url: "https://loki.example.com", here: false }], "only this computer; the address its owner named");
});
await leg("a test names what went wrong in plain words and keeps the raw text apart; groups are asked for when the settings map groups", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme", { default_role: null, group_roles: { devs: "operator" } });
  const a = await testIn(h, { sub: "u-1", email: "tess@acme.example" }); eq([a.kept.ok, a.kept.error], [false, "the answer names no groups"], "no groups");
  const b = await testIn(h, { sub: "u-1", groups: ["devs"] }); eq([b.kept.ok, b.kept.error], [false, "the answer names no e-mail address"], "no e-mail");
  const c = await testIn(h, { sub: "u-1", email: "tess@acme.example", groups: ["devs"], nonce: "wrong" }); eq(c.kept.ok, false, "a nonce that is not this sign-in"); ok(c.kept.error.length > 0 && c.kept.detail.length > 0, `plain ${c.kept.error} and raw ${c.kept.detail}`);
  const g = await testIn(h, { sub: "u-1", email: "tess@acme.example", groups: ["devs"] }); eq([g.kept.ok, g.kept.role], [true, "operator"], "good"); h.stop();
});
await leg("domains: lower case, one organisation each; discover answers by domain only, one shape for every address", async () => {
  const h = hub(); ORG(h); await oidcOn(h, "acme"); await oidcOn(h, "beta");
  const set = await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { domains: ["Acme.Example", "@acme.test"] }); eq(set.json.domains, ["acme.example", "acme.test"], "kept in lower case");
  const clash = await api(h, "PUT", "/v1/org/sign-in?org=beta", OWNER, { domains: ["ACME.example"] }); eq([clash.status, /already belongs/.test(clash.json.error)], [400, true], "a domain belongs to one organisation");
  eq((await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { domains: ["not a domain"] })).status, 400, "a bad domain");
  const d = async (email: unknown) => (await fetch(`${h.url}/auth/discover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) })).json() as Promise<{ url: string | null }>;
  const hit = await d("Mia@ACME.example"), miss = await d("mia@other.example"), junk = await d(42);
  ok(typeof hit.url === "string" && hit.url.includes("/auth/login?org=acme"), `by domain: ${JSON.stringify(hit)}`); eq([Object.keys(hit), Object.keys(miss), Object.keys(junk), miss.url, junk.url], [["url"], ["url"], ["url"], null, null], "one shape for every address");
  const lib = await import(join(CP, "db/people.ts")); eq([lib.domainsSet(h.db), lib.companies(h.db).map((x: { org: string; name: string }) => x.org)], [true, ["acme", "beta"]], "what the door reads"); h.stop();
});
await leg("required: needs a live, tested provider; ends every sign-in the provider did not make; refuses invites and links; the owner's way in still works", async () => {
  const h = hub(); ORG(h); const mk = (name: string, role: string) => ten.createToken(h.db, { orgId: "acme", name, role }).token as string, adm = mk("adm", "admin");
  const inv = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }), joined = await fetch(`${h.url}/invite/${inv.json.path.split("/invite/")[1]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ivy", email: "ivy@acme.example" }) }); const ivy = ((await joined.json()) as { token: string }).token; eq((await api(h, "GET", "/v1/whoami", ivy)).status, 200, "an invited person is in");
  eq((await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { required: true })).status, 400, "no provider yet");
  await oidcOn(h, "acme", { default_role: "viewer" }); eq((await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { required: true })).status, 400, "not tested");
  const t = await testIn(h, { sub: "u-1", email: "mia@acme.example" }); ok(t.kept.ok, "tested");
  const mia = await oidcIn(h, { sub: "u-1", email: "mia@acme.example" }); ok(mia.token, "signed in by the provider");
  const on = await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { required: true }); eq([on.status, on.json.required], [200, true], "required");
  eq([(await api(h, "GET", "/v1/whoami", ivy)).status, (await api(h, "GET", "/v1/whoami", mia.token)).status, (await api(h, "GET", "/v1/whoami", OWNER)).status], [401, 200, 200], "the invited person's sign-in ended; the provider's and the owner's did not");
  const link = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", OWNER, {}); eq([link.status, /required/.test(link.json.error)], [409, true], "no sign-in link");
  eq((await api(h, "POST", "/v1/org/invites?org=acme", OWNER, { role: "viewer" })).json.code, "refused", "no invite");
  const { openLink } = await import(join(CP, "server/auth.ts")), tab = await fetch(openLink(h.url, OWNER), { redirect: "manual" }); eq(tab.status, 200, "the owner link of the Hub still works");
  eq(audits(h, "sign_in.required").length > 0, true, "audited"); h.stop();
});
await leg("the way back: with no provider an invited sign-in has no end by time and ends at 12 hours with one; a member link works once, for a role at or below the maker's", async () => {
  const h = hub(); ORG(h); const mk = (name: string, role: string) => ten.createToken(h.db, { orgId: "acme", name, role }).token as string, adm = mk("adm", "admin"), op = mk("op", "operator");
  const inv = await api(h, "POST", "/v1/org/invites", adm, { role: "viewer" }), joined = await fetch(`${h.url}/invite/${inv.json.path.split("/invite/")[1]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ivy", email: "ivy@acme.example" }) }), tok = ((await joined.json()) as { token: string }).token;
  const row = () => h.db.$client.query("select expires_at e, name from api_tokens where user_id = 'ivy@acme.example' order by created_at desc").get() as { e: string | null; name: string };
  eq([row().e, row().name.startsWith("signin-invite-")], [null, true], "no end by time, so a person comes back after 13 hours");
  const link = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", adm, {}); eq(link.status, 200, "an admin makes a link"); ok(/\/link\/[0-9a-f]{12}\./.test(link.json.url), "the link"); eq(typeof link.json.ends_at, "string", "with an end");
  eq((await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", op, {})).status, 403, "an operator holds no org:admin");
  eq((await api(h, "POST", "/v1/org/members/nobody@acme.example/link?org=acme", adm, {})).status, 400, "only for a member"); ten.createUser(h.db, { id: "root" }); ten.setMembership(h.db, { orgId: "acme", userId: "root", role: "owner" }); eq((await api(h, "POST", "/v1/org/members/root/link?org=acme", adm, {})).status, 403, "never for an owner, by an admin");
  const seen = await fetch(link.json.url, { redirect: "manual" }); eq([seen.status, (seen.headers.get("location") ?? "").startsWith("/#link/")], [302, true], "opening it shows a page and spends nothing");
  eq((await fetch(link.json.url, { redirect: "manual" })).headers.get("location"), seen.headers.get("location"), "a second open shows the same page");
  const first = await press(link.json.url); eq([first.status, first.token.startsWith("lkt_")], [200, true], "the press signs in");
  const again = await fetch(link.json.url, { redirect: "manual" }); eq([again.status, why(again.headers.get("location")!).get("why")], [302, "invite_used"], "not twice");
  const l3 = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", adm, {}); eq((await api(h, "PUT", "/v1/org/members/ivy@acme.example?org=acme", adm, { role: "member" })).status, 200, "role changed after the link was made"); eq((await press(l3.json.url)).status, 200, "the link still signs in"); ok(audits(h, "link.use").some((x) => JSON.stringify(x).includes("role member")), "the audit names the role the person has now, not the one when the link was made");
  const l2 = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", adm, {}); eq((await api(h, "DELETE", `/v1/org/invites/${l2.json.id}?org=acme`, adm)).status, 200, "taken back"); eq(why((await fetch(l2.json.url, { redirect: "manual" })).headers.get("location")!).get("why"), "invite_used", "and then opens nothing");
  eq((await api(h, "GET", "/v1/org/invites?org=acme", adm)).json.invites.filter((i: { for_user: string | null }) => i.for_user === "ivy@acme.example").length, 3, "links are listed with the person they are for");
  const ended = await api(h, "DELETE", "/v1/org/members/ivy@acme.example/sessions?org=acme", adm); eq([ended.status, ended.json.ended >= 2, (await api(h, "GET", "/v1/whoami", tok)).status, (await api(h, "GET", "/v1/whoami", first.token)).status], [200, true, 401, 401], "every sign-in of the person ends"); eq(audits(h, "session.end_all").length, 1, "audited");
  await oidcOn(h, "acme"); const e = h.db.$client.query("select count(*) n from api_tokens where user_id = 'ivy@acme.example' and expires_at is null and revoked_at is null").get() as { n: number }; eq(e.n, 0, "with a provider no sign-in is left without an end");
  const t = await api(h, "POST", "/v1/org/invites?org=acme", OWNER, { role: "viewer" }); eq(t.status, 409, "and invites stop"); const k = await api(h, "POST", "/v1/org/members/ivy@acme.example/link?org=acme", adm, {}); eq(k.status, 200, "a link still works while the provider is not required");
  const via = await press(k.json.url), exp = h.db.$client.query("select expires_at e from api_tokens where name like 'signin-link-%' order by created_at desc").get() as { e: string | null };
  ok(via.status === 200 && exp.e !== null && Math.abs(Date.parse(exp.e) - Date.now() - people.SESSION_MS) < 60_000, `a link sign-in ends after 12 hours where a provider keeps the people: ${exp.e}`); h.stop();
});
await leg("the first administrator: the owner makes a person an admin of the Hub's own organisation and gets their sign-in; nobody else may", async () => {
  const h = hub(); const org = ten.ownerOrg(h.db) as string; ok(org, "the owner has an organisation");
  const bad = await api(h, "POST", "/v1/setup/admin", OWNER, { name: "", email: "x" }); eq(bad.status, 400, "a name and an address are needed");
  const r = await api(h, "POST", "/v1/setup/admin", OWNER, { name: "Ana Root", email: "Ana@Corp.example" }); eq([r.status, typeof r.json.token], [200, "string"], "made");
  const me = await api(h, "GET", "/v1/me", r.json.token); eq([me.json.name, me.json.role, me.json.org], ["Ana Root", "admin", org], "an admin of the owner's organisation");
  eq((await api(h, "POST", "/v1/setup/admin", r.json.token, { name: "Eve", email: "eve@corp.example" })).status >= 400, true, "not for a signed-in admin"); eq(audits(h, "setup.admin").map((x) => x.result), ["refused", "ok"], "audited");
  eq((await api(h, "DELETE", "/v1/org/members/ana@corp.example", OWNER)).status, 200, "removed"); eq((await api(h, "POST", "/v1/setup/admin", OWNER, { name: "Ana Root", email: "ana@corp.example" })).status, 200, "made again");
  eq((h.db.$client.query("select active a from identities where org_id = ? and user_id = 'ana@corp.example'").get(org) as { a: number }).a, 1, "let back in, so the company sign-in takes them"); h.stop();
});
await leg("the original setup receipt survives a lost reply with no second grant or sign-in", async () => {
  const h = hub();
  try {
    const org = ten.ownerOrg(h.db) as string, request_id = "10000000-0000-4000-8000-000000000001";
    const next = "10000000-0000-4000-8000-000000000002";
    const user = "setup@corp.example", body = { email: user, name: "Setup Person", request_id };
    const path = `/v1/setup/admin?request_id=${request_id}`;
    eq((await api(h, "GET", path, OWNER)).status, 404, "unseen request held");
    const response = await api(h, "POST", "/v1/setup/admin", OWNER, body);
    eq([response.status, response.json.request_id], [200, request_id], "original committed");
    const read = await api(h, "GET", path, OWNER);
    eq(read.json, { ok: true, org, user, request_id, state: "accepted" }, "owner readback contains no session token");
    ok((await api(h, "GET", path, response.json.token)).status >= 400, "scoped administrator cannot read the owner receipt");
    eq((await api(h, "GET", path + "&request_id=" + request_id, OWNER)).status, 400, "ambiguous request refused");
    for (const replay of [body, { ...body, email: "other@corp.example" }, { ...body, request_id: next }])
      eq((await api(h, "POST", "/v1/setup/admin", OWNER, replay)).status, 409, "replay has no access effects");
    eq(audits(h, "setup.admin").map(x => x.result), ["ok"], "one grant audit");
    eq(audits(h, "setup.admin.receipt").map(x => x.result), ["accepted"], "one receipt audit");
    const sessions = h.db.$client.query("select id from api_tokens where org_id=? and user_id=? and name like 'signin-setup-%'").all(org, user) as { id: string }[];
    eq(sessions.length, 1, "one sign-in created");
    ten.revokeToken(h.db, { orgId: org, ref: sessions[0]!.id });
    eq((await api(h, "GET", path, OWNER)).status, 404, "revoked original cannot confirm a current setup");
    eq((await api(h, "POST", "/v1/setup/admin", OWNER, { ...body, request_id: next })).status, 409, "use People for a new sign-in");
  } finally { h.stop(); }
});
// ---- access (13.23.1): who an invite may bring in, what a removal or a required company sign-in ends, and what a link needs ----
const take = async (h: Hub, path: string, name: string, email: string) => { const r = await fetch(`${h.url}/invite/${path.split("/invite/")[1]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, email }) }); return { status: r.status, json: await r.json() as any }; };
const person = (h: Hub, org: string, id: string, role: string) => { ten.createUser(h.db, { id }); ten.setMembership(h.db, { orgId: org, userId: id, role }); };
await leg("an invite takes in nobody of another organisation by the address typed; a person of its own organisation is told they already have access", async () => {
  const h = hub(); ORG(h); person(h, "beta", "bo@beta.example", "admin"); person(h, "acme", "al@acme.example", "member");
  const inv = await api(h, "POST", "/v1/org/invites?org=acme", OWNER, { role: "admin" });
  const other = await take(h, inv.json.path, "Bo", "Bo@beta.example"); eq([other.status, other.json.token], [400, undefined], "refused");
  eq((h.db.$client.query("select org_id from memberships where user_id = 'bo@beta.example'").all() as { org_id: string }[]).map((r) => r.org_id), ["beta"], "no role given");
  await oidcOn(h, "beta"); await api(h, "PUT", "/v1/org/sign-in?org=beta", OWNER, { domains: ["beta.example"] });
  eq((await take(h, inv.json.path, "New", "never-seen@beta.example")).status, 400, "nor an unknown address of a domain a company signs in");
  const mine = await take(h, inv.json.path, "Al", "al@acme.example"); eq([mine.status, /already has access/.test(mine.json.error)], [400, true], "already in");
  eq((await take(h, inv.json.path, "Cy", "cy@acme.example")).status, 200, "the invite still works for a new person"); h.stop();
});
await leg("a removed or lowered admin's open invites end with them, and an invite never gives a removed person their access back", async () => {
  const h = hub(); ORG(h); person(h, "acme", "ed@acme.example", "admin"); person(h, "acme", "lou@acme.example", "admin"); person(h, "acme", "rex@acme.example", "member");
  const tk = (u: string) => ten.createToken(h.db, { orgId: "acme", name: "t-" + u.split("@")[0], userId: u }).token as string;
  const byEd = await api(h, "POST", "/v1/org/invites", tk("ed@acme.example"), { role: "admin" }), byLou = await api(h, "POST", "/v1/org/invites", tk("lou@acme.example"), { role: "admin" });
  const open = await api(h, "POST", "/v1/org/invites?org=acme", OWNER, { role: "viewer" });
  eq((await api(h, "DELETE", "/v1/org/members/ed@acme.example?org=acme", OWNER)).status, 200, "removed");
  eq([(await take(h, byEd.json.path, "Ed", "ed2@acme.example")).status, (await take(h, open.json.path, "Ed", "ed@acme.example")).status], [400, 400], "neither their invite nor another brings them back");
  eq((await api(h, "PUT", "/v1/org/members/lou@acme.example?org=acme", OWNER, { role: "member" })).status, 200, "lowered");
  eq((await take(h, byLou.json.path, "Lou", "lou2@acme.example")).status, 400, "a lowered admin's invite is taken back");
  ten.setMembership(h.db, { orgId: "acme", userId: "rex@acme.example", role: "admin" }); const byRex = await api(h, "POST", "/v1/org/invites", tk("rex@acme.example"), { role: "admin" });
  ten.removeMembership(h.db, { orgId: "acme", userId: "rex@acme.example" }); // removed by a way that does not take invites back itself
  eq((await take(h, byRex.json.path, "Rex", "rex2@acme.example")).status, 400, "the maker is asked about again when the invite is used");
  h.stop();
});
await leg("company sign-in required ends the computers people connected, and a provider arriving gives each an end", async () => {
  const h = hub(); ORG(h); person(h, "acme", "cal@acme.example", "member");
  const pc = ten.createToken(h.db, { orgId: "acme", name: "computer-laptop", userId: "cal@acme.example" }).token as string;
  await oidcOn(h, "acme", { default_role: "viewer" });
  eq((h.db.$client.query("select count(*) n from api_tokens where name = 'computer-laptop' and expires_at is null").get() as { n: number }).n, 0, "it has an end");
  ok((await testIn(h, { sub: "u-1", email: "mia@acme.example" })).kept.ok, "tested");
  eq([(await api(h, "GET", "/v1/whoami", pc)).status, (await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { required: true })).status, (await api(h, "GET", "/v1/whoami", pc)).status], [200, 200, 401], "the computer is out once the company sign-in is required");
  h.stop();
});
await leg("a damaged cell of the sign-in settings: no 500, no more access than before, required stays, the page says so and saving mends it", async () => {
  const h = hub(); ORG(h); const roles = { group_roles: { devs: "operator" } };
  await oidcOn(h, "acme", roles); await api(h, "PUT", "/v1/org/sign-in?org=acme", OWNER, { domains: ["acme.example"] });
  const sql = h.db.$client, read = () => api(h, "GET", "/v1/org/sign-in?org=acme", OWNER), found = async () => (await (await fetch(`${h.url}/auth/discover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@acme.example" }) })).json() as { url: string | null }).url;
  const before = await oidcIn(h, { sub: "u-1", email: "mia@acme.example", groups: ["devs"] }); ok(before.token, "signed in before");
  for (const [col, values] of [["group_roles", ['{"dev', "[]", "5", '"x"', "null", '{"devs":"owner"}']], ["domains", ["{}", "5", '"xacme.example"', "null", "[1"]], ["draft", ["{}", "[]", "5", '"x"', "{"]], ["last_test", ["{}", "[]", "5", '"x"', "{"]]] as [string, string[]][]) {
    const was = (sql.query(`select ${col} v from sso_providers`).get() as { v: string | null }).v;
    for (const v of values) {
      sql.query(`update sso_providers set ${col} = ?, required = 1`).run(v);
      const w = `${col}=${v}`, r = await read();
      eq([r.status, r.json.required, typeof r.json.unreadable], [200, true, "string"], `${w}: the page`);
      ok((await fetch(`${h.url}/auth/login`, { redirect: "manual" })).status < 500, `${w}: login`);
      eq((await api(h, "POST", "/v1/org/sign-in/test?org=acme", OWNER, {})).status, 200, `${w}: a test can be asked for`);
      eq(await found() === null, col === "domains", `${w}: discover`);
    }
    sql.query(`update sso_providers set ${col} = ?, required = 0`).run(was);
  }
  sql.query("update sso_providers set group_roles = substr(group_roles, 1, 5)").run();
  const fresh = await oidcIn(h, { sub: "u-2", email: "new@acme.example", groups: ["devs"] });
  eq([fresh.token, fresh.where.startsWith("/#signin?why=not_allowed")], ["", true], "nobody new is let in, by a group or by the default");
  const known = await oidcIn(h, { sub: "u-1", email: "mia@acme.example", groups: ["devs"] });
  eq((await api(h, "GET", "/v1/whoami", known.token)).json.role, "operator", "a member keeps the role they have");
  const saved = await oidcOn(h, "acme", { ...roles, wait: true });
  eq([saved.status, saved.json.unreadable, saved.json.draft, saved.json.provider.group_roles], [200, null, null, { devs: "operator" }], "saving again mends it");
  h.stop();
});
await leg("team preview is scoped, read only and fails closed", async () => {
  const h = hub();
  try {
    ORG(h);
    person(h, "acme", "admin@acme.example", "admin");
    const token = ten.createToken(h.db, { orgId: "acme", name: "preview", userId: "admin@acme.example" }).token;
    const db = h.db.$client;
    db.query("insert into teams (org_id,id,name,created_at) values ('acme','red','Red','2026-01-01'), ('acme','green','Green','2026-01-01'), ('beta','blue','Blue','2026-01-01')").run();
    ten.addTeamRepos(h.db, { orgId: "acme", teamId: "red", repos: ["acme/api"] });
    ten.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/store"] });
    ten.addTeamRepos(h.db, { orgId: "acme", teamId: "green", repos: ["acme/store"] });
    eq((await api(h, "PUT", "/v1/teams/pools", token, { team: "green", owner: "admin@acme.example", usd: 9 })).status, 200, "sibling budget");
    const run = db.query(`insert into runs (source_id,run_id,started_at,ended_at,org_id,origin_repo,cost_usd,
      partial_usd,measured_sessions,total_sessions,input_tokens,output_tokens,last_seq,tampered)
      values ('s',?,?,?,'acme',?,5,0,1,1,10,10,1,0)`);
    const now = new Date().toISOString();
    run.run("current", now, now, "acme/api");
    run.run("old", "2020-01-01", "2020-01-01", "acme/api");
    run.run("other", "invalid", "invalid", "acme/web");
    run.run("sibling", "2020-01-01", "2020-01-01", "acme/store");
    run.run("logged", "2020-01-01", "2020-01-01", "acme/api");
    db.query("update runs set last_event_at = '2020-01-01' where run_id in ('logged','sibling')").run();
    for (const id of ["logged", "old", "sibling"]) db.query("insert into events (source_id,run_id,seq,ts,type,data,line_sha256,received_at) values ('s',?,1,?,'start','{}','sha',?)").run(id, now, now);
    const read = (team: string) => api(h, "GET", `/v1/teams/pools?preview=1&team=${team}&usd=5&days=30`, token);
    // Authentication updates last_used_at on first use. Measure only the preview requests.
    eq((await api(h, "GET", "/v1/me", token)).status, 200, "preview caller authenticated");
    // Postgres keeps no write counter: every row version of every table stands for it, so a rewrite of the same value shows too.
    const changes = () => !process.env.LOKI_TEST_PG ? db.query("select total_changes() n").get()
      : (db.query("select tablename t from pg_tables where schemaname = current_schema() order by 1").all() as { t: string }[])
        .map(({ t }) => [t, db.query(`select count(*) n, coalesce(sum(hashtext(xmin::text || ctid::text)::bigint), 0) v from "${t}"`).get()]);
    const before = changes();
    const { preview } = (await read("red")).json;
    eq([preview.spent, preview.reached, preview.aged.runs, preview.aged.logs, preview.expiring, preview.protected],
      [5, true, 2, 1, null, null], "team only, logs require last_event_at, unknown holds");
    eq((await read("blue")).status, 404, "other tenant");
    eq(changes(), before, "no writes");
    const setting = process.env.LOKI_CONTROL_EVIDENCE_HOLDS, file = join(T, "team-holds.json");
    const entry = { org: "acme", team: "red", complete: true, repos: ["acme/api"],
      as_of: new Date().toISOString(), expires_at: new Date(Date.now() + 60000).toISOString(),
      runs: ["current", "logged", "old"].map(run_id => ({ source_id: "s", run_id, repo: "acme/api", last_seq: 1, held: run_id === "logged" })) };
    const inventory = (fields: Record<string, unknown> = {}) => writeFileSync(file, JSON.stringify({ version: 1, teams: [{ ...entry, ...fields }] }), { mode: 0o600 });
    try {
      process.env.LOKI_CONTROL_EVIDENCE_HOLDS = file;
      inventory();
      const known = (await read("red")).json.preview;
      eq([known.hold_status, known.expiring, known.protected, known.expiring_logs, known.protected_logs],
        ["matched", 1, 1, null, 1], "covered hold and missing log timestamp");
      ok(!JSON.stringify(known).includes("logged") && !JSON.stringify(known).includes(file), "no raw IDs or server paths");
      for (const fields of [{ team: "other" }, { org: "beta" }, { repos: ["acme/web"] }, { complete: false },
        { expires_at: entry.as_of }, { runs: entry.runs.slice(1) }, { runs: [entry.runs[0], entry.runs[0], entry.runs[2]] },
        { runs: entry.runs.map(r => ({ ...r, last_seq: 0 })) }]) {
        inventory(fields);
        const stale = (await read("red")).json.preview;
        eq([stale.hold_status, stale.expiring, stale.protected], ["unverified", null, null], "reject incomplete or stale inventory");
      }
      inventory({ runs: entry.runs.map(r => ({ ...r, held: r.run_id === "old" })) });
      const changed = (await read("red")).json.preview;
      eq([changed.expiring, changed.expiring_logs, changed.protected_logs], [1, 1, 1], "refresh private evidence and count dated retained logs");
      eq(changes(), before, "scoped inventory reads do not write rows");
      const apply = (preview_sha256: string) => api(h, "PUT", "/v1/teams/pools", token, {
        team: "red", owner: "admin@acme.example", usd: 5, days: 30, apply_retention: true, preview_sha256,
      });
      eq((await apply("0".repeat(64))).status, 409, "wrong pin refuses every write");
      eq(changes(), before, "stale request cannot spend or retire");
      const { checkCaps } = await import(join(CP, "db/caps.ts"));
      const { removeRun, pruneRuns, dropRunEvents, setRetention } = await import(join(CP, "db/prune.ts"));
      const advisory = "merge-queue-logged";
      const after = new Date(Date.parse(entry.as_of) + 1000).toISOString();
      db.query("insert into events (source_id,run_id,seq,ts,type,data,line_sha256,received_at) values ('s',?,1,?,'merge_queue.observed','{}','sha',?)").run(
        advisory, "2020-01-01", after);
      eq((await apply(changed.preview_sha256)).status, 409, "newly received advisory invalidates the proposal");
      eq((await read("red")).json.preview.preview_sha256, null, "inventory cannot cover a later stream");
      db.query("update events set received_at = ? where run_id = ?").run(now, advisory);
      eq((await apply(changed.preview_sha256)).status, 409, "the extra advisory changes the digest even with an old timestamp");
      const updated = (await read("red")).json.preview;
      // An ingest collision sets conflict independently of the tamper flag
      // and can leave the sequence number and original event unchanged.
      db.query("update runs set conflict = 1 where run_id = 'current'").run();
      const conflicted = (await read("red")).json.preview;
      eq([conflicted.spent, conflicted.reached, conflicted.hold_status, conflicted.preview_sha256],
        [null, null, "unverified", null], "conflicting evidence invalidates the reviewed policy");
      eq((await apply(updated.preview_sha256)).status, 409, "conflicting evidence blocks application");
      db.query("update runs set conflict = 0 where run_id = 'current'").run();
      db.query("insert into store_leases (run,org_id,holder,epoch) values ('logged','acme','worker',1)").run();
      eq((await apply(updated.preview_sha256)).status, 409, "a lease prevents retirement");
      db.query("delete from store_leases where run = 'logged'").run();
      db.query("insert into run_notes (id,org_id,source_id,run_id,actor,body,sha256,created_at) values ('note','acme','s','logged','admin','review','sha',?)").run(now);
      eq((await apply(updated.preview_sha256)).status, 409, "dependent evidence prevents retirement");
      db.query("delete from run_notes where id = 'note'").run();
      const sibling = () => [
        db.query("select * from team_pools where org_id = 'acme' and team = 'green'").get(),
        db.query("select * from runs where run_id = 'sibling'").get(),
        db.query("select * from events where run_id = 'sibling'").get(),
      ];
      const untouched = sibling();
      const attempts = await Promise.all([apply(updated.preview_sha256), apply(updated.preview_sha256)]);
      eq(attempts.map(r => r.status).sort(), [200, 409], "one successful use of the reviewed proposal");
      eq(attempts.find(r => r.status === 200)?.json.applied, { runs: 1, events: 2, logs_only: 0 }, "one eligible run and both streams retired");
      eq(sibling(), untouched, "the other team's pool, run and log are identical");
      eq(db.query("select run_id from runs order by run_id").values(), [["current"], ["old"], ["other"], ["sibling"]], "held and unrelated runs survive");
      eq(db.query("select run_id from events order by run_id").values(), [["old"], ["sibling"]], "held evidence survives");
      ok(checkCaps(h.db, { person: null, repo: "acme/api" }).stop, "team cap enforced");
      eq(checkCaps(h.db, { person: null, repo: "acme/web" }).stop, null, "no team cap on a sibling");
      eq((await apply(updated.preview_sha256)).status, 409, "applied preview cannot be replayed");
      const { ingest } = await import(join(CP, "server/ingest.ts"));
      for (const run of ["logged", advisory]) {
        const type = run === advisory ? "merge_queue.observed" : "heartbeat";
        const event = { v: 1, run, type, seq: 2, ts: now, stage: null, data: {} };
        eq(ingest(h.db, { source: "s", run_id: run, events: [event] }).status, 400, "retirement blocks partial replay");
      }
      eq(db.query("select run_id from events order by run_id").values(), [["old"], ["sibling"]], "neither stream returns");
      const queue = await import(join(CP, "server/routes/queue.ts"));
      for (const repo of ["acme/api", "acme/store"]) {
        eq(queue.enqueue(db, { kind: "start", ref: repo + "#1", repo }, { org: "acme" }).status, 201, "queue " + repo);
      }
      const take = () => queue.lease(db, { owner: "worker" }, { org: "acme" }).body;
      eq([take().item?.ref, take().reason], ["acme/store#1", "spend_cap"], "only the sibling's work can start");
      eq(db.query("select state from queue_items where repo = 'acme/api'").get(), { state: "queued" }, "capped work stays queued");
      for (const attempt of [() => removeRun(db, "s", "old"), () => pruneRuns(db, { repo: "acme/api" }), () => dropRunEvents(db, "s", "old")]) {
        let blocked = false;
        try { attempt(); } catch { blocked = true; }
        ok(blocked, "direct removal cannot bypass the evidence boundary");
      }
      ok(setRetention(db, "acme", { runs: 1 }, "test"), "org sweep refused");
      eq(setRetention(db, "beta", { runs: 1 }, "test"), null, "another tenant remains independent");

    } finally {
      if (setting === undefined) delete process.env.LOKI_CONTROL_EVIDENCE_HOLDS;
      else process.env.LOKI_CONTROL_EVIDENCE_HOLDS = setting;
    }
    const { previewTeam } = await import(join(CP, "db/caps.ts"));
    const at = new Date("2026-03-15T00:00:00Z");
    const aged = previewTeam(h.db, "acme", "red", 5, 30, at)!.aged?.runs;
    for (const started of ["2026-03-01", "2026-04-01", "2026-03-01T00:30:00+01:00"]) {
      run.run("boundary", started, started, "acme/api");
      const impact = previewTeam(h.db, "acme", "red", 5, 30, at)!;
      eq([impact.spent, impact.reached, impact.aged?.runs], [null, null, aged], "ambiguous month boundary " + started);
      db.query("delete from runs where run_id = 'boundary'").run();
    }
    for (const field of ["cost_usd = -1", "tampered = 1", "measured_sessions = 0"]) {
      db.query(`update runs set ${field} where run_id = 'current'`).run();
      const impact = (await read("red")).json.preview;
      eq([impact.spent, impact.reached, impact.aged.runs], [null, null, 1], "uncertain spend " + field);
      db.query("update runs set cost_usd = 5, tampered = 0, measured_sessions = 1 where run_id = 'current'").run();
    }
    db.query("update runs set ended_at = 'invalid' where run_id = 'old'").run();
    eq((await read("red")).json.preview.aged, null, "an invalid end date blocks the preview");
    db.query("update runs set ended_at = '2020-01-01' where run_id = 'old'").run();
    db.query("update runs set origin_repo = 'acme/api ' where run_id = 'current'").run();
    const ambiguous = (await read("red")).json.preview;
    eq([ambiguous.spent, ambiguous.aged], [null, null], "ambiguous repository attribution");
    db.query("update runs set origin_repo = 'acme/api' where run_id = 'current'").run();
    const path = "/v1/teams/pools?preview=1&team=red&usd=5&days=30";
    person(h, "acme", "viewer@acme.example", "viewer");
    const viewer = ten.createToken(h.db, { orgId: "acme", name: "viewer", userId: "viewer@acme.example" }).token;
    eq((await api(h, "GET", path, viewer)).status, 403, "viewer cannot preview");
    const { holdTo } = await import(join(CP, "db/company.ts"));
    holdTo(h.db, { org: "acme", userId: "admin@acme.example", teams: [], repos: ["acme/api"], by: "test" });
    eq((await read("red")).status, 403, "restricted administrator cannot preview");
    holdTo(h.db, { org: "acme", userId: "admin@acme.example", teams: [], repos: [], by: "test" });
    run.run("invalid", "invalid", now, "acme/api");
    const invalid = (await read("red")).json.preview;
    eq([invalid.spent, invalid.aged], [null, null], "invalid team dates");
    db.query("update runs set started_at = '2020-01-01' where run_id = 'invalid'").run();
    run.run("unknown", now, now, null);
    const missing = (await read("red")).json.preview;
    eq([missing.spent, missing.aged], [null, null], "missing attribution");
  } finally { h.stop(); }
});

await leg("a team is kept in one place: a hold follows the provider's group, and a hold to a team made by hand is the membership", async () => {
  const { heldTo, holdTo } = await import(join(CP, "db/company.ts"));
  const h = hub(); ORG(h); ten.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/web"] });
  const members = () => (h.db.$client.query("select team_id t from team_members where user_id = 'al@acme.example' order by 1").all() as { t: string }[]).map((r) => r.t);
  const hold = (teams: string[]) => holdTo(h.db, { org: "acme", userId: "al@acme.example", teams, repos: [], by: "test" });
  person(h, "acme", "al@acme.example", "member"); person(h, "acme", "no@acme.example", "member");
  h.db.$client.query("insert into identities (org_id, user_id, email, active, created_at, updated_at) values ('acme', 'al@acme.example', 'al@acme.example', 1, '2026-01-01', '2026-01-01'), ('acme', 'no@acme.example', 'no@acme.example', 1, '2026-01-01', '2026-01-01')").run();
  const a = people.putGroup(h.db, "acme", null, { name: "a", members: ["al@acme.example"] })!, b = people.putGroup(h.db, "acme", null, { name: "b", members: [] })!;
  ten.addTeamRepos(h.db, { orgId: "acme", teamId: a.id, repos: ["acme/api"] }); ten.addTeamRepos(h.db, { orgId: "acme", teamId: b.id, repos: ["acme/web"] });
  hold([a.id]);
  eq(heldTo(h.db, "acme", "al@acme.example").repos, ["acme/api"], "held and in the group");
  people.putGroup(h.db, "acme", a.id, { name: "a", members: [] });
  eq([heldTo(h.db, "acme", "al@acme.example").repos, heldTo(h.db, "acme", "al@acme.example").waiting], [[], [a.id]], "taken out of the group");
  people.putGroup(h.db, "acme", a.id, { name: "a", members: ["al@acme.example", "no@acme.example"] }); people.putGroup(h.db, "acme", b.id, { name: "b", members: ["al@acme.example"] });
  eq(heldTo(h.db, "acme", "al@acme.example").repos, ["acme/api", "acme/web"], "a held person added to a second team has both");
  eq(heldTo(h.db, "acme", "no@acme.example"), null, "a person with no hold keeps the whole organisation");
  ten.createTeam(h.db, { orgId: "acme", id: "hand" });
  hold(["hand"]); ok(members().includes("hand"), "the hold writes the membership");
  hold([]); ok(!members().includes("hand"), "the next hold without it deletes the membership");
  h.stop();
});
await leg("people: a run counts for its person under this machine's code host login, what matches nobody has its own row, the rows add up to Montrics, and a cap is reached and never loosened", async () => {
  const gh = join(T, "gh"); mkdirSync(gh, { recursive: true }); writeFileSync(join(gh, "hosts.yml"), "github.com:\n    user: AnaHub\n    git_protocol: https\n"); process.env.GH_CONFIG_DIR = gh;
  const h = hub(); ORG(h); ten.createUser(h.db, { id: "bob" }); ten.setMembership(h.db, { orgId: "main", userId: "bob", role: "member" });
  const now = new Date(), at = now.toISOString(), run = h.db.$client.query("insert into runs (source_id, run_id, started_at, ended_at, org_id, origin_repo, actor, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', ?, ?, ?, 'main', 'solo/app', ?, ?, 0, 1, 1, 10, 10, 1, 0)");
  for (const [id, actor, usd] of [["a", "AnaHub", 3], ["b", "ana", 1], ["c", "bob", 2], ["d", "stranger", 0.5], ["e", null, 0.25]] as const) run.run(id, at, at, actor, usd);
  h.db.$client.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'ana', 'run.stop', 's/a', 'ok', 'main')").run(at);
  const got = (await api(h, "GET", "/v1/org/people?org=main", OWNER)).json, by = (u: string) => (got.people as { user_id: string; spent_usd: number; last_seen: string | null }[]).find((p) => p.user_id === u)!;
  eq([by("ana").spent_usd, by("bob").spent_usd, got.unmatched?.spent_usd], [4, 2, 0.75], "each run once: the owner's login and name, the member's, and nobody's");
  eq(by("ana").last_seen, at, "the owner was last seen at their own action");
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const montrics = (await api(h, "GET", `/v1/montrics?org=main&from=${from}&to=${to}`, OWNER)).json.six.find((f: { id: string }) => f.id === "spent");
  eq(montrics.value, (got.people as { spent_usd: number }[]).reduce((n, p) => n + p.spent_usd, got.unmatched.spent_usd), "the rows add up to Montrics for the month");
  const stop = async (person: string) => !!(await api(h, "GET", `/v1/caps/check?person=${person}&repo=solo/app`, OWNER)).json.stop, cap = (subject: string, usd: number | null) => api(h, "PUT", "/v1/org/caps?org=main", OWNER, { scope: "person", subject, usd });
  await cap("ana", 4); eq([await stop("AnaHub"), await stop("ana"), await stop("bob")], [true, true, false], "a cap on the owner is reached under either name");
  eq((await api(h, "GET", "/v1/org/caps?org=main", OWNER)).json.caps.map((c: { spent_usd: number; reached: boolean }) => [c.spent_usd, c.reached]), [[4, true]], "and listed as reached");
  await cap("ana", 100); await cap("*", 1); eq([await stop("AnaHub"), await stop("ana")], [true, false], "the cap for each person still holds the login: the match loosens nothing");
  delete process.env.GH_CONFIG_DIR; h.stop();
});
await leg("where data goes: a pin from a Hub elsewhere is refused and listed as refused, and an admin's token cannot set the pin", async () => {
  const h = hub(); ORG(h); const was = process.env.LOKI_HUB_REGION; process.env.LOKI_HUB_REGION = "eu-west";
  try {
    const set = (tok: string, region: string | null) => api(h, "PUT", "/v1/org/region?org=acme", tok, { region }), store = async () => (await api(h, "GET", "/v1/org/places?org=acme", OWNER)).json.store as { hub_region: string | null; pin: string | null };
    const no = await set(OWNER, "us-east"); eq([no.status, /Pin it on the Hub in us-east/.test(no.json.error)], [400, true], "a Hub elsewhere does not pin");
    eq(audits(h, "region.set").map((x) => [x.target, x.result, x.org_id]), [["acme", "refused", "acme"]], "the refusal has its row");
    eq([(await store()).hub_region, (await store()).pin], ["eu-west", null], "and nothing is pinned");
    eq((await set(OWNER, "eu-west")).status, 200, "the owner pins it where the Hub is (control)");
    const adm = ten.createToken(h.db, { orgId: "acme", name: "adm", role: "admin" }).token as string;
    eq([(await set(adm, null)).status, (await set(adm, "eu-west")).status], [403, 403], "an admin's token does not set or take away the pin");
    eq([(await store()).pin, audits(h, "region.set").map((x) => x.result)], ["eu-west", ["refused", "ok"]], "the pin is as the owner left it");
  } finally { if (was === undefined) delete process.env.LOKI_HUB_REGION; else process.env.LOKI_HUB_REGION = was; h.stop(); }
});
// Plants (each alone): ingest.ts without pinnedElsewhere; artifacts.ts refused() or queue.ts enqueue without storeRefusal; control.ts copy() without the pin check.
await leg("where data goes: a Hub elsewhere than the pin takes no record, file, queued work or database copy of that organisation, and each says so in one sentence", async () => {
  const h = hub({ queue: true }); ORG(h); const was = process.env.LOKI_HUB_REGION; process.env.LOKI_HUB_REGION = "eu-west";
  const { runControl } = await import(join(ROOT, "loki-ts/src/commands/control.ts")), err = process.stderr.write.bind(process.stderr);
  try {
    const run = (id: string) => api(h, "POST", "/v1/ingest", OWNER, { source: "s1", run_id: id, events: [{ v: 1, seq: 0, ts: new Date().toISOString(), run: id, type: "run.started", stage: null, data: { origin_repo: "acme/api" } }] });
    eq([(await run("before")).status, (await api(h, "PUT", "/v1/org/region?org=acme", OWNER, { region: "eu-west" })).status], [200, 200], "stored, then pinned where the Hub is");
    process.env.LOKI_HUB_REGION = "us-east";
    const says = /^acme is pinned to region eu-west, and this Hub keeps its records in us-east, so it refuses new run records and queued work for acme/;
    const got = [await run("after"), await api(h, "PUT", "/v1/runs/s1/before/seen", OWNER, { schema: "loki.seen/1", run_id: "before" }), await api(h, "POST", "/v1/queue/items", OWNER, { kind: "start", ref: "acme/api#1", repo: "acme/api", request: { by: "ana" } })];
    eq(got.map((r) => [r.status, says.test(String(r.json?.error))]), [[403, true], [403, true], [403, true]], "ingest, files and queue");
    if (!process.env.LOKI_TEST_PG) { // the copy reads a store file; the suite runs with the control plane off
      let said = ""; process.stderr.write = ((x: string) => { said += x; return true; }) as typeof process.stderr.write;
      const rc = await runControl(["copy", "--db", h.db.$client.filename, "--to", "postgres://nobody@127.0.0.1:1/none"], { ...process.env, LOKI_CONTROL: "1" });
      process.stderr.write = err;
      eq([rc, says.test(said.replace("loki control copy: ", "")), /Nothing was copied/.test(said)], [2, true, true], `the database copy: ${said.slice(0, 200)}`);
    }
  } finally { process.stderr.write = err; if (was === undefined) delete process.env.LOKI_HUB_REGION; else process.env.LOKI_HUB_REGION = was; h.stop(); }
});
await leg("where data goes: the region command sets, shows and takes away the pin, and refuses a bad name, a Hub or workers elsewhere and worker settings it cannot read", async () => {
  const h = hub(); ORG(h); const was = process.env.LOKI_HUB_REGION; delete process.env.LOKI_HUB_REGION;
  try {
    const { setQueueSettings } = await import(join(CP, "server/routes/queue.ts"));
    const run = (...a: string[]) => { let said = ""; const code = ten.runTenancyCommand(h.db, ["org", "region", "acme", ...a], { out: (s: string) => { said += s; }, err: (s: string) => { said += s; } }); return { code: code as number, said }; };
    const is = (a: string[], code: number, says: RegExp, pin: string | null) => { const got = run(...a); eq([got.code, says.test(got.said), ten.regionPin(h.db.$client, "acme")], [code, true, pin], `region ${a.join(" ")}: ${got.said}`); };
    is([], 0, /acme: not pinned to a region/, null);
    is(["eu-west"], 0, /pinned to eu-west\nacme is pinned.*does not say where it keeps its records/, "eu-west");
    is(["EU_West"], 1, /a region is up to 40 characters/, "eu-west");
    is(["none"], 0, /acme: not pinned to a region/, null);
    process.env.LOKI_HUB_REGION = "eu-west";
    is(["us-east"], 1, /Pin it on the Hub in us-east/, null);
    is(["eu-west"], 0, /pinned to eu-west/, "eu-west");
    process.env.LOKI_HUB_REGION = "us-east";
    is([], 0, /this Hub keeps its records in us-east/, "eu-west");
    is(["none"], 0, /not pinned/, null);
    delete process.env.LOKI_HUB_REGION;
    const worker = ten.createToken(h.db, { orgId: "acme", name: "w", role: "worker" }).id;
    eq(setQueueSettings(h.db.$client, { org: "acme", regions: [{ region: "us-east", workers: [worker], repos: ["acme/api"] }] }).status, 200, "a worker is enrolled");
    is(["eu-west"], 1, /acme has workers enrolled in us-east; move them to eu-west first/, null);
    h.db.$client.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, 'x', 'hub.queue_settings', 'acme', 'ok', '{', 'acme')").run(new Date().toISOString());
    is(["eu-west"], 1, /the worker regions of acme cannot be read/, null);
  } finally { if (was === undefined) delete process.env.LOKI_HUB_REGION; else process.env.LOKI_HUB_REGION = was; h.stop(); }
});
/** A queue Hub with one start queued for the named organisation's repository and one for another's, the doors work starts through, and what each answers. */
const pinnedHub = async () => {
  const h = hub({ queue: true }); ORG(h); ten.addProjectRepos(h.db, { orgId: "acme", repos: ["acme/web", "acme/store"] });
  const queue = await import(join(CP, "server/routes/queue.ts")), { checkCaps } = await import(join(CP, "db/caps.ts")), sql = h.db.$client;
  const caps = (repo: string) => checkCaps(h.db, { person: null, repo }).stop as string | null;
  const hold = (run: string) => checkCaps(h.db, { person: null, repo: "acme/api" }, new Date(), { run, usd: 1, group: run }).stop as string | null;
  const start = (repo: string, brief: string) => queue.enqueueHubBrief(sql, { brief, repo, via: "start" }) as { status: number; body: { code?: string } };
  const take = () => { const b = queue.lease(sql, { owner: "w1", kinds: ["start"] }).body as { item: { repo: string } | null; reason?: string }; return b.item?.repo ?? b.reason; };
  return { h, sql, queue, caps, hold, start, take };
};
await leg("where data goes: a pinned organisation's caps check, caps hold, Hub start and queue lease are refused unless the Hub says it is in that region; others and unpinned ones are not", async () => {
  const was = process.env.LOKI_HUB_REGION; delete process.env.LOKI_HUB_REGION;
  const { h, sql, caps, hold, start, take } = await pinnedHub();
  try {
    eq([caps("acme/api"), hold("free"), start("acme/api", "first").status, start("beta/web", "second").status], [null, null, 201, 201], "with no pin nothing changes");
    ten.setRegionPin(h.db, "acme", "eu-west", "t", new Date(), {});
    for (const [region, says] of [[undefined, /^acme is pinned to region eu-west, and this Hub does not say where/], ["us-east", /^acme is pinned to region eu-west, and this Hub keeps its records in us-east/]] as const) {
      if (region) process.env.LOKI_HUB_REGION = region;
      const held = `held-${region}`, asked = start("acme/api", `while ${region}`);
      eq([says.test(caps("acme/api") ?? ""), says.test(hold(held) ?? ""), asked.status, asked.body.code], [true, true, 403, "region_pinned"], `refused with ${region ?? "no region"}`);
      eq([caps("beta/web"), start("beta/web", "second").status < 300], [null, true], "another organisation is not touched");
    }
    eq([take(), take()], ["beta/web", "region_pin"], "only the other organisation's work is leased, past the pinned one that was queued first");
    process.env.LOKI_HUB_REGION = "eu-west";
    eq([caps("acme/api"), hold("home"), start("acme/api", "at home").status, take()], [null, null, 201, "acme/api"], "a Hub in the region takes and starts it");
  } finally { if (was === undefined) delete process.env.LOKI_HUB_REGION; else process.env.LOKI_HUB_REGION = was; h.stop(); }
});
await leg("where data goes: a worker enrolled in a second region after the pin refuses the organisation's work, and only that organisation's", async () => {
  const was = process.env.LOKI_HUB_REGION; process.env.LOKI_HUB_REGION = "eu-west";
  const { h, sql, queue, caps, hold, start, take } = await pinnedHub();
  try {
    ten.setRegionPin(h.db, "acme", "eu-west", "t");
    eq([start("acme/api", "first").status, start("beta/web", "second").status, caps("acme/api")], [201, 201, null], "queued in the region");
    const [near, far] = ["near", "far"].map((name) => ten.createToken(h.db, { orgId: "acme", name, role: "worker" }).id);
    eq(queue.setQueueSettings(sql, { org: "acme", regions: [{ region: "eu-west", workers: [near], repos: ["acme/web"] }, { region: "us-east", workers: [far], repos: ["acme/store"] }] }).status, 200, "a second region is enrolled");
    const says = /^acme is pinned to region eu-west, and it has workers enrolled in us-east, so this Hub starts and leases none of its work$/;
    eq([says.test(caps("acme/api") ?? ""), says.test(hold("after") ?? ""), caps("beta/web")], [true, true, null], "caps check and hold");
    eq([take(), take()], ["beta/web", "region_pin"], "the organisation's item is not leased");
  } finally { if (was === undefined) delete process.env.LOKI_HUB_REGION; else process.env.LOKI_HUB_REGION = was; h.stop(); }
});
await leg("where data goes: the models listed are this organisation's runs only, and a run that named no provider or model stays null", async () => {
  const h = hub(); ORG(h); const at = new Date().toISOString(), old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const run = h.db.$client.query("insert into runs (source_id, run_id, started_at, ended_at, org_id, provider, model, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', ?, ?, ?, ?, ?, ?, 0, 0, 1, 1, 10, 10, 1, 0)");
  for (const [id, when, org, provider, model] of [["a", at, "acme", "claude", "opus"], ["b", at, "acme", null, null], ["c", at, "beta", "claude", "opus"], ["d", at, "beta", "opencode", "other"], ["e", old, "acme", "claude", "old"]] as const) run.run(id, when, when, org, provider, model);
  const got = (await api(h, "GET", "/v1/org/places?org=acme", OWNER)).json, rows = got.models as { provider: string | null; model: string | null; runs: number }[];
  eq([got.org, rows.map((r) => JSON.stringify([r.provider, r.model, r.runs])).sort()], ["acme", ['["claude","opus",1]', '[null,null,1]']], "another organisation's runs never count, nor a run older than 30 days; null stays null"); h.stop();
});
idpServer.stop(true);
for (const l of out) console.log(l);
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(0);
