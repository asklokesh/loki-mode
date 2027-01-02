// Control Plane auth: bearer token on every /v1 call, Host allowlist on loopback (DNS rebinding), bind refusal without a token.
import { fromAhead } from "../db/reads.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler, Next } from "hono";
import type { Db } from "../db/migrate.ts";
import { hubTokenFile } from "../../../../loki-ts/src/util/credential_env.ts";
import { actorStore, currentActor, type Actor } from "./actor.ts";
import { audit, recordAction } from "./audit.ts";
import { agentActorOf, isAgentActor } from "./agent_actor.ts";
import { leaseRunActor } from "./lease_credential.ts";
import { companyOrgs, covers, type View } from "../db/company.ts";
import { apiTokens, hubBrowsers, identities, queueItems, runs, users } from "../db/schema.ts";
import { digestEqual, ownerOrg, ownerTokenSha256, resolveToken, RUN_TOKEN_PREFIX, runTokenItem, tenancyOn, TOKEN_PREFIX, type Scope, type ScopedActor } from "../db/tenancy.ts";
import { escapeRegex } from "../../../../loki-ts/src/util/regex_escape.ts";
export { tenancyOn };

const LOOPBACK_BINDS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** True when a Host header value (optional port) names this machine's loopback. Strict: nothing may follow the name or port. */
export function isLoopbackHost(host: string | undefined | null): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** True when the real socket peer (not the spoofable Host header) is loopback. An unknown peer fails closed. */
export const peerIp = (c: Context): string | undefined => (c.env as { requestIP?: (r: Request) => { address?: string } | null } | undefined)?.requestIP?.(c.req.raw)?.address;
export function peerIsLoopback(c: Context): boolean {
  const ip = peerIp(c);
  return typeof ip === "string" && /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(ip);
}

/** Constant-time check of an Authorization header against the token. Hashing first makes the compare length-safe. */
export function tokenMatches(header: string | undefined | null, token: string): boolean {
  const m = /^Bearer (.+)$/i.exec(header ?? "");
  if (!m) return false;
  const a = createHash("sha256").update(m[1] ?? "").digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

/** Message to print before exiting 2 when the server must not start, else null. A non-loopback bind needs a token its callers were given; on loopback
 *  the server uses the person's own token file when none is set (serve.ts), so no server ever answers /v1 without one. */
export function bindRefusal(env: Record<string, string | undefined>): string | null {
  // review 4 item 15: with tenancy on, an owner token shaped like an API token would be ambiguous in every log and check; refuse it on any bind
  if (tenancyOn(env) && (env.LOKI_CONTROL_TOKEN ?? "").startsWith(TOKEN_PREFIX)) return `loki-control: refusing to start: LOKI_CONTROL_TOKEN begins with ${TOKEN_PREFIX}, the prefix of API tokens. Choose another owner token.`;
  const host = env.LOKI_CONTROL_HOST;
  if (!host || LOOPBACK_BINDS.has(host.toLowerCase()) || env.LOKI_CONTROL_TOKEN) return null;
  return `loki-control: refusing to listen on ${host} without LOKI_CONTROL_TOKEN: anyone who can reach it could read runs and start paid work. Set LOKI_CONTROL_TOKEN and start it again.`;
}

/** The name in a Host header value (lower case, no port, no brackets), or null when the value is not a host and an optional port and nothing more. */
export function hostName(host: string | undefined | null): string | null {
  const m = /^(\[[0-9a-f:.]+\]|[^:\[\]\s/]+)(:\d+)?$/i.exec(host ?? "");
  return m ? m[1]!.replace(/^\[|\]$/g, "").toLowerCase() : null;
}

/** Host allowlist guard (apply on "*"; /health and /ready still need the Host check on loopback). With no argument only the loopback names pass; given a
 *  function, the Host must be one of the names it returns (lower case, no port), asked on each request so an address that changes is followed. */
export function hostGuard(allowed?: (c: Context) => ReadonlySet<string>): MiddlewareHandler {
  return async (c, next) => {
    const host = c.req.header("host"), name = allowed ? hostName(host) : null;
    if (allowed ? name === null || !allowed(c).has(name) : !isLoopbackHost(host)) return c.json({ error: "host not allowed" }, 403);
    return next();
  };
}

export { actorLabel, currentActor, type Actor } from "./actor.ts";

/** The name a page shows for who is signed in: the person's name (what their provider calls them, else their record), else their address or id; the Hub's
 *  own token is "Local owner". A service token has no person, so it shows its own name. Never a token, a hash or an id prefix of one. */
export function viewerName(db: Db, a: Actor | null): string {
  if (!a || a.kind === "owner") return "Local owner";
  if (a.userId) {
    try {
      const r = db.select({ n: sql<string | null>`coalesce(nullif(${identities.name}, ''), nullif(${users.name}, ''), nullif(${identities.email}, ''), nullif(${users.email}, ''))` }).from(users)
        .leftJoin(identities, and(eq(identities.orgId, a.orgId), eq(identities.userId, users.id))).where(eq(users.id, a.userId)).get();
      if (r?.n) return r.n;
    } catch { /* unreadable: the id below is still a name */ }
    return a.userId;
  }
  return a.label.replace(/^[a-z]+:/, "").replace(/@[^@]*$/, "") || "Service";
}
/** The key a person's own saved choices are kept under (routes/views.ts): their user id, the service's name, or "owner" for the Hub's own token. */
export const personKey = (a: Actor | null): string => (!a || a.kind === "owner" ? "owner" : a.userId ?? a.label);

/** The scope each /v1 route needs, declared once. A route not listed here is refused to every scoped token and allowed to the owner, so a route
 *  another lane adds is closed to scoped tokens until it is declared. `machine` is never granted to a role: owner only. */
export const ROUTE_SCOPES: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> = [
  // one run, checked against the token's organisation (runOfPath)
  ["GET", "/v1/runs", "runs:read"],
  ["GET", "/v1/unreadable", "runs:read"], // the count of records the lists leave out, for the runs the caller may see
  // the one stop (routes/stop.ts): a person with fleet:stop stops; any reader of runs sees the stops; lifting one is an administrator's
  ["POST", "/v1/stop", "fleet:stop"], ["GET", "/v1/stop", "runs:read"], ["POST", "/v1/stop/:id/lift", "org:admin"],
  ["GET", "/v1/runs/:id", "runs:read"],
  ["GET", "/v1/runs/:source/:run", "runs:read"],
  ["GET", "/v1/runs/:source/:run/why", "runs:read"], ["POST", "/v1/runs/:source/:run/mark", "work:start"], // why a run was held and a person's mark on it (routes/improve.ts)
  ["GET", "/v1/runs/:source/:run/events", "runs:read"],
  ["GET", "/v1/runs/:source/:run/card", "runs:read"],
  ["GET", "/v1/runs/:source/:run/receipt", "runs:read"], ["GET", "/v1/runs/:source/:run/receipt/key", "runs:read"], ["POST", "/v1/runs/:source/:run/verify", "runs:read"], // held to the hash the run was sealed with (routes/verify.ts)
  ["GET", "/v1/runs/:source/:run/stream", "runs:read"],
  ["POST", "/v1/runs/:source/:run/answer", "runs:write"],
  ["GET", "/v1/runs/:source/:run/answers", "runs:read"],
  // Loki Hub reads: /v1/work and /v1/runners filter by the token's organisation's repositories; checks is one run (runOfPath), its diff owner only
  ["GET", "/v1/work", "runs:read"],
  ["GET", "/v1/work/counts", "runs:read"], // counts per repository, filtered to the token's organisation like the list
  ["GET", "/v1/work/assigned-requests", "runs:read"], // caller can reopen only their own accepted and still-scoped goal requests
  ["GET", "/v1/work/:id/diff", "runs:read"], // the file list; the route shows a patch to the owner only
  ["GET", "/v1/work/:id", "runs:read"], // one piece of work, filtered to the token's organisation's repositories like the list
  ["GET", "/v1/needs", "runs:read"], // #959: the organisation's waiting work; only one who may answer (runs:write) is shown the items
  ["POST", "/v1/needs/seen", "runs:write"], ["DELETE", "/v1/needs/seen", "runs:write"], // many at once: the role is asked again in the route (decisions.ts ACTS), and only the reader's own organisation's pieces are found
  ["POST", "/v1/work/:id/ack", "runs:write"],
  ["DELETE", "/v1/work/:id/ack", "runs:write"],
  // the review of a change (routes/changes.ts, routes/review.ts): each write also asks for a signed-in person, so an API token is refused there
  ["PUT", "/v1/work/:id/read", "runs:write"],
  ["GET", "/v1/work/:id/remarks", "runs:read"],
  ["POST", "/v1/work/:id/remarks", "runs:write"],
  ["DELETE", "/v1/work/:id/remarks/:rid", "runs:write"],
  ["POST", "/v1/work/:id/remarks/send", "runs:write"],
  ["POST", "/v1/work/:id/verdict", "runs:write"],
  ["GET", "/v1/runners", "runs:read"],
  ["GET", "/v1/runs/:source/:run/checks", "runs:read"],
  ["GET", "/v1/runs/:source/:run/result", "runs:read"], // the four lines of one run (runOfPath, and runInOrg in the route)
  // safe at scale (13.3.0): grants (routes/grants.ts), the trust mark (routes/trust.ts) and what a run reached and who acted in it (routes/safety.ts).
  // An agent's credential holds runs:read alone, so it reads its own run and is refused every one of the writes here.
  ["GET", "/v1/grants", "runs:read"],
  ["POST", "/v1/grants", "work:start"],
  ["POST", "/v1/grants/:id/take-back", "work:start"],
  ["POST", "/v1/grants/check", "runs:ingest"],
  ["POST", "/v1/grants/hosts", "runs:ingest"],
  // what Loki learned in a repository and what it may do alone there (routes/improve.ts): a reader of runs reads; the four acts are a person's, the route refuses any other credential, and allowing a kind is an administrator's
  ["GET", "/v1/learning", "runs:read"], ["GET", "/v1/learning/rehearsals", "runs:read"],
  ["POST", "/v1/learning/lessons/:id/try", "work:start"], ["POST", "/v1/learning/lessons/:id/take-back", "work:start"], ["POST", "/v1/learning/lessons/:id/accept", "work:start"], ["POST", "/v1/learning/lessons/:id/refuse", "work:start"], ["POST", "/v1/learning/reviews/:id/approve", "work:start"], ["POST", "/v1/learning/reviews/:id/drop", "work:start"], ["POST", "/v1/learning/reviews/:id/case", "work:start"],
  ["POST", "/v1/learning/alone/allow", "org:admin"], ["POST", "/v1/learning/alone/take-back", "work:start"],
  // declared so no route is closed to tokens by accident; the owner's alone until someone decides who else may (the same access as with no row)
  ["POST", "/v1/learning/lessons/:id/replay", "machine"], ["POST", "/v1/learning/lessons/:id/keep", "machine"],
  ["PUT", "/v1/montrics/cost-limit", "machine"], ["DELETE", "/v1/montrics/cost-limit", "machine"], ["GET", "/v1/holes/drift", "machine"],
  ["GET", "/v1/goals/:id/challenges", "machine"], ["POST", "/v1/goals/:id/challenges", "machine"], ["POST", "/v1/goals/:id/challenges/:challenge/resolve", "machine"], ["POST", "/v1/goals/:id/runbook-proposals/:miss/decide", "machine"],
  ["GET", "/v1/runs/:source/:run/safety", "runs:read"],
  ["GET", "/v1/runs/:source/:run/trace", "runs:read"],
  ["GET", "/v1/runs/:source/:run/trust", "runs:read"],
  ["GET", "/v1/runs/:source/:run/outside", "runs:read"],
  ["POST", "/v1/runs/:source/:run/distrust", "runs:write"],
  // the token's own organisation
  ["GET", "/v1/whoami", "org:read"],
  ["GET", "/v1/me", "org:read"], ["PUT", "/v1/me", "org:read"], // the viewer's name and own choices (routes/views.ts)
  ["GET", "/v1/views", "org:read"], ["PUT", "/v1/views", "org:read"], ["DELETE", "/v1/views/:id", "org:read"], // saved filters, a person's own and the ones shared in the organisation
  ["GET", "/v1/org/people", "org:admin"], // last seen and spent this month, for everyone (routes/sso.ts)
  ["GET", "/v1/org/invites", "org:admin"], ["POST", "/v1/org/invites", "org:admin"], ["DELETE", "/v1/org/invites/:id", "org:admin"],
  ["GET", "/v1/org/members", "org:read"],
  ["GET", "/v1/org/tokens", "org:admin"],
  ["POST", "/v1/org/tokens/:id/revoke", "org:admin"],
  // #860: roles and sign-in. An admin gives roles in their own organisation; the provider's settings name a file or variable of this machine, so the owner's
  ["PUT", "/v1/org/members/:user", "org:admin"],
  ["DELETE", "/v1/org/members/:user", "org:admin"],
  ["POST", "/v1/org/members/:user/link", "org:admin"], ["DELETE", "/v1/org/members/:user/sessions", "org:admin"], // a way back for a member, and the end of all their sign-ins
  ["GET", "/v1/org/sign-in", "org:admin"],
  ["GET", "/v1/org/caps", "org:admin"], // #862
  ["PUT", "/v1/org/caps", "org:admin"],
  ["GET", "/v1/org/endpoints", "org:read"], // #997: a person's run asks which endpoints it may use
  ["PUT", "/v1/org/endpoints", "org:admin"],
  ["GET", "/v1/org/places", "org:admin"], ["PUT", "/v1/org/region", "machine"], // where data goes (routes/sso.ts); the owner pins
  ["GET", "/v1/orgs", "org:admin"], // an admin's own; every one for the owner, who alone makes them
  ["POST", "/v1/orgs", "machine"],
  ["POST", "/v1/orgs/:id/repos", "machine"],
  ["DELETE", "/v1/orgs/:id/repos", "machine"],
  ["GET", "/v1/caps/check", "runs:ingest"], // asked before a run spends anything: the owner, or the run token of a queue worker's run, as /v1/cost/usage
  ["POST", "/v1/caps/hold", "runs:ingest"], // the same callers, once the run is about to spend: what it is granted under a limit of its own is set aside for its run
  ["GET", "/v1/org/retention", "org:admin"], // #992
  ["PUT", "/v1/org/retention", "org:admin"],
  ["PUT", "/v1/org/sign-in", "machine"], ["POST", "/v1/org/sign-in/test", "machine"], ["POST", "/v1/org/sign-in/on", "machine"], ["POST", "/v1/setup/admin", "machine"],
  ["GET", "/v1/setup/admin", "machine"],
  ["DELETE", "/v1/org/sign-in", "machine"],
  // sessions (routes/door.ts): a person lists, ends one or ends every one of their own sign-ins; the owner's browsers are listed there too. Making one (POST) is the owner token's alone.
  ["GET", "/v1/sessions", "org:read"], ["DELETE", "/v1/sessions", "org:read"], ["DELETE", "/v1/sessions/:id", "org:read"],
  ["POST", "/v1/sessions", "machine"], ["GET", "/v1/share", "machine"], ["PUT", "/v1/share", "machine"], ["POST", "/v1/share/link", "machine"],
  // who may come in (routes/door.ts): on a loopback Hub the owner answers; REMOTE_SCOPES opens these to people on a Hub they sign in to
  ["GET", "/v1/open/asks", "machine"], ["POST", "/v1/open/asks/:id", "machine"],
  // #1028, #1029: the company of the token's organisation. The handler asks for a role in it (routes/company.ts)
  ["GET", "/v1/company", "org:read"],
  ["PUT", "/v1/company/members/:user", "org:read"],
  ["GET", "/v1/montrics", "runs:read"], // the one answer for every number (routes/montrics.ts)
  ["GET", "/v1/montrics.csv", "runs:read"],
  ["GET", "/v1/montrics/*", "runs:read"],
  ["POST", "/v1/montrics/check", "org:admin"],
  ["PUT", "/v1/montrics/business", "org:admin"], ["DELETE", "/v1/montrics/business", "org:admin"], // a company's own numbers (routes/montrics.ts), of the whole organisation, so not in HELD_ROUTES
  ["PUT", "/v1/montrics/settings", "org:admin"],
  ["PUT", "/v1/montrics/target", "org:admin"], ["DELETE", "/v1/montrics/target", "org:admin"], // one target per organisation (routes/targets.ts); its baseline is of the whole organisation, so it is not in HELD_ROUTES
  ["PUT", "/v1/scorecards", "runs:write"], // the caller's own organisation's repositories only (routes/company.ts)
  // known holes (routes/holes.ts): a scan comes in as scorecards do; a decision is a person's, and the route refuses an agent's or a service's credential
  ["PUT", "/v1/holes/scans", "runs:write"], ["GET", "/v1/holes", "runs:read"], ["GET", "/v1/holes/groups", "runs:read"],
  ["POST", "/v1/holes/scan", "work:start"], ["POST", "/v1/holes/fix", "work:start"], ["POST", "/v1/holes/:key/decide", "runs:write"],
  ["GET", "/v1/holes/rule", "org:read"], ["PUT", "/v1/holes/rule", "org:admin"], ["GET", "/v1/holes/report", "org:read"],
  ["DELETE", "/v1/company/members/:user", "org:read"],
  ["PUT", "/v1/org/members/:user/scope", "org:admin"],
  ...(["GET", "POST", "PUT", "PATCH", "DELETE"] as const).map((m) => [m, "/scim/v2/*", "org:provision"] as const), // routes/scim.ts
  ["GET", "/v1/audit/statement", "org:admin"],
  ["GET", "/v1/tenancy", "machine"], // the switch and token counts, for `loki control status` (owner only)
  // this machine, or every organisation at once: owner only until a route is filtered by organisation. The per-run routes here find the run's
  // checkout on this machine by its source id, which an ingesting client chooses, so they stay with the owner.
  ["GET", "/v1/runs/:source/:run/artifact/*", "machine"],
  // what there is to see of a run (routes/artifacts.ts): read by who sees the run, sent by the runner that ran it
  ["GET", "/v1/runs/:source/:run/seen", "runs:read"], ["GET", "/v1/runs/:source/:run/seen/*", "runs:read"], ["PUT", "/v1/runs/:source/:run/seen", "runs:ingest"], ["PUT", "/v1/runs/:source/:run/seen/*", "runs:ingest"],
  ["GET", "/v1/runs/:source/:run/previews", "machine"],
  ["GET", "/v1/runs/:source/:run/app-proof", "machine"], // #925: read from the run's folder; making the page puts it before people with no sign-in
  ["GET", "/v1/runs/:source/:run/app-proof/run", "machine"], ["POST", "/v1/runs/:source/:run/app-proof/run", "machine"], ["DELETE", "/v1/runs/:source/:run/app-proof/run", "machine"], // starts a command in the run's folder
  ["POST", "/v1/runs/:source/:run/app-proof/page", "machine"],
  ["DELETE", "/v1/runs/:source/:run/app-proof/page", "machine"],
  ["POST", "/v1/runs/:source/:run/stop", "machine"],
  ["POST", "/v1/runs/:source/:run/retry", "machine"],
  ["POST", "/v1/runs/:source/:run/close", "machine"],
  ["POST", "/v1/runs/:source/:run/resume", "machine"],
  // each runs a command, or writes a folder, on this machine: its owner's
  ["POST", "/v1/runs/:source/:run/undo", "machine"],
  ["POST", "/v1/ship/accept", "machine"],
  ["POST", "/v1/ship/rollback", "machine"],
  ["POST", "/v1/repos/add", "machine"], ["GET", "/v1/repos/remote", "machine"], ["POST", "/v1/repos/remote", "machine"],
  // ingest (#792): the owner, or a run token a queue worker derived for the run it started (runs:ingest, which no role and so no API token holds);
  // a scoped API token is refused here before the body is read.
  ["POST", "/v1/ingest", "runs:ingest"],
  ["DELETE", "/v1/runs/:source/:run", "machine"],
  ["POST", "/v1/runs", "machine"],
  ["POST", "/v1/import", "machine"],
  ["POST", "/v1/start", "machine"],
  ["POST", "/v1/start/check", "machine"],
  ["GET", "/v1/stream", "runs:read"], // #991: the organisation's runs only
  ["GET", "/v1/changes", "runs:read"], // #991: the organisation's Changes only
  ["GET", "/v1/changes/:id", "runs:read"],
  ["GET", "/v1/pr-state", "machine"],
  ["GET", "/v1/repos", "machine"],
  ["GET", "/v1/repos/issues", "machine"],
  ["GET", "/v1/verify-pr/checks", "machine"], // reads GitHub with this machine's gh login (loopback only, like /v1/pr-state)
  ["GET", "/v1/verify-pr/setup", "machine"],
  ["GET", "/v1/verify-pr/proof", "machine"],
  ["GET", "/v1/verify-pr/preview", "machine"],
  ["GET", "/v1/verify-pr/planted", "machine"], // checks the repositories held to, not the organisation
  ["POST", "/v1/verify-pr/planted", "machine"],
  ["POST", "/v1/verify-pr/planted/stop", "machine"],
  ["POST", "/v1/repos/start-issues", "machine"], // Hub multi-issue start (routes/start.ts): spawns loki start on this machine, as /v1/start does
  ["GET", "/v1/audit", "org:admin"], // #991: the organisation's own rows
  ["GET", "/v1/audit/summary", "org:admin"],
  ["GET", "/v1/audit/records", "org:admin"], // #1003: the export's own records, a page at a time
  ["GET", "/v1/audit/export", "org:admin"], // #850
  ["GET", "/v1/audit/streams", "org:admin"], // #861: an address the Hub sends to is the owner's to set
  ["PUT", "/v1/audit/streams/:id", "machine"],
  ["DELETE", "/v1/audit/streams/:id", "machine"],
  ["GET", "/v1/checkpoints", "machine"],
  ["GET", "/v1/checkpoints/:id", "machine"],
  ["POST", "/v1/checkpoints", "machine"],
  ["POST", "/v1/checkpoints/:id/rollback", "machine"],
  ["GET", "/v1/config", "machine"],
  ["PUT", "/v1/config", "machine"],
  // stats, cost and fleet: the caller's organisation only, and of it the repositories they are held to (askedView in each handler)
  ["GET", "/v1/cost/repos", "runs:read"],
  ["GET", "/v1/cost/usage", "runs:ingest"], // lane B3: the owner, or a run token for its budget read (#792); no API token holds runs:ingest
  ["GET", "/v1/cost/metering", "runs:read"],
  ["GET", "/v1/cost/snapshot", "machine"],
  ["GET", "/v1/cost/timeline", "machine"],
  ["GET", "/v1/stats", "runs:read"],
  ["GET", "/v1/stats/cost", "runs:read"],
  ["GET", "/v1/stats/outcomes", "runs:read"],
  ["GET", "/v1/stats/accuracy", "runs:read"], // lane D3: as the outcomes block it details
  ["POST", "/v1/stats/accuracy/override", "machine"], // lane D3: an owner correction, recorded and audited
  ["GET", "/v1/doctor", "machine"],
  ["GET", "/v1/connections", "org:admin"], // Settings, Connections: the parts of this machine, for the people who may change them
  ["POST", "/v1/connections/:kind/:name/test", "org:admin"],
  ["POST", "/v1/connections/test", "org:admin"], // Test all: the same test as the line above, one part after another
  ["DELETE", "/v1/connections/:kind/:name", "org:admin"],
  ["POST", "/v1/connections/:kind/:name/restore", "org:admin"],
  ["PUT", "/v1/connections/:kind/:name/key", "org:admin"], ["DELETE", "/v1/connections/:kind/:name/key", "org:admin"], // as turning a connection off; the handler also asks for this machine
  ["POST", "/v1/notices/test", "org:admin"],
  ["POST", "/v1/needs/wrong-call", "runs:write"], ["GET", "/v1/ship/plan", "machine"], ["GET", "/v1/ship/place", "machine"], ["POST", "/v1/ship/place", "machine"], ["POST", "/v1/ship/to", "machine"],
  ["GET", "/v1/jobs", "runs:read"], ["POST", "/v1/jobs", "machine"], /* writes a file into a folder of this machine */ ["POST", "/v1/jobs/read", "work:start"], ["POST", "/v1/jobs/on", "work:start"], ["POST", "/v1/jobs/off", "work:start"], ["POST", "/v1/jobs/left-out", "work:start"], ["POST", "/v1/jobs/:id/off", "work:start"], ["POST", "/v1/jobs/:id/on", "work:start"], ["POST", "/v1/jobs/:id/run", "work:start"], ["POST", "/v1/jobs/:id/fire", "work:start"],
  ["POST", "/v1/notices/send", "runs:ingest"], ["GET", "/v1/notices/choice", "runs:read"], ["PUT", "/v1/notices/choice", "runs:write"], ["GET", "/v1/notices/question", "runs:read"],
  ["GET", "/v1/fleet/runs", "runs:read"],
  ["GET", "/v1/fleet/summary", "runs:read"],
  ["GET", "/v1/focus", "machine"],
  ["POST", "/v1/focus", "machine"],
  ["GET", "/v1/tasks", "machine"],
  ["GET", "/v1/context", "machine"],
  ["GET", "/v1/memory/episodes", "machine"],
  ["GET", "/v1/memory/episodes/:id", "machine"],
  ["GET", "/v1/memory/patterns", "machine"],
  ["GET", "/v1/memory/patterns/:id", "machine"],
  ["GET", "/v1/memory/skills", "machine"],
  ["GET", "/v1/memory/economics", "machine"],
  // the knowledge layer (routes/knowledge.ts): what this machine's owner connected, so the owner's; REMOTE_SCOPES says who reads it on a Hub people sign in to
  ["GET", "/v1/knowledge", "machine"],
  ["GET", "/v1/knowledge/find", "machine"],
  ["GET", "/v1/knowledge/folder", "machine"],
  ["GET", "/v1/knowledge/folder/file", "machine"],
  ["PUT", "/v1/knowledge/folder/file", "machine"],
  ["DELETE", "/v1/knowledge/folder/file", "machine"],
  ["GET", "/v1/knowledge/facts", "machine"],
  ["POST", "/v1/knowledge/facts/:id/terms", "machine"],
  ["GET", "/v1/knowledge/report", "machine"],
  ["GET", "/v1/knowledge/drift", "machine"],
  ["POST", "/v1/knowledge/sync", "machine"],
  ["GET", "/v1/knowledge/connect", "machine"], ["GET", "/v1/knowledge/connect/:id", "machine"], ["GET", "/v1/knowledge/connect/:id/overview", "machine"], ["POST", "/v1/knowledge/connect", "machine"],
  ["POST", "/v1/knowledge/push", "queue:enqueue"], // #1027: what a webhook receiver holds; it says that a repository moved, and reads nothing
  ["POST", "/v1/knowledge/mcp", "machine"],
  ["DELETE", "/v1/focus", "machine"],
  ["GET", "/v1/metrics", "machine"],
  ["GET", "/v1/providers", "machine"],
  ["GET", "/v1/service", "machine"],
  ["POST", "/v1/service/restart", "machine"],
  ["POST", "/v1/service/stop", "machine"],
  ["POST", "/v1/control/:action", "machine"],
  ["GET", "/v1/keys", "machine"],
  ["GET", "/v1/workspace", "machine"],
  ["PUT", "/v1/workspace", "machine"],
  ["GET", "/v1/repo/knowledge", "machine"], ["GET", "/v1/repo/imported", "machine"],
  // lane B1 work queue (mounted only with LOKI_QUEUE=control on the server). #828: a worker token (role worker) holds queue:work for the lease
  // cycle, its lease limited to its organisation's repositories (routes/queue.ts), and queue:stats for depth; enqueue, cancel, settings and
  // reading items stay the owner's.
  ["GET", "/v1/queue/items", "runs:read"], // #860: the organisation's items only, as the run list
  ["POST", "/v1/queue/items", "queue:enqueue"], // #828: the owner, or an intake token (its own organisation's repositories, routes/queue.ts)
  ["GET", "/v1/queue/items/:id", "runs:read"],
  ["GET", "/v1/queue/stats", "queue:stats"],
  ["GET", "/v1/queue/worker-identity", "queue:work"],
  ["POST", "/v1/queue/lease-pinned", "queue:work"],
  ["POST", "/v1/queue/lease", "queue:work"],
  ["POST", "/v1/queue/items/:id/heartbeat", "queue:work"],
  ["POST", "/v1/queue/items/:id/credential", "queue:work"],
  // the level of a repository (repo_level.ts): a reader of runs reads it; lowering it is a person's, and the route refuses any other credential
  ["GET", "/v1/repo-level", "runs:read"], ["POST", "/v1/repo-level/lower", "work:start"],
  ["POST", "/v1/queue/items/:id/goal", "queue:work"],
  ["POST", "/v1/queue/items/:id/goal/status", "queue:work"],
  ["POST", "/v1/queue/items/:id/goal/continue", "queue:work"],
  ["POST", "/v1/queue/items/:id/goal/retire", "machine"],
  ["POST", "/v1/queue/items/:id/complete", "queue:work"],
  ["POST", "/v1/queue/items/:id/fail", "queue:work"],
  ["POST", "/v1/queue/items/:id/cancel", "work:start"], // #860: of its own organisation
  ["POST", "/v1/queue/items/:id/priority", "org:admin"],
  ["POST", "/v1/queue/items/:id/handover", "org:admin"], // to another member; the old approval ends
  ["POST", "/v1/queue/items/:id/release", "queue:work"],
  ["POST", "/v1/queue/items/:id/hold", "queue:work"], // the ending held, as the release row
  ["POST", "/v1/queue/items/:id/unhold", "work:start"], // a person puts a held item back, as the cancel row; an agent's credential cannot
  ["GET", "/v1/queue/settings", "machine"], // F4 (#828): the Hub halt switch and open-item caps, owner only
  ["POST", "/v1/queue/settings", "machine"],
  // lane B2 campaigns (mounted only with LOKI_QUEUE=control on the server, behind the queue's guard): owner only in this release
  ["GET", "/v1/campaigns", "machine"],
  ["POST", "/v1/campaigns", "machine"],
  ["GET", "/v1/campaigns/:id", "machine"],
  ["GET", "/v1/campaigns/:id/items", "machine"],
  ["POST", "/v1/campaigns/:id/items", "machine"],
  ["POST", "/v1/campaigns/:id/seal", "machine"],
  ["POST", "/v1/campaigns/:id/start", "machine"],
  ["POST", "/v1/campaigns/:id/pause", "machine"],
  ["POST", "/v1/campaigns/:id/resume", "machine"],
  ["POST", "/v1/campaigns/:id/stop", "machine"],
  ["PUT", "/v1/repo/instructions", "machine"],
  // Loki Hub decisions (routes/decisions.ts): a scoped token reads and decides on a run of its organisation (runInOrg, checked again in the
  // handler). Marking the pull request ready finds the run's checkout by its source id and acts with this machine's gh login, so it is the owner's,
  // as stop, retry and resume are.
  ["GET", "/v1/runs/:source/:run/decisions", "runs:read"],
  ["POST", "/v1/runs/:source/:run/decisions", "runs:write"],
  ["POST", "/v1/runs/:source/:run/ready", "machine"],
  // publishing a run (push its branch, open the pull request) runs the installed loki in the run's checkout with this machine's gh login: the owner's
  ["GET", "/v1/runs/:source/:run/publish", "runs:read"],
  ["POST", "/v1/runs/:source/:run/publish", "machine"],
  ["POST", "/v1/runs/:source/:run/publish/reconcile", "machine"],
  // runner registry (routes/runners.ts RUNNER_ROUTE_SCOPES): a scoped token reads the list filtered to its organisation; report and forget are the owner's
  ["GET", "/v1/runners", "runs:read"],
  ["POST", "/v1/runners/report", "runs:ingest"], // the owner, or a run token reporting its run (#792); the handler refuses any other scoped actor
  ["DELETE", "/v1/runners/:id", "machine"],
  ["GET", "/v1/runners/keys", "machine"], // F5 (#828): the runners' receipt keys and their trust; the owner marks one trusted or revoked
  ["POST", "/v1/runners/:id/key", "machine"],
  // contract before spending (routes/contract.ts): it spawns a dry run and starts a run, as /v1/start does, so the owner's
  ["POST", "/v1/contract", "machine"],
  ["GET", "/v1/contract/:id", "machine"],
  ["POST", "/v1/contract/:id/start", "machine"],
  // Hub steering (routes/steer.ts): a person of the run's organisation gives it a direction, under their own name (#1030); stopping it is the owner's
  ["POST", "/v1/runs/:source/:run/steer", "runs:write"],
  ["GET", "/v1/runs/:source/:run/steer", "runs:read"],
  // a remark kept for after the run: a person starts it as the next change or drops it; the start also asks for the right to start work
  ["POST", "/v1/runs/:source/:run/steer/:id/start", "runs:write"],
  ["POST", "/v1/runs/:source/:run/steer/:id/drop", "runs:write"],
  // practice on past work (routes/practice.ts): the route asks again for the right to start work and for open stops
  ["GET", "/v1/repo/practice", "runs:write"],
  ["POST", "/v1/repo/practice", "runs:write"],
  ["POST", "/v1/repo/practice/stop", "runs:write"],
  ["POST", "/v1/runs/:source/:run/stop-after-step", "machine"],
  // long goals (routes/programs.ts): read from, and written in, the folders of this machine, so the owner's
  ["GET", "/v1/programs", "machine"],
  ["GET", "/v1/programs/assignments", "machine"],
  ["GET", "/v1/goal-options", "work:start"],
  ["POST", "/v1/programs/assignments/:id/start", "machine"],
  ["POST", "/v1/programs/assignments/:id/settle", "machine"],
  ["POST", "/v1/programs/assignments/:id/settlement", "machine"],
  ["POST", "/v1/programs/assignments/:id/close-planning", "machine"],
  ["POST", "/v1/programs/assignments/:id/planning-closure", "machine"],
  ["GET", "/v1/programs/:id", "machine"],
  ["GET", "/v1/programs/:id/reach", "machine"], ["GET", "/v1/programs/:id/if-stopped", "machine"],
  ["POST", "/v1/programs/:id/steer", "machine"],
  ["POST", "/v1/programs/:id/answer", "machine"],
  ["POST", "/v1/programs/:id/stop", "machine"],
  // one change in every repository (routes/wide.ts): a person starts one and decides on it under their own name; every answer is held to what the caller may read
  ["GET", "/v1/wide", "runs:read"],
  ["POST", "/v1/wide", "work:start"],
  ["GET", "/v1/wide/:id", "runs:read"],
  ["GET", "/v1/wide/:id/items", "runs:read"],
  ["GET", "/v1/wide/:id/events", "runs:read"],
  ["GET", "/v1/wide/:id/diff", "runs:read"],
  ["POST", "/v1/wide/:id/look", "runs:read"],
  ["POST", "/v1/wide/:id/ready", "runs:write"],
  ["POST", "/v1/wide/:id/scope", "runs:write"],
  ["POST", "/v1/wide/:id/way", "runs:write"],
  ["POST", "/v1/wide/:id/go", "runs:write"],
  ["POST", "/v1/wide/:id/stop", "runs:write"],
  ["POST", "/v1/wide/:id/undo", "runs:write"],
  // the production release (routes/ship.ts): this machine's own ship records, so the owner's
  ["GET", "/v1/ship/history", "machine"], ["GET", "/v1/ship/services", "machine"], ["GET", "/v1/ship/affected", "runs:read"],
  ["GET", "/v1/ship/incidents", "runs:read"], ["POST", "/v1/ship/incidents/ack", "runs:write"],
  ["POST", "/v1/ship/incidents/escalate", "runs:write"],
  ["GET", "/v1/ship/look-after", "machine"], ["POST", "/v1/ship/look-after", "machine"],
  ["POST", "/v1/changes/:id/update", "work:start"],
  ["GET", "/v1/cost/run", "runs:read"],
  ["GET", "/v1/providers/stand-ins", "org:read"], ["POST", "/v1/providers/stand-ins/yes", "org:admin"], ["DELETE", "/v1/providers/stand-ins/yes", "org:admin"],
  ["GET", "/v1/programs/:id/plan", "machine"],
  ["POST", "/v1/programs/:id/plan", "machine"],
  ["GET", "/v1/programs/:id/plan-delivery", "machine"],
  // people only, agents refused: the Hub owner turns the switch on; a signed-in administrator approves and may turn it off
  ["GET", "/v1/programs/:id/recovery", "runs:read"], ["POST", "/v1/programs/:id/recovery", "work:start"],
  ["POST", "/v1/programs/:id/rehearse", "machine"],
  ["POST", "/v1/programs/:id/observation", "machine"],
  ["POST", "/v1/programs/:id/local-correction", "machine"],
  ["POST", "/v1/programs/:id/regression-example", "machine"],
  ["POST", "/v1/ship/program", "machine"],
  ["GET", "/v1/ship/program/:id", "machine"],
  // delivery and journeys (routes/ship.ts): a person only, and the handler asks the role again
  ["POST", "/v1/ship/delivery/rehearsal", "org:admin"],
  ["GET", "/v1/ship/delivery", "runs:read"], ["POST", "/v1/ship/delivery/on", "org:admin"], ["POST", "/v1/ship/delivery/off", "work:start"], ["POST", "/v1/ship/delivery/undo", "work:start"], ["POST", "/v1/ship/delivery/merge", "work:start"], ["POST", "/v1/ship/delivery/merge-many", "work:start"], ["POST", "/v1/ship/delivery/unmerge", "work:start"],
  ["POST", "/v1/ship/delivery/yes", "runs:write"], ["POST", "/v1/ship/delivery/wrong-call", "work:start"], ["POST", "/v1/ship/delivery/repair", "work:start"], ["GET", "/v1/ship/journeys", "runs:read"], ["POST", "/v1/ship/journeys/propose", "work:start"],
  ["POST", "/v1/ship/journeys/confirm", "org:admin"], ["POST", "/v1/ship/journeys/remove", "org:admin"], ["POST", "/v1/ship/journeys/check", "work:start"],
  ["GET", "/v1/journey-links", "runs:read"], ["GET", "/v1/customer-effect", "runs:read"], // each handler filters to what the caller may read
  ["POST", "/v1/journey-links", "machine"], // the owner's alone (journey_links.ts)
  ["POST", "/v1/ship/yes", "runs:write"], // a named approver's yes from chat (runner_entry.ts); REMOTE_SCOPES holds the same
  ["GET", "/v1/transforms", "machine"], // #1024: read from the folders of this machine, as the long goals are
  // HUB-ACTIONS (routes/start.ts): what became of a start this Hub spawned; its output tail is this machine's, so the owner's, as the start is
  ["GET", "/v1/start-requests/:id", "machine"],
  ["GET", "/v1/start-receipts/:id", "machine"],
  // the next ten (their route files and routes/switches.ts)
  ["GET", "/v1/switches", "org:read"], ["PUT", "/v1/switches/:name", "org:admin"],
  // through the away address awayKeeps refuses these as it does the PUT: both are org:admin writes
  ["POST", "/v1/switches/setup", "org:admin"], ["POST", "/v1/switches/setup/undo", "org:admin"],
  ["GET", "/v1/org/ready", "org:read"], ["PUT", "/v1/org/ready", "runs:write"], ["POST", "/v1/org/ready/scan", "org:admin"], ["DELETE", "/v1/org/ready", "org:admin"],
  ["GET", "/v1/chat/thread", "runs:read"], ["GET", "/v1/chat/people", "org:read"], ["PUT", "/v1/chat/people", "org:admin"], ["DELETE", "/v1/chat/people", "org:admin"], ["POST", "/v1/chat/test", "org:admin"],
  ["GET", "/v1/montrics/levels", "runs:read"],
  ["GET", "/v1/playbooks", "runs:read"], ["PUT", "/v1/playbooks", "runs:write"], ["DELETE", "/v1/playbooks/:id", "runs:write"], ["POST", "/v1/playbooks/:id/restore", "runs:write"], ["POST", "/v1/playbooks/:id/run", "work:start"],
  ["PUT", "/v1/holes/imports", "runs:write"], ["GET", "/v1/holes/imported", "runs:read"], ["POST", "/v1/holes/imported/fix", "work:start"], ["POST", "/v1/holes/imported/state", "runs:write"],
  ["GET", "/v1/tools", "org:read"], ["PUT", "/v1/tools", "org:admin"], ["DELETE", "/v1/tools/:id", "org:admin"], ["POST", "/v1/tools/:id/restore", "org:admin"], ["PUT", "/v1/tools/:id/rules", "org:admin"], ["POST", "/v1/tools/:id/test", "org:admin"], ["POST", "/v1/tools/:id/call", "runs:ingest"], ["GET", "/v1/tools/calls", "runs:read"], ["POST", "/v1/tools/calls/:id/decide", "org:admin"],
  ["PUT", "/v1/tools/:id/uses", "org:admin"], ["POST", "/v1/tools/read", "runs:ingest"], ["POST", "/v1/tools/:id/sign-in", "org:admin"],
  // a sender proves itself by its signature, never by a token (CHAT_CALL, SIGNAL_CALL and STATION_CALL below): no API token opens these
  ["POST", "/v1/chat/in/:adapter", "machine"], ["POST", "/v1/signals/in/:kind/:id", "machine"], ["POST", "/v1/stations/answer/:ask", "machine"],
  ["POST", "/v1/signals", "queue:enqueue"], ["GET", "/v1/proposals", "runs:read"], ["POST", "/v1/proposals/:id/decide", "work:start"],
  ["GET", "/v1/looks", "runs:read"], ["POST", "/v1/looks", "work:start"], // routes/looks.ts: a read-only look before a yes
  ["GET", "/v1/assess", "runs:read"], ["POST", "/v1/assess", "runs:write"], ["DELETE", "/v1/assess", "runs:write"],
  ["GET", "/v1/book", "runs:read"], ["POST", "/v1/book/make", "runs:write"], ["PUT", "/v1/book/sections/:id", "runs:write"], ["POST", "/v1/book/edits/:id/decide", "work:start"],
  ["GET", "/v1/a2a/card", "runs:read"], ["POST", "/v1/a2a", "work:start"], ["GET", "/v1/a2a/tasks", "org:read"],
  ["GET", "/v1/a2a/callers", "org:admin"], ["PUT", "/v1/a2a/callers", "org:admin"], ["DELETE", "/v1/a2a/callers/:caller", "org:admin"],
  ["GET", "/v1/expected", "runs:read"], ["POST", "/v1/choose", "runs:ingest"], ["GET", "/v1/choose/of", "runs:read"],
  ["GET", "/v1/chat/door", "org:read"], ["PUT", "/v1/chat/door", "org:admin"], ["PUT", "/v1/chat/door/key/:key", "org:admin"], ["DELETE", "/v1/chat/door/key/:key", "org:admin"], ["GET", "/v1/tools/allowed", "runs:ingest"], ["POST", "/v1/org/ready/stop", "org:admin"],
  ["GET", "/v1/signals/sources", "org:read"], ["PUT", "/v1/signals/sources", "org:admin"], ["DELETE", "/v1/signals/sources/:id", "org:admin"], ["POST", "/v1/signals/sources/:id/test", "org:admin"],
  ["GET", "/v1/envs", "org:read"], ["GET", "/v1/envs/keep", "runs:ingest"], ["GET", "/v1/envs/of", "org:read"], ["PUT", "/v1/envs", "runs:ingest"], ["PUT", "/v1/envs/used", "runs:write"], ["DELETE", "/v1/envs", "org:admin"], ["GET", "/v1/footprints", "runs:read"],
  ["GET", "/v1/backlog", "runs:read"], ["GET", "/v1/backlog/answers", "runs:read"], ["POST", "/v1/backlog/sort", "org:admin"],
  ["GET", "/v1/backlog/goal-conflicts", "machine"], ["POST", "/v1/backlog/goal-conflicts/decide", "machine"],
  ["GET", "/v1/preview", "runs:read"], ["PUT", "/v1/preview", "runs:write"], ["PUT", "/v1/preview/points", "runs:write"], ["POST", "/v1/preview/points/:id/decide", "work:start"],
  ["GET", "/v1/estate", "org:read"], ["PUT", "/v1/estate", "runs:write"], ["PUT", "/v1/estate/rules", "org:admin"], ["DELETE", "/v1/estate/rules/:id", "org:admin"],
  ["GET", "/v1/teams/pools", "org:read"], ["PUT", "/v1/teams/pools", "org:admin"], ["DELETE", "/v1/teams/pools", "org:admin"],
  ["GET", "/v1/numbers", "runs:read"], ["PUT", "/v1/numbers/sources", "org:admin"], ["POST", "/v1/numbers/sources/:id/test", "org:admin"], ["PUT", "/v1/numbers", "runs:write"], ["POST", "/v1/numbers/:id/read", "runs:write"], ["POST", "/v1/numbers/:id/every", "runs:write"],
  // talk, a person's own notices, taking ready issues, group accept, stations and the copy of the store (13.28.0)
  ["GET", "/v1/talk", "runs:read"], ["GET", "/v1/talk/threads", "runs:read"], ["POST", "/v1/talk", "work:start"],
  ["GET", "/v1/push", "org:read"], ["PUT", "/v1/push/subs", "org:read"], ["DELETE", "/v1/push/subs/:id", "org:read"], ["POST", "/v1/push/test", "org:read"],
  ["PUT", "/v1/backlog/take", "org:admin"], ["DELETE", "/v1/backlog/take", "org:admin"], ["POST", "/v1/estate/rules/:id/start", "work:start"],
  ["POST", "/v1/needs/accept-group", "runs:write"],
  ["GET", "/v1/stations", "org:read"], ["PUT", "/v1/stations", "org:admin"], ["DELETE", "/v1/stations", "org:admin"], ["POST", "/v1/stations/:id/test", "org:admin"], ["POST", "/v1/stations/asks/:id/lift", "org:admin"],
  ["GET", "/v1/backup", "machine"], ["POST", "/v1/backup", "machine"],
  ["GET", "/v1/events/out", "org:read"], ["PUT", "/v1/events/out", "org:admin"], ["POST", "/v1/events/out/test", "org:admin"], ["POST", "/v1/events/out/sent/:id", "org:admin"], ["DELETE", "/v1/events/out", "org:admin"],
  ["GET", "/v1/edge", "runs:read"], ["PUT", "/v1/edge", "runs:write"],
];
/** #860: on a Hub other machines reach, a start is work handed to runners (routes/queue.ts), not a process of this machine, so an operator may ask for one
 *  for their organisation's repositories. On a loopback Hub the same routes spawn here and stay the owner's. */
const REMOTE_SCOPES: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> = [["POST", "/v1/start", "work:start"], ["GET", "/v1/start-receipts/:id", "work:start"], ["POST", "/v1/runs", "work:start"], ["POST", "/v1/repos/start-issues", "work:start"], ["POST", "/v1/stop", "fleet:stop"], ["POST", "/v1/ship/yes", "runs:write"],
  // a computer asks to act as a person (routes/door.ts): on a Hub people sign in to, that person answers. On a loopback Hub these are no scoped credential's,
  // because the questions there are browsers asking the owner, and /v1/share is the owner's alone
  ["GET", "/v1/open/asks", "org:read"], ["POST", "/v1/open/asks/:id", "org:read"],
  // #998: a signed-in person asks for what their own organisation knows (routes/knowledge.ts); on a loopback Hub these read this machine for its owner
  ["GET", "/v1/knowledge/connect", "org:admin"], ["GET", "/v1/knowledge/connect/:id", "org:admin"], ["GET", "/v1/knowledge/connect/:id/overview", "org:admin"], ["POST", "/v1/knowledge/connect", "org:admin"],
  ["GET", "/v1/knowledge", "org:read"], ["GET", "/v1/knowledge/find", "org:read"], ["GET", "/v1/knowledge/facts", "org:read"], ["POST", "/v1/knowledge/facts/:id/terms", "org:admin"], ["GET", "/v1/knowledge/report", "org:read"], ["GET", "/v1/knowledge/drift", "org:read"], ["POST", "/v1/knowledge/mcp", "org:read"],
  // the next ten: each starts work
  ["POST", "/v1/playbooks/:id/run", "work:start"], ["POST", "/v1/holes/imported/fix", "work:start"], ["POST", "/v1/proposals/:id/decide", "work:start"], ["POST", "/v1/book/edits/:id/decide", "work:start"], ["POST", "/v1/a2a", "work:start"], ["POST", "/v1/preview/points/:id/decide", "work:start"], ["POST", "/v1/talk", "work:start"], ["POST", "/v1/looks", "work:start"], ["GET", "/v1/runs/:source/:run/app-proof/run", "runs:read"], ["POST", "/v1/runs/:source/:run/app-proof/run", "work:start"], ["DELETE", "/v1/runs/:source/:run/app-proof/run", "work:start"]];
const SCOPE_RANK: Record<Scope, number> = { "org:read": 1, "queue:stats": 1, "runs:read": 2, "runs:ingest": 3, "queue:work": 3, "queue:enqueue": 3, "org:provision": 3, "runs:write": 4, "work:start": 4, "fleet:stop": 4, "org:admin": 5, machine: 6 };
const toRe = (p: string): RegExp => new RegExp(`^${p.split("/").map((seg) => (seg === "*" ? ".*" : seg.startsWith(":") ? "[^/]+" : escapeRegex(seg))).join("/")}/?$`);
const compile = (list: typeof ROUTE_SCOPES) => list.map(([m, p, s]) => ({ m, re: toRe(p), s }));
const COMPILED = compile(ROUTE_SCOPES), REMOTE = compile(REMOTE_SCOPES);
/** The scope a request needs, or null when no route declares it. Where several declarations match, the strictest wins. HEAD is GET. */
export function requiredScope(method: string, path: string, remote = false): Scope | null {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const there = remote ? REMOTE.find((r) => r.m === m && r.re.test(path)) : undefined;
  if (there) return there.s;
  let best: Scope | null = null;
  for (const r of COMPILED) if (r.m === m && r.re.test(path) && (!best || SCOPE_RANK[r.s] > SCOPE_RANK[best])) best = r.s;
  return best;
}
const dec = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
/** The run a /v1/runs path names (/v1/runs/<source>/<run>[/...] or /v1/runs/<source>:<run>), or null. */
export function runOfPath(path: string): { source: string; run: string } | null {
  const two = /^\/v1\/runs\/([^/]+)\/([^/]+)(?:\/.*)?$/.exec(path);
  if (two) return { source: dec(two[1]!), run: dec(two[2]!) };
  const one = /^\/v1\/runs\/([^/]+)\/?$/.exec(path);
  if (!one) return null;
  const id = dec(one[1]!), i = id.indexOf(":");
  return i > 0 ? { source: id.slice(0, i), run: id.slice(i + 1) } : null;
}
/** What a caller may read of runs, changes and queue items; undefined: everything (the owner). `asked`: one organisation by name, which a person of the
 *  company may read when it is in it; null when they may not. */
export function viewOf(a: Actor | null, asked?: string): View | undefined | null {
  if (!a || a.kind === "owner") return asked ? { orgs: [asked], repos: null } : undefined;
  if (!asked || asked === a.orgId) return { orgs: a.orgId ? [a.orgId] : [], repos: a.repos };
  return a.company?.orgs.includes(asked) ? { orgs: [asked], repos: null } : null;
}
/** The view a request asks for (?org=, or ?company= for all of its organisations), or the answer to one that may not. */
export function askedView(c: Context, db: Db): { view: View | undefined } | Response {
  const a = currentActor(), company = c.req.query("company");
  if (company) {
    const orgs = a && a.kind !== "owner" ? (a.company?.id === company ? a.company.orgs : []) : companyOrgs(db, company);
    return orgs.length > 0 ? { view: { orgs, repos: null } } : c.json({ error: "no such company", code: "no_company" }, 404);
  }
  const view = viewOf(a, c.req.query("org") || undefined);
  return view === null ? c.json({ error: "no such organisation in your company", code: "org_not_found" }, 404) : { view };
}
/** True when the run exists and the caller may read it: of their organisation (#991: runs.org_id) and of the repositories they are held to, or of an
 *  organisation of their company (#1028). `write`: what changes a run stays with its own organisation. */
export function runInOrg(db: Db, source: string, run: string, who: ScopedActor, write = false): boolean {
  if (!who.orgId) return false;
  const r = fromAhead(db.$client, `of ${source}/${run}`, () => db.select({ org: runs.orgId, repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get() ?? null);
  if (!r) return false;
  return covers({ orgs: [who.orgId], repos: who.repos }, r.org, r.repo) || (!write && who.company !== null && r.org !== null && who.company.orgs.includes(r.org));
}

/** The routes that look only at what a person held to teams or repositories may see (each filters by viewOf or runInOrg). Any other route spans the
 *  organisation, so it refuses them: a route that is not here is closed to them until someone makes it filter. */
const HELD_ROUTES = [/^\/v1\/ship\/incidents(\/(ack|escalate))?$/, /^\/v1\/runs(\/.*)?$/, /^\/v1\/preview(\/points)?$/, /^\/v1\/work(\/.*)?$/, /^\/v1\/montrics(\.csv|\/(split|rows|rows\.csv|check|levels|stages))?$/, /^\/v1\/expected$/, /^\/v1\/needs(\/(seen|accept-group))?$/, /^\/v1\/wide(\/.*)?$/, /^\/v1\/changes(\/.*)?$/, /^\/v1\/stream$/, /^\/v1\/stats(\/(cost|outcomes|accuracy))?$/, /^\/v1\/cost\/(repos|metering|run)$/, /^\/v1\/fleet\/(runs|summary)$/, /^\/v1\/queue\/items(\/[^/]+(\/(cancel|unhold))?)?$/, /^\/v1\/start$/, /^\/v1\/start-receipts\/[^/]+$/, /^\/v1\/learning\/rehearsals$/, /^\/v1\/repos\/start-issues$/, /^\/v1\/knowledge(\/(find|facts|drift|report|mcp))?$/, /^\/v1\/whoami$/, /^\/v1\/me$/, /^\/v1\/views(\/[^/]+)?$/, /^\/v1\/sessions(\/[^/]+)?$/, /^\/v1\/push(\/(test|subs(\/[^/]+)?))?$/, /^\/v1\/open\/asks(\/[^/]+)?$/, /^\/v1\/org\/endpoints$/, /^\/v1\/holes(\/(groups|report|scans|scan|fix|[^/]+\/decide))?$/];
// Read only for a held person: these answers name repositories and are filtered to theirs; the writes on the same paths stay with the whole organisation.
const HELD_READS = [/^\/v1\/(envs(\/of)?|footprints|backlog|estate|numbers|edge|goal-options|customer-effect|journey-links)$/];

/** An unavailable store cannot establish that the Hub has no API tokens. */
export const anyToken = (db: Db): boolean | null => { try { return !!db.select({ id: apiTokens.id }).from(apiTokens).limit(1).get(); } catch { return null; } };
/** The run actor a presented run token stands for (#792), or null. It carries the item id the token was made for, so a route can later require the run
 *  to be that item's; today the guard enforces only the routes runs:ingest declares. Its label (run:<item id>) is what an audit row records. */
export function runActorOf(bearer: string, ownerSha256: string | undefined, at: Date): ScopedActor | null {
  if (!bearer.startsWith(RUN_TOKEN_PREFIX)) return null;
  const item = runTokenItem(ownerSha256, bearer, at);
  return item ? { kind: "service", label: `run:${item}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:ingest"], item, repos: null, company: null } : null; // role is unused: the scope is fixed here
}
/** The 403 for a scoped actor on a route its scopes do not reach, or null. */
function scopeRefusal(c: Context, actor: ScopedActor, remote: boolean): Response | null {
  const need = requiredScope(c.req.method, c.req.path, remote);
  if (!need) return c.json({ error: "this route is not open to API tokens", code: "scope_undeclared" }, 403);
  if (!actor.scopes.includes(need)) return c.json({ error: `this token lacks the ${need} scope`, code: "scope_missing" }, 403);
  if (actor.repos !== null && (need === "org:admin" || ![...HELD_ROUTES, ...(c.req.method === "GET" ? HELD_READS : [])].some((r) => r.test(c.req.path.replace(/\/$/, ""))))) return c.json({ error: "this is for people who see the whole organisation; you are held to some of its repositories", code: "whole_organisation" }, 403);
  return null;
}
/** The web call of a job. */
const JOB_CALL = /^\/v1\/jobs\/[^/]+\/fire\/?$/;
/** The inbound address of a chat adapter. */
const CHAT_CALL = /^\/v1\/chat\/in\/[^/]+\/?$/;
/** The address one signal source posts to. */
const SIGNAL_CALL = /^\/v1\/signals\/in\/[^/]+\/[^/]+\/?$/;
/** Where a station posts its answer. */
const STATION_CALL = /^\/v1\/stations\/answer\/[^/]+\/?$/;

// The isolated role exercise observes real guard responses, including denials
// before the route runs. No request can turn this on or provide an actor.
const roleReview = new AsyncLocalStorage<{ db: Db; active: boolean; seen: WeakMap<Context, ScopedActor>; callers: Map<string, string> }>();
export async function withOfflineRoleReview<T>(db: Db, review: () => Promise<T>): Promise<T> {
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || roleReview.getStore()) throw new Error("Offline role review unavailable");
  const session = { db, active: true, seen: new WeakMap<Context, ScopedActor>(), callers: new Map<string, string>() };
  try { return await roleReview.run(session, review); }
  finally { session.active = false; session.callers.clear(); }
}

/** The /v1 guard, the one place a request gets its actor; register it with app.use("/v1/*", ...) so Hono's decoded route matching decides coverage, never
 *  the raw URL. The owner token passes as `owner` (the name serve.ts gives it). A run token (#792) reaches only the routes its scope declares. With
 *  tenancy on, an lkt_ token resolves to a scoped actor, which needs the route's declared scope, and a route naming one run needs that run to be in its
 *  organisation (else the same 404 an unknown run gets). Anything else is a 401 with no reason. No token given: only an app held in this process and
 *  bound to no port (a test) is made that way; serve.ts always gives one. */
export function apiGuard(o: { db: Db; token?: string; owner: string; tenancy?: boolean; /** other machines reach this Hub: REMOTE_SCOPES hold */ remote?: boolean;
  /** the owner token and the lkb_ of a browser of this machine are never accepted (the app other machines reach); run tokens and agent credentials still check against the owner's hash */ ownerOff?: boolean;
  /** with ownerOff: whether a request came over https, the only way a phone's lkb_ (phoneRoute) is taken there */ secure?: (c: Context) => boolean;
  /** whether a request came through the away address: there only a station's signed answer passes without a sign-in, and a wrong sign-in waits its turn */ away?: (c: Context) => boolean; now?: () => Date }): MiddlewareHandler {
  const ownerSha = ownerTokenSha256(o.token), owner: Actor = { kind: "owner", label: o.owner };
  const actorOf = (header: string | undefined, c: Context): Actor | null => {
    if (!o.token && !o.tenancy) return currentActor() ?? owner;
    if (o.token && !o.ownerOff && tokenMatches(header, o.token)) return owner;
    const bearer = /^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? "", at = o.now?.() ?? new Date();
    if (bearer.startsWith(BROWSER_PREFIX)) return (!o.ownerOff || o.secure?.(c)) && browserLive(o.db, bearer, !o.ownerOff && peerIsLoopback(c), at) ? { ...owner, browser: BROWSER_RE.exec(bearer)![1]! } : null;
    const identityRead = ["GET", "HEAD"].includes(c.req.method) && /^\/v1\/queue\/worker-identity\/?$/.test(c.req.path);
    return runActorOf(bearer, ownerSha, at) ?? leaseRunActor(bearer, ownerSha, at, o.db.$client) ?? agentActorOf(bearer, ownerSha, at, o.db.$client) ?? (o.tenancy && bearer.startsWith(TOKEN_PREFIX) ? resolveToken(o.db, bearer, at, undefined, !identityRead) : null);
  };
  const authorize = async (c: Context, next: Next, actor: Actor | null) => {
    // a run's login ends with its item: a run token whose queue item is no longer leased (cancelled by a stop, finished, expired) is refused
    if (actor && actor.kind !== "owner" && "item" in actor && typeof actor.item === "string" && actor.label.startsWith("run:") && !o.db.select({ id: queueItems.id }).from(queueItems).where(and(eq(queueItems.id, actor.item), eq(queueItems.state, "leased"))).get()) return c.json({ error: "this run's login has ended: its work item is no longer leased", code: "token_required" }, 401, { "www-authenticate": "Bearer" });
    const away = !!o.away?.(c);
    // an alert sender has one header to prove itself with, and it carries the job's own secret: routes/lines.ts checks that before anything starts, and refuses every other job's call without a sign-in
    if (!actor && !away && c.req.method === "POST" && JOB_CALL.test(c.req.path)) return next();
    // a chat system carries no token but signs its body: routes/chat.ts answers 404 while the switch is off and refuses a wrong or missing signature before it reads the body as data
    if (!actor && !away && c.req.method === "POST" && CHAT_CALL.test(c.req.path)) return next();
    // a signal source proves itself the same way, with its own signature or shared secret (routes/signals.ts)
    if (!actor && !away && c.req.method === "POST" && SIGNAL_CALL.test(c.req.path)) return next();
    // a station signs its answer with the shared secret (routes/stations.ts checks it before the body is read as data)
    if (!actor && c.req.method === "POST" && STATION_CALL.test(c.req.path)) return next();
    if (!actor && away && c.req.header("authorization") && !(await wrongTurn())) return c.json({ error: "too many wrong sign-ins just now; try again in a moment", code: "slow_down" }, 429, { "retry-after": "30" });
    if (!actor) return c.json({ error: "this Loki Hub needs you to sign in", code: "token_required" }, 401, { "www-authenticate": "Bearer" });
    if (actor.kind !== "owner") {
      const no = scopeRefusal(c, actor, !!o.remote); if (no) return no;
      const r = o.tenancy ? runOfPath(c.req.path) : null;
      if (o.tenancy && !r && isAgentActor(actor)) return c.json({ error: "an agent's credential reads its own run only", code: "own_run_only" }, 403); // it names no organisation, so no list may answer it
      // a run token names no organisation: the route that takes its pictures refuses a run of another organisation itself (routes/artifacts.ts strayRun)
      const sendsSeen = c.req.method === "PUT" && actor.label.startsWith("run:") && !!actor.item && !isAgentActor(actor) && /^\/v1\/runs\/[^/]+\/[^/]+\/seen(\/.*)?$/.test(c.req.path);
      if (r && !sendsSeen && !(c.req.method === "POST" && c.req.path.replace(/\/$/, "") === "/v1/runs") && !(isAgentActor(actor) ? r.run === actor.item : runInOrg(o.db, r.source, r.run, actor, !["GET", "HEAD"].includes(c.req.method)))) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    }
    return actorStore.run(actor, () => next());
  };
  return async (c, next) => {
    const actor = actorOf(c.req.header("authorization"), c);
    const session = roleReview.getStore();
    // A second check can return no actor or a changed role after the body
    // arrives. Preserve the real response and withhold the stale observation.
    const first = session?.seen.get(c);
    if (session && first) {
      if (!isDeepStrictEqual(first, actor)) session.seen.delete(c);
      return authorize(c, next, actor);
    }
    if (!session?.active || session.db !== o.db || !o.tenancy || o.remote || !peerIsLoopback(c) ||
        process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || actor?.kind !== "user" || !actor.tokenId ||
        c.req.method !== "POST" || !/^\/v1\/runs\/[\w.-]+\/[\w.-]+\/distrust$/.test(c.req.path))
      return authorize(c, next, actor);
    const prior = session.callers.get(actor.label);
    if (prior && prior !== actor.tokenId) throw new Error("The role review changed credentials");
    session.callers.set(actor.label, actor.tokenId);
    session.seen.set(c, actor);
    const response = await authorize(c, next, actor);
    if (!session.active || session.seen.get(c) !== actor) return response;
    const reply = response instanceof Response ? response : c.res, status = reply.status;
    const code = status === 200 ? null : (await reply.clone().json() as {code?: unknown}).code;
    const request = (await c.req.json<{ why?: unknown }>()).why;
    const owner = ownerOrg(o.db), run = runOfPath(c.req.path);
    if (!session.active || !owner || !run || typeof request !== "string" ||
        !/^role-review-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request))
      throw new Error("The role review request could not be identified");
    // Keep cross-tenant probes in the machine owner's audit alone.
    recordAction(o.db.$client, { org: owner, actor: actor.label, kind: "enterprise.role_request", target: `${run.source}/${run.run}`,
      result: status === 200 ? "allowed" : "denied", detail: JSON.stringify({ request, method: c.req.method, action: "run.distrust",
        scope: requiredScope(c.req.method, c.req.path, false), org: actor.orgId, role: actor.role, status, code }) });
    return response;
  };
}

export const OPEN_LINK_MS = 600_000;
/** True when a link that ends then was made before this store was brought back from a copy: the copy does not know whether it was used. */
const beforeRestore = (db: Db, ends: number): boolean => {
  const at = (db.$client.query("select max(stopped_at) m from stops where stopped_by = ?").get(RESTORED_BY) as { m: string | null } | null)?.m;
  return !!at && ends - OPEN_LINK_MS < Date.parse(at);
};
/** Who the stop of a restored copy is by (commands/backup.ts stopCopy). */
export const RESTORED_BY = "loki control restore";
/** Ends every sign-in a restored copy holds: some were ended after the copy was made, and the copy does not know which. The Hub's own token is no row of the store. */
export function endSignIns(sqlite: Db["$client"], at = new Date().toISOString()): void {
  for (const t of ["hub_browsers", "api_tokens", "org_invites"]) sqlite.query(`update ${t} set revoked_at = ? where revoked_at is null`).run(at);
  sqlite.query("delete from sso_requests").run();
}
const openMac = (token: string, body: string): string => createHmac("sha256", token).update(`loki-open:${body}`).digest("hex");
/** A link that signs one browser in, once, within ten minutes. Whoever opens it first gets a sign-in of that browser (never the owner token), so it may be printed in the person's own terminal and
 *  never stands in a process's argument list, which every user of the machine can read (openPage). `to` is the page to show (a hash route). */
export function openLink(base: string, token: string, to = "", now = Date.now()): string {
  const body = `${now + OPEN_LINK_MS}.${randomBytes(12).toString("hex")}`;
  return `${base.replace(/\/+$/, "")}/open/${body}.${openMac(token, body)}${to ? `?to=${encodeURIComponent(to)}` : ""}`;
}
/** The private page (0600) a browser is started on instead of the link itself; it only leads to the link. Its name is the link's expiry and nonce, without
 *  the code that makes the link work. Removed when the link is used, or by the next sign-in once it is too old. */
export const openPage = (ticket: string, env: NodeJS.ProcessEnv = process.env): string => join(dirname(hubTokenFile(env)), `sign-in-${ticket}.html`);

// ---- a browser's own sign-in: lkb_<12 hex id>.<43 base64url secret>. The browser keeps it in localStorage (one origin, every tab and window of that browser
// profile, across a restart and an upgrade, because the row is in the store). It is no cookie, so no request from another site or another port carries it.
export const BROWSER_PREFIX = "lkb_";
const BROWSER_RE = /^lkb_([0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");
/** A short name for a browser from its User-Agent ("Firefox on Mac"), so the list of sign-ins says which is which. */
export function browserLabel(ua: string | undefined | null): string {
  const u = ua ?? "";
  const app = /Edg\//.test(u) ? "Edge" : /OPR\/|Opera/.test(u) ? "Opera" : /Firefox\//.test(u) ? "Firefox" : /Chrome\/|CriOS/.test(u) ? "Chrome" : /Safari\//.test(u) ? "Safari" : "";
  const os = /iPhone|iPad/.test(u) ? "iPhone" : /Android/.test(u) ? "Android" : /Mac OS X|Macintosh/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : /Linux|X11/.test(u) ? "Linux" : "";
  return app && os ? `${app} on ${os}` : app || os || "A browser";
}
/** Makes a browser's sign-in and returns its text, once. Only the sha256 of the secret is kept. */
export function mintBrowser(db: Db, o: { label: string; how: "link" | "allowed_tab" | "allowed_screen" | "moved" | "phone"; local?: boolean; at?: Date; /** a link's own id, so the link is used up for good */ id?: string }): { id: string; token: string } {
  const at = (o.at ?? new Date()).toISOString(), id = o.id ?? randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url");
  db.insert(hubBrowsers).values({ id, secretSha256: sha256hex(secret), label: o.label.slice(0, 80) || "A browser", how: o.how, local: o.local === false ? 0 : 1, createdAt: at, lastUsedAt: null, revokedAt: null }).run();
  return { id, token: `${BROWSER_PREFIX}${id}.${secret}` };
}
/** The id of the lkb_ an Authorization header carries (its shape only), or null. */
export const browserIdOf = (header: string | undefined | null): string | null => BROWSER_RE.exec(/^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? "")?.[1] ?? null;
/** True when the lkb_ is a live row and, for a row made on this machine, the peer is loopback. last_used_at moves at most once a minute. */
export function browserLive(db: Db, presented: string, loopbackPeer: boolean, at: Date = new Date()): boolean {
  const m = BROWSER_RE.exec(presented);
  let row: typeof hubBrowsers.$inferSelect | undefined;
  try { row = m ? db.select().from(hubBrowsers).where(eq(hubBrowsers.id, m[1]!)).get() : undefined; } catch { return false; } // a store without the table (older) answers nothing
  const ok = digestEqual(sha256hex(m?.[2] ?? ""), row?.secretSha256 ?? "0".repeat(64));
  if (!m || !row || !ok || row.revokedAt) return false;
  if (row.local === 1 && !loopbackPeer) return false;
  if (!row.lastUsedAt || at.getTime() - Date.parse(row.lastUsedAt) > 60_000) { try { db.update(hubBrowsers).set({ lastUsedAt: at.toISOString() }).where(eq(hubBrowsers.id, row.id)).run(); } catch { /* best effort */ } }
  return true;
}

/** True when the browser sign-in a request came with was ended since: an open stream asks this on every tick. */
export const browserEnded = (db: Db, a: Actor | null): boolean => a?.kind === "owner" && a.browser !== undefined && !db.select({ id: hubBrowsers.id }).from(hubBrowsers).where(and(eq(hubBrowsers.id, a.browser), isNull(hubBrowsers.revokedAt))).get();

/** Hands the browser the sign-in it keeps (ui/src/api.ts TOKEN_KEY, in localStorage so every tab reads it), then shows the page asked for (a hash route, never an address). The Hub's own token is
 *  never put in a page; what is handed here is a browser's lkb_ or a person's lkt_. A token an older version left in this tab's session storage is dropped. */
export function signedInPage(c: Context, token: string, to: string): Response {
  const js = (v: string): string => JSON.stringify(v).replace(/</g, "\\u003c");
  return c.html(`<!doctype html><title>Loki Hub</title><script>try{sessionStorage.removeItem("loki-control-token")}catch(e){}localStorage.setItem("loki-control-token", ${js(token)}); location.replace(${js(`/${to.replace(/^#?/, "#")}`)});</script>`, 200, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
}
/** GET /open/:ticket: a link from openLink signs this browser in, once: it gets its own lkb_ sign-in, not the owner token. A used or old link goes to the sign-in page, which says so.
 *  local: this Hub answers this machine only, so the sign-in does too; on a Hub of its own (a server, a container) the browser is another computer's. */
export function openRoute(token: string, db: Db, owner: string, local = true): (c: Context) => Response {
  return (c) => {
    const m = /^((\d{1,15})\.[0-9a-f]{24})\.([0-9a-f]{64})$/.exec(c.req.param("ticket") ?? ""), now = Date.now(), to = c.req.query("to") ?? "";
    const id = sha256hex(m?.[1] ?? "").slice(0, 12), used = (): boolean => !!db.select({ id: hubBrowsers.id }).from(hubBrowsers).where(eq(hubBrowsers.id, id)).get(); // the sign-in it made carries its id, so a restart does not make a link new again
    if (!m || Number(m[2]) < now || beforeRestore(db, Number(m[2])) || !timingSafeEqual(Buffer.from(m[3]!), Buffer.from(openMac(token, m[1]!))) || used()) return c.redirect(`/#signin?why=link_used${to ? `&to=${encodeURIComponent(to.replace(/^#/, ""))}` : ""}`, 302);
    rmSync(openPage(m[1]!), { force: true });
    const b = mintBrowser(db, { label: browserLabel(c.req.header("user-agent")), how: "link", local, id });
    audit(db, { actor: owner, kind: "open.link", target: b.id, result: "ok", detail: browserLabel(c.req.header("user-agent")) });
    return signedInPage(c, b.token, to);
  };
}

// ---- a phone signs in as the owner through the network listener (routes/door.ts POST /v1/share/link makes the link; app.ts mounts phoneRoute on the second app only) ----
/** True when a request to the network listener came over https: the listener's own certificate, or the https public address its owner named (a proxy ends TLS there). */
export const cameSecure = (far: { secure?: boolean; public_url: string | null }): ((c: Context) => boolean) => {
  const named = far.public_url?.startsWith("https://") ? new URL(far.public_url).host : null;
  return (c) => !!far.secure || (named !== null && (c.req.header("host") ?? "").toLowerCase() === named && (c.req.header("x-forwarded-proto") ?? "https") === "https");
};
const CODE_LETTERS = "abcdefghijkmnpqrstuvwxyz23456789"; // 32, without l, o, 0 and 1: a person may type the link
const letters = (b: Buffer): string => [...b].map((x) => CODE_LETTERS[x & 31]).join("");
const phoneMac = (token: string, body: string): string => letters(createHmac("sha256", token).update(`loki-phone:${body}`).digest().subarray(0, 16));
const LINK_ZERO = 1_700_000_000; // seconds: six letters count from here for 34 years
/** A link that signs one phone in, once, within ten minutes, through the network listener. Short, because no picture code can be drawn and a person may type it; its code is 80 bits of the token's own. */
export function phoneLink(base: string, token: string, now = Date.now()): string {
  const ends = Math.floor((now + OPEN_LINK_MS) / 1000) - LINK_ZERO, body = `${Array.from({ length: 6 }, (_, i) => CODE_LETTERS[Math.floor(ends / 32 ** (5 - i)) % 32]).join("")}${letters(randomBytes(6))}`;
  return `${base.replace(/\/+$/, "")}/open/${`${body}${phoneMac(token, body)}`.match(/.{4}/g)!.join("-")}`;
}
/** The turn of a wrong sign-in or link from outside: one a second for all callers together, since behind a carrier they all come from this computer. False: too many
 *  wait already. A right one never comes here, so nobody can keep the owner out. */
const WRONG_EVERY_MS = 1000, WRONG_WAITING = 30;
let wrongNext = 0, wrongWaiting = 0;
async function wrongTurn(): Promise<boolean> {
  if (wrongWaiting >= WRONG_WAITING) return false;
  const now = Date.now(), at = (wrongNext = Math.max(now, wrongNext) + WRONG_EVERY_MS);
  wrongWaiting++;
  try { await new Promise((r) => setTimeout(r, at - now)); } finally { wrongWaiting--; }
  return true;
}
/** GET /open/:code on the network listener. It takes a phoneLink only, over https only, and gives a browser sign-in of the owner that ends in Settings, never the owner token. */
export function phoneRoute(token: string, db: Db, owner: string, secure: (c: Context) => boolean): (c: Context) => Promise<Response> {
  const say = (c: Context, status: 403 | 429, text: string): Response => c.html(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Loki Hub</title><p style="font:18px/1.5 system-ui;max-width:32em;margin:3em auto;padding:0 1em">${text}</p></html>`, status, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  return async (c) => {
    if (!secure(c)) return say(c, 403, "This link works over https only. On the computer that runs this Hub, run: loki dashboard share --phone");
    // a look ahead (a preview, a prefetch) does not use the link up
    if (c.req.method !== "GET" || /prefetch|preview/i.test(`${c.req.header("sec-purpose") ?? ""} ${c.req.header("purpose") ?? ""}`)) return say(c, 403, "Open this link in the browser of the phone.");
    const now = Date.now(), from = peerIp(c) ?? "";
    const code = (c.req.param("code") ?? "").toLowerCase().replace(/-/g, ""), body = code.slice(0, -16), mac = code.slice(-16);
    const ends = ([...body.slice(0, 6)].reduce((n, x) => n * 32 + CODE_LETTERS.indexOf(x), 0) + LINK_ZERO) * 1000, id = sha256hex(`phone:${body}`).slice(0, 12);
    const real = digestEqual(sha256hex(mac), sha256hex(phoneMac(token, body)));
    if (!real || ends < now || beforeRestore(db, ends) || db.select({ id: hubBrowsers.id }).from(hubBrowsers).where(eq(hubBrowsers.id, id)).get()) {
      if (!real && !(await wrongTurn())) return say(c, 429, "Too many links that do not work were opened just now. Try again in a moment.");
      return say(c, 403, "This link does not work: it was already used, it is older than ten minutes, or a part of it is missing. On the computer that runs this Hub, make a new one: loki dashboard link --phone");
    }
    const label = browserLabel(c.req.header("user-agent")), b = mintBrowser(db, { label, how: "phone", local: false, id });
    audit(db, { actor: owner, kind: "open.phone", target: b.id, result: "ok", detail: `${label} from ${from}` });
    return signedInPage(c, b.token, "");
  };
}
