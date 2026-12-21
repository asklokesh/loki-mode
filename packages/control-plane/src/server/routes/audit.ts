// GET /v1/audit: the actions table written by src/server/audit.ts, newest first, paged. The helper never stores secrets.
import { and, desc, eq, gte, like, lt, sql } from "drizzle-orm";
import { actions } from "../../db/schema.ts";
import { currentActor } from "../actor.ts";
import type { RouteCtx } from "./index.ts";

export function mount(ctx: RouteCtx): void {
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
