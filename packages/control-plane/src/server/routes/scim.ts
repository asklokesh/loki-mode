// SCIM 2.0 (RFC 7643, 7644): the identity provider adds, changes and removes an organisation's people and groups by itself (#860). New file: no route
// file owned provisioning. What it changes is db/people.ts's. The caller holds a service token of role provisioner (scope org:provision, auth.ts), so
// it reaches its own organisation and nothing else of the Hub. Only what providers send is spoken: Users and Groups with eq filters, PUT and PATCH.
import type { Context } from "hono";
import { getPerson, listGroups, listPeople, putGroup, putPerson, removeGroup, removePerson, type Group, type Person } from "../../db/people.ts";
import { TenancyError } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";

const SCHEMA = "urn:ietf:params:scim:schemas:core:2.0", API = "urn:ietf:params:scim:api:messages:2.0", PAGE = 200;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** true, "True" and "true" (one provider sends words). */
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === "boolean" ? v : typeof v === "string" ? v.toLowerCase() === "true" : dflt);
class Refused extends Error { constructor(readonly status: 400 | 404 | 409, message: string, readonly scimType?: string) { super(message); } }

const userOut = (p: Person) => ({
  schemas: [`${SCHEMA}:User`], id: p.userId, userName: p.userId, ...(p.externalId ? { externalId: p.externalId } : {}), active: p.active,
  ...(p.name ? { displayName: p.name, name: { formatted: p.name } } : {}), ...(p.email ? { emails: [{ value: p.email, primary: true }] } : {}),
  meta: { resourceType: "User", created: p.createdAt, lastModified: p.updatedAt, location: `/scim/v2/Users/${encodeURIComponent(p.userId)}` },
});
const groupOut = (g: Group) => ({ schemas: [`${SCHEMA}:Group`], id: g.id, displayName: g.name, members: g.members.map((m) => ({ value: m })), meta: { resourceType: "Group", created: g.createdAt, lastModified: g.createdAt, location: `/scim/v2/Groups/${g.id}` } });

/** The person a User body describes: userName is who they are, the primary email and the formatted name are for people to read. */
function personIn(b: Obj, was?: Person): Parameters<typeof putPerson>[2] {
  const mails = Array.isArray(b.emails) ? b.emails.filter(isObj) : [], mail = mails.find((m) => m.primary === true) ?? mails[0], name = isObj(b.name) ? b.name : {};
  const userId = was?.userId ?? str(b.userName)?.toLowerCase();
  if (!userId) throw new Refused(400, "userName is required", "invalidValue");
  const full = [str(name.givenName), str(name.familyName)].filter(Boolean).join(" ");
  return { userId, externalId: b.externalId === undefined ? undefined : str(b.externalId), email: str(mail?.value) ?? (userId.includes("@") ? userId : null), name: str(b.displayName) ?? str(name.formatted) ?? (full || null), active: bool(b.active, was?.active ?? true) };
}
/** PATCH operations as one body: `path` with a value, or a value object without a path. */
function patched(b: Obj): { op: string; path: string; value: unknown }[] {
  const ops = Array.isArray(b.Operations) ? b.Operations.filter(isObj) : [];
  if (!ops.length) throw new Refused(400, "Operations are required", "invalidSyntax");
  return ops.flatMap((o) => {
    const op = String(o.op ?? "").toLowerCase(), path = str(o.path) ?? "";
    if (!["add", "replace", "remove"].includes(op)) throw new Refused(400, `op ${op || "(none)"} is not known`, "invalidSyntax");
    return path || !isObj(o.value) ? [{ op, path, value: o.value }] : Object.entries(o.value).map(([k, value]) => ({ op, path: k, value }));
  });
}
const memberIds = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter(isObj).map((m) => str(m.value)).filter((x): x is string => x !== null);
function patchPerson(p: Person, b: Obj): Parameters<typeof putPerson>[2] {
  const next: Obj = { active: p.active };
  if (p.email) next.emails = [{ value: p.email, primary: true }];
  if (p.name) next.displayName = p.name;
  for (const { op, path, value } of patched(b)) {
    if (/^emails\b/.test(path)) next.emails = op === "remove" ? [] : typeof value === "string" ? [{ value, primary: true }] : value;
    else if (/^name\./.test(path)) { if (path === "name.formatted") next.displayName = value; }
    else if (["active", "displayName", "externalId", "name"].includes(path)) next[path] = op === "remove" ? null : value;
    // userName is who they are and never changes here; a field this Hub does not keep is taken and dropped, as the standard allows
  }
  return personIn(next, p);
}
function patchGroup(g: Group, b: Obj): { name: string; members: string[] } {
  let name = g.name, members = [...g.members];
  for (const { op, path, value } of patched(b)) {
    const one = /^members\[value eq "([^"]+)"\]$/i.exec(path)?.[1];
    if (one) members = members.filter((m) => m !== one);
    else if (path === "displayName") name = str(value) ?? name;
    else if (path === "members") members = op === "add" ? [...members, ...memberIds(value)] : op === "replace" ? memberIds(value) : value === undefined ? [] : members.filter((m) => !memberIds(value).includes(m));
  }
  return { name, members };
}
/** The rows a request asks for: `filter=attr eq "x"`, startIndex from 1, count. */
function page<T>(c: Context, rows: T[], attrs: Record<string, (r: T) => string | null>, out: (r: T) => unknown): Obj {
  const filter = c.req.query("filter");
  let kept = rows;
  if (filter) {
    const m = /^\s*([A-Za-z.]+)\s+eq\s+"([^"]*)"\s*$/i.exec(filter), of = m && attrs[m[1]!.toLowerCase()];
    if (!m || !of) throw new Refused(400, `only ${Object.keys(attrs).join(" or ")} eq "..." can be filtered on`, "invalidFilter");
    kept = rows.filter((r) => of(r)?.toLowerCase() === m[2]!.toLowerCase());
  }
  const start = Math.max(1, Number.parseInt(c.req.query("startIndex") ?? "1", 10) || 1), count = Math.min(PAGE, Math.max(0, Number.parseInt(c.req.query("count") ?? String(PAGE), 10) || 0)), part = kept.slice(start - 1, start - 1 + count);
  return { schemas: [`${API}:ListResponse`], totalResults: kept.length, startIndex: start, itemsPerPage: part.length, Resources: part.map(out) };
}

export function mount(ctx: RouteCtx): void {
  if (!ctx.tenancy) return;
  const { app, db } = ctx;
  const answer = (c: Context, body: unknown, status: 200 | 201 | 400 | 403 | 404 | 409 = 200): Response => c.body(JSON.stringify(body), status, { "content-type": "application/scim+json; charset=utf-8" });
  const route = (method: "get" | "post" | "put" | "patch" | "delete", path: string, kind: string | null, f: (c: Context, org: string, body: Obj) => { status?: 200 | 201; body?: unknown; target?: string; said?: string }) =>
    app[method](`/scim/v2${path}`, async (c) => {
      const a = currentActor(), org = a && a.kind !== "owner" ? a.orgId : null;
      if (!org) return answer(c, { schemas: [`${API}:Error`], status: "403", detail: "provisioning needs a token of role provisioner" }, 403);
      let target = c.req.param("id") ?? "";
      try {
        const text = method === "get" || method === "delete" ? "{}" : await c.req.text();
        let body: unknown;
        try { body = text.length > 1_000_000 ? null : JSON.parse(text); } catch { body = null; }
        if (!isObj(body)) throw new Refused(400, "a JSON object is required", "invalidSyntax");
        const r = f(c, org, body);
        if (kind) audit(db, { kind, target: r.target ?? target, result: "ok", detail: r.said });
        return r.body === undefined ? c.body(null, 204) : answer(c, r.body, r.status ?? 200);
      } catch (e) {
        if (!(e instanceof Refused) && !(e instanceof TenancyError)) throw e;
        const status = e instanceof Refused ? e.status : 400;
        if (kind) audit(db, { kind, target, result: "refused", detail: e.message });
        return answer(c, { schemas: [`${API}:Error`], status: String(status), detail: e.message, ...(e instanceof Refused && e.scimType ? { scimType: e.scimType } : {}) }, status);
      }
    });
  const person = (c: Context, org: string): Person => getPerson(db, org, (c.req.param("id") ?? "").toLowerCase()) ?? (() => { throw new Refused(404, "no such user"); })();
  const group = (c: Context, org: string): Group => listGroups(db, org).find((g) => g.id === c.req.param("id")) ?? (() => { throw new Refused(404, "no such group"); })();
  const said = (p: Person): string => (p.active ? "active" : "deactivated");

  route("get", "/ServiceProviderConfig", null, () => ({ body: { schemas: [`${SCHEMA}:ServiceProviderConfig`], patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: PAGE }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false }, authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "A Loki Hub token of role provisioner" }] } }));
  route("get", "/ResourceTypes", null, () => ({ body: { schemas: [`${API}:ListResponse`], totalResults: 2, Resources: ["User", "Group"].map((name) => ({ schemas: [`${SCHEMA}:ResourceType`], id: name, name, endpoint: `/${name}s`, schema: `${SCHEMA}:${name}` })) } }));

  route("get", "/Users", null, (c, org) => ({ body: page(c, listPeople(db, org), { username: (p) => p.userId, externalid: (p) => p.externalId, "emails.value": (p) => p.email }, userOut) }));
  route("get", "/Users/:id", null, (c, org) => ({ body: userOut(person(c, org)) }));
  route("post", "/Users", "people.add", (_, org, b) => {
    const p = personIn(b);
    if (getPerson(db, org, p.userId)) throw new Refused(409, `${p.userId} already exists`, "uniqueness");
    const made = putPerson(db, org, p);
    return { status: 201, body: userOut(made), target: p.userId, said: said(made) };
  });
  route("put", "/Users/:id", "people.change", (c, org, b) => { const p = putPerson(db, org, personIn(b, person(c, org))); return { body: userOut(p), said: said(p) }; });
  route("patch", "/Users/:id", "people.change", (c, org, b) => { const p = putPerson(db, org, patchPerson(person(c, org), b)); return { body: userOut(p), said: said(p) }; });
  route("delete", "/Users/:id", "people.remove", (c, org) => { removePerson(db, org, person(c, org).userId); return {}; });

  route("get", "/Groups", null, (c, org) => ({ body: page(c, listGroups(db, org), { displayname: (g) => g.name, id: (g) => g.id }, groupOut) }));
  route("get", "/Groups/:id", null, (c, org) => ({ body: groupOut(group(c, org)) }));
  route("post", "/Groups", "group.add", (_, org, b) => {
    const name = str(b.displayName) ?? "";
    if (listGroups(db, org).some((g) => g.name === name)) throw new Refused(409, `a group named ${name} already exists`, "uniqueness");
    const g = putGroup(db, org, null, { name, members: memberIds(b.members ?? []) })!;
    return { status: 201, body: groupOut(g), target: g.id, said: `${g.name}, ${g.members.length} members` };
  });
  const replaced = (org: string, id: string, g: { name: string; members: string[] }) => { const out = putGroup(db, org, id, g)!; return { body: groupOut(out), said: `${out.name}, ${out.members.length} members` }; };
  route("put", "/Groups/:id", "group.change", (c, org, b) => { const g = group(c, org); return replaced(org, g.id, { name: str(b.displayName) ?? g.name, members: memberIds(b.members ?? []) }); });
  route("patch", "/Groups/:id", "group.change", (c, org, b) => { const g = group(c, org); return replaced(org, g.id, patchGroup(g, b)); });
  route("delete", "/Groups/:id", "group.remove", (c, org) => { removeGroup(db, org, group(c, org).id); return {}; });
}
