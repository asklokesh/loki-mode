// The Hub's door to a company's tool servers, behind the switch "tools". New file: nothing on the Hub held a customer's tool server. The client,
// the rule and the stand-in are loki-ts/src/integrations/tool_door.ts and tool_stand_in.ts. The key is read at call time, from the
// key store when a person pasted it here, else from the named environment variable, and never returned or logged. What a server answers is data: it is masked, returned as text and never obeyed.
//
//   GET    /v1/tools               servers, their tools and rules, calls of the last 7 days
//   GET    /v1/tools/allowed       a run token only: the tools whose rule is allow
//   PUT    /v1/tools               add or change one server (a person; another host needs yes)
//   PUT    /v1/tools/:id/rules     allow or refuse one tool
//   POST   /v1/tools/:id/test      list the server's tools and keep the result
//   DELETE /v1/tools/:id           remove (with ?forget=1 only the kept key is forgotten); POST /v1/tools/:id/restore brings it back
//   POST   /v1/tools/:id/call      a run token only (:id is the id or the name): the rule decides; a writing call is sent once (../tool_effects.ts)
//   POST   /v1/tools/calls/:id/decide  a person says whether an unsure call happened: { verdict: "done" | "not_done" }
//   GET    /v1/tools/calls?run=    the calls
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { linkLocal } from "../../../../../loki-ts/src/util/code_host.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { decide, mcpClient, type ServerTool, type ToolRule } from "../../../../../loki-ts/src/integrations/tool_door.ts";
import { STAND_IN_NAME } from "../../../../../loki-ts/src/integrations/tool_stand_in.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { readSecret, secretPlaceRefusal } from "../../db/people.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import { effectOf, forgetStatusTools, hasStatusReads, isOperation, keepResult, keepsResults, keptResult, operationId, release, setStatusTool, settle, statusSaid, statusTool, type Effect } from "../tool_effects.ts";
import { hubAddress } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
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

/** The person who runs this Hub: only they may point a server at this machine, name one of its secrets or hand over a key, or an admin of one organisation could read either. */
export function hubOwner(sqlite: Database): boolean {
  const a = currentActor();
  return !a || a.kind === "owner" || (a.kind === "user" && a.role === "owner" && a.orgId === (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id);
}

// The keys a person hands over on a page for the outside doors (chat, signal sources, tool servers): one document of the key store, { NAME: value }, read
// before the environment variable of the same name. A value is never answered, logged, audited or put in an error.
const KEPT = "doors/keys.key";
function keptKeys(): Record<string, string> {
  const doc = secretStore(process.env).read(KEPT);
  return doc ? (JSON.parse(doc) as Record<string, string>) : {};
}
export const keyKept = (name: string): boolean => { try { return Object.hasOwn(keptKeys(), name); } catch { return false; } };
/** Keeps a key under this name, or forgets it (null). Null when done, else the sentence that says why not. */
export function keepKey(name: string, value: string | null): string | null {
  try {
    const { [name]: _, ...rest } = keptKeys();
    secretStore(process.env).write(KEPT, `${JSON.stringify(value === null ? rest : { ...rest, [name]: value })}\n`);
    return null;
  } catch (e) {
    const why = e instanceof SyntaxError ? "the file of kept keys cannot be read" : (e as Error).message;
    return `The key could not be ${value === null ? "forgotten" : "kept"}: ${redactSecrets(value ? why.split(value).join("[kept]") : why).slice(0, 200)}`;
  }
}
/** The key a door uses now: the one kept here under name (else the name in ref), else the secret at ref; undefined when there is none. */
export function doorKey(ref: string | null, name: string = ref?.replace(/^env:/, "") ?? ""): string | undefined {
  try { const kept = keptKeys(); if (Object.hasOwn(kept, name)) return kept[name]; } catch { /* the store cannot be read: the environment is left */ }
  try { return readSecret(ref); } catch { return undefined; }
}
/** A key as a person pastes it: one line of text. */
export function keyValue(v: unknown): { value: string } | { no: string } {
  const value = typeof v === "string" ? v.trim() : "";
  return !value || value.length > 8000 || /[\u0000-\u001f\u007f]/.test(value) ? { no: "paste the key: one line of text, up to 8000 characters" } : { value };
}
/** Who may hand over or forget a key, and over what: the owner of this Hub, on its own computer or over https, from the Hub's own page. */
export function keyGate(ctx: RouteCtx, c: Context): Response | null {
  const no = (error: string, code: string) => c.json({ error, code }, 403);
  if (!hubOwner(ctx.sqlite!)) return no("Only the owner of this Hub hands over or forgets a key.", "owner_only");
  if (!sameOrigin(c)) return no("origin not allowed", "refused");
  if (!ctx.local(c) && !(ctx.secure ? ctx.secure(c) : hubAddress(ctx, c).url.startsWith("https://"))) return no("A key is handed over on the Hub's own computer or over https, so that nobody on the way can read it.", "not_private");
  return null;
}

/** The operations this process is sending now: no status read and no person settles one of these as not done. */
const sending = new Set<string>();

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
  const mayChange = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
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
    const key = doorKey(s.key_ref) ?? null;
    return s.key_ref && key === null ? { no: `The Hub has no key for ${s.name}. Save the server again with its key.` } : { key };
  };

  const answer = (c: Context, say?: string) => {
    const org = orgNow(), since = new Date(Date.now() - 7 * DAY).toISOString();
    const rows = sqlite().query("select * from tool_servers where org_id = ? order by name").all(org) as Server[];
    const servers = rows.map((s) => {
      const t = testOf(s.last_test), rules = rulesOf(s.id);
      const known = new Map((t?.tools ?? []).map((x) => [x.name, x.description]));
      for (const tool of Object.keys(rules)) if (!known.has(tool)) known.set(tool, "");
      return {
        id: s.id, name: s.name, address: s.address, key_ref: s.key_ref, key_kept: !!s.key_ref && keyKept(s.key_ref.slice(4)), removed: s.removed_at !== null, last_test: t?.say ?? null, mark: s.real_at ? `real, tested ${s.real_at.slice(0, 10)}` : "not connected yet",
        tools: [...known].map(([name, description]) => ({ name, description, rule: decide(rules, name), status_tool: statusTool(sqlite(), s.id, name) })),
        calls_7d: sqlite().query("select id from tool_calls where server_id = ? and at >= ?").all(s.id, since).length,
      };
    });
    const live = servers.filter((s) => !s.removed).length;
    return c.json({ servers, say: say ?? (live ? `${live} tool server${live === 1 ? "" : "s"}; a tool with no rule is refused.` : "No tool server has been added."), can: { change: mayChange() } });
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
    // a key pasted here is kept on the Hub under a name made for this server; else the name of an environment variable is given
    const pasted = b["key"] === undefined || b["key"] === "" ? null : keyValue(b["key"]), orgHere = orgNow();
    if (pasted) { const g = keyGate(ctx, c); if (g) return g; if ("no" in pasted) return no(c, pasted.no, "bad_key", 400); }
    const k = keyRef(pasted ? `TOOL_${createHash("sha256").update(JSON.stringify([orgHere, name])).digest("hex").slice(0, 12).toUpperCase()}_KEY` : b["key_ref"]);
    if ("no" in k) return no(c, k.no, "bad_key_ref", 400);
    if ((k.ref || loopback(url.hostname)) && !hubOwner(sqlite())) return no(c, "Only the owner of this Hub names one of its secrets or a server on this machine.", "owner_only", 403);
    if (k.ref && url.protocol === "http:" && !loopback(url.hostname)) return no(c, "a key is sent over https only, except to this machine", "bad_address", 400);
    if (!loopback(url.hostname) && b["yes"] !== true) return c.json({ error: `this server is on another host: ${url.host}`, say: `This server is on another host: ${url.host}. Calls and the key go there. Say yes to save it.`, code: "confirm_host", host: url.host }, 409);
    if (pasted && "value" in pasted && k.ref) { const why = keepKey(k.ref.slice(4), pasted.value); if (why) return no(c, why, "not_kept", 409); }
    const org = orgHere, at = new Date().toISOString();
    const have = sqlite().query("select * from tool_servers where org_id = ? and name = ?").get(org, name) as Server | null;
    if (have) {
      // rules and the kept test belong to the server they were made for
      const moved = have.address !== url.href;
      if (moved) { sqlite().query("delete from tool_rules where server_id = ?").run(have.id); forgetStatusTools(sqlite(), have.id); }
      sqlite().query("update tool_servers set address = ?, key_ref = ?, removed_at = null, last_test = ?, real_at = ? where id = ?").run(url.href, k.ref, moved ? null : have.last_test, moved ? null : have.real_at, have.id);
    } else sqlite().query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, removed_at, last_test) values (?, ?, ?, ?, ?, ?, ?, null, null)").run(randomBytes(8).toString("hex"), org, name, url.href, k.ref, actorLabel(), at);
    record("tool.add", name, "ok", org);
    return answer(c, `Saved ${name} at ${url.host}. ${k.ref ? `The key stays on the Hub.` : "No key is sent."}`);
  });

  app.delete("/v1/tools/:id", (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s) return no(c, "no such tool server", "not_found", 404);
    if (c.req.query("forget") === "1") {
      const g = keyGate(ctx, c), why = g ? null : keepKey((s.key_ref ?? "").slice(4), null);
      if (g) return g;
      if (why) return no(c, why, "not_kept", 409);
      record("tool.key.forget", s.name, "ok", org);
      return answer(c, `The key of ${s.name} is forgotten.`);
    }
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
    // status_tool: the tool that says what happened to an operation of this one; null takes it away, leaving it out keeps it
    const status = b?.["status_tool"];
    if (status !== undefined) {
      if (status !== null && (typeof status !== "string" || !status || status.length > 200 || status === tool)) return no(c, "status_tool is the name of another tool, or null", "bad_body", 400);
      if (!hasStatusReads(sqlite())) return no(c, "A status read is not available on this Hub yet.", "not_available", 409);
      setStatusTool(sqlite(), s.id, tool, status, actorLabel());
    }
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
    const trace = traceOfAct(b["trace_id"], randomBytes(8).toString("hex")), args = b["args"] ?? {};
    const note = (result: string, more: Record<string, unknown> = {}): void => { audit(db, { kind: "tool.call", target: `${s.name}/${tool}`, result, org, detail: JSON.stringify({ goal: run?.goal_id ?? null, work, run: run?.run_id ?? null, session: null, trace_id: trace, ...more }) }); };
    const add = (id: string, outcome: string, at: string): boolean => !!sqlite().query("insert into tool_calls (id, org_id, server_id, tool, outcome, ms, source_id, run_id, session, work, goal, trace_id, at) values (?, ?, ?, ?, ?, null, ?, ?, null, ?, ?, ?, ?) on conflict (id) do nothing")
      .run(id, org, s.id, tool, outcome, run?.source_id ?? null, run?.run_id ?? null, work, run?.goal_id ?? null, trace, at).changes;
    const reply = (outcome: string, text: string, say: string) => c.json({ outcome, text, say, can: {} });

    if (decide(rulesOf(s.id), tool) !== "allow") {
      add(randomBytes(8).toString("hex"), "refused", new Date().toISOString());
      note("refused");
      return reply("refused", "", `${tool} on ${s.name} is refused: no rule allows it.`);
    }
    const k = keyOf(s);
    if ("no" in k) {
      add(randomBytes(8).toString("hex"), "failed", new Date().toISOString());
      note("failed");
      return reply("failed", "", k.no);
    }
    const clean = (v: string): string => maskForModel(k.key ? v.split(k.key).join("[hidden]") : v);
    // sent once only where the last test recorded annotations that do not say read only, or a person named its status read
    const writes = testOf(s.last_test)?.tools.find((t) => t.name === tool)?.readOnly === false || statusTool(sqlite(), s.id, tool) !== null;
    const id = writes ? operationId(org, s.id, tool, item, args) : randomBytes(8).toString("hex");

    let had: Effect | null = writes ? effectOf(sqlite(), org, id) : null;
    // the status read, before anything is sent again
    const status = had?.outcome === "unsure" && !sending.has(id) ? statusTool(sqlite(), s.id, tool) : null;
    if (had && status && decide(rulesOf(s.id), status) === "allow") {
      const r = await mcpClient().call(s.address, k.key, status, { operation_id: id, tool, arguments: args });
      const said = r.ok ? statusSaid(r.value.text) : null;
      audit(db, { kind: "tool.status_read", target: `${s.name}/${tool}`, result: said ?? "unknown", org, detail: JSON.stringify({ goal: run?.goal_id ?? null, work, run: run?.run_id ?? null, session: null, trace_id: trace, operation: id, status_tool: status }) });
      // "not done" frees the call only once its send is over (ms is set): an unfinished send on another Hub could still arrive
      if (said === "done") settle(sqlite(), had, "allowed", had.ms);
      else if (said === "not_done" && had.ms !== null) release(sqlite(), had, had.ms);
      had = effectOf(sqlite(), org, id);
    }

    const at = new Date().toISOString();
    // the row is written before the call, so a Hub that stops halfway still shows that the tool was called; for a writing tool it stays unsure
    if (had || !add(id, writes ? "unsure" : "failed", at)) {
      const e = had ?? effectOf(sqlite(), org, id);
      if (!e || e.outcome === "unsure") {
        note("unsure", { operation: id, sent: false });
        return reply("unsure", "", `${tool} on ${s.name} was not sent: an earlier call with the same arguments may or may not have happened. A person decides it (call ${id}).`);
      }
      const kept = keptResult(sqlite(), org, id);
      note("replayed", { operation: id, outcome: e.outcome });
      const missing = kept !== null ? "" : keepsResults(sqlite()) ? " Its answer was not kept." : " Its answer is not available: this Hub does not keep tool answers yet.";
      const done = `${tool} on ${s.name} was already done with the same arguments; it was not sent again.${missing}`;
      // the agent reads only the text of a done call, so a missing answer is said there and never shown as an empty success
      if (e.outcome === "allowed") return reply("allowed", kept ?? done, done);
      return reply("failed", "", `${tool} on ${s.name} already failed with the same arguments; it was not sent again. ${kept ?? missing.trim()}`);
    }

    const row: Effect = { id, outcome: "unsure", ms: null, at };
    if (writes) sending.add(id);
    try {
      const t0 = Date.now(), r = await mcpClient().call(s.address, k.key, tool, args, writes ? id : undefined);
      const ms = Date.now() - t0;
      const why = r.ok ? "" : clean(r.reason).slice(0, 500);
      const outcome = r.ok ? "allowed" : writes && r.unsure ? "unsure" : "failed";
      if (!writes || r.ok || r.unsure) {
        settle(sqlite(), row, outcome, ms);
        if (writes && outcome !== "unsure") keepResult(sqlite(), org, id, r.ok ? clean(r.value.text) : why);
      } else release(sqlite(), row, ms); // an error answer, or it did not reach the tool: the same call may be sent again
      note(outcome, writes ? { operation: id } : {});
      if (r.ok) return reply(outcome, clean(r.value.text), `${tool} on ${s.name} answered.`);
      return reply(outcome, "", outcome === "unsure"
        ? `${tool} on ${s.name} may or may not have happened: ${why} It is not sent again until a status read or a person says what happened (call ${id}).`
        : `${tool} on ${s.name} failed: ${why}`);
    } finally { sending.delete(id); }
  });

  // what happened to an unsure call, said by a person: never by a run, a worker, a service or an agent
  app.post("/v1/tools/calls/:id/decide", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const b = await body(c), verdict = b?.["verdict"];
    if (verdict !== "done" && verdict !== "not_done") return no(c, "send verdict (done or not_done)", "bad_body", 400);
    const org = orgNow(), id = c.req.param("id"), e = isOperation(id) ? effectOf(sqlite(), org, id) : null;
    if (!e) return no(c, "no such call", "not_found", 404);
    if (e.outcome !== "unsure") return no(c, "This call is not waiting for a decision.", "not_unsure", 409);
    if (sending.has(id)) return no(c, "This call is still being sent.", "still_sending", 409);
    if (verdict === "done") settle(sqlite(), e, "allowed", e.ms);
    else if (!release(sqlite(), e, e.ms)) return no(c, "This call changed while you decided. Read it again.", "not_unsure", 409);
    record("tool.decide", id, verdict, org);
    return c.json({ outcome: verdict === "done" ? "allowed" : "failed", say: verdict === "done" ? "Recorded as done. It is not sent again." : "Recorded as not done. The same call may be sent again.", can: {} });
  });
}
