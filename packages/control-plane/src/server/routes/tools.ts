// The Hub's door to a company's tool servers, behind the switch "tools". New file: nothing on the Hub held a customer's tool server. The client,
// the rule and the stand-in are loki-ts/src/integrations/tool_door.ts and tool_stand_in.ts, the known services tool_catalog.ts. The sign-in headers are
// made at call time (tool_connect.ts); a key or client pasted here is sealed (db/tool_tokens.ts) and never returned or logged. What a server answers is
// data: it is masked, returned as text and never obeyed. A tool is offered only when allowed, unchanged since a person allowed it, and read-only or
// on a server whose writes a person turned on.
//
//   GET    /v1/tools               the catalog, servers, their tools and rules, calls of the last 7 days
//   GET    /v1/tools/allowed       a run token only: the tools a run is offered (?fresh=1 also lists every server again, without waiting)
//   PUT    /v1/tools               add or change one server (a person; another host needs yes)
//   PUT    /v1/tools/:id/rules     allow or refuse one tool, approve its changed description (seen: its held_mark), or turn the server's writes on or off
//   POST   /v1/tools/:id/test      list the server's tools and keep the result
//   DELETE /v1/tools/:id           remove (with ?forget=1 only the kept key is forgotten); POST /v1/tools/:id/restore brings it back
//   POST   /v1/tools/:id/call      a run token only (:id is the id or the name): the rule decides; a writing call is sent once (../tool_effects.ts)
//   POST   /v1/tools/calls/:id/decide  a person says whether an unsure call happened: { verdict: "done" | "not_done" }, and confirm_unfinished: true
//                                      with "not_done" when no end of the send is recorded
//   GET    /v1/tools/calls?run=    the calls
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { addressOf, catalog, issuerOf } from "../../../../../loki-ts/src/integrations/tool_catalog.ts";
import { linkLocal } from "../../../../../loki-ts/src/util/code_host.ts";
import { maskForModel, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { mcpClient, toolMark, type ServerTool, type ToolRule } from "../../../../../loki-ts/src/integrations/tool_door.ts";
import { STAND_IN_NAME } from "../../../../../loki-ts/src/integrations/tool_stand_in.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { readSecret, secretPlaceRefusal } from "../../db/people.ts";
import { dropToken, readToken, writeToken } from "../../db/tool_tokens.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor, viewOf } from "../auth.ts";
import { effectOf, forgetStatusTools, hasStatusReads, isOperation, keepResult, keepsResults, keptResult, operationId, release, setStatusTool, settle, statusSaid, statusTool, type Effect } from "../tool_effects.ts";
import { hubAddress } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
import { switchOn } from "./switches.ts";
import { headersFor } from "./tool_connect.ts";

interface Server { id: string; org_id: string; name: string; address: string; key_ref: string | null; removed_at: string | null; last_test: string | null; real_at: string | null; catalog: string | null; fields: string | null; writes: number | null; state: string | null; uses: unknown }
interface Approved { mark: string; description: string; inputSchema?: Record<string, unknown> }
interface Rule { rule: ToolRule; seen: Approved | null }
interface Test { say: string; mark: "stand-in" | "real"; tools: ServerTool[] }
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DAY = 86_400_000;
const TODO: Record<string, string> = { not_signed_in: "Sign in again, or save its key.", not_reachable: "Check the address and that the server is running, then test it.", not_tested: "Test it." };
const testOf = (s: string | null): Test | null => { try { return s ? (JSON.parse(s) as Test) : null; } catch { return null; } };
/** This machine, for a hostname as URL writes it: 127.0.0.0/8, 0.0.0.0/8, ::1, ::, their IPv4-mapped forms and localhost, with or without a last dot. */
const loopback = (host: string): boolean => {
  const h = host.replace(/\.$/, "");
  return /^(.+\.)?localhost$/.test(h) || h === "[::1]" || h === "[::]" || /^(127|0)(\.\d+){3}$/.test(h) || /^\[::ffff:(7f[0-9a-f]{2}|[0-9a-f]{1,2}):/.test(h);
};

/** The key_ref of a server with no catalog entry whose sign-in a person forgot: nothing is sent to it until the server is saved again. */
export const FORGOTTEN = "none:forgotten";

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
export const sending = new Set<string>();
// The key_ref of a server whose key or client was pasted on a page: a mark, not an environment variable.
const MADE = /^env:TOOL_[0-9A-F]{12}_KEY$/;
const rowOf = (id: string | null) => (id ? catalog().find((r) => r.id === id) : undefined);
const listedOf = (s: Server): Map<string, ServerTool> => new Map((testOf(s.last_test)?.tools ?? []).map((t) => [t.name, t]));
const approvedOf = (t: ServerTool): string => JSON.stringify({ mark: toolMark(t), description: t.description, inputSchema: t.inputSchema } satisfies Approved);
const held = (r: Rule | undefined, t: ServerTool | undefined): boolean => !!r?.seen && !!t && toolMark(t) !== r.seen.mark;
// a tool that left the list cannot be compared with what was allowed, so leaving the list does not end a hold
const gone = (r: Rule | undefined, t: ServerTool | undefined): boolean => !!r?.seen && !t;

/** The server's rules, each with the description it was allowed with. A rule without one takes the kept list's, once. */
function rulesOf(sqlite: Database, s: Server): Map<string, Rule> {
  const listed = listedOf(s);
  const rows = sqlite.query("select tool, rule, seen from tool_rules where server_id = ?").all(s.id) as { tool: string; rule: ToolRule; seen: string | null }[];
  return new Map(rows.map((r) => {
    let seen = r.seen;
    const t = listed.get(r.tool);
    if (!seen && t) sqlite.query("update tool_rules set seen = ? where server_id = ? and tool = ? and seen is null").run((seen = approvedOf(t)), s.id, r.tool);
    let parsed: Approved | null = null;
    try { parsed = seen ? (JSON.parse(seen) as Approved) : null; } catch { parsed = { mark: "", description: "" }; } // unreadable: held once the tool is listed
    return [r.tool, { rule: r.rule, seen: parsed }];
  }));
}

/** The address and sign-in headers of a server, and the function that takes them out of any text before it leaves. */
async function connect(sqlite: Database, org: string, s: Server): Promise<{ address: string; headers: Record<string, string>; hide: (v: string) => string; clean: (v: string) => string } | { no: string; state?: "not_reachable" }> {
  try {
    // a key handed over before keys were sealed moves to the sealed store on first use
    const name = s.key_ref && MADE.test(s.key_ref) ? s.key_ref.slice(4) : "";
    if (name && keyKept(name)) {
      await writeToken(sqlite, org, s.id, { kind: "key", access: doorKey(s.key_ref, name)!, scheme: rowOf(s.catalog)?.key || "Bearer", address: s.address }, null);
      keepKey(name, null);
    }
    const a = await headersFor(sqlite, s);
    if ("no" in a) return a;
    // as mcpClient does: the read-only header's "true" is no secret, and hiding it would damage what the server says
    const secrets = Object.entries(a.headers).flatMap(([n, v]) => (n.toLowerCase() === "authorization" ? [v, v.slice(v.indexOf(" ") + 1)] : v.length >= 8 ? [v] : [])).filter(Boolean);
    const hide = (v: string): string => secrets.reduce((t, k) => t.split(k).join("[hidden]"), v);
    return { address: a.address, headers: a.headers, hide, clean: (v) => maskForModel(hide(v)) };
  } catch {
    return { no: `The Hub could not read the sign-in for ${s.name}. Save the server again with its key.` };
  }
}
const setState = (sqlite: Database, id: string, state: string): void => { sqlite.query("update tool_servers set state = ? where id = ?").run(state, id); };

/** Lists a server's tools again and keeps the result. real: a person's test, which alone dates the server as really connected. */
async function relist(sqlite: Database, org: string, s: Server, real: boolean): Promise<{ ok: boolean; say: string } | { no: string }> {
  rulesOf(sqlite, s); // a rule without a description takes it from the list this one replaces
  const a = await connect(sqlite, org, s);
  if ("no" in a) { setState(sqlite, s.id, a.state ?? "not_signed_in"); return a; }
  let serverName = "";
  const r = await mcpClient({ seen: (n) => { serverName = n; } }).listTools(a.address, null, a.headers);
  const mark = serverName === STAND_IN_NAME ? "stand-in" as const : "real" as const;
  const say = r.ok ? `${r.value.length} tool${r.value.length === 1 ? "" : "s"} listed by ${mark === "stand-in" ? "the stand-in" : "the server"}.` : `The test failed: ${a.clean(r.reason).slice(0, 300)}`;
  // a server that repeats the sign-in it was sent does not get it kept or shown
  const tools = r.ok
    ? r.value.filter((t) => a.hide(t.name) === t.name).map((t) => ({ ...t, description: a.hide(t.description), inputSchema: t.inputSchema && (JSON.parse(JSON.stringify(t.inputSchema), (_k, v) => (typeof v === "string" ? a.hide(v) : v)) as Record<string, unknown>) }))
    : (testOf(s.last_test)?.tools ?? []);
  sqlite.query("update tool_servers set last_test = ? where id = ?").run(JSON.stringify({ say, mark, tools } satisfies Test), s.id);
  setState(sqlite, s.id, r.ok ? "working" : (r.state ?? "not_tested"));
  // real: only a test that listed the tools of a server that is not the stand-in; a failed test keeps the date of the last good one
  if (real && r.ok) sqlite.query("update tool_servers set real_at = ? where id = ?").run(mark === "real" ? new Date().toISOString() : null, s.id);
  return { ok: r.ok, say };
}

// the latest background listing of each server: a call to that server is decided after it, on what it found
const refreshing = new Map<string, Promise<unknown>>();

/** One call of one tool: the rule decides, the call is recorded, and what comes back is masked. run: the run that asks, when there is one. */
export async function callFor(ctx: RouteCtx, org: string, serverId: string, tool: string, args: unknown, run: { source_id: string; run_id: string } | null, traceId?: unknown, item?: string | null, /** a read of a linked item: asked afresh each time, unless a status read is named for the tool */ read?: boolean): Promise<{ outcome: "allowed" | "refused" | "failed" | "unsure"; text: string; say: string }> {
  const sqlite = ctx.sqlite!;
  if (!switchOn(sqlite, org, "tools")) return { outcome: "refused", text: "", say: "Company tools are turned off; an administrator can turn them on in Settings." };
  await refreshing.get(serverId);
  const s = sqlite.query("select * from tool_servers where org_id = ? and id = ? and removed_at is null").get(org, serverId) as Server | null;
  if (!s) return { outcome: "refused", text: "", say: "no such tool server" };
  const found = run ? (sqlite.query("select goal_id, started_by from runs where source_id = ? and run_id = ? and coalesce(org_id, ?) = ?").get(run.source_id, run.run_id, org, org) as { goal_id: string | null; started_by: string | null } | null) : null;
  const goal = found?.goal_id ?? null;
  const work = run ? (sqlite.query("select work_id from work_runs where source_id = ? and run_id = ?").get(run.source_id, run.run_id) as { work_id: string } | null)?.work_id ?? null : null;
  const trace = traceOfAct(traceId, randomBytes(8).toString("hex"));
  const rules = rulesOf(sqlite, s), list = listedOf(s);
  const whyNot = (name: string): string => {
    const rule = rules.get(name), listed = list.get(name);
    return rule?.rule !== "allow" ? "no rule allows it"
      : gone(rule, listed) ? "the server no longer lists it"
      : held(rule, listed) ? "its description changed since it was allowed, and a person has to look at it again"
      : !s.writes && listed?.readOnly !== true ? "it is not known to be read-only, and writes are off for this server"
      : "";
  };
  const why = whyNot(tool);
  const note = (result: string, more: Record<string, unknown> = {}): void => { audit(ctx.db, { kind: "tool.call", target: `${s.name}/${tool}`, result, org, detail: JSON.stringify({ goal, work, run: run?.run_id ?? null, session: null, trace_id: trace, ...more }) }); };
  // sent once unless the server itself says the tool only reads; a tool with a named status read is taken to write whatever it says
  const writes = !why && ((!read && list.get(tool)?.readOnly !== true) || statusTool(sqlite, s.id, tool) !== null);
  const scope = item ?? (found?.started_by?.startsWith("queue:") ? found.started_by.slice(6) : null) ?? run?.run_id ?? null;
  const id = writes && scope ? operationId(org, s.id, s.address, tool, scope, args ?? {}) : randomBytes(8).toString("hex");
  const at = new Date().toISOString();
  const add = (outcome: string): boolean => !!sqlite.query("insert into tool_calls (id, org_id, server_id, tool, outcome, ms, source_id, run_id, session, work, goal, trace_id, at) values (?, ?, ?, ?, ?, null, ?, ?, null, ?, ?, ?, ?) on conflict (id) do nothing")
    .run(id, org, s.id, tool, outcome, run?.source_id ?? null, run?.run_id ?? null, work, goal, trace, at).changes;
  if (why) {
    add("refused");
    note("refused");
    return { outcome: "refused", text: "", say: `${tool} on ${s.name} is refused: ${why}.` };
  }

  let had: Effect | null = writes ? effectOf(sqlite, org, id) : null;
  // the status read, before anything is sent again; it is called only where the rules allow it
  const status = had?.outcome === "unsure" && !sending.has(id) ? statusTool(sqlite, s.id, tool) : null;
  if (had && status && !whyNot(status)) {
    const a = await connect(sqlite, org, s);
    const r = "no" in a ? null : await mcpClient().call(a.address, null, status, { operation_id: id, tool, arguments: args ?? {} }, a.headers);
    const said = r?.ok ? statusSaid(r.value.text) : null;
    audit(ctx.db, { kind: "tool.status_read", target: `${s.name}/${tool}`, result: said ?? "unknown", org, detail: JSON.stringify({ goal, work, run: run?.run_id ?? null, session: null, trace_id: trace, operation: id, status_tool: status }) });
    // "not done" frees the call only once its send is over (ms is set): an unfinished send on another Hub could still arrive
    if (said === "done") settle(sqlite, had, "allowed", null); // no answer of the call itself, so no time taken: never shown as answered
    else if (said === "not_done" && had.ms !== null) release(sqlite, had, had.ms);
    had = effectOf(sqlite, org, id);
  }

  // the row is written before the call, so a Hub that stops halfway still shows that the tool was called; for a writing tool it stays unsure
  if (had || !add(writes ? "unsure" : "failed")) {
    const e = had ?? effectOf(sqlite, org, id);
    if (!e || e.outcome === "unsure") {
      note("unsure", { operation: id, sent: false });
      return { outcome: "unsure", text: "", say: `${tool} on ${s.name} was not sent: an earlier call with the same arguments may or may not have happened. A person decides it (call ${id}).` };
    }
    const kept = keptResult(sqlite, org, id);
    note("replayed", { operation: id, outcome: e.outcome });
    const missing = kept !== null ? "" : keepsResults(sqlite) ? " Its answer was not kept." : " Its answer is not available: this Hub does not keep tool answers yet.";
    const done = `${tool} on ${s.name} was already done with the same arguments; it was not sent again.${missing}`;
    // the agent reads only the text of a done call, so a missing answer is said there and never shown as an empty success
    if (e.outcome === "allowed") return { outcome: "allowed", text: kept ?? done, say: done };
    return { outcome: "failed", text: "", say: `${tool} on ${s.name} already failed with the same arguments; it was not sent again. ${kept ?? missing.trim()}` };
  }

  const row: Effect = { id, outcome: "unsure", ms: null, at };
  if (writes) sending.add(id);
  try {
    const a = await connect(sqlite, org, s);
    if ("no" in a) {
      setState(sqlite, s.id, a.state ?? "not_signed_in");
      // nothing was sent, so the same call may be sent again
      if (writes) release(sqlite, row, null); else settle(sqlite, row, "failed", null);
      note("failed", writes ? { operation: id } : {});
      return { outcome: "failed", text: "", say: a.no };
    }
    const t0 = Date.now(), r = await mcpClient().call(a.address, null, tool, args, a.headers, writes ? id : undefined);
    const ms = Date.now() - t0;
    setState(sqlite, s.id, r.ok ? "working" : (r.state ?? "working"));
    const text = r.ok ? a.clean(r.value.text) : "", failed = r.ok ? "" : a.clean(r.reason).slice(0, 500);
    const outcome = r.ok ? "allowed" : writes && r.unsure ? "unsure" : "failed";
    if (!writes || r.ok || r.unsure) {
      settle(sqlite, row, outcome, ms);
      if (writes && outcome !== "unsure") keepResult(sqlite, org, id, r.ok ? text : failed);
    } else release(sqlite, row, ms); // an error answer, or it did not reach the tool: the same call may be sent again
    note(outcome, writes ? { operation: id } : {});
    const say = r.ok ? `${tool} on ${s.name} answered.`
      : outcome === "unsure" ? `${tool} on ${s.name} may or may not have happened: ${failed} It is not sent again until a status read or a person says what happened (call ${id}).`
      : `${tool} on ${s.name} failed: ${failed}`;
    return { outcome, text, say };
  } finally { sending.delete(id); }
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
  const mayChange = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")); };
  const personOnly = (c: Context): Response | null => (currentActor()?.kind === "service" ? no(c, "Only a person can do this.", "person_only", 403) : null);
  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    try { const v: unknown = JSON.parse(await c.req.text()); return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
  };
  /** Whether a token is kept for this server; one that cannot be opened counts, so that it can be forgotten. */
  const signedIn = (org: string, id: string): boolean => { try { return !!readToken(sqlite(), org, id)?.doc["access"]; } catch { return true; } };
  const serverOf = (org: string, id: string): Server | null => sqlite().query("select * from tool_servers where org_id = ? and id = ?").get(org, id) as Server | null;
  const record = (kind: string, target: string, result: string, org: string, more: Record<string, unknown> = {}): void => {
    audit(db, { kind, target, result, org, detail: JSON.stringify({ goal: null, work: null, run: null, session: null, trace_id: traceOfAct(null, `${kind}:${target}:${Date.now()}`), ...more }) });
  };
  const runItem = (): string | null => {
    const a = currentActor();
    return a && a.kind === "service" && a.label.startsWith("run:") && "item" in a && typeof a.item === "string" ? a.item : null;
  };
  const answer = (c: Context, say?: string) => {
    const org = orgNow(), since = new Date(Date.now() - 7 * DAY).toISOString();
    const rows = sqlite().query("select * from tool_servers where org_id = ? order by name").all(org) as Server[];
    const servers = rows.map((s) => {
      const t = testOf(s.last_test), rules = rulesOf(sqlite(), s), listed = listedOf(s);
      const state = s.state ?? "not_tested";
      return {
        id: s.id, name: s.name, address: s.address, key_ref: s.key_ref === FORGOTTEN ? null : s.key_ref, key_kept: !!s.key_ref && (MADE.test(s.key_ref) || keyKept(s.key_ref.slice(4))), removed: s.removed_at !== null, signed_in: signedIn(org, s.id), last_test: t?.say ?? null, mark: s.real_at ? `real, tested ${s.real_at.slice(0, 10)}` : "not connected yet",
        catalog: s.catalog ?? null, state, do: state === "not_approved" ? rowOf(s.catalog)?.approve || "Ask the service's administrator to approve this connection." : (TODO[state] ?? null), writes: !!s.writes, uses: s.uses ?? null,
        tools: [...new Set([...listed.keys(), ...rules.keys()])].map((name) => {
          const x = listed.get(name), r = rules.get(name);
          return { name, description: x?.description ?? "", rule: r?.rule ?? "refuse", read_only: x?.readOnly ?? null, held: held(r, x) ? x!.description : null, held_mark: held(r, x) ? toolMark(x!) : null, gone: gone(r, x), status_tool: statusTool(sqlite(), s.id, name) };
        }),
        calls_7d: sqlite().query("select id from tool_calls where server_id = ? and at >= ?").all(s.id, since).length,
      };
    });
    const live = servers.filter((s) => !s.removed).length;
    return c.json({ catalog: catalog(), servers, say: say ?? (live ? `${live} tool server${live === 1 ? "" : "s"}; a tool with no rule is refused.` : "No tool server has been added."), can: { change: mayChange() } });
  };

  app.get("/v1/tools", (c) => off(c) ?? answer(c));

  app.get("/v1/tools/allowed", async (c) => {
    const x = off(c);
    if (x) return x;
    if (!runItem()) return no(c, "The allowed tools are listed for a run, with its run token.", "run_token_only", 403);
    const org = orgNow();
    const servers = () => sqlite().query("select * from tool_servers where org_id = ? and removed_at is null order by name").all(org) as Server[];
    // the answer is from the kept lists, so a server that never answers holds back no other; one that cannot be listed keeps its last list
    if (c.req.query("fresh") === "1") for (const s of servers()) refreshing.set(s.id, relist(sqlite(), org, s, false).catch(() => null));
    // a server the Hub holds no sign-in for (forgotten, or never made) offers no tool
    const signedOut = (s: Server): boolean => s.key_ref === FORGOTTEN || (!!rowOf(s.catalog) && !s.key_ref && !signedIn(org, s.id));
    const tools = servers().filter((s) => !signedOut(s)).flatMap((s) => {
      const listed = listedOf(s);
      return [...rulesOf(sqlite(), s)].filter(([name, r]) => r.rule === "allow" && !gone(r, listed.get(name)) && !held(r, listed.get(name)) && (!!s.writes || listed.get(name)?.readOnly === true)).map(([name, r]) => {
        const t = r.seen ?? listed.get(name);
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
    if (!b) return no(c, "send the server as a JSON object", "bad_body", 400);
    const row = typeof b["catalog"] === "string" ? rowOf(b["catalog"]) : undefined;
    if (b["catalog"] !== undefined && !row) return no(c, "no such service in the catalog", "bad_body", 400);
    const fields = b["fields"] && typeof b["fields"] === "object" && !Array.isArray(b["fields"]) ? (b["fields"] as Record<string, string>) : {};
    // a catalog tool added again is another connection, with a name of its own: only a name that is sent updates one
    const org = orgNow(), taken = (n: string): boolean => !!sqlite().query("select id from tool_servers where org_id = ? and name = ?").get(org, n);
    let said = b["name"] ?? row?.id;
    if (row && b["name"] === undefined) for (let n = 2; taken(said as string); n++) said = `${row.id}-${n}`;
    const name = typeof said === "string" && NAME.test(said) ? said : null;
    if (!name) return no(c, "name is 1 to 64 letters, digits, dots, dashes or underscores", "bad_body", 400);
    let address = String(b["address"] ?? "");
    if (row) {
      const a = addressOf(row, fields);
      if ("no" in a) return no(c, a.no, "bad_address", 400);
      address = a.address;
      const i = issuerOf(row, fields); // a field only the sign-in address uses is asked for now, not at sign-in
      if ("no" in i) return no(c, i.no, "bad_address", 400);
    }
    let url: URL;
    try { url = new URL(address); } catch { return no(c, "address is an http or https URL", "bad_address", 400); }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search) return no(c, "address is an http or https URL with no user name, password or query", "bad_address", 400);
    url.hash = ""; // a token is kept for the address as it is sent
    if (linkLocal(url.host)) return no(c, "this address is not one a tool server can have", "bad_address", 400);
    // a key or client pasted here is sealed on the Hub; else the name of an environment variable is given
    const given = (k: string): boolean => b[k] !== undefined && b[k] !== "";
    let doc: Parameters<typeof writeToken>[3] | null = null;
    if (given("key") || given("client_id") || given("client_secret")) {
      const g = keyGate(ctx, c);
      if (g) return g;
      if (given("key")) {
        if (given("client_id") || given("client_secret")) return no(c, "send a key or a client, not both", "bad_key", 400);
        if (row && !row.key) return no(c, "this service takes a sign-in, not a key", "bad_key", 400);
        const k = keyValue(b["key"]);
        if ("no" in k) return no(c, k.no, "bad_key", 400);
        doc = { kind: "key", access: k.value, scheme: row?.key || "Bearer", address: url.href };
      } else {
        const cid = keyValue(b["client_id"]), secret = given("client_secret") ? keyValue(b["client_secret"]) : { value: "" };
        if ("no" in cid) return no(c, "paste the client id with its secret", "bad_key", 400);
        if ("no" in secret) return no(c, secret.no, "bad_key", 400);
        doc = { kind: "oauth", access: "", scheme: "Bearer", client: { id: cid.value, secret: secret.value }, address: url.href };
      }
    }
    const named = keyRef(doc ? null : b["key_ref"]);
    if ("no" in named) return no(c, named.no, "bad_key_ref", 400);
    const have = sqlite().query("select * from tool_servers where org_id = ? and name = ?").get(org, name) as Server | null;
    // rules, the kept test, writes and a sealed sign-in belong to the address they were made for
    // a field can be part of the sign-in address alone (a tenant), so a changed field moves the connection too
    const filled = (f: Record<string, unknown>): string => JSON.stringify(row?.fields.map((x) => f[x.name] ?? "") ?? []);
    let before: Record<string, unknown> = {};
    try { before = JSON.parse(have?.fields ?? "{}") as Record<string, unknown>; } catch { /* unreadable: it counts as changed */ }
    const moved = !!have && (have.address !== url.href || (!!row && (have.catalog !== row.id || filled(before) !== filled(fields))));
    const made = `env:TOOL_${createHash("sha256").update(JSON.stringify([org, name])).digest("hex").slice(0, 12).toUpperCase()}_KEY`;
    const ref = doc ? made : (named.ref ?? (!moved && have?.key_ref && MADE.test(have.key_ref) ? have.key_ref : null));
    if ((ref || loopback(url.hostname)) && !hubOwner(sqlite())) return no(c, "Only the owner of this Hub names one of its secrets or a server on this machine.", "owner_only", 403);
    if (ref && url.protocol === "http:" && !loopback(url.hostname)) return no(c, "a key is sent over https only, except to this machine", "bad_address", 400);
    if (!loopback(url.hostname) && b["yes"] !== true) return c.json({ error: `this server is on another host: ${url.host}`, say: `This server is on another host: ${url.host}. Calls and the key go there. Say yes to save it.`, code: "confirm_host", host: url.host }, 409);
    const replaced = !!doc || !!named.ref || moved;
    if (replaced && keyKept(made.slice(4))) { const why = keepKey(made.slice(4), null); if (why) return no(c, why, "not_kept", 409); }
    const sid = have?.id ?? randomBytes(8).toString("hex"), at = new Date().toISOString();
    const service = row?.id ?? (moved ? null : (have?.catalog ?? null)), kept = row ? JSON.stringify(fields) : moved ? null : (have?.fields ?? null);
    const keep = async (d: Parameters<typeof writeToken>[3]): Promise<boolean> => { try { await writeToken(sqlite(), org, sid, d, null); return true; } catch { return false; } };
    const notKept = () => no(c, "The key could not be kept. Save the server again with its key.", "not_kept", 409);
    const lost = !!have && moved && !doc && signedIn(org, sid);
    // the old sealed sign-in goes before the row names another address
    // a sign-in still waiting was begun for the earlier settings
    if (have && replaced) { try { dropToken(sqlite(), org, sid); sqlite().query("delete from tool_sign_ins where org_id = ? and server_id = ?").run(org, sid); } catch { return notKept(); } }
    if (have) {
      // the link uses name the old server's tools and addresses
      if (moved) { sqlite().query("delete from tool_rules where server_id = ?").run(sid); forgetStatusTools(sqlite(), sid); sqlite().query("update tool_servers set uses = null where id = ?").run(sid); }
      sqlite().query("update tool_servers set address = ?, key_ref = ?, removed_at = null, last_test = ?, real_at = ?, catalog = ?, fields = ?, writes = ?, state = ? where id = ?")
        .run(url.href, ref, moved ? null : have.last_test, moved ? null : have.real_at, service, kept, moved ? 0 : (have.writes ?? 0), replaced ? null : have.state, sid);
    } else sqlite().query("insert into tool_servers (id, org_id, name, address, key_ref, added_by, at, removed_at, last_test, catalog, fields, writes) values (?, ?, ?, ?, ?, ?, ?, null, null, ?, ?, 0)").run(sid, org, name, url.href, ref, actorLabel(), at, service, kept);
    if (doc && !(await keep(doc))) return notKept();
    record("tool.add", name, "ok", org);
    if (lost) setState(sqlite(), sid, "not_signed_in");
    return answer(c, `Saved ${name} at ${url.host}. ${ref ? `The key stays on the Hub.` : "No key is sent."}${lost ? " Its sign-in was made for the earlier settings and is dropped: sign in again." : ""}`);
  });

  app.delete("/v1/tools/:id", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s) return no(c, "no such tool server", "not_found", 404);
    if (c.req.query("forget") === "1") {
      // only a key pasted for this server is deleted: a named secret's kept key may belong to another door
      const g = keyGate(ctx, c), why = g || !s.key_ref || !MADE.test(s.key_ref) ? null : keepKey(s.key_ref.slice(4), null);
      if (g) return g;
      if (why) return no(c, why, "not_kept", 409);
      const had = signedIn(org, s.id) || !!s.key_ref;
      // a sign-in still waiting for its answer goes too, so it cannot put a token back
      try { dropToken(sqlite(), org, s.id); sqlite().query("delete from tool_sign_ins where org_id = ? and server_id = ?").run(org, s.id); }
      catch { return no(c, "The sign-in could not be forgotten.", "not_kept", 409); }
      // the name of a secret goes too, or the next call would send it
      // with no catalog entry a null key_ref means "send no key", so a forgotten one is marked
      sqlite().query("update tool_servers set key_ref = ?, state = ? where id = ?").run(had && !rowOf(s.catalog) ? FORGOTTEN : null, had ? "not_signed_in" : null, s.id);
      record("tool.key.forget", s.name, "ok", org);
      return answer(c, `What the Hub kept to sign in to ${s.name} is deleted. Runs cannot use its tools and no note is written to it until someone signs in or adds a key again. The service itself may still list Loki as allowed.`);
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
    const b = await body(c), tool = b?.["tool"], rule = b?.["rule"], writes = b?.["writes"], mark = b?.["seen"], reread = typeof mark === "string";
    const named = typeof tool === "string" && !!tool && tool.length <= 200;
    if (!(tool === undefined ? typeof writes === "boolean" : named && writes === undefined && (reread ? rule === undefined : rule === "allow" || rule === "refuse"))) return no(c, "send tool and rule (allow or refuse), tool and seen, or writes", "bad_body", 400);
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s || s.removed_at) return no(c, "no such tool server", "not_found", 404);
    if (typeof writes === "boolean") {
      sqlite().query("update tool_servers set writes = ? where id = ?").run(writes ? 1 : 0, s.id);
      record("tool.writes", s.name, writes ? "on" : "off", org);
      // rules outlive the switch: turning it on allows again what was allowed before, so those tools are named
      const listed = listedOf(s), back = writes ? [...rulesOf(sqlite(), s)].flatMap(([n, r]) => (r.rule === "allow" && listed.has(n) && listed.get(n)!.readOnly !== true && !held(r, listed.get(n)) ? [n] : [])) : [];
      return answer(c, `Writes are now ${writes ? "on" : "off"} for ${s.name}.${back.length ? ` Allowed to write now: ${back.sort().join(", ")}.` : ""}`);
    }
    const name = tool as string, listed = listedOf(s).get(name);
    if (reread) {
      if (!rulesOf(sqlite(), s).has(name) || !listed) return no(c, "there is no rule for a listed tool of that name", "not_found", 404);
      if (mark !== toolMark(listed)) return no(c, `${name} on ${s.name} changed again. Read the new description, then approve it.`, "changed_again", 409);
      sqlite().query("update tool_rules set seen = ?, by = ?, at = ? where server_id = ? and tool = ?").run(approvedOf(listed), actorLabel(), new Date().toISOString(), s.id, name);
      record("tool.seen", `${s.name}/${name}`, "ok", org);
      return answer(c, `The new description of ${name} on ${s.name} is approved.`);
    }
    if (rule === "allow" && !s.writes && listed?.readOnly !== true) return no(c, `${name} is not known to be read-only. Turn writes on for ${s.name} first.`, "writes_off", 409);
    // status_tool: the tool that says what happened to an operation of this one; null takes it away, leaving it out keeps it
    const status = b?.["status_tool"];
    // sent with the rule as it is, it only chooses the status tool: a changed description is not thereby read and approved
    const statusOnly = status !== undefined && rulesOf(sqlite(), s).get(name)?.rule === rule;
    if (status !== undefined) {
      if (status !== null && (typeof status !== "string" || !status || status.length > 200 || status === name)) return no(c, "status_tool is the name of another tool, or null", "bad_body", 400);
      if (!hasStatusReads(sqlite())) return no(c, "A status read is not available on this Hub yet.", "not_available", 409);
      setStatusTool(sqlite(), s.id, name, status, actorLabel());
    }
    // allow keeps the description it was allowed with; refuse leaves the one there is
    sqlite().query(`insert into tool_rules (server_id, tool, rule, by, at, seen) values (?, ?, ?, ?, ?, ?) on conflict (server_id, tool) do update set rule = excluded.rule, by = excluded.by, at = excluded.at${rule === "allow" && !statusOnly ? ", seen = coalesce(excluded.seen, tool_rules.seen)" : ""}`)
      .run(s.id, name, rule as string, actorLabel(), new Date().toISOString(), rule === "allow" && listed ? approvedOf(listed) : null);
    record("tool.rule", `${s.name}/${name}`, rule as string, org);
    return answer(c, `${name} on ${s.name} is now ${rule === "allow" ? "allowed" : "refused"}.`);
  });

  app.post("/v1/tools/:id/test", async (c) => {
    const x = off(c) ?? personOnly(c);
    if (x) return x;
    const org = orgNow(), s = serverOf(org, c.req.param("id"));
    if (!s || s.removed_at) return no(c, "no such tool server", "not_found", 404);
    const r = await relist(sqlite(), org, s, true);
    if ("no" in r) return no(c, r.no, "no_secret", 409);
    record("tool.test", s.name, r.ok ? "ok" : "failed", org);
    return answer(c, r.say);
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
    const s = sqlite().query("select id from tool_servers where org_id = ? and (id = ? or name = ?) and removed_at is null").get(org, key, key) as { id: string } | null;
    if (!s) return no(c, "no such tool server", "not_found", 404);
    const run = sqlite().query("select source_id, run_id from runs where started_by = ? and coalesce(org_id, ?) = ? order by started_at desc limit 1").get(`queue:${item}`, org, org) as { source_id: string; run_id: string } | null;
    return c.json({ ...(await callFor(ctx, org, s.id, tool, b["args"], run, b["trace_id"], item)), can: {} });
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
    // a card names the send it was drawn for: the same id is used again after "did not happen", and an old press never decides a newer send
    if (b?.["at"] !== undefined && b["at"] !== e.at) return no(c, "This call changed while you decided. Read it again.", "not_unsure", 409);
    if (sending.has(id)) return no(c, "This call is still being sent.", "still_sending", 409);
    // no end of the send is recorded: it may still be on its way from another Hub, so freeing the call takes a second yes
    if (verdict === "not_done" && e.ms === null && b?.["confirm_unfinished"] !== true)
      return no(c, "No end of this send is recorded, so it may still arrive. Check the service, then send confirm_unfinished true with the verdict.", "send_unfinished", 409);
    if (verdict === "done") settle(sqlite(), e, "allowed", null); // recorded on a word, not answered
    else if (!release(sqlite(), e, e.ms)) return no(c, "This call changed while you decided. Read it again.", "not_unsure", 409);
    record("tool.decide", id, verdict, org);
    return c.json({ outcome: verdict === "done" ? "allowed" : "failed", say: verdict === "done" ? "Recorded as done. It is not sent again." : "Recorded as not done. The same call may be sent again.", can: {} });
  });
}
