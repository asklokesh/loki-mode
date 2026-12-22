// The company over several organisations: which organisations are in it and who reads it (#1028), and its figures (#1029). New file: routes/workspace.ts owns one organisation's
// members and tokens; nothing owned the level above. Creating a company and choosing its organisations stay with the Hub's owner (loki enterprise company):
// an organisation's own admin must not be able to put another one's runs in front of somebody.
//
// The figures are not counted here. What was built, its label and its cost are GET /v1/work's own count (routes/work.ts listWork); what became of the changes
// is the scorecard's (loki-ts metrics/scorecard.ts), made from the rows each repository's machine sent (PUT /v1/scorecards). An organisation and the whole
// company go through the same two functions, over more rows. Every figure carries `rows`, the address that lists what it counts, answered with the same
// function or the same question, so the two cannot disagree.
import { eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { currentLabel } from "../../../../../loki-ts/src/engine10/types.ts";
import { cardOf, PICKS, type CardLine, type CardParts, type CardRow, type HumanChange, type CardPick } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { isOutcome } from "../../../../../loki-ts/src/util/repo_record.ts";
import { companyOrgs, describeCompany, listCompanies, setCompanyMember, type CompanyPlace } from "../../db/company.ts";
import type { Db } from "../../db/migrate.ts";
import { scorecards } from "../../db/schema.ts";
import { ROLE_SCOPES, TenancyError, tenantOf } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { LABELS, listWork } from "./work.ts";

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
  return { repo: p.repo.toLowerCase(), rows: p.rows, people: p.people, unread: p.unread, open: p.open, merge_without_review: Array.isArray(p.merge_without_review) ? p.merge_without_review.filter((k): k is string => typeof k === "string") : [] };
}

type Row = CardRow & { repo: string; org: string };
type PeopleRow = HumanChange & { repo: string; org: string };
interface Added { name: string; rows: Row[]; people: PeopleRow[]; unread: number; open: number; repositories: number; oldest: string | null }
/** The rows of these organisations put together, as one repository's would be. */
function added(db: Db, name: string, orgs: readonly string[]): Added {
  const stored = orgs.length ? db.select().from(scorecards).where(inArray(scorecards.orgId, [...orgs])).orderBy(scorecards.orgId, scorecards.repo).all() : [];
  const cards = stored.map((c) => ({ org: c.orgId, repo: c.repo, sent: c.sentAt, parts: JSON.parse(c.body) as CardParts }));
  const today = (p: CardParts): CardRow[] => p.rows.map((r) => ({ ...r, label: currentLabel(r.label) })); // a card sent before a label got its present name counts under that name
  const from = <T,>(pick: (p: CardParts) => T[]): (T & { repo: string; org: string })[] => cards.flatMap((c) => pick(c.parts).map((x) => ({ ...x, repo: c.repo, org: c.org })));
  return { name, rows: from(today), people: from((p) => p.people), unread: cards.reduce((n, c) => n + c.parts.unread, 0), open: cards.reduce((n, c) => n + c.parts.open, 0), repositories: cards.length, oldest: cards.map((c) => c.sent).sort()[0] ?? null };
}

/** A figure and the address of the rows it counts. */
interface Figure { value: number | null; rows: string }
const address = (path: string, q: Record<string, string | null>): string => `${path}?${new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== null && e[1] !== ""))}`;
type Scope = { org: string } | { company: string };

/** What was built since a day, by label, and what it cost: the counts of GET /v1/work, which each address answers with the pieces of work themselves. */
function workFigures(db: Db, orgs: readonly string[], scope: Scope, since: string | null) {
  const view = { orgs, repos: null };
  const all = listWork(db, { view, ...(since ? { since } : {}), limit: 1 });
  const rows = (more: Record<string, string> = {}): string => address("/v1/work", { ...scope, bucket: "all", since, ...more });
  const r = all.results;
  return {
    pieces: { value: all.total, rows: rows() },
    labels: Object.fromEntries(Object.keys(LABELS).map((l) => [l, { value: listWork(db, { view, ...(since ? { since } : {}), label: l, limit: 1 }).total, rows: rows({ label: l }) }])),
    running: { value: r.running, rows: rows({ bucket: "running" }) },
    spend_usd: { value: r.pieces === r.unpriced ? null : r.spend_usd, rows: rows() },
    unpriced: { value: r.unpriced, rows: rows() },
    cost_per_verified_usd: { value: r.cost_per_verified_usd, rows: rows({ label: "verified" }) },
  };
}
/** What became of the changes: the scorecard's own card, each count with the address of its rows. */
function cardFigures(a: Added, scope: Scope) {
  const card = cardOf({ repo: a.name, rows: a.rows, people: a.people, unread: a.unread, open: a.open, merge_without_review: [] });
  const rows = (of: string, category: string, label?: string): string => address("/v1/company/analytics/rows", { ...scope, of, ...(category === "all" ? {} : { category }), ...(label ? { label } : {}) });
  const line = (l: CardLine) => {
    const at = (of: CardPick, value: number | null): Figure => ({ value, rows: rows(of, l.category) });
    return {
      category: l.category,
      closed: at("closed", l.closed),
      labels: Object.fromEntries(Object.entries(l.labels).map(([label, counts]) => [label, Object.fromEntries(Object.entries(counts).map(([k, value]) => [k, { value, rows: rows(k, l.category, label) }]))])),
      stayed: { n: at("stayed", l.stayed.n), of: at("known", l.stayed.of), rate: l.stayed.rate },
      wrong_holds: { n: at("wrong_holds", l.wrong_holds.n), of: at("held", l.wrong_holds.of) },
      cost_per_stayed_usd: at("closed", l.cost_per_stayed_usd),
      unpriced: at("unpriced", l.unpriced),
      asks_per_change: at("closed", l.asks_per_change),
      minutes_to_answer: at("closed", l.minutes_to_answer),
      reverted: { n: at("revert_counted", l.revert.loki.reverted), of: at("revert_known", l.revert.loki.merged), upper: l.revert.loki.upper, say: l.revert.say },
      people: { reverted: { value: l.revert.human.reverted, rows: rows("people_reverted", l.category) }, merged: { value: l.revert.human.merged, rows: rows("people", l.category) } },
    };
  };
  return { repositories: a.repositories, oldest_sent_at: a.oldest, since: card.since, stay_days: card.stay_days, outcomes_read: card.outcomes_read, open: card.open, lines: card.lines.map(line) };
}
const ROWS_PAGE = 200;

export function mount(ctx: RouteCtx): void {
  if (!ctx.tenancy) return;
  const { app, db } = ctx;
  app.get("/v1/company", (c) => {
    const at = companyAsked(ctx, c);
    if (at instanceof Response) return at;
    const d = describeCompany(db, at.id);
    // a viewer reads figures; who else reads them is the admin's to know
    return c.json({ company: at.place?.role === "viewer" ? { ...d, members: undefined } : d, role: at.place?.role ?? "owner" });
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
    const row = { orgId: org, repo: p.repo, body: JSON.stringify(p), sentAt: new Date().toISOString(), sentBy: actorLabel() };
    db.transaction((t) => {
      // a repository that moved to another organisation takes its card along
      t.delete(scorecards).where(eq(scorecards.repo, p.repo)).run();
      t.insert(scorecards).values(row).run();
    });
    audit(db, { kind: "scorecard.send", target: p.repo, result: "ok", detail: `${p.rows.length} closed changes`, org: org || undefined });
    return c.json({ ok: true, org, repo: p.repo, rows: p.rows.length });
  });
  const sinceOf = (c: Context): string | null | Response => {
    const s = c.req.query("since");
    if (!s) return null;
    return Number.isNaN(Date.parse(s)) ? c.json({ error: "since must be an ISO date" }, 400) : new Date(s).toISOString();
  };
  /** The organisations a request may count: the whole company, one of its organisations, or, with no company, the caller's own. */
  const counted = (c: Context): { scope: Scope; orgs: string[]; company: string | null } | Response => {
    const asked = c.req.query("org"), a = currentActor();
    if (asked === undefined || a?.kind === "owner" || !a) {
      if (asked !== undefined) return { scope: { org: asked }, orgs: [asked], company: null };
      const at = companyAsked(ctx, c);
      return at instanceof Response ? at : { scope: { company: at.id }, orgs: companyOrgs(db, at.id), company: at.id };
    }
    if (asked !== a.orgId && !a.company?.orgs.includes(asked)) return c.json({ error: "no such organisation in your company", code: "org_not_found" }, 404);
    return { scope: { org: asked }, orgs: [asked], company: null };
  };
  const figures = (name: string, orgs: readonly string[], scope: Scope, since: string | null) => ({ work: workFigures(db, orgs, scope, since), scorecard: cardFigures(added(db, name, orgs), scope) });
  app.get("/v1/company/analytics", (c) => {
    const since = sinceOf(c), at = counted(c);
    if (since instanceof Response) return since;
    if (at instanceof Response) return at;
    const each = at.company === null ? [] : at.orgs.map((o) => ({ org: o, ...figures(o, [o], { org: o }, since) }));
    return c.json({ since, ...(at.company === null ? { org: at.orgs[0] } : { company: at.company }), total: figures(at.company ?? at.orgs[0]!, at.orgs, at.scope, since), organisations: each });
  });
  app.get("/v1/company/analytics/rows", (c) => {
    const at = counted(c);
    if (at instanceof Response) return at;
    const of = c.req.query("of") ?? "closed", category = c.req.query("category"), label = c.req.query("label"), from = Math.max(Number.parseInt(c.req.query("cursor") ?? "0", 10) || 0, 0);
    const a = added(db, "", at.orgs);
    const page = <T,>(rows: T[]): Response => c.json({ of, total: rows.length, rows: rows.slice(from, from + ROWS_PAGE), next_cursor: from + ROWS_PAGE < rows.length ? String(from + ROWS_PAGE) : null });
    if (of === "people" || of === "people_reverted") return page(a.people.filter((h) => (of === "people" || h.reverted) && (!category || h.category === category)));
    if (!Object.hasOwn(PICKS, of)) return c.json({ error: `of must be one of ${Object.keys(PICKS).join(", ")}, people, people_reverted` }, 400);
    const rows = a.rows.filter((r) => PICKS[of as CardPick](r) && (!category || r.category === category) && (!label || r.label === label));
    return page(rows.map((r) => ({ org: r.org, repo: r.repo, run_id: r.run_id, pr_url: r.pr_url, label: r.label, category: r.category, state: r.outcome.state, merged_at: r.outcome.merged_at, edit: r.outcome.edit.kind, reverted: r.outcome.reverted, stayed: r.stayed, usd: r.usd, asks: r.asks })));
  });
}
