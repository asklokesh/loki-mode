// GET /v1/audit: the actions table written by src/server/audit.ts, newest first, paged. The helper never stores secrets.
import { and, desc, eq, gte, like, lt, sql, ne } from "drizzle-orm";
import type { Context } from "hono";
import { actions } from "../../db/schema.ts";
import { accessStatement } from "../access_statement.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit } from "../audit.ts";
import { listOrgs, ownerOrg, TenancyError } from "../../db/tenancy.ts";
import { exportLines, goalTrailLines, isFormat, isGoalId, recordFacets, recordPage, type RecordFilter } from "../audit_export.ts";
import { listSinks, putSink, removeSink, type SinkIn } from "../audit_stream.ts";
import type { RouteCtx } from "./index.ts";
import { utcText } from "../runs.ts";

/** person, run and action, each at most 200 characters (#1003). */
const filterOf = (c: Context): RecordFilter => {
  const v = (k: string): string | undefined => (c.req.query(k) ?? "").trim().slice(0, 200) || undefined;
  return { person: v("person"), run: v("run"), action: v("action") };
};

export function mount(ctx: RouteCtx): void {
  // #1003: the export's own records for the audit page, the newest first; what a person sees there and what they take out are the same rows
  ctx.app.get("/v1/audit/records", (c) => {
    const who = currentActor();
    const org = who && who.kind !== "owner" ? who.orgId : c.req.query("org") || undefined;
    const since = c.req.query("since") || undefined;
    if (since !== undefined && Number.isNaN(Date.parse(since))) return c.json({ error: "since must be an ISO date" }, 400);
    const { records, next } = recordPage(ctx.sqlite!, { org, since: since && utcText(since), limit: 50, cursor: c.req.query("cursor") || undefined, ...filterOf(c) });
    return c.json({ records, next_cursor: next, ...(c.req.query("cursor") ? {} : { facets: recordFacets(ctx.sqlite!, org) }) });
  });
  // #850: runs, what people and services did, and policy decisions, oldest first, as lines or as a table (server/audit_export.ts)
  ctx.app.get("/v1/audit/export", (c) => {
    const who = currentActor(), scoped = who && who.kind !== "owner" ? who.orgId : null, since = c.req.query("since"), format = c.req.query("format") ?? "jsonl";
    if (since !== undefined && Number.isNaN(Date.parse(since))) return c.json({ error: "since must be an ISO date" }, 400);
    if (!isFormat(format)) return c.json({ error: "format must be jsonl or csv" }, 400);
    // ?goal= is the trail of that one goal, whole: the other filters would leave parts of it out without saying so
    const goal = c.req.query("goal");
    if (goal !== undefined && !isGoalId(goal)) return c.json({ error: "goal must be a goal id of 16 hex characters" }, 400);
    if (goal !== undefined && (since !== undefined || Object.values(filterOf(c)).some(Boolean))) return c.json({ error: "goal cannot be combined with since, person, run or action" }, 400);
    const lines = goal !== undefined ? goalTrailLines(ctx.sqlite!, { org: scoped ?? c.req.query("org"), goal }, format) : exportLines(ctx.sqlite!, { org: scoped ?? c.req.query("org"), since: since && utcText(since), ...filterOf(c) }, format);
    audit(ctx.db, { kind: "audit.export", target: scoped ?? c.req.query("org") ?? "every organisation", result: "ok", detail: `${format}${goal ? `, goal ${goal}` : ""}${since ? `, since ${since}` : ""}${Object.entries(filterOf(c)).map(([k, v]) => (v ? `, ${k} ${v}` : "")).join("")}` });
    return c.body(new ReadableStream({ pull(ctrl) { const n = lines.next(); if (n.done) ctrl.close(); else ctrl.enqueue(new TextEncoder().encode(n.value)); } }), 200, { "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="loki-audit${goal ? `-goal-${goal}` : ""}.${format}"`, "cache-control": "no-store" });
  });
  // who may do what in one organisation today, signed, for an auditor (server/access_statement.ts)
  ctx.app.get("/v1/audit/statement", (c) => {
    const who = currentActor(), org = (who && who.kind !== "owner" ? who.orgId : c.req.query("org")) || ownerOrg(ctx.db);
    // a name that is no organisation here would make a signed statement that says nobody has access
    if (!org || !listOrgs(ctx.db).some((o) => o.id === org)) return c.json({ error: org ? "no organisation of that name" : "name an organisation: ?org=ID" }, 400);
    const body = JSON.stringify(accessStatement(ctx.db, ctx.sqlite!, org, actorLabel()), null, 2);
    audit(ctx.db, { kind: "audit.statement", target: org, result: "ok" });
    return c.body(`${body}\n`, 200, { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="loki-access-${org}.json"`, "cache-control": "no-store" });
  });
  // #861: where the same records are sent as they come (server/audit_stream.ts)
  const scopedOrg = (): string | undefined => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : undefined; };
  ctx.app.get("/v1/audit/streams", (c) => c.json({ streams: listSinks(ctx.sqlite!, scopedOrg()) }));
  const change = (c: Context, kind: string, f: () => void): Response => {
    const id = c.req.param("id") ?? "";
    try { f(); } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(ctx.db, { kind, target: id, result: "refused", detail: e.message });
      return c.json({ error: e.message, code: "refused" }, 400);
    }
    audit(ctx.db, { kind, target: id, result: "ok" });
    return c.json({ ok: true, stream: listSinks(ctx.sqlite!).find((s) => s.id === id) ?? null });
  };
  ctx.app.put("/v1/audit/streams/:id", async (c) => {
    const b: unknown = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json") ? await c.req.json().catch(() => null) : null;
    return b && typeof b === "object" && !Array.isArray(b) ? change(c, "audit.stream.set", () => putSink(ctx.sqlite!, c.req.param("id"), b as SinkIn)) : c.json({ error: "a JSON object is required" }, 400);
  });
  ctx.app.delete("/v1/audit/streams/:id", (c) => change(c, "audit.stream.remove", () => { if (!removeSink(ctx.sqlite!, c.req.param("id"))) throw new TenancyError("no stream of that name"); }));
  ctx.app.get("/v1/audit", (c) => {
    const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "50", 10) || 50, 1), 200);
    const offset = Math.max(Number.parseInt(c.req.query("cursor") ?? "0", 10) || 0, 0);
    // HUB FILTERS R2: actor (exact), kind (exact, or a prefix ending in "." such as "run."), since and until (ISO), each at most 200 characters
    const v = (k: string): string | undefined => { const x = (c.req.query(k) ?? "").trim(); return x && x.length <= 200 ? x : undefined; };
    const actor = v("actor"), kind = v("kind"), since = v("since"), until = v("until");
    if ((since && Number.isNaN(Date.parse(since))) || (until && Number.isNaN(Date.parse(until)))) return c.json({ error: "since and until must be ISO dates" }, 400);
    const who = currentActor(), org = who && who.kind !== "owner" ? who.orgId : undefined; // tenancy: an organisation's admin reads its own rows only
    const where = and(org !== undefined ? eq(actions.orgId, org) : undefined, actor ? eq(actions.actor, actor) : undefined, kind ? (kind.endsWith(".") ? like(actions.kind, `${kind.replace(/[%_]/g, "")}%`) : eq(actions.kind, kind)) : undefined,
      since ? gte(actions.ts, new Date(since).toISOString()) : undefined, until ? lt(actions.ts, new Date(until).toISOString()) : undefined);
    const total = ctx.db.select({ n: sql<number>`count(*)` }).from(actions).where(where).get()?.n ?? 0;
    const rows = ctx.db.select().from(actions).where(where).orderBy(desc(actions.ts), desc(actions.id)).limit(limit).offset(offset).all();
    return c.json({
      actions: rows.map((r) => ({ id: r.id, ts: r.ts, actor: r.actor, kind: r.kind, target: r.target, result: r.result, detail: r.detail })),
      total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null,
    });
  });
}
