// The company over several organisations: which organisations are in it and who reads it (#1028). New file: routes/workspace.ts owns one organisation's
// members and tokens; nothing owned the level above. Creating a company and choosing its organisations stay with the Hub's owner (loki enterprise company):
// an organisation's own admin must not be able to put another one's runs in front of somebody.
import type { Context } from "hono";
import { describeCompany, listCompanies, setCompanyMember, type CompanyPlace } from "../../db/company.ts";
import { TenancyError } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";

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
}
