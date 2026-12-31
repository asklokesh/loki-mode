// A person's own choices in the Hub: who the page says is signed in, density and theme, and saved views (filters kept under a name, private or shared with
// the organisation). New file: no route kept anything per person. Every row is held to one organisation, and a person reads only their own rows and the
// ones another person of the same organisation shared. The owner of a Hub with no organisations is one person ("owner") in the organisation "".
//
//   GET    /v1/me           { name, kind, role, org, org_name, density, theme, started }
//                           started: the caller has asked for work in this organisation; null: it cannot be told (the Hub's owner token, a service)
//   PUT    /v1/me           { density?, theme? }
//   GET    /v1/views?page=  { views: [{ id, page, name, query, shared, mine, by, updated_at }] }
//   PUT    /v1/views        { id?, page, name, query, shared? }   a new view, or one of yours changed
//   DELETE /v1/views/:id    one of yours
import { randomBytes } from "node:crypto";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { memberNames } from "../../db/caps.ts";
import { orgs, personPrefs, queueItems, runs, savedViews } from "../../db/schema.ts";
import { listMembers, ownerOrg } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { currentActor, personKey, viewerName } from "../auth.ts";
import { masked } from "../error_words.ts";
import type { RouteCtx } from "./index.ts";

export const DENSITIES = ["comfortable", "compact"] as const;
export const THEMES = ["system", "light", "dark"] as const;
const PAGE = /^[a-z][a-z0-9-]{0,39}$/, MAX_QUERY = 4_000, MAX_NAME = 80;

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const orgOf = (): string => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : ownerOrg(db) ?? ""; };
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    const t = await c.req.text();
    try { const v: unknown = t.length > 50_000 ? null : JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  const prefs = (org: string, person: string) => {
    const r = db.select().from(personPrefs).where(and(eq(personPrefs.orgId, org), eq(personPrefs.person, person))).get();
    return { density: r?.density ?? "comfortable", theme: r?.theme ?? "system" };
  };

  // A run names its asker (runs.actor, LOKI_ACTOR), and so does a Hub start before any run exists (queue_items request.by, said by the Hub, never the
  // request). LIKE only narrows: its wildcards and SQLite's case folding are settled by the parsed value, so both stores answer the same.
  const started = (): boolean | null => {
    const a = currentActor();
    if (a?.kind !== "user" || !a.userId) return null;
    const who = a.userId;
    // A run may also name them by e-mail address or code host login, as the spend caps count it. A name that is another member's id in another case is left to that member.
    const others = new Set(listMembers(db, a.orgId).filter((m) => m.user_id !== who).map((m) => m.user_id.toLowerCase()));
    const names = (memberNames(db, a.orgId).get(who) ?? []).filter((n) => !others.has(n));
    if (db.select({ r: runs.runId }).from(runs).where(and(eq(runs.orgId, a.orgId), or(eq(runs.actor, who), inArray(sql`lower(${runs.actor})`, names)))).limit(1).get()) return true;
    return db.select({ q: queueItems.request }).from(queueItems).where(and(eq(queueItems.orgId, a.orgId), inArray(queueItems.kind, ["start", "goal"]), like(queueItems.request, `%"by":${JSON.stringify(who)}%`))).all()
      .some((r) => { try { return (JSON.parse(r.q) as { by?: unknown }).by === who; } catch { return false; } });
  };

  app.get("/v1/me", (c) => {
    const a = currentActor(), org = orgOf();
    return c.json({ name: viewerName(db, a), kind: a?.kind ?? "owner", role: a && a.kind !== "owner" ? a.role : "owner", org: org || null, org_name: (org && db.select({ n: orgs.name }).from(orgs).where(eq(orgs.id, org)).get()?.n) || null, ...prefs(org, personKey(a)), started: started() });
  });
  app.put("/v1/me", async (c) => {
    const b = await json(c);
    if (!b) return c.json({ error: "a JSON object is required", code: "bad_body" }, 400);
    const org = orgOf(), person = personKey(currentActor()), now = prefs(org, person);
    const density = b.density === undefined ? now.density : b.density, theme = b.theme === undefined ? now.theme : b.theme;
    if (!(DENSITIES as readonly unknown[]).includes(density)) return c.json({ error: `density must be ${DENSITIES.join(" or ")}`, code: "bad_body" }, 400);
    if (!(THEMES as readonly unknown[]).includes(theme)) return c.json({ error: `theme must be ${THEMES.join(", ")}`, code: "bad_body" }, 400);
    const row = { orgId: org, person, density: density as string, theme: theme as string, updatedAt: new Date().toISOString() };
    db.insert(personPrefs).values(row).onConflictDoUpdate({ target: [personPrefs.orgId, personPrefs.person], set: { density: row.density, theme: row.theme, updatedAt: row.updatedAt } }).run();
    return c.json({ ok: true, density: row.density, theme: row.theme });
  });

  const shown = (r: typeof savedViews.$inferSelect, me: string) => {
    let query: unknown = {};
    try { const v: unknown = JSON.parse(r.query); if (v !== null && typeof v === "object" && !Array.isArray(v)) query = v; } catch { /* kept as an empty filter */ }
    return { id: r.id, page: r.page, name: r.name, query, shared: r.shared === 1, mine: r.person === me, by: r.person === me ? null : r.person, updated_at: r.updatedAt };
  };
  app.get("/v1/views", (c) => {
    const org = orgOf(), me = personKey(currentActor()), page = c.req.query("page");
    if (page !== undefined && !PAGE.test(page)) return c.json({ error: "page is a short lower-case name", code: "bad_request" }, 400);
    const rows = db.select().from(savedViews).where(and(eq(savedViews.orgId, org), or(eq(savedViews.person, me), eq(savedViews.shared, 1)), page ? eq(savedViews.page, page) : undefined)).orderBy(savedViews.page, savedViews.name).all();
    const a = currentActor(), held = a && a.kind !== "owner" ? a.repos : null;
    return c.json({ views: rows.map((r) => shown(r, me)).filter((v) => { // a shared filter can name a repository this reader may not see
      const repo = (v.query as { repo?: unknown }).repo;
      return v.mine || held === null || typeof repo !== "string" || held.includes(repo.toLowerCase());
    }) });
  });
  app.put("/v1/views", async (c) => {
    const b = await json(c);
    if (!b) return c.json({ error: "a JSON object is required", code: "bad_body" }, 400);
    const org = orgOf(), me = personKey(currentActor());
    const page = typeof b.page === "string" ? b.page : "", name = typeof b.name === "string" ? b.name.trim() : "";
    if (!PAGE.test(page)) return c.json({ error: "page is a short lower-case name", code: "bad_body" }, 400);
    if (!name || name.length > MAX_NAME) return c.json({ error: `a view needs a name of at most ${MAX_NAME} characters`, code: "bad_body" }, 400);
    if (b.query === null || typeof b.query !== "object" || Array.isArray(b.query)) return c.json({ error: "query is the filter, as an object", code: "bad_body" }, 400);
    const query = JSON.stringify(b.query);
    if (masked(query) !== query) return c.json({ error: "a view holds filters, not secrets", code: "bad_body" }, 400);
    if (query.length > MAX_QUERY) return c.json({ error: `a view's filter is at most ${MAX_QUERY} characters`, code: "bad_body" }, 400);
    const shared = b.shared === true ? 1 : 0, now = new Date().toISOString();
    const mine = and(eq(savedViews.orgId, org), eq(savedViews.person, me));
    let id: string;
    if (typeof b.id === "string") {
      const had = db.select().from(savedViews).where(and(mine, eq(savedViews.id, b.id))).get();
      if (!had) return c.json({ error: "no such view of yours", code: "view_not_found" }, 404);
      const clash = db.select().from(savedViews).where(and(mine, eq(savedViews.page, page), eq(savedViews.name, name))).get();
      if (clash && clash.id !== had.id) return c.json({ error: `you already have a view named ${name} on this page`, code: "view_exists" }, 409);
      db.update(savedViews).set({ page, name, query, shared, updatedAt: now }).where(and(mine, eq(savedViews.id, b.id))).run();
      id = had.id;
    } else {
      if (db.select().from(savedViews).where(and(mine, eq(savedViews.page, page), eq(savedViews.name, name))).get()) return c.json({ error: `you already have a view named ${name} on this page`, code: "view_exists" }, 409);
      id = randomBytes(8).toString("hex");
      db.insert(savedViews).values({ id, orgId: org, person: me, page, name, query, shared, createdAt: now, updatedAt: now }).run();
    }
    if (shared) audit(db, { kind: "view.share", target: `${page}/${name}`.slice(0, 300), result: "ok", org: org || undefined });
    const row = db.select().from(savedViews).where(eq(savedViews.id, id)).get()!;
    return c.json({ ok: true, view: shown(row, me) });
  });
  app.delete("/v1/views/:id", (c) => {
    const org = orgOf(), me = personKey(currentActor());
    const gone = db.delete(savedViews).where(and(eq(savedViews.orgId, org), eq(savedViews.person, me), eq(savedViews.id, c.req.param("id")))).returning().all();
    return gone.length ? c.json({ ok: true }) : c.json({ error: "no such view of yours", code: "view_not_found" }, 404);
  });
}
