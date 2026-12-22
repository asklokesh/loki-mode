// The knowledge layer on the Hub (PLAN-FINAL section 5): what is connected and how fresh it is, a question, the sync report, the drift report, and the
// same questions over MCP for any agent. On a Hub that serves this machine only, the routes are the owner's, with the Hub's token, and their tenant is the
// owner's organisation. On a Hub other machines reach (#998) they answer signed-in people only, each inside their own organisation: they are there with
// organisations on, and refuse until the organisation has a sign-in set up. The permission check, the audit row and the stale marks are in
// loki-ts/src/knowledge/knowledge.ts, not here.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Context } from "hono";
import { z } from "zod";
import { KnowledgeRefusal, signedIn, type Who } from "../../../../../loki-ts/src/knowledge/access.ts";
import { CodeIndex } from "../../../../../loki-ts/src/knowledge/code_index.ts";
import { DATA_NOTICE, FIND, Knowledge, type Find } from "../../../../../loki-ts/src/knowledge/knowledge.ts";
import { anyWaiting, dueForLook, LOOK_EVERY_MS, readPush, recordPush } from "../../../../../loki-ts/src/knowledge/pushes.ts";
import { INDEX_FILE, knowledgeDir, KnowledgeStore, lastMeasured, LOCAL, type ItemState } from "../../../../../loki-ts/src/knowledge/store.ts";
import { dbOf, isPgUrl } from "../../db/migrate.ts";
import { getProvider } from "../../db/people.ts";
import { holdsOf, ownerOrg, tenantOf } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { childEnv } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { mutationAllowed } from "./memory.ts";

const RUN_HEADER = "x-loki-knowledge-run";
const MAX_PUSH = 1_000_000;

/** The tools an agent gets: two, so a session that never asks pays for two descriptions. */
export function knowledgeServer(k: Knowledge, who: Who): McpServer {
  const s = new McpServer({ name: "loki-knowledge", version: "1.0.0" });
  const annotations = { readOnlyHint: true, openWorldHint: false } as const;
  const reply = (read: () => unknown) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(read()) }] };
    } catch (e) {
      if (!(e instanceof KnowledgeRefusal)) throw e;
      return { content: [{ type: "text" as const, text: JSON.stringify({ refused: e.code, message: e.message }) }], isError: true };
    }
  };
  s.registerTool("knowledge_find", {
    description: `Look something up across every connected repository, issue, ticket and document. what: symbol (where it is defined), references (who uses it, in any repository), text (the exact text in code, and facts that match), facts (issues, pull requests, reviews, tickets, documents and rules). ${DATA_NOTICE}`,
    annotations,
    inputSchema: { what: z.enum(FIND), query: z.string().min(1).max(500), source: z.string().max(200).optional().describe("only this source, by name"), limit: z.number().int().min(1).max(200).optional() },
  }, async (a) => reply(() => k.find(a.what, a.query, who, { ...(a.source ? { source: a.source } : {}), ...(a.limit ? { limit: a.limit } : {}) })));
  s.registerTool("knowledge_map", {
    description: `The connected sources, how fresh each is, who owns each repository, and which repository calls which. ${DATA_NOTICE}`,
    annotations,
    inputSchema: {},
  }, async () => reply(() => ({ notice: DATA_NOTICE, ...k.map(who) })));
  return s;
}

const INDEX_EVERY_MS = 60_000;
/** Reads the pushes that wait, as `loki knowledge index`, in a process of its own and one at a time. Two Hubs on one database share the work: each push is
 *  taken once. The index is files on this machine, so each Hub's machine answers from what was read there. */
function indexApart(bin: string, db: string): void {
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  execFile(bin, ["knowledge", "index", "--json"], { shell: false, maxBuffer: 64 * 1024 * 1024, env: { ...childEnv(), LOKI_CONTROL: "0", LOKI_CONTROL_DB: db } }, (e, _out, stderr) => {
    reading = false;
    if (e && e.code !== 1) process.stderr.write(`loki-control: pushes were not read: ${stderr.trim().split("\n").at(-1)?.slice(0, 300) || e.message.slice(0, 300)}\n`); // 1: a repository could not be read, which its row says
    if (again) {
      again = false;
      indexApart(bin, db);
    }
  });
}
let reading = false;
let again = false;

/** The sync in a process of its own, as `loki knowledge sync`: an indexer can take minutes, and this server answers nobody while it waits for one. */
function syncApart(bin: string, source: string | null, db: string): Promise<{ results: unknown } | { error: string }> {
  const env = { ...childEnv(), LOKI_CONTROL: "0", LOKI_CONTROL_DB: db };
  return new Promise((done) => {
    execFile(bin, ["knowledge", "sync", ...(source === null ? [] : [source]), "--json"], { shell: false, maxBuffer: 64 * 1024 * 1024, env }, (e, stdout, stderr) => {
      try {
        done({ results: JSON.parse(stdout) as unknown }); // a source that could not be read is in the answer, with an exit code of 1
      } catch {
        done({ error: stderr.trim().split("\n").at(-1)?.slice(0, 300) || e?.message.slice(0, 300) || "loki knowledge sync gave no answer" });
      }
    });
  });
}

export function mount(ctx: RouteCtx): void {
  if (!ctx.sqlite) return;
  const sqlite = ctx.sqlite;
  /** The owner's organisation, read each time: the routes are the owner's, and the Hub makes that organisation at its first start. */
  const storeNow = (): KnowledgeStore => new KnowledgeStore(sqlite, knowledgeDir(), ownerOrg(dbOf(sqlite)) ?? "", undefined, actorLabel);
  const dir = knowledgeDir();
  let open: { index: CodeIndex; file: number } | null = null;
  /** The index file as it is now: the command line removes it with the last source, and makes a new one with the next. */
  const indexNow = (): CodeIndex => {
    const file = statSync(join(dir, INDEX_FILE), { throwIfNoEntry: false })?.ino;
    if (open && open.file === file) return open.index;
    open?.index.close();
    const index = new CodeIndex(dir);
    open = { index, file: statSync(join(dir, INDEX_FILE)).ino };
    return index;
  };
  /** With nothing connected the index stays in memory, so looking at an empty page does not make the file that says something is. */
  const layer = (store = storeNow()): Knowledge => new Knowledge(store, store.sources().length === 0 ? new CodeIndex(":memory:") : indexNow());
  /** The owner of this Hub, as themselves; for a run, only what the account the run acts as can read too. */
  const who = (c: Context): Who => ({ asker: LOCAL, run: c.req.header(RUN_HEADER)?.slice(0, 200) || null });
  const network = ctx.act !== ctx.app;
  if (network && !ctx.tenancy) return; // a Hub on the network with organisations off cannot tell one reader from another
  /** Whose knowledge this request may ask for, and as whom; or why it may not. */
  const asked = (c: Context): { k: Knowledge; who: Who } | Response => {
    if (!network) return ctx.peerIsLoopback(c) ? { k: layer(), who: who(c) } : c.json({ error: "loopback only" }, 403);
    const a = currentActor();
    if (!a || a.kind !== "user" || a.userId === null) return c.json({ error: "knowledge is read by a signed-in person on this Hub, with their own token, not by a service or the Hub's own token", code: "person_required" }, 403);
    if (!getProvider(ctx.db, a.orgId)) return c.json({ error: "knowledge is served to other machines only once this organisation has a sign-in set up (loki enterprise sign-in set)", code: "sign_in_required" }, 403);
    const store = new KnowledgeStore(sqlite, dir, a.orgId, undefined, actorLabel);
    return { k: layer(store), who: { asker: signedIn(a.userId), label: a.label, holds: holdsOf(ctx.db, a.orgId, a.userId), repos: a.repos, run: c.req.header(RUN_HEADER)?.slice(0, 200) || null } };
  };
  const answered = (c: Context, answer: (k: Knowledge, w: Who) => unknown): Response => {
    const from = asked(c);
    if (from instanceof Response) return from;
    try {
      return c.json(answer(from.k, from.who) as object);
    } catch (e) {
      if (e instanceof KnowledgeRefusal) return c.json({ error: e.message, code: e.code }, e.code === "stale_snapshot" ? 409 : 404);
      throw e;
    }
  };
  ctx.app.get("/v1/knowledge", (c) => answered(c, (k, w) => k.map(w)));
  // #987: the facts themselves, retired ones too, a page at a time, and the two counts `loki knowledge check` measured last on this machine (null: never, or
  // the reader is not at this machine)
  const STATES: readonly string[] = ["current", "stale", "retired"];
  const PAGE = 50;
  ctx.app.get("/v1/knowledge/facts", (c) => answered(c, (k, w) => {
    const state = c.req.query("state");
    const offset = Math.max(Number.parseInt(c.req.query("cursor") ?? "0", 10) || 0, 0);
    const words = (c.req.query("q") ?? "").trim().slice(0, 500);
    const got = k.facts(w, { limit: PAGE, offset, words, ...(c.req.query("source") ? { source: c.req.query("source")! } : {}), ...(state && STATES.includes(state) ? { states: [state as ItemState] } : {}) });
    const next = !words && offset + got.facts.length < got.total ? String(offset + got.facts.length) : null;
    return { notice: DATA_NOTICE, ...got, next_cursor: next, measured: network ? null : lastMeasured() };
  }));
  ctx.app.get("/v1/knowledge/report", (c) => answered(c, (k, w) => k.syncReport(w)));
  ctx.app.get("/v1/knowledge/drift", (c) => answered(c, (k, w) => k.drift(w)));
  ctx.app.get("/v1/knowledge/find", (c) => {
    const what = c.req.query("what") ?? "text";
    const q = (c.req.query("q") ?? "").trim();
    if (!(FIND as readonly string[]).includes(what) || q === "" || q.length > 500) return c.json({ error: `what is one of ${FIND.join(", ")}, and q is 1 to 500 characters` }, 400);
    const source = c.req.query("source");
    return answered(c, (k, w) => k.find(what as Find, q, w, source ? { source } : {}));
  });
  ctx.act.post("/v1/knowledge/sync", async (c) => {
    if (!mutationAllowed(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const body = (await c.req.json().catch(() => null)) as { source?: unknown } | null;
    if (body === null || typeof body !== "object") return c.json({ error: "send a JSON object; {} syncs every source" }, 400);
    const wanted = storeNow().sources().find((s) => body.source === undefined || s.id === body.source || s.name === body.source);
    if (!wanted) return c.json({ error: "no such source" }, 404);
    const r = await syncApart(ctx.startBin ?? "loki", body.source === undefined ? null : wanted.id, isPgUrl(process.env.LOKI_CONTROL_DB) ? process.env.LOKI_CONTROL_DB! : sqlite.filename);
    return c.json(r, "error" in r ? 502 : 200);
  });
  // ---- push events (#1027): from a webhook receiver (role intake), a step of the repository's own pipeline, or the Hub's owner ----
  const file = isPgUrl(process.env.LOKI_CONTROL_DB) ? process.env.LOKI_CONTROL_DB! : sqlite.filename;
  let lookedAt = 0;
  /** Reads what waits; and, every LOOK_EVERY_MS, lets the reader ask the repositories whether one moved without telling the Hub (Knowledge.readPushes). */
  const readWaiting = (): void => {
    if (file === ":memory:" || file === "") return;
    const look = Date.now() - lookedAt >= LOOK_EVERY_MS && dueForLook(sqlite).length > 0;
    if (!look && !anyWaiting(sqlite)) return;
    if (look) lookedAt = Date.now();
    indexApart(ctx.startBin ?? "loki", file);
  };
  ctx.app.post("/v1/knowledge/push", async (c) => {
    if (!network && !mutationAllowed(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const text = await c.req.text();
    if (text.length > MAX_PUSH) return c.json({ error: "body over 1 MB" }, 413);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch { /* said below */ }
    const p = readPush(body);
    if (typeof p === "string") return c.json({ error: p, code: "bad_push" }, 400);
    const a = currentActor();
    const tenant = a && a.kind !== "owner" ? a.orgId : tenantOf(ctx.db, p.repo) ?? "";
    const r = recordPush(new KnowledgeStore(sqlite, dir, tenant, undefined, actorLabel), p);
    if ("ignored" in r) return c.json({ ok: true, ignored: r.ignored });
    readWaiting();
    return c.json({ ok: true, source: r.source.name, commit: p.commit, state: r.state }, r.state === "done" ? 200 : 202);
  });
  // a push whose reader died, or that failed, is taken again without waiting for the next one, and a push nobody reported is found
  const timer = setInterval(() => {
    try {
      readWaiting();
    } catch {
      clearInterval(timer); // the store is closed
    }
  }, INDEX_EVERY_MS);
  timer.unref();
  ctx.app.post("/v1/knowledge/mcp", async (c) => {
    if (!network && !mutationAllowed(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const from = asked(c);
    if (from instanceof Response) return from;
    const server = knowledgeServer(from.k, from.who);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }); // one request, one answer, nothing kept between them
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
}
