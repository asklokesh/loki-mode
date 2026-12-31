// Signing a person in to a company's tool server (OAuth 2.1 with PKCE and the resource parameter). New file: nothing owns it; tool_door.ts
// speaks to a server that is already open to the caller, and nothing here is stored: the caller keeps what it is handed.
//
// The protocol is spoken by the library (@modelcontextprotocol/sdk 1.29.0, client/auth.js):
//   https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
// Every request goes over https (http on this machine only when the tool server or the configured issuer is itself on it), and no redirect is
// followed. A token is sent only to the token endpoint of the authorization server it came from, and only for the address it was made for. A reason
// holds no token, secret or code, and nothing a server wrote.
import { randomBytes } from "node:crypto";
import { discoverAuthorizationServerMetadata, discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationServerMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isLoopbackHttp } from "../../../packages/control-plane/src/shipper/discover.ts";

export interface TokenDoc { kind: "oauth" | "key"; access: string; refresh?: string; scheme: string; address: string; client?: Client; issuer?: string }
export type ClientWay = "document" | "register" | "pasted";
export type SignedIn = { doc: TokenDoc; expiresAt: string | null } | { no: string };
/** method: how the server registered the client to be known at its token endpoint. */
type Client = { id: string; secret?: string; method?: string };

const UNREACHED = "The sign-in server could not be reached: try again.";
/** local: loopback http is allowed, because what the caller configured is itself on this machine. */
const safe = (u: string, local: boolean): boolean => { try { return new URL(u).protocol === "https:" || (local && isLoopbackHttp(u)); } catch { return false; } };
/** The only fetch the library is given. down: a request got no answer, or a 5xx. */
function guard(local: boolean) {
  const net = {
    down: false,
    fetch: async (url: string | URL, init?: RequestInit): Promise<Response> => {
      if (!safe(String(url), local)) throw new Error("an address that is not https");
      try {
        const r = await fetch(url, { ...init, redirect: "manual" });
        if (r.status >= 500) net.down = true;
        return r;
      } catch (e) { net.down = true; throw e; }
    },
  };
  return net;
}
/** The server's error code, when it is one the standard names; never its words. */
const why = (e: unknown): string => (e instanceof OAuthError ? ` (${e.errorCode})` : "");
const resourceOf = (address: string): URL => { const u = new URL(address); u.hash = ""; return u; };
const information = (c: Client) => ({ client_id: c.id, ...(c.secret ? { client_secret: c.secret } : {}), ...(c.method ? { token_endpoint_auth_method: c.method } : {}) });
const madeFor = (doc: TokenDoc, address: string): boolean => { try { return resourceOf(address).href === doc.address; } catch { return false; } };

/** The metadata of the authorization server at `issuer`, with both endpoints a sign-in needs; a reason when it is not usable. */
function usable(metadata: AuthorizationServerMetadata | undefined, local: boolean): { metadata: AuthorizationServerMetadata } | { no: string } {
  if (!metadata) return { no: "The server does not publish how to sign in (no authorization server metadata)." };
  const ends = [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint ?? metadata.token_endpoint];
  if (!ends.every((u) => typeof u === "string" && safe(u, local))) return { no: "The sign-in server names an endpoint that is missing or not https." };
  if (!metadata.code_challenge_methods_supported?.includes("S256")) return { no: "The sign-in server does not say it supports PKCE with S256." };
  return { metadata };
}

/** `client`: the ways to be known to the server, tried in this order. `issuer`, when set, is the authorization server and nothing is discovered.
 *  `keep` holds the state, the code verifier and any client secret: it stays with the caller, who gives finishSignIn the state that comes back. */
export async function beginSignIn(x: { address: string; client: readonly ClientWay[]; issuer?: string | null; redirect: string; document: string | null; pasted?: Client }): Promise<{ open: string; state: string; keep: Record<string, unknown> } | { no: string }> {
  const local = isLoopbackHttp(x.address) || isLoopbackHttp(x.issuer ?? "");
  if (!safe(x.address, local)) return { no: "The tool server's address is not https." };
  let server: string, found: AuthorizationServerMetadata | undefined, scope: string | undefined;
  // read from the answer itself: the library drops this field from metadata of the OpenID kind
  let acceptsDocument = false, sendsIss = false;
  const net = guard(local);
  const read = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const r = await net.fetch(url, init);
    const j = r.ok ? ((await r.clone().json().catch(() => null)) as Record<string, unknown> | null) : null;
    if (j?.["token_endpoint"] && j["client_id_metadata_document_supported"] === true) acceptsDocument = true;
    if (j?.["token_endpoint"] && j["authorization_response_iss_parameter_supported"] === true) sendsIss = true;
    return r;
  };
  try {
    if (x.issuer) {
      server = x.issuer;
      found = await discoverAuthorizationServerMetadata(server, { fetchFn: read });
    } else {
      const info = await discoverOAuthServerInfo(x.address, { fetchFn: read });
      server = info.authorizationServerUrl;
      found = info.authorizationServerMetadata;
      scope = info.resourceMetadata?.scopes_supported?.join(" ") || undefined;
    }
  } catch { return { no: net.down ? UNREACHED : "The sign-in server's metadata could not be read." }; }
  if (!found && net.down) return { no: UNREACHED };
  const u = usable(found, local);
  if ("no" in u) return u;
  const { metadata } = u;
  // RFC 8414: discovered metadata speaks only for the address it was read from
  const bare = (v: string): string => v.replace(/\/+$/, "");
  if (!x.issuer && bare(String(metadata.issuer)) !== bare(server)) return { no: "The sign-in server's metadata names another issuer than the address it was read from." };

  let client: Client | null = null;
  const missing: string[] = [];
  for (const way of x.client) {
    if (way === "document") {
      if (x.document && acceptsDocument) client = { id: x.document };
      else missing.push(x.document ? "the server does not accept a client metadata address" : "this Hub has no client metadata address");
    } else if (way === "register") {
      if (!metadata.registration_endpoint) { missing.push("the server names no registration endpoint"); continue; }
      try {
        const open = metadata.token_endpoint_auth_methods_supported?.includes("none");
        const r = await registerClient(server, { metadata, fetchFn: net.fetch, clientMetadata: {
          client_name: "Loki", redirect_uris: [x.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
          ...(open ? { token_endpoint_auth_method: "none" } : {}),
        } });
        client = { id: r.client_id, ...(r.client_secret ? { secret: r.client_secret } : {}), ...(r.token_endpoint_auth_method ? { method: r.token_endpoint_auth_method } : {}) };
      } catch (e) { missing.push(`the server refused to register Loki${why(e)}`); }
    } else if (x.pasted?.id) client = { id: x.pasted.id, ...(x.pasted.secret ? { secret: x.pasted.secret } : {}) };
    else missing.push("no client id was pasted");
    if (client) break;
  }
  if (!client) return { no: `Loki has no client to sign in with: ${missing.join("; ") || "this server allows none"}.` };

  try {
    const state = randomBytes(32).toString("base64url");
    const s = await startAuthorization(server, { metadata, clientInformation: information(client), redirectUrl: x.redirect, state, scope, resource: resourceOf(x.address) });
    return { open: s.authorizationUrl.href, state, keep: { server, metadata: sendsIss ? { ...metadata, authorization_response_iss_parameter_supported: true } : metadata, client, state, verifier: s.codeVerifier, redirect: x.redirect, address: x.address } };
  } catch { return { no: "The sign-in server does not support the code sign-in Loki uses." }; }
}

function signedIn(t: OAuthTokens, client: Client, issuer: string, address: string): SignedIn {
  if (t.token_type.toLowerCase() !== "bearer") return { no: "The sign-in server gave a kind of token Loki cannot use." };
  return {
    doc: { kind: "oauth", access: t.access_token, ...(t.refresh_token ? { refresh: t.refresh_token } : {}), scheme: "Bearer", address: resourceOf(address).href, client, issuer },
    expiresAt: t.expires_in === undefined ? null : new Date(Date.now() + t.expires_in * 1000).toISOString(),
  };
}

/** `keep` as beginSignIn gave it, `code` and `state` as they came back to the redirect address. */
export async function finishSignIn(keep: Record<string, unknown>, code: string, state: string): Promise<SignedIn> {
  const k = keep as { server?: string; metadata?: AuthorizationServerMetadata; client?: Client; state?: string; verifier?: string; redirect?: string; address?: string };
  if (!k.server || !k.metadata || !k.client || !k.state || !k.verifier || !k.redirect || !k.address || !code) return { no: "This sign-in cannot be finished: start it again." };
  if (state !== k.state) return { no: "The answer does not belong to this sign-in: start it again." };
  try {
    const t = await exchangeAuthorization(k.server, { metadata: k.metadata, clientInformation: information(k.client), authorizationCode: code, codeVerifier: k.verifier, redirectUri: k.redirect, resource: resourceOf(k.address), fetchFn: guard(isLoopbackHttp(k.address) || isLoopbackHttp(k.server)).fetch });
    return signedIn(t, k.client, k.server, k.address);
  } catch (e) { return { no: `The sign-in server did not give a token${why(e)}.` }; }
}

/** A new token for `doc`, from the authorization server it came from. A server may take a refresh token once: keep the answer. */
export async function refreshToken(doc: TokenDoc, address: string): Promise<SignedIn> {
  if (doc.kind !== "oauth" || !doc.refresh || !doc.client || !doc.issuer) return { no: "This sign-in cannot be renewed: sign in again." };
  if (!madeFor(doc, address)) return { no: "This sign-in was made for another address: sign in again." };
  const local = isLoopbackHttp(address) || isLoopbackHttp(doc.issuer), net = guard(local);
  let found: AuthorizationServerMetadata | undefined;
  try { found = await discoverAuthorizationServerMetadata(doc.issuer, { fetchFn: net.fetch }); }
  catch { return { no: net.down ? UNREACHED : "The sign-in server's metadata could not be read: try again." }; }
  if (!found && net.down) return { no: UNREACHED };
  const u = usable(found, local);
  if ("no" in u) return u;
  try {
    const t = await refreshAuthorization(doc.issuer, { metadata: u.metadata, clientInformation: information(doc.client), refreshToken: doc.refresh, resource: resourceOf(address), fetchFn: net.fetch });
    return signedIn(t, doc.client, doc.issuer, address);
  } catch (e) {
    // only these two say the sign-in itself is gone; anything else leaves the refresh token good
    const gone = e instanceof OAuthError && (e.errorCode === "invalid_grant" || e.errorCode === "invalid_client");
    return { no: gone ? `The sign-in server did not renew the sign-in${why(e)}: sign in again.` : `The sign-in server could not be reached to renew the sign-in${why(e)}: try again.` };
  }
}

/** The authorization header for a request to `address`; null when the token was made for another one. */
export const authHeader = (doc: TokenDoc, address: string): string | null => (madeFor(doc, address) ? `${doc.scheme} ${doc.access}` : null);
