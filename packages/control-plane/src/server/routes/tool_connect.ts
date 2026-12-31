// Browser sign-in for outside tool servers, and what a call to one carries. New file: tools.ts owns the servers and their rules; this owns the sign-in.
// The flow, the list of known services and the kept tokens are the tool_sign_in, tool_catalog and tool_tokens modules. No token is
// answered, redirected, logged or audited.
//
//   POST /v1/tools/:id/sign-in      the Hub's owner, in a browser: answers { open }, the vendor's page
//   GET  /auth/tools/client.json    the client metadata document (public, holds no secret)
//   GET  /auth/tools/callback       the vendor sends the browser back here
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { catalog, issuerOf } from "../../../../../loki-ts/src/integrations/tool_catalog.ts";
import { authHeader, beginSignIn, finishSignIn, refreshToken, type TokenDoc } from "../../../../../loki-ts/src/integrations/tool_sign_in.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { keepSignIn, readToken, takeSignIn, tokenVersion, writeToken } from "../../db/tool_tokens.ts";
import { audit, recordAction } from "../audit.ts";
import { actorLabel, currentActor, viewOf } from "../auth.ts";
import { cameTo, hubAddress, onlyNear, readShare } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";
import { doorKey, FORGOTTEN, keyGate } from "./tools.ts";

export interface ToolServer { id: string; org_id: string; name: string; address: string; key_ref: string | null; removed_at?: string | null; catalog?: string | null; fields?: string | null; writes?: number | boolean | null }
export type ToolHeaders = { address: string; headers: Record<string, string> } | { no: string; state?: "not_reachable" };

const CALLBACK = "/auth/tools/callback", DOCUMENT = "/auth/tools/client.json";
const hash = (v: string): string => createHash("sha256").update(v).digest("base64url");
const cookieOf = (state: string): string => `loki_tool_${hash(state).slice(0, 16)}`;
const serverOf = (sqlite: Database, org: string, id: string): ToolServer | null =>
  sqlite.query("select * from tool_servers where org_id = ? and id = ?").get(org, id) as ToolServer | null;
const rowOf = async (s: ToolServer) => (s.catalog ? (await catalog()).find((r) => r.id === s.catalog) : undefined);
/** Whether the kept document was made for this server address: a token or a client goes nowhere else. */
const boundHere = (doc: unknown, address: string): boolean => {
  const u = new URL(address);
  u.hash = "";
  return (doc as { address?: string } | null)?.address === u.href;
};
const expired = (at: unknown): boolean => at !== null && at !== undefined && !((typeof at === "number" ? at : Date.parse(String(at))) > Date.now());
const plain = (v: unknown): string => redactSecrets(String(v)).split("\n")[0]!.slice(0, 200);
// one renewal at a time for a server: a vendor that rotates refresh tokens refuses the second use of one
const renewing = new Map<string, Promise<ToolHeaders>>();

/** The address and headers of one call to this server, or why there are none. The headers hold a secret: the caller sends and never shows them. */
export async function headersFor(sqlite: Database, server: ToolServer): Promise<ToolHeaders> {
  const key = `${server.org_id}\n${server.id}`;
  // a call that finds a renewal under way waits for it, then reads what it left
  while (renewing.has(key)) await renewing.get(key);
  const due = readToken(sqlite, server.org_id, server.id);
  const mine = build(sqlite, server).catch((): ToolHeaders => ({ no: `The sign-in of ${server.name} could not be used. Try again, or sign in again.` }));
  if (!due || !expired(due.expiresAt)) return mine;
  renewing.set(key, mine);
  try { return await mine; } finally { renewing.delete(key); }
}

async function build(sqlite: Database, server: ToolServer): Promise<ToolHeaders> {
  const notSignedIn = (why: string): { no: string } => ({ no: `${server.name} is not signed in: ${why}` });
  const refused = (why: string): { no: string } => {
    sqlite.query("update tool_servers set state = ? where id = ? and org_id = ?").run("not_signed_in", server.id, server.org_id);
    try { recordAction(sqlite, { kind: "tool.sign_in", target: server.name, result: "refused", org: server.org_id }); } catch { /* the refusal stands without its row */ }
    return notSignedIn(why);
  };
  if (server.removed_at) return { no: `${server.name} was removed.` };
  const row = await rowOf(server), readOnly = !Number(server.writes ?? 0);
  if (server.catalog && !row && readOnly) return { no: `${server.name} is read only, and how to keep it so is not known: its catalog entry is missing.` };
  const headers: Record<string, string> = {};
  let address = server.address, stored = readToken(sqlite, server.org_id, server.id);
  // a document with no access holds no sign-in: it was forgotten, or it is a pasted client that waits for one
  const waiting = !!stored && !stored.doc["access"] && !!stored.doc["client"];
  if (stored && !stored.doc["access"]) stored = null;
  if (!stored && server.key_ref === FORGOTTEN) return notSignedIn("what the Hub kept to sign in was forgotten. Save the server again with its key.");
  if (stored) {
    if (!boundHere(stored.doc, server.address)) return notSignedIn("its address changed since the sign-in. Sign in again.");
    if (expired(stored.expiresAt)) {
      const next = await refreshToken(stored.doc as unknown as TokenDoc, server.address);
      if ("no" in next) {
        // another call may have refreshed it first, which makes the vendor refuse the old one
        const now = readToken(sqlite, server.org_id, server.id);
        if (!now || now.version === stored.version || expired(now.expiresAt)) {
          // an outage keeps the sign-in: only an answer that asks for a new one marks the server signed out
          return next.no.includes("sign in again") ? refused("the vendor did not renew the sign-in. Sign in again.")
            : { no: `${server.name} could not renew its sign-in just now: try again.`, state: "not_reachable" };
        }
        stored = now;
      } else {
        const doc = { ...next.doc };
        if (writeToken(sqlite, server.org_id, server.id, doc, next.expiresAt, stored.version)) stored = { ...stored, doc };
        else {
          const now = readToken(sqlite, server.org_id, server.id);
          if (!now || expired(now.expiresAt)) return notSignedIn("the sign-in changed while it was renewed. Try again.");
          stored = now;
        }
      }
      if (!boundHere(stored.doc, server.address)) return notSignedIn("the sign-in changed while it was renewed. Try again.");
      sqlite.query("update tool_servers set state = ? where id = ? and org_id = ?").run("working", server.id, server.org_id);
    }
    const auth = authHeader(stored.doc as unknown as TokenDoc, server.address);
    if (!auth) return notSignedIn("its address changed since the sign-in. Sign in again.");
    headers["authorization"] = auth;
  } else if (server.key_ref && !waiting) {
    const key = doorKey(server.key_ref);
    if (key === undefined) return { no: `The Hub has no key for ${server.name}. Save the server again with its key.` };
    headers["authorization"] = `Bearer ${key}`;
  } else if (row) return notSignedIn("sign in from Settings, Connections.");
  const limit = readOnly ? row?.read_only : null;
  if (limit && "header" in limit) headers[limit.header[0]] = limit.header[1];
  else if (limit) address = `${limit.suffix.startsWith("/") ? address.replace(/\/$/, "") : address}${limit.suffix}`;
  return { address, headers };
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = (): Database => ctx.sqlite!;
  const orgNow = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return viewOf(a)?.orgs[0] ?? (sqlite().query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const no = (c: Context, error: string, code: string, status: 403 | 404 | 409) => c.json({ error, code, say: error }, status);
  const on = (org: string): boolean => !!ctx.sqlite && switchOn(ctx.sqlite, org, "tools");
  const publicAddress = (): string | null => { const share = readShare(ctx.shareFile); return ctx.publicUrl ?? (share.on ? share.public_url : null) ?? null; };

  app.post("/v1/tools/:id/sign-in", async (c) => {
    const org = ctx.sqlite ? orgNow() : "";
    if (!on(org)) return no(c, "Company tools are turned off; an administrator can turn them on in Settings.", "off", 404);
    if (currentActor()?.kind === "service") return no(c, "Only a person can do this.", "person_only", 403);
    const g = keyGate(ctx, c);
    if (g) return g;
    const s = serverOf(sqlite(), org, c.req.param("id"));
    if (!s || s.removed_at) return no(c, "no such tool server", "not_found", 404);
    const row = await rowOf(s);
    if (!row) return no(c, `${s.name} has no catalog entry, so the Hub does not know how to sign in to it.`, "no_sign_in", 409);
    // with no public address named, a browser of this computer comes back to where it is, not to the network address
    const named = publicAddress(), hub = (named ?? (ctx.loopback && ctx.peerIsLoopback(c) ? cameTo(c) : hubAddress(ctx, c).url)).replace(/\/$/, "");
    // the cookie below comes back only to the host it was set on, so the sign-in starts where the vendor will send the browser
    const from = c.req.header("origin"), here = from ? new URL(from).host : c.req.header("host");
    if (here?.toLowerCase() !== new URL(hub).host) return no(c, `Open the Hub at ${hub} and sign in from there.`, "other_address", 409);
    const https = hub.startsWith("https://");
    let fields: Record<string, string> = {};
    try { fields = JSON.parse(s.fields ?? "{}") as Record<string, string>; } catch { /* issuerOf names what is missing */ }
    const issuer = issuerOf(row, fields);
    if ("no" in issuer) return no(c, issuer.no, "no_sign_in", 409);
    let held: Record<string, unknown> | undefined;
    try { held = readToken(sqlite(), org, s.id)?.doc; }
    catch { return no(c, `This Hub cannot open what it keeps for ${s.name}. Forget the key or save the server again.`, "no_sign_in", 409); }
    // a client kept for another address is not handed to this one
    const pasted = held && boundHere(held, s.address) ? held["client"] : undefined;
    const began = await beginSignIn({ address: s.address, client: row.client, issuer: issuer.issuer, redirect: hub + CALLBACK,
      document: named && https && !onlyNear(hub) ? hub + DOCUMENT : null, ...(pasted ? { pasted: pasted as Parameters<typeof beginSignIn>[0]["pasted"] } : {}) });
    if ("no" in began) return no(c, plain(began.no), "no_sign_in", 409);
    const browser = randomBytes(32).toString("base64url");
    keepSignIn(sqlite(), { state: began.state, org, serverId: s.id, by: actorLabel(), doc: { ...began.keep, for_address: s.address, browser: hash(browser) } });
    // no lifetime of its own: the kept sign-in decides how long it is good for, and works once
    setCookie(c, cookieOf(began.state), browser, { path: "/auth/tools", httpOnly: true, secure: https, sameSite: "Lax" });
    audit(db, { kind: "tool.sign_in.start", target: s.name, result: "ok", org });
    return c.json({ open: began.open }, 200, { "cache-control": "no-store" });
  });

  app.get(DOCUMENT, (c) => {
    const hub = hubAddress(ctx, c).url.replace(/\/$/, "");
    return c.json({ client_id: hub + DOCUMENT, client_name: "Loki Hub", client_uri: hub, redirect_uris: [hub + CALLBACK],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  });

  app.get(CALLBACK, async (c) => {
    c.header("Cache-Control", "no-store");
    const back = (q: Record<string, string>) => c.redirect(`/#settings/connections?${new URLSearchParams({ ...q, part: "tools" })}`, 302);
    const failed = (why: string) => back({ sign_in: "failed", why });
    const state = c.req.query("state") ?? "", code = c.req.query("code") ?? "", name = cookieOf(state);
    const mine = state && ctx.sqlite ? getCookie(c, name) : undefined;
    // without this browser's cookie nothing is taken, so a link alone neither completes nor spends a sign-in
    if (!mine) return failed("This sign-in was not started in this browser, or was already used. Start it again.");
    const kept = takeSignIn(sqlite(), state);
    deleteCookie(c, name, { path: "/auth/tools" });
    if (!kept) return failed("This sign-in was already used or has expired. Start it again.");
    const keep = kept.doc as unknown as Parameters<typeof finishSignIn>[0] & { for_address?: string; browser?: string };
    if (keep.browser !== hash(mine)) return failed("This sign-in was started in another browser. Start it again.");
    const s = serverOf(sqlite(), kept.org, kept.serverId);
    const record = (result: string): void => { audit(db, { actor: kept.by, kind: "tool.sign_in", target: s?.name ?? kept.serverId, result, org: kept.org }); };
    const stop = (why: string) => { record("failed"); return failed(why); };
    if (!on(kept.org)) return stop("Company tools are turned off.");
    if (!s || s.removed_at) return stop("The tool server was removed.");
    if (s.address !== keep.for_address) return stop("The server's address changed during the sign-in. Start it again.");
    // RFC 9207: every server shares this callback, so an answer must not come from another sign-in server than the one asked
    const iss = c.req.query("iss"), metadata = keep["metadata"] as { issuer?: string; authorization_response_iss_parameter_supported?: boolean } | undefined;
    if (iss === undefined ? metadata?.authorization_response_iss_parameter_supported === true : iss !== metadata?.issuer) return stop("The answer did not come from the sign-in server that was asked. Start it again.");
    if (!code) return stop("The vendor did not allow the sign-in.");
    try {
      const before = tokenVersion(sqlite(), kept.org, s.id);
      const done = await finishSignIn(keep, code, state);
      if ("no" in done) return stop(plain(done.no).split(code).join("[hidden]"));
      // Forget, Remove or a changed setting while the vendor answered wins: nothing is put back
      const now = serverOf(sqlite(), kept.org, s.id);
      if (!now || now.removed_at || now.address !== s.address || tokenVersion(sqlite(), kept.org, s.id) !== before) return stop("The connection was changed or forgotten during the sign-in. Start it again.");
      if (!writeToken(sqlite(), kept.org, s.id, { ...done.doc }, done.expiresAt)) return stop("The sign-in could not be kept. Start it again.");
      sqlite().query("update tool_servers set state = ? where id = ? and org_id = ?").run("working", s.id, kept.org);
    } catch {
      return stop("The sign-in could not be completed.");
    }
    record("ok");
    return back({ sign_in: "done", server: s.name });
  });
}
