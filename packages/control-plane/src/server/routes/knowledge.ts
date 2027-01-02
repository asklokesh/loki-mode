// The knowledge layer on the Hub (PLAN-FINAL section 5): what is connected and how fresh it is, a question, the sync report, the drift report, and the
// same questions over MCP for any agent. On a Hub that serves this machine only, the routes are the owner's, with the Hub's token, and their tenant is the
// owner's organisation. On a Hub other machines reach (#998) they answer signed-in people only, each inside their own organisation: they are there with
// organisations on, and refuse until the organisation has a sign-in set up. The permission check, the audit row and the stale marks are in
// loki-ts/src/knowledge/knowledge.ts, not here.
import { execFile } from "node:child_process";
import { acceptBaseline, applicationOverview, pinFactory, applicationPreview, latestFactory, listFactories, manyReview, persistFactory, savedFactory, ScopeChanged } from "../factory_bindings.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Context } from "hono";
import { z } from "zod";
import { KnowledgeRefusal, signedIn, type Who } from "../../../../../loki-ts/src/knowledge/access.ts";
import { CodeIndex } from "../../../../../loki-ts/src/knowledge/code_index.ts";
import { addListed, listPlace, placeKind, relist, type ManyRecord, type ManyRow } from "../../../../../loki-ts/src/knowledge/connect_many.ts";
import { committed, KEPT_IN_REPOSITORY, lapsed, setTerms, termsOf } from "../../../../../loki-ts/src/knowledge/facts.ts";
import { termsWords, type Terms } from "../../../../../loki-ts/src/e10ext/knowledge_facts.ts";
import { DATA_NOTICE, FIND, Knowledge, type Find } from "../../../../../loki-ts/src/knowledge/knowledge.ts";
import { readIncidents } from "../../../../../loki-ts/src/integrations/incidents_read.ts";
import { correctFolderFile, deleteFolderFile, listFolder, readFolderFile, relOk } from "../../../../../loki-ts/src/e10ext/knowledge_facts.ts";
import { anyWaiting, dueForLook, isAddress, LOOK_EVERY_MS, readPush, recordPush } from "../../../../../loki-ts/src/knowledge/pushes.ts";
import { INDEX_FILE, knowledgeDir, KnowledgeStore, lastMeasured, LOCAL, type ItemState } from "../../../../../loki-ts/src/knowledge/store.ts";
import { dbOf, isPgUrl } from "../../db/migrate.ts";
import { getProvider } from "../../db/people.ts";
import { holdsOf, ownerOrg, standingNow, tenantOf, tokenScopesNow } from "../../db/tenancy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { audit, recordAction } from "../audit.ts";
import { requiredScope } from "../auth.ts";
import { rememberRepo } from "../repos.ts";
import { childEnv } from "../spawn.ts";
import { systemMap } from "../system_map.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { mutationAllowed } from "./memory.ts";
import { repoDirsOf } from "./workspace.ts";

/** A path that stays inside the folder of a repository (.loki-knowledge/). */
const inFolder = (p: string): boolean => relOk(p) && !p.includes("\\") && !p.includes("\0");

const RUN_HEADER = "x-loki-knowledge-run";
const MAX_PUSH = 1_000_000;

/** The kinds of item a person can give an owner and dates: what was learned, not the issues and pages that were read. */
const LEARNED: readonly string[] = ["fact", "rule", "decision"];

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
function syncApart(bin: string, source: string | null, db: string, org: string | null = null): Promise<{ results: unknown } | { error: string }> {
  const env = { ...childEnv(), LOKI_CONTROL: "0", LOKI_CONTROL_DB: db };
  return new Promise((done) => {
    execFile(bin, ["knowledge", "sync", ...(source === null ? [] : [source]), ...(org === null ? [] : ["--org", org]), "--json"], { shell: false, maxBuffer: 64 * 1024 * 1024, env }, (e, stdout, stderr) => {
      try {
        done({ results: JSON.parse(stdout) as unknown }); // a source that could not be read is in the answer, with an exit code of 1
      } catch {
        done({ error: stderr.trim().split("\n").at(-1)?.slice(0, 300) || e?.message.slice(0, 300) || "loki knowledge sync gave no answer" });
      }
    });
  });
}

const MANY_ID = /^km-[0-9a-f]{12}$/;
const MANY_PLACE_MAX = 2000;
const WITH_SECRET = /^https?:\/\/[^/]*@/i; // the check keepClone makes: a user name or a token in an address
const RELIST_TTL_MS = 10 * 60_000;

/** The counts of a list's rows, as the page words them. */
export function manyCounts(rows: readonly ManyRow[]): Record<ManyRow["state"], number> {
  const c: Record<ManyRow["state"], number> = { to_add: 0, added: 0, already: 0, skipped: 0, failed: 0, waiting: 0 };
  for (const r of rows) c[r.state]++;
  return c;
}
/** A list the way /v1/knowledge/connect answers with many: no rows, only what a card needs. */
function manySummary(r: ManyRecord, running: boolean): Record<string, unknown> {
  return { id: r.id, place: r.place, kind: r.kind, by: r.by, at: r.at, listed: r.listed, counts: manyCounts(r.rows), need_kb: r.need_kb, free_kb: r.free_kb, said: r.said, done_at: r.done_at, running };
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
  // ---- what Loki keeps about a repository: read, corrected and deleted by the person at this machine. A read never lays files into a checkout. ----
  /** The checkout this request is about, or why there is none for it. A write never picks between two checkouts of one name. */
  const where = (c: Context, write: boolean): { repo: string; dir: string } | Response => {
    if (network) return c.json({ error: "Shown only on the computer that runs this Hub.", code: "person_at_machine" }, 403); // the files are on this machine
    if (write ? !mutationAllowed(ctx, c) : !probeAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const repo = c.req.query("repo") ?? "";
    if (write && isAgentActor(currentActor())) {
      audit(ctx.db, { kind: c.req.method === "DELETE" ? "knowledge.folder.delete" : "knowledge.folder.correct", target: `${repo}:${c.req.query("path") ?? ""}`, result: "refused", detail: "person_only" });
      return c.json({ error: "Only a person can change what is kept; an agent cannot.", code: "person_only" }, 403);
    }
    const dirs = repo ? repoDirsOf(ctx.db, repo) : [];
    const dir = dirs[0];
    if (!dir) return c.json({ error: "not a repository Loki has seen on this machine", code: "repo_unknown", repo }, 404);
    if (write && dirs.length > 1) {
      const refused = `${dirs.length} checkouts on this machine are named ${repo}; change the file in the one you mean`;
      audit(ctx.db, { kind: c.req.method === "DELETE" ? "knowledge.folder.delete" : "knowledge.folder.correct", target: `${repo}:${c.req.query("path") ?? ""}`, result: "refused", detail: refused });
      return c.json({ refused }, 409);
    }
    return { repo, dir };
  };
  const outside = (c: Context): Response => c.json({ error: "path must stay inside the folder" }, 400);
  const broke = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);
  ctx.app.get("/v1/knowledge/folder", (c) => {
    const at = where(c, false);
    if (at instanceof Response) return at;
    try {
      return c.json({ notice: DATA_NOTICE, files: listFolder(at.dir).map(({ revision: _, ...f }) => ({ ...f, text: "" })) });
    } catch {
      return c.json({ error: "The local knowledge folder could not be read." }, 500);
    }
  });
  ctx.app.get("/v1/knowledge/folder/file", (c) => {
    const at = where(c, false);
    if (at instanceof Response) return at;
    const path = c.req.query("path") ?? "";
    if (!inFolder(path)) return outside(c);
    try {
      const found = readFolderFile(at.dir, path);
      return found ? c.json(found, 200, { "cache-control": "no-store" }) : c.json({ error: "This file is no longer kept." }, 404);
    } catch {
      return c.json({ error: "This local knowledge file could not be read." }, 500);
    }
  });
  /** One change to one file, with its one audit row. */
  const change = async (c: Context, kind: string, edit: boolean): Promise<Response> => {
    const body = (await c.req.json().catch(() => null)) as { text?: unknown; revision?: unknown } | null;
    const at = where(c, true);
    if (at instanceof Response) return at;
    const path = c.req.query("path") ?? "";
    if (!inFolder(path)) return outside(c);
    const { revision, text } = body ?? {};
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
      return c.json({ error: "Open the current file before changing it.", code: "folder_revision_required" }, 428);
    if (edit && (typeof text !== "string" || text.trim() === "")) return c.json({ error: "text is required" }, 400);
    const row = { kind, target: `${at.repo}:${path}` };
    try {
      const done = edit && typeof text === "string"
        ? correctFolderFile(at.dir, path, text, actorLabel(), revision)
        : deleteFolderFile(at.dir, path, actorLabel(), revision);
      const refused = "refused" in done ? String(done.refused) : null;
      audit(ctx.db, { ...row, result: refused === null ? "ok" : "refused", ...(refused === null ? {} : { detail: refused }) });
      return c.json(done, refused === null ? 200 : 409);
    } catch (e) {
      audit(ctx.db, { ...row, result: "error", detail: broke(e) });
      return c.json({ error: "The local knowledge file change could not be confirmed. Reopen the file to check its state." }, 500);
    }
  };
  ctx.act.put("/v1/knowledge/folder/file", (c) => change(c, "knowledge.folder.correct", true));
  ctx.act.delete("/v1/knowledge/folder/file", (c) => change(c, "knowledge.folder.delete", false));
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
  const answered = async (c: Context, answer: (k: Knowledge, w: Who) => unknown): Promise<Response> => {
    const from = asked(c);
    if (from instanceof Response) return from;
    try {
      return c.json((await answer(from.k, from.who)) as object);
    } catch (e) {
      if (e instanceof KnowledgeRefusal) return c.json({ error: e.message, code: e.code }, e.code === "stale_snapshot" ? 409 : 404);
      throw e;
    }
  };
  // view=system: the system map, under the same sign-in and permission. view=people and view=incidents are read with this machine's own sign-ins, which
  // belong to no organisation, so only this machine's own person gets them.
  ctx.app.get("/v1/knowledge", (c) => {
    const view = c.req.query("view");
    // a run is limited to what one person may read, and these two reads are not, so no run is given them either
    if ((view === "people" || view === "incidents") && (network || c.req.header(RUN_HEADER))) return c.json({ error: "This is read with this machine's own sign-in and is shown only to the person on the machine itself.", code: "local_only" }, 403);
    return answered(c, (k, w) => {
      if (view === "incidents") {
        k.overCode("incidents", w, () => ({ value: null, rows: 0 })); // put on record like every other read
        return readIncidents(Number(c.req.query("days")));
      }
      return view === "system" ? systemMap(k, w) : view === "people" ? k.people(w) : k.map(w);
    });
  });
  /** Who may change a fact's owner and dates: on this machine its owner; on a Hub people sign in to, an administrator of the organisation not held to
   *  some repositories. A person, never a run, a service or an agent. Null: may. */
  const termsBar = (c: Context): { error: string; code: string } | null => {
    const a = currentActor();
    if (c.req.header(RUN_HEADER) || (a && (isAgentActor(a) || a.kind === "service"))) return { error: "Only a person can change a fact's owner and dates; a run, an agent or a service cannot.", code: "person_only" };
    if (!network) return ctx.peerIsLoopback(c) ? null : { error: "loopback only", code: "loopback_only" };
    if (!a || a.kind !== "user" || a.userId === null) return { error: "A fact's owner and dates are changed by a signed-in person on this Hub, with their own token.", code: "person_required" };
    if (!getProvider(ctx.db, a.orgId)) return { error: "Sign-in is not set up for this organisation yet (loki enterprise sign-in set).", code: "sign_in_required" };
    if ((a.role !== "owner" && a.role !== "admin") || !a.scopes.includes("org:admin")) return { error: "Changing a fact's owner and dates is for an administrator of the organisation.", code: "admin_only" };
    if (a.repos !== null) return { error: "You are held to some repositories, so you cannot change this. Ask an administrator who is not.", code: "held" };
    return null;
  };
  /** A listed item with its owner and dates, when it is one that can have them. No owner, review_by or expires key: this store cannot hold them. */
  const withTerms = <T extends { id: string }>(k: Knowledge, may: boolean, f: T): T => {
    const item = k.store.item(f.id);
    if (!item || !LEARNED.includes(item.kind)) return f;
    const t = termsOf(item), fixed = committed(item);
    return { ...f, ...(t ?? {}), expired: lapsed(item, k.store.now()), can: { terms: may && t !== null && !fixed }, ...(may && fixed ? { terms_why: KEPT_IN_REPOSITORY } : {}) };
  };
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
    const may = termsBar(c) === null && (!network || requiredScope("POST", "/v1/knowledge/facts/x/terms", true) !== null); // no Edit while the guard keeps the route closed
    return { notice: DATA_NOTICE, ...got, facts: got.facts.map((f) => withTerms(k, may, f)), next_cursor: next, measured: network ? null : lastMeasured() };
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
    if (!mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const body = (await c.req.json().catch(() => null)) as { source?: unknown } | null;
    if (body === null || typeof body !== "object") return c.json({ error: "send a JSON object; {} syncs every source" }, 400);
    const wanted = storeNow().sources().find((s) => body.source === undefined || s.id === body.source || s.name === body.source);
    if (!wanted) return c.json({ error: "no such source" }, 404);
    const r = await syncApart(ctx.startBin ?? "loki", body.source === undefined ? null : wanted.id, isPgUrl(process.env.LOKI_CONTROL_DB) ? process.env.LOKI_CONTROL_DB! : sqlite.filename);
    return c.json(r, "error" in r ? 502 : 200);
  });
  // ---- push events (#1027): from a webhook receiver (role intake), a step of the repository's own pipeline, or the Hub's owner ----
  const file = isPgUrl(process.env.LOKI_CONTROL_DB) ? process.env.LOKI_CONTROL_DB! : sqlite.filename;

  // ---- connect many (GAPS F2): list what a folder or an owner's address holds, then add it in one act; the record is knowledge/connect_many.ts's ----
  const manyDir = join(dir, "many");
  const running = new Map<string, { org: string }>();
  /** Why the last add of a list stopped, in one sentence with no folder in it; kept until the same list goes on. */
  const stopped = new Map<string, string>();
  const homeless = (m: string): string => m.split(process.env["HOME"] || "\u0000").join("~").slice(0, 300);
  const readRecord = (id: string): ManyRecord | null => {
    if (!MANY_ID.test(id)) return null;
    try {
      const r = JSON.parse(readFileSync(join(manyDir, `${id}.json`), "utf8")) as ManyRecord;
      return r && r.schema === 1 && r.id === id && Array.isArray(r.rows) ? r : null;
    } catch {
      return null;
    }
  };
  const allRecords = (): ManyRecord[] => {
    try {
      return readdirSync(manyDir).filter((f) => /^km-[0-9a-f]{12}\.json$/.test(f)).map((f) => readRecord(f.slice(0, -5))).filter((r): r is ManyRecord => r !== null).sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    } catch {
      return [];
    }
  };
  /** A folder is a path of this machine, and the page never gets one: a row keeps its name and its address. */
  const clean = (r: ManyRecord, store: KnowledgeStore) => {
    const { add_attempt: _attempt, ...visible } = r;
    let factory;
    if ((r.org ?? "") === store.tenant) {
      const saved = latestFactory(store, r.id);
      if (saved) factory = savedFactory(store, saved, r, running.has(r.id));
      else if (r.rows.length > 0) {
        // Existing list support includes names outside this profile. Do not block a plain import.
        try { factory = applicationPreview(store, r, null).view; } catch { /* Explicit preview explains invalid selections. */ }
      }
    }
    return { ...visible, factory, review_token: manyReview(r), rows: r.rows.map((x) => ({ ...x, folder: null })) };
  };
  /** Who may list and add here: on this machine its owner (a person, never an agent or a run); on a Hub people sign in to, an admin of the organisation not held to some repositories. */
  const connectGate = (c: Context, write: boolean): { org: string | null; store: KnowledgeStore } | Response => {
    const a = currentActor();
    if (a && (isAgentActor(a) || a.kind === "service")) { audit(ctx.db, { kind: "knowledge.connect", target: "-", result: "refused", detail: "person_only" }); return c.json({ error: "Only a person can add repositories; a run, an agent or a service cannot.", code: "person_only" }, 403); }
    if (!network) {
      if (write ? !mutationAllowed(ctx, c) : !ctx.peerIsLoopback(c)) return c.json({ error: "loopback JSON requests only" }, 403);
      return { org: null, store: storeNow() };
    }
    if (!a || a.kind !== "user" || a.userId === null) return c.json({ error: "Adding repositories is done by a signed-in person on this Hub, with their own token.", code: "person_required" }, 403);
    if (!getProvider(ctx.db, a.orgId)) return c.json({ error: "Sign-in is not set up for this organisation yet (loki enterprise sign-in set).", code: "sign_in_required" }, 403);
    if (a.role !== "owner" && a.role !== "admin") { audit(ctx.db, { kind: "knowledge.connect", target: a.orgId, result: "refused", detail: "admin_only" }); return c.json({ error: "Adding many repositories is for an administrator of the organisation.", code: "admin_only" }, 403); }
    if (a.repos !== null) return c.json({ error: "You are held to some repositories, so you cannot add others. Ask an administrator who is not.", code: "held" }, 403);
    return { org: a.orgId, store: new KnowledgeStore(sqlite, dir, a.orgId, undefined, actorLabel) };
  };
  const mineOf = (id: string, org: string | null): ManyRecord | null => {
    const r = readRecord(id);
    return r && (org === null || r.org === org) ? r : null;
  };
  const remember = (k: Knowledge, rec: ManyRecord): void => {
    for (const row of rec.rows) {
      if (row.state !== "added" && row.state !== "already") continue;
      const where = row.folder ?? k.store.sources().find((x) => x.kind === "code" && x.name === row.name)?.location ?? null;
      if (where) try { rememberRepo(ctx.db, where); } catch { /* a folder that is gone is not a repository to pick */ }
    }
  };
  /** The rows that were added are read for search in a process of its own (an indexer takes minutes), then every added folder is a repository Start can pick. */
  const goOn = (id: string, store: KnowledgeStore, org: string | null, review: string, bind?: () => void): "running" | "changed" | "refused" | "unconfirmed" => {
    const actor = currentActor();
    const launch: { state: "running" | "changed" | "refused" | "unconfirmed" } = { state: "unconfirmed" };
    const previous = latestFactory(store, id);
    const observing = !!bind || !!previous;
    const checkAdmin = () => {
      if (org !== null && (!actor || actor.kind !== "user" || !actor.userId || actor.orgId !== org ||
          !tokenScopesNow(ctx.db, actor.tokenId)?.includes("org:admin") || standingNow(ctx.db, org, actor.userId).repos !== null)) {
        if (launch.state !== "running") launch.state = "refused";
        throw new Error("Import approval is unavailable.");
      }
    };
    // The selected rows are already indexed by addListed. Observation never runs fact commands or resyncs other sources.
    const check = observing ? () => ({ ok: false, ran: false, note: "Application observation does not run checks." }) : undefined;
    const index = new CodeIndex(dir), k = new Knowledge(store, index, { env: childEnv(), check });
    void (async () => {
      try {
        const rec = await addListed(k, id, observing ? checkAdmin : () => undefined, undefined, {
          check(current) {
            checkAdmin();
            if (previous && !bind) {
              try { applicationPreview(store, current, previous); }
              catch (e) { launch.state = "changed"; throw e; }
            }
            if (manyReview(current) !== review) { launch.state = "changed"; throw new Error("Import review has changed."); }
          },
          saved() {
            // Still under the reviewed import lock, before the first clone. A failed CAS must start no rows.
            if (bind) try { bind(); } catch (e) { launch.state = "changed"; throw e; }
            launch.state = "running";
            running.set(id, { org: store.tenant });
            stopped.delete(id);
          },
        });
        if (launch.state !== "running") return;
        remember(k, rec);
        if (observing) pinFactory(store, rec);
        if (!observing) await syncApart(ctx.startBin ?? "loki", null, file, org ?? (store.tenant || null));
        audit(ctx.db, { kind: "knowledge.connect.add", target: id, result: "ok", detail: `${manyCounts(rec.rows).added} added of ${rec.listed}` });
      } catch (e) {
        if (launch.state === "running") {
          stopped.set(id, homeless(String((e as Error).message)));
          audit(ctx.db, { kind: "knowledge.connect.add", target: id, result: "error", detail: homeless(String((e as Error).message)) });
        }
      } finally {
        try { index.close(); } finally { if (launch.state === "running") running.delete(id); }
      }
    })();
    // addListed validates and writes the durable generation synchronously,
    // before its first await. A response must never credit an unsaved claim.
    return launch.state;
  };
  const connectPost = async (c: Context): Promise<Response> => {
    const g = connectGate(c, true);
    if (g instanceof Response) return g;
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "send JSON" }, 415);
    const body = (await c.req.json().catch(() => null)) as { place?: unknown; add_anyway?: unknown; go?: unknown; id?: unknown; review_token?: unknown; factory?: unknown; yaml?: unknown; revision?: unknown; baseline_token?: unknown } | null;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "send a JSON object with place" }, 400);
    if (body.factory !== undefined) {
      c.header("Cache-Control", "no-store");
      const apply = body.factory === "apply";
      const baseline = body.factory === "baseline";
      if ((!apply && !baseline && body.factory !== "preview") || body.go !== undefined || body.place !== undefined ||
          ((apply || body.yaml !== undefined) && typeof body.yaml !== "string"))
        return c.json({ error: "Preview or apply an application with its reviewed list and YAML.", code: "bad_factory" }, 400);
      const store = g.store;
      const actor = currentActor();
      const canApply = () => g.org === null ? actor?.kind === "owner" : actor?.kind === "user" && actor.userId && actor.orgId === g.org &&
        tokenScopesNow(ctx.db, actor.tokenId)?.includes("org:admin") && standingNow(ctx.db, g.org, actor.userId).repos === null;
      if (!canApply()) return c.json({ error: "Import approval is unavailable.", code: "import_refused" }, 403);
      const rec = typeof body.id === "string" ? mineOf(body.id, g.org) : null;
      if (!rec || (rec.org ?? "") !== store.tenant) return c.json({ error: "No such list.", code: "no_list" }, 404);
      if (network && (rec.kind !== "owner" || rec.rows.some(r => r.state !== "skipped" && (r.folder !== null || !r.address || r.address.startsWith("file:")))))
        return c.json({ error: "Review an organisation on your code host.", code: "owner_address_only" }, 403);
      const stale = () => c.json({ error: "The list or application changed. Reload and preview the current selection.", code: "factory_changed" }, 409);
      if (baseline) {
        const { revision, baseline_token, review_token } = body;
        if (body.yaml !== undefined || body.add_anyway !== undefined || typeof revision !== "string" ||
            typeof review_token !== "string" || typeof baseline_token !== "string")
          return c.json({ error: "Review the current indexed commits before updating the comparison.", code: "bad_factory" }, 400);
        if (manyReview(rec) !== review_token) return stale();
        const check = () => {
          const current = mineOf(rec.id, g.org);
          if (!current || (current.org ?? "") !== store.tenant || running.has(rec.id) ||
              manyReview(current) !== review_token || !canApply()) throw new ScopeChanged();
          return current;
        };
        try {
          const updated = store.db.transaction(() => {
            const accepted = acceptBaseline(store, check(), revision, baseline_token);
            check();
            return accepted;
          }).immediate();
          return c.json(updated);
        } catch (e) {
          if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(String((e as { code?: string })?.code ?? "")))
            return c.json({ error: "The index is busy. Refresh the comparison and retry.", code: "factory_busy" }, 409);
          if (e instanceof ScopeChanged) return c.json({ error: "The application or indexed commits changed. Refresh and review again.", code: "factory_changed" }, 409);
          throw e;
        }
      }
      const previous = latestFactory(store, rec.id);
      if (apply && previous && previous.revision === body.revision && previous.yaml === body.yaml && previous.review_token === body.review_token)
        return c.json(savedFactory(store, previous, rec, running.has(rec.id)));
      if (running.has(rec.id) || manyReview(rec) !== body.review_token || (!apply && previous && body.revision !== previous.revision && body.yaml !== undefined))
        return stale();
      let planned;
      try { planned = applicationPreview(store, rec, previous, body.yaml as string | undefined); }
      catch (e) {
        if (e instanceof ScopeChanged) return stale();
        return c.json({ error: String((e as Error).message).slice(0, 300), code: "bad_factory" }, 400);
      }
      const { view, binding } = planned;
      if (!apply) return c.json(view);
      if (binding.revision !== body.revision) return stale();
      const bind = () => persistFactory(store, binding, rec);
      if (rec.done_at === null) {
        const started = goOn(rec.id, store, g.org, binding.review_token, bind);
        if (started === "refused") return c.json({ error: "Import approval is unavailable.", code: "import_refused" }, 403);
        if (started !== "running") return stale();
      } else {
        try { bind(); } catch (e) { if (e instanceof ScopeChanged) return stale(); throw e; }
      }
      return c.json(savedFactory(store, binding, mineOf(rec.id, g.org), running.has(rec.id)), 202);
    }
    if (body.go === true) {
      const rec = typeof body.id === "string" ? mineOf(body.id, g.org) : null;
      if (!rec) return c.json({ error: typeof body.id === "string" && MANY_ID.test(body.id) ? "No such list. Press List them again." : "Press List them first; the add goes on from that list.", code: "no_list" }, typeof body.id === "string" && MANY_ID.test(body.id) ? 404 : 400);
      if (body.review_token !== undefined && (typeof body.review_token !== "string" || !/^[a-f0-9]{64}$/.test(body.review_token)))
        return c.json({ error: "Read this import again before adding.", code: "bad_import_review" }, 400);
      if (rec.done_at !== null || running.has(rec.id)) return body.review_token === undefined
        ? c.json({ id: rec.id }, 202)
        : c.json({ id: rec.id, state: rec.done_at ? "done" : "running", replayed: true }, 202);
      if (body.review_token === undefined)
        return c.json({ error: "Read this import by ID, review the current rows, then send its review_token with Add.", code: "import_review_required" }, 409);
      const review = manyReview(rec);
      if (body.review_token !== review)
        return c.json({ error: "This import changed. Review the current rows before adding.", code: "import_changed" }, 409);
      const state = goOn(rec.id, g.store, g.org, review);
      if (state === "running") return c.json({ id: rec.id, state, replayed: false }, 202);
      if (state === "refused") return c.json({ error: "Import approval is unavailable.", code: "import_refused" }, 403);
      if (state === "changed") return c.json({ error: "This import changed. Review the current rows before adding.", code: "import_changed" }, 409);
      return c.json({ error: "The import start could not be confirmed. Read this import again.", code: "import_unconfirmed" }, 409);
    }
    const place = typeof body.place === "string" ? body.place.trim() : "";
    if (place === "" || place.length > MANY_PLACE_MAX || /[\u0000-\u001f]/.test(place)) return c.json({ error: "Give a folder that holds your checkouts, or the address of your organisation on your code host.", code: "bad_place" }, 400);
    if (WITH_SECRET.test(place)) return c.json({ error: "The address must not carry a user name or a token. Sign git or gh in on this machine instead.", code: "secret_in_address" }, 400);
    const anyway = body.add_anyway === undefined ? [] : body.add_anyway;
    if (!Array.isArray(anyway) || anyway.length > 5000 || anyway.some((x) => typeof x !== "string" || x.length > 300)) return c.json({ error: "add_anyway is a list of repository names", code: "bad_anyway" }, 400);
    const kind = placeKind(place);
    if (network && kind !== "owner" && !(kind === "one" && isAddress(place))) return c.json({ error: "On a Hub people sign in to, add repositories by the address of your organisation on your code host. Folders on this Hub's machine are for the person who runs it.", code: "owner_address_only" }, 403);
    const index = new CodeIndex(dir);
    try {
      const rec = await listPlace(new Knowledge(g.store, index, { env: childEnv() }), place, { addAnyway: anyway as string[] });
      audit(ctx.db, { kind: "knowledge.connect.list", target: rec.id, result: "ok", detail: `${rec.listed} listed` });
      return c.json(clean(rec, g.store));
    } catch (e) {
      audit(ctx.db, { kind: "knowledge.connect.list", target: "-", result: "refused", detail: String((e as Error).message).slice(0, 300) });
      return c.json({ error: String((e as Error).message).slice(0, 400), code: "not_listed" }, 400);
    } finally {
      index.close();
    }
  };
  /** What each remembered place has that was not there: asked of the hosts at most every ten minutes, and in the background, so the page is never kept waiting. */
  const looked = new Map<string, { at: number; found: { place: string; new_rows: ManyRow[] }[]; asking: boolean }>();
  const connectList = (c: Context): Response => {
    const g = connectGate(c, false);
    if (g instanceof Response) return g;
    c.header("Cache-Control", "no-store");
    if (c.req.query("factories") === "1")
      return c.json({ factories: listFactories(g.store, id => mineOf(id, g.org), id => running.has(id), c.req.query("summary") === "1") });
    const open = allRecords().filter((r) => (g.org === null || r.org === g.org) && r.done_at === null).map((r) => manySummary(r, running.has(r.id)));
    if (c.req.query("pending_only") === "1") return c.json({ open, new: [], looked_at: null });
    const mem = looked.get(g.store.tenant) ?? { at: 0, found: [], asking: false };
    looked.set(g.store.tenant, mem);
    if (!mem.asking && Date.now() - mem.at > RELIST_TTL_MS && g.store.sources().length > 0) {
      mem.asking = true;
      void (async () => {
        try {
          mem.found = await relist(layer(g.store));
        } catch {
          mem.found = [];
        } finally {
          mem.at = Date.now();
          mem.asking = false;
        }
      })();
    }
    return c.json({ open, new: mem.found.filter((f) => f.new_rows.length > 0).map((f) => ({ place: f.place, new_rows: f.new_rows.map((x) => ({ ...x, folder: null })) })), looked_at: mem.at === 0 ? null : new Date(mem.at).toISOString() });
  };
  const connectOne = (c: Context): Response => {
    const g = connectGate(c, false);
    if (g instanceof Response) return g;
    c.header("Cache-Control", "no-store");
    const rec = mineOf(c.req.param("id") ?? "", g.org);
    return rec ? c.json({ ...clean(rec, g.store), counts: manyCounts(rec.rows), running: running.has(rec.id), error: stopped.get(rec.id) ?? null }) : c.json({ error: "No such list.", code: "no_list" }, 404);
  };
  const router = network ? ctx.app : ctx.act;
  router.post("/v1/knowledge/facts/:id/terms", async (c) => {
    const id = c.req.param("id") ?? "";
    const bar = termsBar(c);
    if (bar) {
      audit(ctx.db, { kind: "knowledge.fact_terms", target: id, result: "refused", detail: bar.code });
      return c.json(bar, 403);
    }
    if (!network && !mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "send JSON" }, 415);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const given = body !== null && typeof body === "object" && !Array.isArray(body) ? Object.entries(body) : [];
    if (given.length === 0 || given.some(([key, v]) => !["owner", "review_by", "expires"].includes(key) || (v !== null && typeof v !== "string")))
      return c.json({ error: "send owner, review_by or expires, each text or null", code: "bad_terms" }, 400);
    const terms = Object.fromEntries(given.map(([key, v]) => [key, typeof v === "string" ? v.trim() || null : null])) as Terms;
    const a = currentActor();
    const store = network && a?.kind === "user" ? new KnowledgeStore(sqlite, dir, a.orgId, undefined, actorLabel) : storeNow();
    const item = store.item(id);
    if (!item || !LEARNED.includes(item.kind)) return c.json({ error: "no such fact", code: "no_fact" }, 404);
    // on a shared Hub only what this person may read: the same answer as GET gives for its source
    if (network) {
      const from = asked(c);
      if (from instanceof Response) return from;
      try { from.k.facts(from.who, { source: item.source_id, limit: 1 }); } catch (e) {
        if (!(e instanceof KnowledgeRefusal)) throw e;
        return c.json({ error: "no such fact", code: "no_fact" }, 404);
      }
    }
    // the change and its audit row are written together, or neither is
    const problem = sqlite.transaction((): string | null => {
      const was = termsOf(item);
      const why = setTerms(store, id, terms);
      if (why === null) recordAction(sqlite, { kind: "knowledge.fact_terms", target: id, result: "ok", detail: `was: ${termsWords(was!)}; now: ${termsWords(termsOf(store.item(id)!)!)}`, org: store.tenant || null });
      return why;
    })();
    if (problem !== null) {
      const code = problem === KEPT_IN_REPOSITORY ? "kept_in_repository" : termsOf(item) === null ? "terms_unavailable" : "bad_terms";
      return c.json({ error: problem, code }, code === "bad_terms" ? 400 : 409);
    }
    const now = store.item(id)!;
    return c.json({ id, ...termsOf(now), expired: lapsed(now, store.now()) });
  });
  router.post("/v1/knowledge/connect", connectPost);
  router.get("/v1/knowledge/connect", connectList);
  router.get("/v1/knowledge/connect/:id", connectOne);
  router.get("/v1/knowledge/connect/:id/overview", (c) => {
    c.header("Cache-Control", "no-store");
    const g = connectGate(c, false);
    if (g instanceof Response) return g;
    const rec = mineOf(c.req.param("id") ?? "", g.org);
    const row = rec && (rec.org ?? "") === g.store.tenant ? latestFactory(g.store, rec.id) : null;
    if (!rec || !row) return c.json({ error: "No such application." }, 404);
    const changed = c.req.queries("changed") ?? [];
    if (changed.length > 1) return c.json({ error: "Select one repository." }, 400);
    try {
      const view = applicationOverview(ctx.db, ctx.repoDir, g.store, row, rec, running.has(rec.id), changed[0] ?? null);
      if (!view) return c.json({ error: "Select a repository in this application." }, 400);
      return c.json(view);
    } catch (e) {
      if (e instanceof ScopeChanged) return c.json({ error: "The application changed. Review a new list.", code: "factory_changed" }, 409);
      return c.json({ error: "Application overview unavailable. Refresh and retry." }, 503);
    }
  });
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
    if (!network && !mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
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
  ctx.onClose?.(() => clearInterval(timer));
  ctx.app.post("/v1/knowledge/mcp", async (c) => {
    if (!network && !mutationAllowed(ctx, c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const from = asked(c);
    if (from instanceof Response) return from;
    const server = knowledgeServer(from.k, from.who);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }); // one request, one answer, nothing kept between them
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
}
