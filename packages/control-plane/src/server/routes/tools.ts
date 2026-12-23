// The Hub's door to a company's tool servers, behind the switch "tools". New file: nothing on the Hub held a customer's tool server. The client,
// the rule and the stand-in are loki-ts/src/integrations/tool_door.ts and tool_stand_in.ts. The key is read by name at call time and never
// stored, returned or logged. What a server answers is data: it is masked, returned as text and never obeyed.
//
//   GET    /v1/tools               servers, their tools and rules, calls of the last 7 days
//   GET    /v1/tools/allowed       a run token only: the tools whose rule is allow
//   PUT    /v1/tools               add or change one server (a person; another host needs yes)
//   PUT    /v1/tools/:id/rules     allow or refuse one tool
//   POST   /v1/tools/:id/test      list the server's tools and keep the result
//   DELETE /v1/tools/:id           remove; POST /v1/tools/:id/restore brings it back
//   POST   /v1/tools/:id/call      a run token only (:id is the id or the name): the rule decides
//   GET    /v1/tools/calls?run=    the calls
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { linkLocal } from "../../../../../loki-ts/src/util/code_host.ts";
import { maskForModel } from "../../../../../loki-ts/src/util/redact.ts";
import { decide, mcpClient, type ServerTool, type ToolRule } from "../../../../../loki-ts/src/integrations/tool_door.ts";
import { STAND_IN_NAME } from "../../../../../loki-ts/src/integrations/tool_stand_in.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { readSecret, secretPlaceRefusal } from "../../db/people.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { switchOn } from "./switches.ts";

interface Server { id: string; org_id: string; name: string; address: string; key_ref: string | null; removed_at: string | null; last_test: string | null; real_at: string | null }
interface Test { say: string; mark: "stand-in" | "real"; tools: ServerTool[] }
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DAY = 86_400_000;
const testOf = (s: string | null): Test | null => { try { return s ? (JSON.parse(s) as Test) : null; } catch { return null; } };
const loopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\./.test(host);

/** The name of a secret as readSecret takes it, or the sentence that refuses it. Only an environment name, and never one of Loki's own or a code host's. */
export function keyRef(v: unknown): { ref: string | null } | { no: string } {
  if (v === undefined || v === null || v === "") return { ref: null };
  if (typeof v !== "string") return { no: "key_ref is the name of a secret" };
  const ref = v.startsWith("env:") ? v : `env:${v}`, name = ref.slice(4);
  if (/^(LOKI_|GH_|GITHUB_)/i.test(name)) return { no: `${name} is Loki's own or the code host's key and is not sent to a tool server` };
  const no = secretPlaceRefusal(ref);
  return no ? { no } : { ref };
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = (): Database => ctx.sqlite!;
  const ownerOrg = (): string => (sqlite().query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  const orgNow = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner" && "item" in a && typeof a.item === "string") return (sqlite().query("select org_id o from queue_items where id = ?").get(a.item) as { o: string | null } | null)?.o ?? ownerOrg();
    return a && a.kind !== "owner" ? a.orgId : (viewOf(a)?.orgs[0] ?? ownerOrg());
  };
  const no = (c: Context, error: string, code: string, status: 400 | 403 | 404 | 409 | 502) => c.json({ error, code, say: error }, status);
  const off = (c: Context): Response | null => (ctx.sqlite && switchOn(ctx.sqlite, orgNow(), "tools") ? null : no(c, "Company tools are turned off; an administrator can turn them on in Settings.", "off", 404));
  const personOnly = (c: Context): Response | null => (currentActor()?.kind === "service" ? no(c, "Only a person can do this.", "person_only", 403) : null);
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
  };
  const serverOf = (org: string, id: string): Server | null => sqlite().query("select * from tool_servers where org_id = ? and id = ?").get(org, id) as Server | null;
  const rulesOf = (serverId: string): Record<string, ToolRule> => Object.fromEntries((sqlite().query("select tool, rule from tool_rules where server_id = ?").all(serverId) as { tool: string; rule: ToolRule }[]).map((r) => [r.tool, r.rule]));
  const record = (kind: string, target: string, result: string, org: string, more: Record<string, unknown> = {}): void => {
    audit(db, { kind, target, result, org, detail: JSON.stringify({ goal: null, work: null, run: null, session: null, trace_id: traceOfAct(null, `${kind}:${target}:${Date.now()}`), ...more }) });
  };
  const runItem = (): string | null => {
    const a = currentActor();
    return a && a.kind === "service" && a.label.startsWith("run:") && "item" in a && typeof a.item === "string" ? a.item : null;
  };
  const keyOf = (s: Server): { key: string | null } | { no: string } => {
    try { return { key: readSecret(s.key_ref) ?? null }; } catch { return { no: `The Hub has no secret at ${s.key_ref}.` }; }
  };

  const answer = (c: Context, say?: string) => {
    const org = orgNow(), since = new Date(Date.now() - 7 * DAY).toISOString();
    const rows = sqlite().query("select * from tool_servers where org_id = ? order by name").all(org) as Server[];
    const servers = rows.map((s) => {
      const t = testOf(s.last_test), rules = rulesOf(s.id);
      const known = new Map((t?.tools ?? []).map((x) => [x.name, x.description]));
      for (const tool of Object.keys(rules)) if (!known.has(tool)) known.set(tool, "");
      return {
        id: s.id, name: s.name, address: s.address, key_ref: s.key_ref, removed: s.removed_at !== null, last_test: t?.say ?? null, mark: s.real_at ? `real, tested ${s.real_at.slice(0, 10)}` : "not connected yet",
        tools: [...known].map(([name, description]) => ({ name, description, rule: decide(rules, name) })),
        calls_7d: sqlite().query("select id from tool_calls where server_id = ? and at >= ?").all(s.id, since).length,
      };
    });
    const live = servers.filter((s) => !s.removed).length;
    return c.json({ servers, say: say ?? (live ? `${live} tool server${live === 1 ? "" : "s"}; a tool with no rule is refused.` : "No tool server has been added."), can: { change: currentActor()?.kind !== "service" } });
  };

  app.get("/v1/tools", (c) => off(c) ?? answer(c));

  app.get("/v1/tools/allowed", (c) => {
    const x = off(c);
    if (x) return x;
    if (!runItem()) return no(c, "The allowed tools are listed for a run, with its run token.", "run_token_only", 403);
    const rows = sqlite().query("select * from tool_servers where org_id = ? and removed_at is null order by name").all(orgNow()) as Server[];
    const tools = rows.flatMap((s) => {
      const listed = new Map((testOf(s.last_test)?.tools ?? []).map((t) => [t.name, t]));
      return Object.entries(rulesOf(s.id)).filter(([, rule]) => rule === "allow").map(([name]) => {
        const t = listed.get(name);
        // a server's words and its schema are data that leaves for a model
        let schema: unknown;
        try { schema = t?.inputSchema ? JSON.parse(maskForModel(JSON.stringify(t.inputSchema))) : undefined; } catch { schema = undefined; }
        return { server_id: s.id, server: s.name, name, description: maskForModel(t?.description ?? ""), ...(schema ? { input_schema: schema } : {}) };
      });
    });
    return c.json({ tools });
  });

  app.get("/v1/tools/calls", (c) => {
    const x = off(c);
    if (x) return x;
    const run = c.req.query("run");
    const calls = sqlite().query(`select t.id, s.name server, t.tool, t.outcome, t.ms, t.at, t.run_id from tool_calls t join tool_servers s on s.id = t.server_id where t.org_id = ?${run ? " and t.run_id = ?" : ""} order by t.at desc limit 200`).all(...(run ? [orgNow(), run] : [orgNow()]));
    return c.json({ calls, say: calls.length ? `${calls.length} tool call${calls.length === 1 ? "" : "s"}.` : "No tool was called." });
  });

  app.put("/v1/tools", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const b = await body(c);
    const name = typeof b?.["name"] === "string" && NAME.test(b["name"]) ? b["name"] : null;
    if (!b || !name) return no(c, "name is 1 to 64 letters, digits, dots, dashes or underscores", "bad_body", 400);
    let url: URL;
    try { url = new URL(String(b["address"] ?? "")); } catch { return no(c, "address is an http or https URL", "bad_address", 400); }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search) return no(c, "address is an http or https URL with no user name, password or query", "bad_address", 400);
    if (linkLocal(url.host)) return no(c, "this address is not one a tool server can have", "bad_address", 400);
    const k = keyRef(b["key_ref"]);
    if ("no" in k) return no(c, k.no, "bad_key_ref", 400);
    if (k.ref && url.protocol === "http:" && !loopback(url.hostname)) return no(c, "a key is sent over https only, except to this machine", "bad_address", 400);
    if (!loopback(url.hostname) && b["yes"] !== true) return c.json({ error: `this server is on another host: ${url.host}`, say: `This server is on another host: ${url.host}. Calls and the key go there. Say yes to save it.`, code: "confirm_host", host: url.host }, 409);
    const org = orgNow(), at = new Date().toISOString();
    const have = sqlite().query("select * from tool_servers where org_id = ? and name = ?").get(org, name) as Server | null;
    if (have) {
      // rules and the kept test belong to the server they were made for
      const moved = have.address !== url.href;
      if (moved) sqlite().query("delete from tool_rules where server_id = ?").run(have.id);
      sqlite().query("update tool_servers set address = ?, key_ref = ?, removed_at = null, last_test = ?, real_at = ? where id = ?").run(url.href, k.ref, moved ? null : have.last_test, moved ? null : have.real_at, have.id);
    } else sqlite().query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, removed_at, last_test) values (?, ?, ?, ?, ?, ?, ?, null, null)").run(randomBytes(8).toString("hex"), org, name, url.href, k.ref, actorLabel(), at);
    record("tool.add", name, "ok", org);
    return answer(c, `Saved ${name} at ${url.host}. ${k.ref ? `The key stays on the Hub at ${k.ref}.` : "No key is sent."}`);
  });

  app.delete("/v1/tools/:id", (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s) return no(c, "no such tool server", "not_found", 404);
    sqlite().query("update tool_servers set removed_at = ? where id = ?").run(new Date().toISOString(), s.id);
    record("tool.remove", s.name, "ok", org);
    return answer(c, `Removed ${s.name}. It can be restored.`);
  });

  app.post("/v1/tools/:id/restore", (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s) return no(c, "no such tool server", "not_found", 404);
    sqlite().query("update tool_servers set removed_at = null where id = ?").run(s.id);
    record("tool.add", s.name, "restored", org);
    return answer(c, `Restored ${s.name}.`);
  });

  app.put("/v1/tools/:id/rules", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const b = await body(c), tool = b?.["tool"], rule = b?.["rule"];
    if (typeof tool !== "string" || !tool || tool.length > 200 || (rule !== "allow" && rule !== "refuse")) return no(c, "send tool and rule (allow or refuse)", "bad_body", 400);
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s || s.removed_at) return no(c, "no such tool server", "not_found", 404);
    sqlite().query("insert into tool_rules (server_id, tool, rule, by, at) values (?, ?, ?, ?, ?) on conflict (server_id, tool) do update set rule = excluded.rule, by = excluded.by, at = excluded.at").run(s.id, tool, rule, actorLabel(), new Date().toISOString());
    record("tool.rule", `${s.name}/${tool}`, rule, org);
    return answer(c, `${tool} on ${s.name} is now ${rule === "allow" ? "allowed" : "refused"}.`);
  });

  app.post("/v1/tools/:id/test", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s || s.removed_at) return no(c, "no such tool server", "not_found", 404);
    const k = keyOf(s);
    if ("no" in k) return no(c, k.no, "no_secret", 409);
    let serverName = "";
    const r = await mcpClient({ seen: (n) => { serverName = n; } }).listTools(s.address, k.key);
    const mark = serverName === STAND_IN_NAME ? "stand-in" as const : "real" as const;
    const say = r.ok ? `${r.value.length} tool${r.value.length === 1 ? "" : "s"} listed by ${mark === "stand-in" ? "the stand-in" : "the server"}.` : `The test failed: ${maskForModel(k.key ? r.reason.split(k.key).join("[hidden]") : r.reason).slice(0, 300)}`;
    const tools = r.ok ? r.value : (testOf(s.last_test)?.tools ?? []);
    sqlite().query("update tool_servers set last_test = ? where id = ?").run(JSON.stringify({ say, mark, tools } satisfies Test), s.id);
    // real: only a test that listed the tools of a server that is not the stand-in; a failed test keeps the date of the last good one
    if (r.ok) sqlite().query("update tool_servers set real_at = ? where id = ?").run(mark === "real" ? new Date().toISOString() : null, s.id);
    record("tool.test", s.name, r.ok ? "ok" : "failed", org);
    return answer(c, say);
  });

  // the one route made for a run token: a session calls a tool and never holds the key
  app.post("/v1/tools/:id/call", async (c) => {
    const x = off(c);
    if (x) return x;
    const item = runItem();
    if (!item) return no(c, "A tool is called by a run, with its run token.", "run_token_only", 403);
    const b = await body(c), tool = b?.["tool"];
    if (!b || typeof tool !== "string" || !tool || tool.length > 200) return no(c, "send tool and args", "bad_body", 400);
    const org = orgNow(), key = c.req.param("id");
    const s = sqlite().query("select * from tool_servers where org_id = ? and (id = ? or name = ?) and removed_at is null").get(org, key, key) as Server | null;
    if (!s) return no(c, "no such tool server", "not_found", 404);
    const run = sqlite().query("select source_id, run_id, goal_id from runs where started_by = ? and coalesce(org_id, ?) = ? order by started_at desc limit 1").get(`queue:${item}`, org, org) as { source_id: string; run_id: string; goal_id: string | null } | null;
    const work = run ? (sqlite().query("select work_id from work_runs where source_id = ? and run_id = ?").get(run.source_id, run.run_id) as { work_id: string } | null)?.work_id ?? null : null;
    const id = randomBytes(8).toString("hex"), trace = traceOfAct(b["trace_id"], id);
    let outcome: "allowed" | "refused" | "failed" = "refused", ms: number | null = null, text = "", say = `${tool} on ${s.name} is refused: no rule allows it.`;
    if (decide(rulesOf(s.id), tool) === "allow") {
      const k = keyOf(s);
      if ("no" in k) { outcome = "failed"; say = k.no; }
      else {
        const t0 = Date.now(), r = await mcpClient().call(s.address, k.key, tool, b["args"] ?? {});
        ms = Date.now() - t0;
        const clean = (v: string): string => maskForModel(k.key ? v.split(k.key).join("[hidden]") : v);
        if (r.ok) { outcome = "allowed"; text = clean(r.value.text); say = `${tool} on ${s.name} answered.`; }
        else { outcome = "failed"; say = `${tool} on ${s.name} failed: ${clean(r.reason).slice(0, 500)}`; }
      }
    }
    sqlite().query("insert into tool_calls (id, org_id, server_id, tool, outcome, ms, source_id, run_id, session, work, goal, trace_id, at) values (?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?)")
      .run(id, org, s.id, tool, outcome, ms, run?.source_id ?? null, run?.run_id ?? null, work, run?.goal_id ?? null, trace, new Date().toISOString());
    audit(db, { kind: "tool.call", target: `${s.name}/${tool}`, result: outcome, org, detail: JSON.stringify({ goal: run?.goal_id ?? null, work, run: run?.run_id ?? null, session: null, trace_id: trace }) });
    return c.json({ outcome, text, say, can: {} });
  });
}
