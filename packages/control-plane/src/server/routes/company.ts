// The company over several organisations: which organisations are in it and who reads it (#1028), and the rows each repository's machine sends for "still standing"
// (#1029, PUT /v1/scorecards). New file: routes/workspace.ts owns one organisation's members and tokens; nothing owned the level above. Creating a company and
// choosing its organisations stay with the Hub's owner (loki enterprise company): an organisation's own admin must not be able to put another one's runs in front
// of somebody. The company's figures are not made here: GET /v1/montrics answers for every organisation the reader may read (routes/montrics.ts).
import { and, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import type { CardParts, CardRow, HumanChange } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { isOutcome } from "../../../../../loki-ts/src/util/repo_record.ts";
import { describeCompany, listCompanies, setCompanyMember, type CompanyPlace } from "../../db/company.ts";
import type { Db } from "../../db/migrate.ts";
import { scorecards } from "../../db/schema.ts";
import { ROLE_SCOPES, TenancyError, tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { companyReadiness } from "./org_ready.ts";

/** The company this request is about: the caller's own, or for the Hub's owner the one they name (?company=), else the only one. */
export function companyAsked(ctx: Pick<RouteCtx, "db">, c: Context): { id: string; place: CompanyPlace | null } | Response {
  const a = currentActor();
  if (a && a.kind !== "owner") return a.company ? { id: a.company.id, place: a.company } : c.json({ error: "you have no role in a company of this Hub", code: "no_company" }, 404);
  const all = listCompanies(ctx.db);
  const asked = c.req.query("company");
  const one = asked ? all.find((x) => x.id === asked) : all.length === 1 ? all[0] : undefined;
  if (one) return { id: one.id, place: null };
  return c.json({ error: all.length === 0 ? "this Hub has no company (loki enterprise company create)" : `name one of its companies: ${all.map((x) => x.id).join(", ")}`, code: "no_company" }, 404);
}

// ---- the scorecard rows of each repository (#1029) ----
const MAX_CARD = 8_000_000;
const isRow = (r: unknown): r is CardRow => {
  const x = (r ?? {}) as Partial<CardRow>;
  return typeof x.run_id === "string" && typeof x.pr_url === "string" && typeof x.label === "string" && typeof x.category === "string" && isOutcome(x.outcome) && (x.stayed === null || typeof x.stayed === "boolean")
    && (x.usd === null || (typeof x.usd === "number" && Number.isFinite(x.usd) && x.usd >= 0)) && Number.isInteger(x.asks) && Array.isArray(x.answer_minutes) && x.answer_minutes.every((m) => typeof m === "number" && Number.isFinite(m));
};
const isPeople = (h: unknown): h is HumanChange => {
  const x = (h ?? {}) as Partial<HumanChange>;
  return typeof x.sha === "string" && typeof x.at === "string" && typeof x.category === "string" && typeof x.reverted === "boolean";
};
const count = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
/** What a machine sent for one repository, or the reason it cannot be read. */
export function readParts(v: unknown): CardParts | string {
  const p = (v ?? {}) as Partial<CardParts>;
  if (typeof p.repo !== "string" || !/^[\w.-]+(\/[\w.-]+){1,3}$/.test(p.repo)) return "repo must be owner/repo";
  if (!Array.isArray(p.rows) || !p.rows.every(isRow)) return "rows must be the rows of loki report scorecard";
  if (!Array.isArray(p.people) || !p.people.every(isPeople)) return "people must be the changes loki report scorecard read";
  if (!count(p.unread) || !count(p.open)) return "unread and open must be whole numbers";
  return { repo: p.repo.toLowerCase(), rows: p.rows, people: p.people, ...(typeof p.people_since === "string" ? { people_since: p.people_since } : {}), unread: p.unread, open: p.open, lost_usd: typeof p.lost_usd === "number" && Number.isFinite(p.lost_usd) && p.lost_usd >= 0 ? p.lost_usd : null, merge_without_review: Array.isArray(p.merge_without_review) ? p.merge_without_review.filter((k): k is string => typeof k === "string") : [] };
}

/** Keeps one repository's card: the route's and the Hub's own follower's (server/follow.ts). */
export function storeParts(db: Db, p: CardParts, by: string): { org: string; repo: string; rows: number } {
  const org = tenantOf(db, p.repo) ?? "";
  const row = { orgId: org, repo: p.repo, body: JSON.stringify(p), sentAt: new Date().toISOString(), sentBy: by };
  db.transaction((t) => {
    // an organisation that held the repository before, the owner's included, keeps its card: only this holder's and one with no organisation are replaced
    t.delete(scorecards).where(and(eq(scorecards.repo, p.repo), inArray(scorecards.orgId, [org, ""]))).run();
    t.insert(scorecards).values(row).run();
  });
  return { org, repo: p.repo, rows: p.rows.length };
}

export function mount(ctx: RouteCtx): void {
  if (!ctx.tenancy) return;
  const { app, db } = ctx;
  app.get("/v1/company", (c) => {
    const at = companyAsked(ctx, c);
    if (at instanceof Response) return at;
    const d = describeCompany(db, at.id);
    const actor = currentActor();
    const mayReadReadiness = !actor || actor.kind === "owner" ||
      (actor.kind !== "service" && ROLE_SCOPES[actor.role].every(scope => actor.scopes.includes(scope)));
    // a viewer reads figures; who else reads them is the admin's to know
    return c.json({ company: at.place?.role === "viewer" ? { ...d, members: undefined } : d, role: at.place?.role ?? "owner",
      ...(mayReadReadiness ? { readiness: ctx.sqlite ? companyReadiness(ctx.sqlite, at.id) : null } : {}) });
  });
  const change = (c: Context, role: string | null): Response => {
    const at = companyAsked(ctx, c);
    if (at instanceof Response) return at;
    const user = c.req.param("user") ?? "";
    const a = currentActor();
    if (a && a.kind !== "owner" && ROLE_SCOPES[a.role].some((s) => !a.scopes.includes(s))) return c.json({ error: "this token is limited to less than your role; use one that is not", code: "scope_missing" }, 403);
    if (at.place?.role === "viewer") return c.json({ error: "only an admin of the company says who reads it", code: "company_admin_only" }, 403);
    try {
      setCompanyMember(db, { company: at.id, userId: user, role });
    } catch (e) {
      if (!(e instanceof TenancyError)) throw e;
      audit(db, { kind: "company.member", target: `${at.id}/${user}`, result: "refused", detail: e.message });
      return c.json({ error: e.message, code: "refused" }, 400);
    }
    audit(db, { kind: "company.member", target: `${at.id}/${user}`, result: "ok", detail: role ?? "none" });
    return c.json({ ok: true, company: at.id, user, role });
  };
  app.put("/v1/company/members/:user", async (c) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "a JSON object is required" }, 400);
    const b = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    return typeof b?.role === "string" ? change(c, b.role) : c.json({ error: "role must be admin or viewer" }, 400);
  });
  app.delete("/v1/company/members/:user", (c) => change(c, null));

  // ---- figures (#1029) ----
  app.put("/v1/scorecards", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_CARD) return c.json({ error: `a repository's rows are at most ${MAX_CARD / 1_000_000} MB` }, 413);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch { /* said below */ }
    const p = readParts(body);
    if (typeof p === "string") return c.json({ error: p, code: "bad_scorecard" }, 400);
    const org = tenantOf(db, p.repo) ?? "", a = currentActor();
    if (a && a.kind !== "owner" && a.orgId !== org) return c.json({ error: `${p.repo} is not a repository of your organisation`, code: "repo_not_in_org" }, 403);
    const sent = storeParts(db, p, actorLabel());
    audit(db, { kind: "scorecard.send", target: p.repo, result: "ok", detail: `${p.rows.length} closed changes`, org: org || undefined });
    return c.json({ ok: true, ...sent });
  });
}
