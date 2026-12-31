// What a run reads from a connected tool by the link in its request, and the note written back when it ends. New file: routes/tools.ts owns the servers,
// their rules and the one call (callFor); this owns which link belongs to which server, the items a run read, and the note. Behind the switch "tools".
// What a tool answers is data: it is returned as text and never obeyed. Not mounted here; noteItems is called by routes/connections.ts.
//
//   PUT  /v1/tools/:id/uses   what a server's links are and which tools read and note them (a person)
//   POST /v1/tools/read       a run token only: { link }; the server whose address starts the link reads it
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import type { ServerTool } from "../../../../../loki-ts/src/integrations/tool_door.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit } from "../audit.ts";
import { viewOf } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";
import { callFor } from "./tools.ts";

export interface Uses { prefix: string; read: { tool: string; arg: string }; write: { tool: string; link_arg: string; text_arg: string } | null }
interface Server { id: string; name: string; removed_at: string | null; last_test: string | null; uses: string | null; writes: number | null }

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const json = (s: string | null): unknown => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
/** An https address with no user, password or encoded slash (a tool could read one as another path), or null. */
function httpsUrl(v: unknown): URL | null {
  if (typeof v !== "string" || !v || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password && !/%2f|%5c/i.test(u.pathname) ? u : null;
  } catch { return null; }
}
// whole path segments only: /acme does not start /acme-evil
const under = (link: URL, prefix: URL): boolean => link.origin === prefix.origin && (link.pathname === prefix.pathname || link.pathname.startsWith(prefix.pathname.replace(/\/?$/, "/")));
/** The stored uses of a server, or null when none is kept or it is not whole. */
function usesOf(s: Server): (Uses & { url: URL }) | null {
  const u = json(s.uses) as Uses | null, url = httpsUrl(u?.prefix);
  return u && url && u.read && typeof u.read.tool === "string" && typeof u.read.arg === "string" ? { ...u, url } : null;
}

/** The uses a person sent, checked against the tools the last test of this server listed, or the sentence that refuses them. */
function checkedUses(b: Record<string, unknown>, listed: readonly ServerTool[]): Uses | { no: string } {
  const prefix = httpsUrl(b["prefix"]);
  if (!prefix || prefix.search || prefix.hash) return { no: "prefix is an https address with no user, password, query or fragment" };
  const pick = <K extends string>(v: unknown, what: string, args: readonly K[]): ({ tool: string } & Record<K, string>) | { no: string } => {
    const o = obj(v), tool = o?.["tool"];
    const t = typeof tool === "string" ? listed.find((x) => x.name === tool) : undefined;
    if (!o || !t) return { no: `${what}.tool is a tool the last test of this server listed` };
    const props = obj(obj(t.inputSchema)?.["properties"]) ?? {};
    for (const a of args) if (typeof o[a] !== "string" || !Object.hasOwn(props, o[a] as string)) return { no: `${what}.${a} is an argument of ${t.name}` };
    return { tool: t.name, ...(Object.fromEntries(args.map((a) => [a, o[a] as string])) as Record<K, string>) };
  };
  const read = pick(b["read"], "read", ["arg"]);
  if ("no" in read) return read;
  if (b["write"] === null || b["write"] === undefined) return { prefix: prefix.href, read, write: null };
  const write = pick(b["write"], "write", ["link_arg", "text_arg"]);
  if ("no" in write) return write;
  if (write.link_arg === write.text_arg) return { no: "write.link_arg and write.text_arg are two arguments" };
  return { prefix: prefix.href, read, write };
}

const ownerOrg = (sql: Database): string => (sql.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
const noting = new Set<string>();

/** Writes `text` to every item this run read and has not noted, where the server's writes are turned on. Never throws: a note that did not go out stays
 *  unnoted, and the notice it rides on is answered all the same. */
export async function noteItems(ctx: RouteCtx, o: { org: string; source_id: string; run_id: string; text: string }): Promise<void> {
  const sql = ctx.sqlite;
  if (!sql) return;
  try {
    if (!switchOn(sql, o.org, "tools")) return;
    // an item read before the run record reached the Hub was kept under its work item: it moves to this run of that item, in this organisation only
    const by = (sql.query("select started_by from runs where source_id = ? and run_id = ? and coalesce(org_id, ?) = ?").get(o.source_id, o.run_id, o.org, o.org) as { started_by: string | null } | null)?.started_by;
    if (by?.startsWith("queue:")) {
      sql.query("delete from tool_items where org_id = ? and source_id = '' and run_id = ? and exists (select 1 from tool_items t where t.org_id = tool_items.org_id and t.source_id = ? and t.run_id = ? and t.server_id = tool_items.server_id and t.link = tool_items.link)").run(o.org, by, o.source_id, o.run_id);
      sql.query("update tool_items set source_id = ?, run_id = ? where org_id = ? and source_id = '' and run_id = ?").run(o.source_id, o.run_id, o.org, by);
    }
    const rows = sql.query("select server_id, link from tool_items where org_id = ? and source_id = ? and run_id = ? and noted_at is null").all(o.org, o.source_id, o.run_id) as { server_id: string; link: string }[];
    for (const row of rows) {
      const s = sql.query("select * from tool_servers where org_id = ? and id = ? and removed_at is null").get(o.org, row.server_id) as Server | null;
      const u = s && Number(s.writes) === 1 ? usesOf(s) : null, link = httpsUrl(row.link);
      // a link the server's address no longer starts is not written to
      if (!u?.write || !link || !under(link, u.url)) continue;
      const key = JSON.stringify([o.org, o.source_id, o.run_id, row.server_id, row.link]);
      if (noting.has(key)) continue; // two notices of one run at once write one note
      noting.add(key);
      try {
        const r = await callFor(ctx, o.org, row.server_id, u.write.tool, { [u.write.link_arg]: row.link, [u.write.text_arg]: o.text }, { source_id: o.source_id, run_id: o.run_id });
        if (r.outcome === "allowed") sql.query("update tool_items set noted_at = ? where org_id = ? and source_id = ? and run_id = ? and server_id = ? and link = ?").run(new Date().toISOString(), o.org, o.source_id, o.run_id, row.server_id, row.link);
      } finally { noting.delete(key); }
    }
  } catch (e) {
    process.stderr.write(`loki-control: a note to a linked item was not written (${(e as Error).name})\n`);
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sql = (): Database => ctx.sqlite!;
  const runItem = (): string | null => {
    const a = currentActor();
    return a && a.kind === "service" && a.label.startsWith("run:") && "item" in a && typeof a.item === "string" ? a.item : null;
  };
  const orgNow = (): string => {
    const a = currentActor(), item = runItem();
    if (item) return (sql().query("select org_id o from queue_items where id = ?").get(item) as { o: string | null } | null)?.o ?? ownerOrg(sql());
    return a && a.kind !== "owner" ? a.orgId : (viewOf(a)?.orgs[0] ?? ownerOrg(sql()));
  };
  const no = (c: Context, error: string, code: string, status: 400 | 403 | 404) => c.json({ error, code, say: error }, status);
  const off = (c: Context): Response | null => (ctx.sqlite && switchOn(ctx.sqlite, orgNow(), "tools") ? null : no(c, "Company tools are turned off; an administrator can turn them on in Settings.", "off", 404));
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { return obj(JSON.parse(await c.req.text())); } catch { return null; }
  };

  app.put("/v1/tools/:id/uses", async (c) => {
    const x = off(c);
    if (x) return x;
    const a = currentActor();
    if (a && (a.kind === "service" || isAgentActor(a))) return no(c, "Only a person can do this.", "person_only", 403);
    if (a && a.kind !== "owner" && !a.scopes.includes("org:admin")) return no(c, "Only an administrator can do this.", "scope_missing", 403);
    const b = await body(c);
    if (!b) return no(c, "send prefix, read and write; prefix null stops the use", "bad_body", 400);
    const org = orgNow();
    const s = sql().query("select * from tool_servers where org_id = ? and id = ? and removed_at is null").get(org, c.req.param("id")) as Server | null;
    if (!s) return no(c, "no such tool server", "not_found", 404);
    if (b["prefix"] === null) {
      sql().query("update tool_servers set uses = null where org_id = ? and id = ?").run(org, s.id);
      audit(db, { kind: "tool.uses", target: s.name, result: "off", org, detail: JSON.stringify({ by: actorLabel() }) });
      return c.json({ uses: null, say: `No link is read or noted through ${s.name} now.` });
    }
    const uses = checkedUses(b, (json(s.last_test) as { tools?: ServerTool[] } | null)?.tools ?? []);
    if ("no" in uses) return no(c, uses.no, "bad_uses", 400);
    sql().query("update tool_servers set uses = ? where org_id = ? and id = ?").run(JSON.stringify(uses), org, s.id);
    audit(db, { kind: "tool.uses", target: s.name, result: "ok", org, detail: JSON.stringify({ ...uses, by: actorLabel() }) });
    // saving a use allows no tool: what still has no rule is named, or every read and note would fail without a word here
    const allowed = new Set((sql().query("select tool from tool_rules where server_id = ? and rule = 'allow'").all(s.id) as { tool: string }[]).map((x) => x.tool));
    const need = [uses.read.tool, ...(uses.write ? [uses.write.tool] : [])].filter((t) => !allowed.has(t));
    return c.json({ uses, say: `Links under ${uses.prefix} are read with ${uses.read.tool} on ${s.name}.${need.length ? ` Allow ${need.join(" and ")} before runs can use ${need.length === 1 ? "it" : "them"}.` : ""}` });
  });

  app.post("/v1/tools/read", async (c) => {
    const x = off(c);
    if (x) return x;
    const item = runItem();
    if (!item) return no(c, "A linked item is read by a run, with its run token.", "run_token_only", 403);
    const link = httpsUrl((await body(c))?.["link"]);
    if (!link) return no(c, "send link, an https address", "bad_body", 400);
    const org = orgNow();
    // of the servers whose address starts the link, the one that names the longest part of it
    const hit = (sql().query("select * from tool_servers where org_id = ? and removed_at is null").all(org) as Server[])
      .flatMap((s) => { const u = usesOf(s); return u && under(link, u.url) ? [{ s, u }] : []; })
      .sort((p, q) => q.u.url.pathname.length - p.u.url.pathname.length || p.s.name.localeCompare(q.s.name))[0];
    if (!hit) return no(c, "no connected tool reads this link", "not_found", 404);
    const run = sql().query("select source_id, run_id from runs where started_by = ? and coalesce(org_id, ?) = ? order by started_at desc limit 1").get(`queue:${item}`, org, org) as { source_id: string; run_id: string } | null;
    const r = await callFor(ctx, org, hit.s.id, hit.u.read.tool, { [hit.u.read.arg]: link.href }, run, undefined, item, true);
    // with no run record yet the item waits under the work item itself (no source), until noteItems finds its run
    const at = run ?? { source_id: "", run_id: `queue:${item}` };
    if (r.outcome === "allowed" && !sql().query("select link from tool_items where org_id = ? and source_id = ? and run_id = ? and server_id = ? and link = ?").get(org, at.source_id, at.run_id, hit.s.id, link.href)) {
      sql().query("insert into tool_items (org_id, source_id, run_id, server_id, link, at, noted_at) values (?, ?, ?, ?, ?, ?, null)").run(org, at.source_id, at.run_id, hit.s.id, link.href, new Date().toISOString());
    }
    return c.json({ outcome: r.outcome, text: r.text, say: r.say });
  });
}
