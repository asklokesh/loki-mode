// Control Plane auth: bearer token on /v1, Host allowlist on loopback (DNS rebinding), bind refusal without a token.
import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Db } from "../db/migrate.ts";
import { actorStore, type Actor } from "./actor.ts";
import { apiTokens, localRepos, runs, scopedRuns, sourceOrgs } from "../db/schema.ts";
import { orgRepos, resolveToken, tenancyOn, TOKEN_PREFIX, type Scope, type ScopedActor } from "../db/tenancy.ts";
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
    await next();
  };
}

/** Bearer guard. Register it with app.use("/v1/*", ...) so Hono's decoded route matching decides coverage, never the raw URL. */
export function tokenGuard(token: string): MiddlewareHandler {
  return async (c, next) => {
    if (!tokenMatches(c.req.header("authorization"), token)) return c.json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
    await next();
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
  ["POST", "/v1/ingest", "ingest"],
  // the token's own organisation
  ["GET", "/v1/whoami", "org:read"],
  ["GET", "/v1/org/members", "org:read"],
  ["GET", "/v1/org/tokens", "org:admin"],
  // this machine, or every organisation at once: owner only until a route is filtered by organisation. The per-run routes here find the run's
  // checkout on this machine by its source id, which an ingesting client chooses, so they stay with the owner.
  ["GET", "/v1/runs/:source/:run/artifact/*", "machine"],
  ["POST", "/v1/runs/:source/:run/stop", "machine"],
  ["POST", "/v1/runs/:source/:run/retry", "machine"],
  ["POST", "/v1/runs/:source/:run/resume", "machine"],
  ["POST", "/v1/runs/:source/:run/verify", "machine"],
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
  ["GET", "/v1/cost/snapshot", "machine"],
  ["GET", "/v1/cost/timeline", "machine"],
  ["GET", "/v1/stats", "machine"],
  ["GET", "/v1/stats/cost", "machine"],
  ["GET", "/v1/stats/outcomes", "machine"],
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
  ["GET", "/v1/council/state", "machine"],
  ["GET", "/v1/council/verdicts", "machine"],
  ["GET", "/v1/council/convergence", "machine"],
  ["GET", "/v1/council/report", "machine"],
  ["GET", "/v1/council/transcripts", "machine"],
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
  ["PUT", "/v1/repo/instructions", "machine"],
];
const SCOPE_RANK: Record<Scope, number> = { "org:read": 1, "runs:read": 2, ingest: 3, "runs:write": 4, "org:admin": 5, machine: 6 };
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
export type IngestRefusal = { status: 403 | 423; code: "org_mismatch" | "source_claimed"; error: string };
/** The organisation that claimed a source (its first ingest was made with a scoped token), or null. */
export const sourceClaim = (db: Db, source: string): string | null => db.select({ o: sourceOrgs.orgId }).from(sourceOrgs).where(eq(sourceOrgs.sourceId, source)).get()?.o ?? null;
/** Records that a scoped token's organisation owns a source and shipped this run (every accepted scoped batch, inside the ingest transaction).
 *  Never replaces another claim. */
export const claimSource = (db: Db, source: string, run: string, orgId: string): void => {
  const at = new Date().toISOString();
  db.insert(sourceOrgs).values({ sourceId: source, orgId, claimedAt: at }).onConflictDoNothing().run();
  db.insert(scopedRuns).values({ sourceId: source, runId: run, orgId, firstAt: at }).onConflictDoNothing().run();
};
/** True when a scoped token shipped this run. */
export const scopedShipped = (db: Db, source: string, run: string): boolean => !!db.select({ r: scopedRuns.runId }).from(scopedRuns).where(and(eq(scopedRuns.sourceId, source), eq(scopedRuns.runId, run))).get();
/** Why a request may not ingest this body, or null. The run must belong to the token's organisation: by its stored origin_repo, else by the
 *  origin_repo of the run.started or run.resumed events in the batch (every one of them). The source id is chosen by the client, and some routes
 *  map it to a checkout on this machine, so a scoped token may not ship into a source that is a repository discovered on this machine or that
 *  already holds a run outside its organisation, and the first source it ships into is claimed for its organisation (source_orgs): another
 *  organisation, or a source that already holds runs no token of this organisation shipped, is refused. The owner (tenancy on) may not ship into
 *  a claimed source: refused 423 source_claimed (retried by the shipper, never marked delivered), never landing on a row another organisation owns; `loki control tenancy source release`
 *  drops a wrong claim. Tenancy off (actor null): always null. */
export function ingestRefusal(db: Db, actor: Actor | null, body: unknown, opts: { refreshLocal?: () => void } = {}): IngestRefusal | null {
  if (!actor) return null;
  const b = body as { source?: unknown; source_id?: unknown; run_id?: unknown; events?: unknown } | null;
  const source = b?.source ?? b?.source_id, run = b?.run_id;
  if (typeof source !== "string" || typeof run !== "string") return null; // ingest itself answers 400
  // rule 3 (fail open to today): the owner never fails because the tenancy tables cannot be read (treated as no claim); a scoped caller does
  let claim: string | null;
  try { claim = sourceClaim(db, source); } catch (e) { if (actor.kind === "owner") return null; throw e; }
  // 423, not 409: the shipper treats a 409 as delivered and would mark the run shipped; a 423 is retried until the claim is released
  if (actor.kind === "owner") return claim ? { status: 423, code: "source_claimed", error: `this source was claimed by organisation ${claim} (a scoped token shipped to it first); if that is wrong, run loki control tenancy source release ${source}` } : null;
  const no = (error: string): IngestRefusal => ({ status: 403, code: "org_mismatch", error });
  if (claim && claim !== actor.orgId) return no("this source belongs to another organisation");
  if (!claim && db.select({ r: runs.runId }).from(runs).where(eq(runs.sourceId, source)).limit(1).get()) return no("this source already holds runs this organisation did not ship");
  const repos = orgRepos(db, actor.orgId);
  const isLocal = () => !!db.select({ s: localRepos.sourceId }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
  // a checkout first used after the server started is not in local_repos yet: refresh discovery before a scoped token may take a new source
  if (!claim && !isLocal()) { try { opts.refreshLocal?.(); } catch { /* discovery is best effort; the checks below still run */ } }
  if (isLocal()) return no("this source is a repository on the Control Plane's machine; only the owner token ships its runs");
  if (db.select({ repo: runs.originRepo }).from(runs).where(eq(runs.sourceId, source)).all().some((r) => !(r.repo && repos.includes(r.repo.toLowerCase())))) return no("this source holds runs of another organisation");
  const row = db.select({ repo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (row && !(row.repo && repos.includes(row.repo.toLowerCase()))) return no("this run does not belong to the token's organisation");
  const starts = (Array.isArray(b?.events) ? b!.events : []).filter((e): e is { type: string; data?: { origin_repo?: unknown } } => !!e && typeof e === "object" && ["run.started", "run.resumed"].includes((e as { type?: unknown }).type as string));
  for (const e of starts) { const r = e.data?.origin_repo; if (typeof r !== "string" || !repos.includes(r.toLowerCase())) return no("this run does not belong to the token's organisation"); }
  if (!row && starts.length === 0) return no("the first batch of a run must carry its run.started event so its organisation is known");
  return null;
}

/** True when the store holds any API token. A store whose tenancy tables cannot be read holds none (rule 3: a tokenless server then answers as
 *  before tenancy). */
export const anyToken = (db: Db): boolean => { try { return !!db.select({ id: apiTokens.id }).from(apiTokens).limit(1).get(); } catch { return false; } };
const UNAUTHORIZED = (c: Context) => c.json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
/** The /v1 guard when tenancy is on (in place of tokenGuard). The owner token passes as before. An lkt_ token resolves to a scoped actor or is a
 *  401 with no reason. With no LOKI_CONTROL_TOKEN set, a request without an lkt_ token is the owner, as it was before; so is one with an lkt_ token
 *  while the store holds no token at all (nothing was created, so every request is answered as before tenancy). A scoped actor then needs
 *  the route's declared scope (an undeclared route is refused), and a route naming one run needs that run to be in its organisation (else the
 *  same 404 an unknown run gets). The actor is carried to audit rows through actorLabel. */
export function tenancyGuard(o: { db: Db; ownerToken?: string; now?: () => Date }): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("authorization");
    const bearer = /^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? "";
    let actor: Actor;
    if (o.ownerToken && tokenMatches(header, o.ownerToken)) actor = OWNER;
    else if (bearer.startsWith(TOKEN_PREFIX) && (o.ownerToken || anyToken(o.db))) {
      const a = resolveToken(o.db, bearer, o.now?.() ?? new Date());
      if (!a) return UNAUTHORIZED(c);
      actor = a;
    } else if (!o.ownerToken) actor = OWNER;
    else return UNAUTHORIZED(c);
    if (actor.kind !== "owner") {
      const need = requiredScope(c.req.method, c.req.path);
      if (!need) return c.json({ error: "this route is not open to API tokens", code: "scope_undeclared" }, 403);
      if (!actor.scopes.includes(need)) return c.json({ error: `this token lacks the ${need} scope`, code: "scope_missing" }, 403);
      const r = runOfPath(c.req.path);
      if (r && !(c.req.method === "POST" && c.req.path.replace(/\/$/, "") === "/v1/runs") && !runInOrg(o.db, r.source, r.run, actor.orgId)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    }
    return actorStore.run(actor, () => next());
  };
}
