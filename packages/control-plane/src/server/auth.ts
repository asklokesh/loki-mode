// Control Plane auth: bearer token on /v1, Host allowlist on loopback (DNS rebinding), bind refusal without a token.
import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Db } from "../db/migrate.ts";
import { actorStore, type Actor } from "./actor.ts";
import { apiTokens, runs } from "../db/schema.ts";
import { orgRepos, ownerTokenSha256, resolveToken, RUN_TOKEN_PREFIX, runTokenItem, tenancyOn, TOKEN_PREFIX, type Scope, type ScopedActor } from "../db/tenancy.ts";
export { tenancyOn };

const LOOPBACK_BINDS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** True when a Host header value (optional port) names this machine's loopback. Strict: nothing may follow the name or port. */
export function isLoopbackHost(host: string | undefined | null): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** True when the real socket peer (not the spoofable Host header) is loopback. An unknown peer fails closed. */
export function peerIsLoopback(c: Context): boolean {
  const ip = (c.env as { requestIP?: (r: Request) => { address?: string } | null } | undefined)?.requestIP?.(c.req.raw)?.address;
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

/** Message to print before exiting 2 when the env asks for a non-loopback bind with no token, else null. */
export function bindRefusal(env: Record<string, string | undefined>): string | null {
  // review 4 item 15: with tenancy on, an owner token shaped like an API token would be ambiguous in every log and check; refuse it on any bind
  if (tenancyOn(env) && (env.LOKI_CONTROL_TOKEN ?? "").startsWith(TOKEN_PREFIX)) return `loki-control: refusing to start: LOKI_CONTROL_TOKEN begins with ${TOKEN_PREFIX}, the prefix of API tokens. Choose another owner token.`;
  const host = env.LOKI_CONTROL_HOST;
  if (!host || LOOPBACK_BINDS.has(host.toLowerCase())) return null;
  // tenancy (S2): with no owner token a request without a token is the owner, so a reachable server would hand anyone owner rights; the
  // insecure-bind escape does not cover that combination
  if (!env.LOKI_CONTROL_TOKEN && tenancyOn(env)) return `loki-control: refusing to listen on ${host} with LOKI_TENANCY=1 and no LOKI_CONTROL_TOKEN: anyone who reaches it without a token would be the owner. Set LOKI_CONTROL_TOKEN (LOKI_CONTROL_ALLOW_INSECURE_BIND does not cover tenancy).`;
  if (env.LOKI_CONTROL_TOKEN || env.LOKI_CONTROL_ALLOW_INSECURE_BIND === "1") return null;
  return `loki-control: refusing to listen on ${host} without LOKI_CONTROL_TOKEN. Set LOKI_CONTROL_TOKEN, or LOKI_CONTROL_ALLOW_INSECURE_BIND=1 to accept an unauthenticated non-loopback bind.`;
}

/** Stderr warning when ALLOW_INSECURE_BIND is what permits a non-loopback bind with no token, else null. Never includes a token. */
export function insecureBindWarning(env: Record<string, string | undefined>): string | null {
  const host = env.LOKI_CONTROL_HOST;
  if (!host || LOOPBACK_BINDS.has(host.toLowerCase())) return null;
  if (env.LOKI_CONTROL_TOKEN || env.LOKI_CONTROL_ALLOW_INSECURE_BIND !== "1") return null;
  return `loki-control: WARNING listening on ${host} with no LOKI_CONTROL_TOKEN (LOKI_CONTROL_ALLOW_INSECURE_BIND=1). Anyone who can reach this port can read and write runs.`;
}

/** Host allowlist guard (apply on "*"; /health and /ready still need the Host check on loopback). */
export function hostGuard(): MiddlewareHandler {
  return async (c, next) => {
    if (!isLoopbackHost(c.req.header("host"))) return c.json({ error: "host not allowed" }, 403);
    return next();
  };
}

/** Bearer guard. Register it with app.use("/v1/*", ...) so Hono's decoded route matching decides coverage, never the raw URL. The owner token passes;
 *  a run token (#792) made with this owner token's hash is a run actor that reaches only the routes its scope declares; anything else is a 401. */
export function tokenGuard(token: string): MiddlewareHandler {
  const ownerSha = ownerTokenSha256(token);
  return async (c, next) => {
    const header = c.req.header("authorization");
    if (tokenMatches(header, token)) return next();
    const run = runActorOf(/^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? "", ownerSha, new Date());
    if (!run) return c.json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
    const no = scopeRefusal(c, run); if (no) return no;
    return actorStore.run(run, () => next());
  };
}

// ---- Tenancy (lane A4). Dark: createApp installs tenancyGuard in place of tokenGuard only when LOKI_TENANCY=1. ----


/** Stderr warning when tenancy is on but no LOKI_CONTROL_TOKEN is set, else null: a request with no token is then the owner, as before. */
export function tenancyWarning(env: Record<string, string | undefined>): string | null {
  if (!tenancyOn(env) || env.LOKI_CONTROL_TOKEN) return null;
  return "loki-control: LOKI_TENANCY=1 without LOKI_CONTROL_TOKEN: a scoped token limits whoever presents it, but a request with no token is still the owner. Set LOKI_CONTROL_TOKEN on any server other people can reach.";
}

export { actorLabel, currentActor, type Actor } from "./actor.ts";
const OWNER: Actor = { kind: "owner" };

/** The scope each /v1 route needs, declared once. A route not listed here is refused to every scoped token and allowed to the owner, so a route
 *  another lane adds is closed to scoped tokens until it is declared. `machine` is never granted to a role: owner only. */
export const ROUTE_SCOPES: ReadonlyArray<readonly [method: string, pattern: string, scope: Scope]> = [
  // one run, checked against the token's organisation (runOfPath)
  ["GET", "/v1/runs", "runs:read"],
  ["GET", "/v1/runs/:id", "runs:read"],
  ["GET", "/v1/runs/:source/:run", "runs:read"],
  ["GET", "/v1/runs/:source/:run/events", "runs:read"],
  ["GET", "/v1/runs/:source/:run/stream", "runs:read"],
  ["POST", "/v1/runs/:source/:run/answer", "runs:write"],
  // Loki Hub reads: /v1/work and /v1/runners filter by the token's organisation's repositories; checks is one run (runOfPath), its diff owner only
  ["GET", "/v1/work", "runs:read"],
  ["GET", "/v1/work/:id", "runs:read"], // one piece of work, filtered to the token's organisation's repositories like the list
  ["GET", "/v1/runners", "runs:read"],
  ["GET", "/v1/runs/:source/:run/checks", "runs:read"],
  // the token's own organisation
  ["GET", "/v1/whoami", "org:read"],
  ["GET", "/v1/org/members", "org:read"],
  ["GET", "/v1/org/tokens", "org:admin"],
  ["GET", "/v1/tenancy", "machine"], // the switch and token counts, for `loki control status` (owner only)
  // this machine, or every organisation at once: owner only until a route is filtered by organisation. The per-run routes here find the run's
  // checkout on this machine by its source id, which an ingesting client chooses, so they stay with the owner.
  ["GET", "/v1/runs/:source/:run/artifact/*", "machine"],
  ["POST", "/v1/runs/:source/:run/stop", "machine"],
  ["POST", "/v1/runs/:source/:run/retry", "machine"],
  ["POST", "/v1/runs/:source/:run/resume", "machine"],
  ["POST", "/v1/runs/:source/:run/verify", "machine"],
  // ingest (#792): the owner, or a run token a queue worker derived for the run it started (runs:ingest, which no role and so no API token holds);
  // a scoped API token is refused here before the body is read.
  ["POST", "/v1/ingest", "runs:ingest"],
  ["DELETE", "/v1/runs/:source/:run", "machine"],
  ["POST", "/v1/runs", "machine"],
  ["POST", "/v1/import", "machine"],
  ["POST", "/v1/start", "machine"],
  ["POST", "/v1/start/check", "machine"],
  ["GET", "/v1/stream", "machine"],
  ["GET", "/v1/changes", "machine"], // lane A1: owner only until the change list is filtered by organisation
  ["GET", "/v1/changes/:id", "machine"],
  ["GET", "/v1/pr-state", "machine"],
  ["GET", "/v1/repos", "machine"],
  ["GET", "/v1/repos/issues", "machine"],
  ["GET", "/v1/verify-pr/checks", "machine"], // reads GitHub with this machine's gh login (loopback only, like /v1/pr-state)
  ["GET", "/v1/verify-pr/setup", "machine"],
  ["POST", "/v1/repos/start-issues", "machine"], // Hub multi-issue start (routes/start.ts): spawns loki start on this machine, as /v1/start does
  ["GET", "/v1/ask/threads", "machine"],
  ["GET", "/v1/ask/threads/:id", "machine"],
  ["GET", "/v1/ask/messages/:id/stream", "machine"],
  ["POST", "/v1/ask", "machine"],
  ["POST", "/v1/ask/messages/:id/cancel", "machine"],
  ["GET", "/v1/audit", "machine"],
  ["GET", "/v1/audit/summary", "machine"],
  ["GET", "/v1/checkpoints", "machine"],
  ["GET", "/v1/checkpoints/:id", "machine"],
  ["POST", "/v1/checkpoints", "machine"],
  ["POST", "/v1/checkpoints/:id/rollback", "machine"],
  ["GET", "/v1/config", "machine"],
  ["PUT", "/v1/config", "machine"],
  ["GET", "/v1/cost/repos", "machine"],
  ["GET", "/v1/cost/usage", "runs:ingest"], // lane B3: the owner, or a run token for its budget read (#792); no API token holds runs:ingest
  ["GET", "/v1/cost/metering", "machine"],
  ["GET", "/v1/cost/snapshot", "machine"],
  ["GET", "/v1/cost/timeline", "machine"],
  ["GET", "/v1/stats", "machine"],
  ["GET", "/v1/stats/cost", "machine"],
  ["GET", "/v1/stats/outcomes", "machine"],
  ["GET", "/v1/stats/accuracy", "machine"], // lane D3: owner only, as the outcomes block it details
  ["POST", "/v1/stats/accuracy/override", "machine"], // lane D3: an owner correction, recorded and audited
  ["GET", "/v1/doctor", "machine"],
  ["GET", "/v1/fleet/runs", "machine"],
  ["GET", "/v1/fleet/summary", "machine"],
  ["GET", "/v1/improve/causes", "machine"],
  ["GET", "/v1/integrations", "machine"],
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
  ["DELETE", "/v1/focus", "machine"],
  ["GET", "/v1/merge/queue", "machine"],
  ["POST", "/v1/merge/queue", "machine"],
  ["POST", "/v1/merge/run", "machine"],
  ["GET", "/v1/review/risk", "machine"],
  ["GET", "/v1/metrics", "machine"],
  ["GET", "/v1/notifications", "machine"],
  ["GET", "/v1/providers", "machine"],
  ["GET", "/v1/service", "machine"],
  ["POST", "/v1/service/restart", "machine"],
  ["POST", "/v1/service/stop", "machine"],
  ["POST", "/v1/control/:action", "machine"],
  ["GET", "/v1/keys", "machine"],
  ["GET", "/v1/workspace", "machine"],
  ["PUT", "/v1/workspace", "machine"],
  ["GET", "/v1/repo/knowledge", "machine"],
  // lane B1 work queue (mounted only with LOKI_QUEUE=control on the server). #828: a worker token (role worker) holds queue:work for the lease
  // cycle, its lease limited to its organisation's repositories (routes/queue.ts), and queue:stats for depth; enqueue, cancel, settings and
  // reading items stay the owner's.
  ["GET", "/v1/queue/items", "machine"],
  ["POST", "/v1/queue/items", "queue:enqueue"], // #828: the owner, or an intake token (its own organisation's repositories, routes/queue.ts)
  ["GET", "/v1/queue/items/:id", "machine"],
  ["GET", "/v1/queue/stats", "queue:stats"],
  ["POST", "/v1/queue/lease", "queue:work"],
  ["POST", "/v1/queue/items/:id/heartbeat", "queue:work"],
  ["POST", "/v1/queue/items/:id/complete", "queue:work"],
  ["POST", "/v1/queue/items/:id/fail", "queue:work"],
  ["POST", "/v1/queue/items/:id/cancel", "machine"],
  ["POST", "/v1/queue/items/:id/release", "queue:work"],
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
  ["POST", "/v1/runs/:source/:run/publish", "machine"],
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
  // Hub steering (routes/steer.ts): writes into the run's checkout found by its source id, so the owner's, as stop is
  ["POST", "/v1/runs/:source/:run/steer", "machine"],
  ["GET", "/v1/runs/:source/:run/steer", "machine"],
  ["POST", "/v1/runs/:source/:run/stop-after-step", "machine"],
  // long goals (routes/programs.ts): read from, and written in, the folders of this machine, so the owner's
  ["GET", "/v1/programs", "machine"],
  ["GET", "/v1/programs/:id", "machine"],
  ["POST", "/v1/programs/:id/steer", "machine"],
  ["POST", "/v1/programs/:id/answer", "machine"],
  ["POST", "/v1/programs/:id/stop", "machine"],
  // HUB-ACTIONS (routes/start.ts): what became of a start this Hub spawned; its output tail is this machine's, so the owner's, as the start is
  ["GET", "/v1/start-requests/:id", "machine"],
];
const SCOPE_RANK: Record<Scope, number> = { "org:read": 1, "queue:stats": 1, "runs:read": 2, "runs:ingest": 3, "queue:work": 3, "queue:enqueue": 3, "runs:write": 4, "org:admin": 5, machine: 6 };
const toRe = (p: string): RegExp => new RegExp(`^${p.split("/").map((seg) => (seg === "*" ? ".*" : seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}/?$`);
const COMPILED = ROUTE_SCOPES.map(([m, p, s]) => ({ m, re: toRe(p), s }));
/** The scope a request needs, or null when no route declares it. Where several declarations match, the strictest wins. HEAD is GET. */
export function requiredScope(method: string, path: string): Scope | null {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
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
/** True when the run exists and its origin_repo is one of the organisation's repositories. A run with no origin_repo belongs to no organisation. */
export function runInOrg(db: Db, source: string, run: string, orgId: string): boolean {
  const r = db.select({ repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  return !!r?.repo && orgRepos(db, orgId).includes(r.repo.toLowerCase());
}

/** True when the store holds any API token. A store whose tenancy tables cannot be read holds none (rule 3: a tokenless server then answers as
 *  before tenancy). */
export const anyToken = (db: Db): boolean => { try { return !!db.select({ id: apiTokens.id }).from(apiTokens).limit(1).get(); } catch { return false; } };
const UNAUTHORIZED = (c: Context) => c.json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
/** The run actor a presented run token stands for (#792), or null. It carries the item id the token was made for, so a route can later require the run
 *  to be that item's; today the guard enforces only the routes runs:ingest declares. Its label (run:<item id>) is what an audit row records. */
export function runActorOf(bearer: string, ownerSha256: string | undefined, at: Date): ScopedActor | null {
  if (!bearer.startsWith(RUN_TOKEN_PREFIX)) return null;
  const item = runTokenItem(ownerSha256, bearer, at);
  return item ? { kind: "service", label: `run:${item}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:ingest"], item } : null; // role is unused: the scope is fixed here
}
/** The 403 for a scoped actor on a route its scopes do not reach, or null. */
function scopeRefusal(c: Context, actor: ScopedActor): Response | null {
  const need = requiredScope(c.req.method, c.req.path);
  if (!need) return c.json({ error: "this route is not open to API tokens", code: "scope_undeclared" }, 403);
  if (!actor.scopes.includes(need)) return c.json({ error: `this token lacks the ${need} scope`, code: "scope_missing" }, 403);
  return null;
}
/** The /v1 guard when tenancy is on (in place of tokenGuard). The owner token passes as before. An lkt_ token resolves to a scoped actor or is a
 *  401 with no reason. With no LOKI_CONTROL_TOKEN set, a request without an lkt_ token is the owner, as it was before; so is one with an lkt_ token
 *  while the store holds no token at all (nothing was created, so every request is answered as before tenancy). A scoped actor then needs
 *  the route's declared scope (an undeclared route is refused), and a route naming one run needs that run to be in its organisation (else the
 *  same 404 an unknown run gets). The actor is carried to audit rows through actorLabel. */
export function tenancyGuard(o: { db: Db; ownerToken?: string; now?: () => Date }): MiddlewareHandler {
  const ownerSha = ownerTokenSha256(o.ownerToken);
  return async (c, next) => {
    const header = c.req.header("authorization");
    const bearer = /^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? "";
    let actor: Actor;
    if (o.ownerToken && tokenMatches(header, o.ownerToken)) actor = OWNER;
    else if (o.ownerToken && bearer.startsWith(RUN_TOKEN_PREFIX)) { const a = runActorOf(bearer, ownerSha, o.now?.() ?? new Date()); if (!a) return UNAUTHORIZED(c); actor = a; }
    else if (bearer.startsWith(TOKEN_PREFIX) && (o.ownerToken || anyToken(o.db))) {
      const a = resolveToken(o.db, bearer, o.now?.() ?? new Date());
      if (!a) return UNAUTHORIZED(c);
      actor = a;
    } else if (!o.ownerToken) actor = OWNER;
    else return UNAUTHORIZED(c);
    if (actor.kind !== "owner") {
      const no = scopeRefusal(c, actor); if (no) return no;
      const r = runOfPath(c.req.path);
      if (r && !(c.req.method === "POST" && c.req.path.replace(/\/$/, "") === "/v1/runs") && !runInOrg(o.db, r.source, r.run, actor.orgId)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    }
    return actorStore.run(actor, () => next());
  };
}
