import "./home-guard.ts";
// Driver for the sign-in to a tool server (loki-ts/src/integrations/tool_sign_in.ts) and its door: no redirect is followed, a used refresh token is
// refused, against servers on this machine only. New file: no fixture covers the tool door. Usage: bun tool-sign-in.ts <repo root>
import { join } from "node:path";

const [, , ROOT] = process.argv;
const at = (f: string) => import(join(ROOT!, "loki-ts/src/integrations", f));
const { beginSignIn, finishSignIn, refreshToken } = await at("tool_sign_in.ts");
const { mcpClient } = await at("tool_door.ts");
const { startToolStandIn } = await at("tool_stand_in.ts");

const expect = (leg: string, cond: boolean, why: string) => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
const serve = (fetch: (req: Request) => Response) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });

// Anything that reaches `elsewhere` was carried there by a redirect.
let reached = 0, asked = 0;
const elsewhere = serve(() => { reached++; return Response.json({ access_token: "a", token_type: "Bearer" }); });
const away = serve((req) => {
  const url = new URL(req.url), base = url.origin;
  if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
  asked++;
  return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${elsewhere.port}/` } });
});
const issuer = `http://127.0.0.1:${away.port}`;
const doc = { kind: "oauth" as const, access: "planted-access", refresh: "planted-refresh", scheme: "Bearer", address: `${issuer}/`, client: { id: "c" }, issuer };
const moved = await refreshToken(doc, `${issuer}/`);
expect("a redirected token request is not followed", "no" in moved && asked === 1 && reached === 0, `asked ${asked}, reached ${reached}`);
expect("the reason holds no token", "no" in moved && !moved.no.includes("planted-"), JSON.stringify(moved));
const listed = await mcpClient().listTools(`${issuer}/`, "planted-key");
expect("the door does not follow a redirect", !listed.ok && asked === 2 && reached === 0, `asked ${asked}, reached ${reached}`);

const s = startToolStandIn({ oauth: true });
const redirect = "http://127.0.0.1:1/callback";
const begun = await beginSignIn({ address: s.address, client: ["register"], redirect, document: null });
let first: any = null;
if ("open" in begun) {
  const back = new URL((await fetch(begun.open, { redirect: "manual" })).headers.get("location") ?? "");
  first = await finishSignIn(begun.keep, back.searchParams.get("code") ?? "", back.searchParams.get("state") ?? "");
}
expect("a sign-in gives a token and a refresh token", !!first?.doc?.access && !!first?.doc?.refresh, JSON.stringify(first?.no ?? begun));
if (first?.doc) {
  const renewed = await refreshToken(first.doc, s.address), used = await refreshToken(first.doc, s.address);
  expect("a refresh token works once", "doc" in renewed && renewed.doc.refresh !== first.doc.refresh, JSON.stringify("no" in renewed ? renewed.no : "same token"));
  expect("a used refresh token is refused", "no" in used && used.no.includes("invalid_grant"), JSON.stringify("no" in used ? used.no : "accepted"));
}
s.stop(); away.stop(true); elsewhere.stop(true);
console.log("SIGNIN-DONE");
