import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cleanupLeakedFixtures } from "../db/fixture-cleanup.ts";
import { isPgUrl, openDb, storeLabel, type Db } from "../db/migrate.ts";
import { PgDatabase } from "../db/pg.ts";
import { runs } from "../db/schema.ts";
import { ingest, strayRun } from "./ingest.ts";
import { forgetFacts } from "./montrics_facts.ts";
import { badAnswer, defaultAnswerDir } from "./answer.ts";
import { answersOf, askedOf, giveAnswer, unnamedAnswer } from "./answers.ts";
import { fillRun, listRuns, recomputeLegacy, runDetail, runFilterQuery } from "./runs.ts";
import { syncChanges } from "./changes.ts";
import { actorLabel, anyToken, apiGuard, askedView, cameSecure, currentActor, hostGuard, tokenMatches, isLoopbackHost, openRoute, peerIsLoopback, phoneRoute, runInOrg } from "./auth.ts";
import { providerOrgs } from "../db/people.ts";
import { ensureOwnerTenant, tenantMoveLine } from "../db/tenancy.ts";
import { audit } from "./audit.ts";
import { background, errorBody, failureOf } from "./error_words.ts";
import { damagedAudit, damagedRuns, damagedWork, runKeyOf, unreadableSentence } from "../db/unreadable.ts";
import { within } from "../db/company.ts";
import { streamTick } from "./audit_stream.ts";
import { readReceiptsAgain, syncWork } from "./work_index.ts";
import { backfill } from "../shipper/backfill.ts";
import { applyRetention, dropSeen, removeRun } from "../db/prune.ts";
import { START_WATCH_MS, type runCheck, type spawnStart } from "./spawn.ts";
import { goOnCut, reconcileDeadRuns } from "./reconcile.ts";
import { followLocal } from "./follow.ts";
import { accuracyState, accuracyTick, defaultGh, runBaseOf, runFolderOf, setSentHome, syncLocalRepos, type AccuracyPass, type GhRunner, type PrProofSource } from "./repos.ts";
import { estateTick } from "./routes/estate.ts";
import { holesTick } from "./routes/holes.ts";
import { registerLeasedGoalWorker, settleHere, type WorkerOffer } from "./routes/start.ts";
import { seenHome } from "./routes/artifacts.ts";
import { registerRoutes, type ServiceCtl } from "./routes/index.ts";
import { numbersTick } from "./routes/numbers.ts";
import { awayDoor, awayKeeps, awaySecure, cameAway, farHosts, type DoorSeams } from "./routes/door.ts";
import { continueHere } from "./routes/control.ts";
import { hubWorkQueue, paymentReconciler, stopOf } from "./routes/queue.ts";
import { RPC } from "../../../../loki-ts/src/integrations/a2a.ts";

const MAX_BODY = 1_000_000;

/** The built UI: packages/control-plane/ui/dist, found from src/server (source run) or dist (bundled server). */
const defaultUiDir = () => [join(import.meta.dir, "../../ui/dist"), join(import.meta.dir, "../ui/dist")].find((d) => existsSync(join(d, "index.html")));

/** What a /v1 answer carries on the wire. A GET with a JSON body: an ETag made from this caller's own body (304 when they hold it), gzip over 1 KB, and
 *  "private, no-cache". A route that said no-store keeps it and gets no ETag, a route's own ETag is left alone, and an event stream or a download is left
 *  as the route made it. Registered first, so it sees the body every other layer left; Server-Timing is on every answer. */
const wire: MiddlewareHandler = async (c, next) => {
  const began = performance.now();
  await next();
  const r = c.res;
  if (c.req.method === "GET" && (r.headers.get("content-type") ?? "").startsWith("application/json") && !r.headers.has("content-disposition") && !r.headers.has("content-encoding")) {
    let body: Uint8Array<ArrayBuffer> = new Uint8Array(await r.arrayBuffer()), status = r.status;
    const headers = new Headers(r.headers);
    headers.delete("content-length");
    headers.append("vary", "Authorization, Accept-Encoding");
    let held = false;
    if (!/\bno-store\b/.test(headers.get("cache-control") ?? "")) {
      headers.set("cache-control", "private, no-cache");
      if (status === 200 && !headers.has("etag")) {
        const tag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
        headers.set("etag", `W/${tag}`);
        held = (c.req.header("if-none-match") ?? "").split(",").some((t) => t.trim().replace(/^W\//, "") === tag);
      }
    }
    if (held) { status = 304; headers.delete("content-type"); }
    else if (body.length > 1024 && /\bgzip\b/.test(c.req.header("accept-encoding") ?? "")) {
      body = Bun.gzipSync(body);
      headers.set("content-encoding", "gzip");
    }
    c.res = undefined; // Hono would otherwise lay the old answer's headers over the new ones
    c.res = new Response(held ? null : body, { status, headers });
  }
  c.res.headers.set("server-timing", `app;dur=${(performance.now() - began).toFixed(1)}`);
};

/** dbPath ":memory:" for tests. Migrations run here. /ready rechecks the current store on each request. */
export function createApp(opts: { prProofSource?: PrProofSource; dbPath: string; uiDir?: string; answerDir?: string; /** the owner token; serve.ts always gives one, only an app bound to no port (a test) has none */ token?: string; /** the name the token holder's actions are recorded under */ owner?: string; loopbackOnly?: boolean; repoDir?: string; startBin?: string; localGoalInject?: import("./routes/start.ts").GoalWorker["inject"]; localOutcomeCorrection?: import("./routes/programs.ts").LocalOutcomeCorrection; incidentProvider?: import("../../../../loki-ts/src/util/code_host.ts").IncidentProvider; incidentEnrollment?: import("./routes/ship.ts").IncidentEnrollment; spawnImpl?: typeof spawnStart; checkImpl?: typeof runCheck; ghImpl?: GhRunner; /** this server's own install directory (serve.ts passes it): once it is gone the page says so and onInstallGone runs */ installDir?: string; onInstallGone?: () => void; /** #743: the wrapper that keeps this server up, and how the server exits for a restart or a stop (serve.ts passes the real one, tests a recorder) */ service?: ServiceCtl; /** LOKI_TENANCY=1 (serve.ts): scoped API tokens from the store, beside the owner token */ tenancy?: boolean; /** B1 LOKI_QUEUE=control (serve.ts): the work queue routes under /v1/queue; off = not mounted */ queue?: boolean; /** D3 LOKI_CP_ACCURACY=1 (serve.ts): the accuracy ledger refresh pass on the reconcile timer (loopback-bound servers only); off = no GitHub call */ accuracy?: boolean; /** HUB-ACTIONS: where each Hub-spawned start's output goes (0600 logs); default: requests/ beside the database file, none for ":memory:" */ requestsDir?: string | null; /** how long a start click waits for the CLI's first answer (spawn.ts START_WATCH_MS; 0 when spawnImpl is a stub) */ startWatchMs?: number; /** E3: the newest published release, from the update-check cache (serve.ts passes loki-ts latestReader; tests an injected source; absent: null, no registry read) */ latestVersion?: () => string | null; /** the second app of one process, the one other machines reach (serve.ts, when sharing is on): it shares the first app's store, runs no timer and no start-up work, accepts neither the owner token nor the lkb_ of a browser of this machine, and answers only a Host that names this machine, its share names or its public address */ /** the address people open this Hub on (serve.ts LOKI_CONTROL_PUBLIC_URL): what links the Hub makes begin with */ publicUrl?: string | null; /** why the network listener is not up although the switch is on (serve.ts writes it after this app is made) */ shareState?: { problem: string | null }; far?: { names: string[]; public_url: string | null; /** its listener speaks https itself */ secure?: boolean; shared?: { db: Db; sqlite: Database } }; /** where share.json is (routes/door.ts): GET and PUT /v1/share */ shareFile?: string | null; /** the tests' seams for routes/door.ts */ door?: DoorSeams }) {
  const uiDir = opts.uiDir ?? defaultUiDir();
  const far = !!opts.far;
  const { db, sqlite } = opts.far?.shared ?? openDb(opts.dbPath); // a SQLite file, or a postgres:// URL that connects or throws one sentence; the second app of a process uses the first's store
  if (opts.tenancy && !far) { // #991: before anything below writes a row, so every row lands in a tenant
    const moved = tenantMoveLine(ensureOwnerTenant(db, opts.owner ?? "owner"));
    if (moved) process.stdout.write(`loki-control: ${moved}\n`);
  }
  if (!far) { cleanupLeakedFixtures(sqlite); recomputeLegacy(db); }
  if (!far) try { syncChanges(db, fillRun); } catch (err) { background("rebuilding the change list", err); } // A1: never blocks the server
  if (!far) try { reconcileDeadRuns(db, { cut: (r) => { void goOnCut(db, r).catch((err) => background("going on after a restart", err)); } }); } catch (err) { background("reconciling dead runs at start", err); } // review M1: the server always starts
  if (!far) try { syncWork(db); } catch (err) { background("filling the work index at start", err); } // a store of an older version is filled here, not on the first page a person opens
  // D3 accuracy ledger (LOKI_CP_ACCURACY=1, serve.ts): one bounded GitHub refresh pass on the same 60 s timer, on a loopback-bound server only (gh
  // runs on this machine, as /v1/pr-state does). Off: no pass, no gh call, nothing written to pr_outcomes.
  const accState = opts.accuracy && opts.loopbackOnly ? accuracyState() : null;
  const accTick = (): Promise<AccuracyPass | null> => (accState ? accuracyTick(db, opts.ghImpl ?? defaultGh, accState) : Promise.resolve(null));
  // #992: retention is applied at the start and once an hour; a failure is one line and the next hour tries again
  let keptAt = 0;
  const requestsDir = opts.requestsDir !== undefined ? opts.requestsDir : opts.dbPath === ":memory:" || isPgUrl(opts.dbPath) ? null : join(dirname(resolve(opts.dbPath)), "requests");
  setSentHome(seenHome(requestsDir)); // where repos.ts finds what a runner sent: the folder routes/artifacts.ts keeps it in
  const keep = (): void => {
    if (!opts.tenancy || Date.now() - keptAt < 3_600_000) return;
    keptAt = Date.now();
    try { for (const p of applyRetention(sqlite, new Date(), seenHome(requestsDir))) process.stdout.write(`${new Date().toISOString()} loki-control: retention removed ${Object.entries(p.removed).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(", ")} of ${p.org} from before ${p.before}\n`); } catch (err) { background("applying retention", err); }
  };
  if (!far) keep();
  let following = false; // one pass at a time: a slow forge never holds the timer
  const follow = (): void => {
    if (far || following) return;
    following = true;
    void followLocal(db, { bin: opts.startBin, queue: !!opts.queue }).catch((err: unknown) => background("following pull requests", err)).finally(() => { following = false; });
  };
  // the receipts of runs an older Hub stored are read at the start, and again only when this machine has another folder than at the last look
  let folders: string | null = null;
  const receipts = (): void => {
    if (far) return;
    const now = JSON.stringify(sqlite.query("select source_id, realpath from local_repos order by source_id").all());
    if (now === folders) return;
    try { if (readReceiptsAgain(db) > 0) forgetFacts(db); folders = now; } catch (err) { background("reading stored receipts", err); }
  };
  let closed = false;
  const paymentTick = !far && opts.loopbackOnly && opts.token && opts.queue && process.env.LOKI_QUEUE_AUTO_RECONCILE === "1"
    ? paymentReconciler(sqlite, () => closed) : null;
  const payments = () => { void paymentTick?.().catch((err: unknown) => background("reading signed payment receipts", err)); };
  const reconciler = setInterval(() => {
    keep();
    try { receipts(); } catch (err) { background("reading stored receipts", err); }
    follow();
    try { damagedRuns(sqlite); } catch (err) { background("looking for damaged records", err); }
    try { reconcileDeadRuns(db, { cut: (r) => { void goOnCut(db, r).catch((err) => background("going on after a restart", err)); } }); } catch (err) { background("reconciling dead runs", err); }
    void accTick().catch((err: unknown) => background("reading pull request outcomes", err));
    void settleHere(sqlite).catch((err: unknown) => background("closing work started here", err));
    payments();
    try { holesTick(sqlite); } catch (err) { background("checking known holes", err); }
    try { estateTick(sqlite); } catch (err) { background("reading versions", err); }
    void numbersTick(sqlite).catch((err: unknown) => background("reading watched numbers", err));
  }, 60_000);
  reconciler.unref();
  if (far) clearInterval(reconciler); // the first app of the process runs the timers
  // #861: the audit records go to the sinks that are set, a pass every five seconds, one at a time
  let streaming = false;
  const streams = setInterval(() => {
    if (far || !opts.tenancy || streaming) return;
    streaming = true;
    void streamTick(sqlite).catch((err: unknown) => background("sending the audit stream", err)).finally(() => { streaming = false; });
  }, 5_000);
  streams.unref();
  const answerDir = opts.answerDir ?? defaultAnswerDir();
  const app = new Hono();
  app.use("/v1/*", wire);
  // every JSON error leaves with plain, who_fixes, action and raw apart (error_words.ts); the route's own error and code stay as they were
  app.use("*", async (c, next) => {
    await next();
    const r = c.res;
    if (r.status < 400 || !(r.headers.get("content-type") ?? "").includes("application/json")) return;
    const out = errorBody(r.status, await r.clone().json().catch(() => null));
    if (!out) return;
    const headers = new Headers(r.headers);
    headers.delete("content-length");
    c.res = new Response(JSON.stringify(out), { status: r.status, headers });
  });
  // an API path this Hub does not serve (a part that is off, or an older server) answers as every other error does, never a bare page
  app.notFound((c) => c.req.path.startsWith("/v1/")
    ? c.json({ error: "This Hub does not serve this route. The work queue routes are there only when the queue is on.", code: "route_not_served" }, 404)
    : c.text("404 Not Found", 404));
  app.onError((err, c) => {
    background(`answering ${c.req.method} ${c.req.routePath}`, err);
    return c.json({ error: currentActor()?.kind === "owner" ? (err.message.split("\n")[0] ?? "internal error") : "internal error", code: failureOf(err) ?? "internal" }, 500);
  });
  // No other page may draw the Hub inside itself: a page served from another port of this machine (what an agent builds, say) counts as the same site, so a
  // frame of the Hub there would be signed in, and a click meant for that page could land on Allow.
  app.use("*", async (c, next) => { await next(); c.res.headers.set("x-frame-options", "DENY"); if (!c.res.headers.has("content-security-policy")) c.res.headers.set("content-security-policy", "frame-ancestors 'none'"); });
  if (opts.loopbackOnly) {
    // localhost and [::1] are other origins than 127.0.0.1 (the browser keeps its sign-in per origin), so a page asked for under those names goes to the recorded address, path and query kept (the browser keeps the #page)
    app.use("*", async (c, next) => {
      const m = /^(localhost|\[::1\])(:\d+)?$/i.exec(c.req.header("host") ?? ""), p = c.req.path;
      if (m && (c.req.method === "GET" || c.req.method === "HEAD") && !/^\/(v1|scim|auth|health|live|ready)(\/|$)/.test(p)) return c.redirect(`http://127.0.0.1${m[2] ?? ""}${p}${new URL(c.req.url).search}`, 307);
      return next();
    });
    app.use("*", hostGuard()); // a non-loopback Host is refused (DNS rebinding)
  } else if (far) app.use("*", hostGuard(farHosts({ names: opts.far!.names, public_url: opts.far!.public_url }))); // another machine: a Host that names this machine, its share names or its public address
  const cameNamed = opts.far ? cameSecure(opts.far) : undefined;
  const secure = cameNamed ? (c: Context): boolean => cameNamed(c) || awaySecure(c) : undefined;
  const guard = apiGuard({ db, token: opts.token, owner: opts.owner ?? "owner", tenancy: opts.tenancy, remote: !opts.loopbackOnly, ownerOff: far, secure, ...(far ? { away: cameAway } : {}) });
  if (far) app.use("*", awayDoor(guard));
  app.use("/v1/*", guard);
  app.use("/scim/v2/*", guard); // #860: an identity provider's token (routes/scim.ts)
  if (far) app.use("*", awayKeeps);
  // Every write route takes an object: a body that is JSON but not one (null, a list, a number) is answered here, once, for all of them. A body that is no
  // JSON at all is left to the route, which says so; /v1/knowledge/mcp speaks JSON-RPC, where a list is a request.
  // A job's fire address is left alone: it names its caller before it reads a byte of the body (routes/lines.ts).
  // A chat adapter's inbound address too: it checks the adapter's signature before it reads the body as data (routes/chat.ts). A station's answer the same (routes/stations.ts).
  // A signal source's address the same way, and /v1/signals takes a list by its contract (routes/signals.ts) and refuses anything else itself.
  app.use("*", async (c, next) => {
    const m = c.req.method;
    if (m === "GET" || m === "HEAD" || m === "OPTIONS" || c.req.path === "/v1/knowledge/mcp" || /^\/v1\/jobs\/[^/]+\/fire$/.test(c.req.path) || /^\/v1\/chat\/in\/[^/]+$/.test(c.req.path) || /^\/v1\/stations\/answer\/[^/]+$/.test(c.req.path) || /^\/v1\/signals\/in\/[^/]+\/[^/]+$/.test(c.req.path) || c.req.path === "/v1/signals" || !(c.req.header("content-type") ?? "").toLowerCase().includes("json")) return next();
    let body: unknown;
    try { body = JSON.parse(await c.req.text()); } catch { return next(); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.req.path === "/v1/a2a" // JSON-RPC too: its caller reads the refusal in its own shape
      ? c.json({ jsonrpc: "2.0", id: null, error: { code: RPC.request, message: "not a JSON-RPC 2.0 request" } })
      : c.json({ error: "the request body must be a JSON object", code: "bad_body" }, 400);
    // A signed-in request may have waited for the body while a session ended or its role or repositories changed.
    // Resolve the actor again with the same guard, including the run check, before a write sees that actor.
    const a = currentActor();
    return a && (a.kind === "owner" ? a.browser : a.tokenId) && c.req.path.startsWith("/v1/") ? guard(c, next) : next();
  });
  // A page about one run, piece of work or change that holds a damaged record says so instead of drawing from half a record. The route runs first, so who
  // may see it is decided as always.
  app.use("/v1/*", async (c, next) => {
    await next();
    const who = currentActor();
    if (c.req.method !== "GET" || !(c.res.ok || (c.res.status === 404 && (!who || who.kind === "owner")))) return; // the owner also hears why a piece left out of the lists is not found
    const at = /^\/v1\/(runs|work|changes)\/([^/]+)(?:\/([^/]+))?/.exec(c.req.path), damaged = at ? damagedRuns(sqlite) : null;
    if (!at || !damaged?.size) return;
    let kind = at[1], a = at[2]!, b = at[3];
    try { a = decodeURIComponent(a); b = b === undefined ? b : decodeURIComponent(b); } catch { return; }
    if (kind === "runs" && a.includes(":")) { b = a.slice(a.indexOf(":") + 1); a = a.slice(0, a.indexOf(":")); }
    const hit = kind === "runs" && b !== undefined ? damaged.has(runKeyOf(a, b)) : [...damaged].some((k) => {
      const s = k.slice(0, k.indexOf("/")), r = k.slice(s.length + 1);
      return r === a || !!sqlite.query("select 1 x from runs where source_id = ? and run_id = ? and change_id = ?").get(s, r, a) || !!sqlite.query("select 1 x from work_runs where source_id = ? and run_id = ? and work_id = ?").get(s, r, a);
    });
    if (hit) c.res = c.json({ error: "A record of this work could not be read. Nothing was deleted. Restore the Hub's database from a copy to see it again.", code: "record_unreadable" }, 422) as Response;
  });
  app.use("*", async (c, next) => { await next(); if (c.req.method !== "GET" && c.req.method !== "HEAD") forgetFacts(db); }); // what was just written shows in Montrics as soon as in Needs you
  if (opts.token && !far) app.get("/open/:ticket", openRoute(opts.token, db, opts.owner ?? "owner", !!opts.loopbackOnly)); // a link signs a browser of this machine in
  if (opts.token && secure) app.get("/open/:code", phoneRoute(opts.token, db, opts.owner ?? "owner", secure)); // the second app takes a phone's link only
  // Malformed percent-encoding is a client error on every route, not a 500 (or a misleading 404).
  app.use("*", async (c, next) => {
    try { decodeURIComponent(new URL(c.req.url).pathname); } catch { return c.json({ error: "malformed URL encoding" }, 400); }
    return next();
  });

  // version = what this process started as; installed_version = what is on disk now. They differ after an upgrade while the CP kept running.
  const readInstalled = (): string => { for (const f of [process.env.LOKI_VERSION_FILE, join(import.meta.dir, "../../../../VERSION")]) { try { if (f) return readFileSync(f, "utf8").trim() || "unknown"; } catch { /* next */ } } return "unknown"; };
  const startVersion = process.env.LOKI_CONTROL_VERSION || readInstalled();
  // ui: whether the dashboard page this server answers "/" with is on disk now (false once the install it was started from was removed).
  // keeper_pid: the `loki control serve` wrapper that owns this server (null when not started by loki); a stop checks it equals the recorded PID.
  // tenancy: install_path is this machine's layout (and part of a checkout's source id), so once the store holds an API token only the owner gets it; nor does
  // another machine without the owner's token, which would read the host of a team's database here.
  const healthOwner = (c: Context): boolean => !far && ((!!opts.token && tokenMatches(c.req.header("authorization"), opts.token)) ||
    ((!!opts.loopbackOnly || peerIsLoopback(c)) && (!opts.tenancy || anyToken(db) === false)));
  // db: the store this server uses (owner only, as install_path; never a password), so a second start on the same store finds this one and uses it.
  const dbFile = opts.dbPath === ":memory:" || isPgUrl(opts.dbPath) ? null : resolve(opts.dbPath), store = opts.dbPath === ":memory:" ? null : storeLabel(opts.dbPath);
  // whether people can sign in here; a store that does not answer never fails /health
  const signIn = (): string | null => { try { return opts.tenancy && providerOrgs(db).length > 0 ? "/auth/login" : null; } catch { return null; } };
  for (const path of ["/health", "/live", "/ready"]) app.use(path, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  app.get("/health", (c) => c.json({ service: "loki-control", pid: process.pid, ...(healthOwner(c) ? { install_path: import.meta.dir, db: store } : {}), version: startVersion, installed_version: readInstalled(), ui: !!uiDir && existsSync(join(uiDir, "index.html")), keeper_pid: opts.service?.keeperPid ?? null, supervised: typeof opts.service?.keeperPid === "number", act: !!opts.loopbackOnly, sign_in: signIn(), queue: !!opts.queue, hub_work: opts.queue && (!opts.loopbackOnly || hubWorkQueue()) ? "queue" : "local" }));
  // Unlike /health's sign-in hints, liveness never consults the database.
  app.get("/live", (c) => c.json({ live: true }));
  app.get("/ready", (c) => {
    let ready = false;
    try {
      // A shared listener must probe the very handle backing its routes.
      // A local store must never satisfy a configured Postgres probe.
      const pg = isPgUrl(opts.dbPath);
      if (!closed && db.$client === sqlite) {
        ready = sqlite instanceof PgDatabase
          ? (!pg || sqlite.filename === store) && sqlite.ready(!!opts.queue) === true
          : !pg && !!sqlite.query("select 1").get();
      }
    } catch { /* Never include a database error or connection string in a probe. */ }
    return c.json({ ready }, ready ? 200 : 503);
  });

  app.post("/v1/ingest", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "body over 1 MB" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    const a = currentActor();
    const stream = (body as { run_id?: unknown } | null)?.run_id;
    if (a && a.kind !== "owner" && typeof stream === "string" && stream.startsWith("merge-queue-"))
      return c.json({ error: "Queue observations require the Hub owner." }, 403);
    if (opts.tenancy && a && a.kind !== "owner" && a.item && strayRun(db, a.item, body)) return c.json({ error: "this run token is for another organisation's work", code: "run_not_in_org" }, 403);
    const localOwnerStart = opts.loopbackOnly === true && !far && peerIsLoopback(c) && !!opts.token &&
      a?.kind === "owner" && a.browser === undefined && tokenMatches(c.req.header("authorization"), opts.token);
    const r = ingest(db, body, localOwnerStart);
    return c.json(r.body, r.status);
  });

  // what the lists leave out, so it is never silent: the count and the sentence, for the runs this caller may see
  app.get("/v1/unreadable", (c) => {
    const asked = askedView(c, db);
    if (asked instanceof Response) return asked;
    let work = 0;
    if (asked.view) for (const k of damagedRuns(sqlite)) { const s = k.slice(0, k.indexOf("/")); if (db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, s), eq(runs.runId, k.slice(s.length + 1)), within(asked.view, runs.orgId, runs.originRepo))).get()) work++; }
    else work = damagedWork(sqlite).size;
    const audits = currentActor()?.kind === "service" || asked.view ? 0 : damagedAudit(sqlite);
    return c.json({ work, audit: audits, sentence: unreadableSentence(work, audits) });
  });
  app.get("/v1/runs", (c) => {
    const q = c.req.query(), asked = askedView(c, db); // tenancy: a scoped token sees only its organisation's repositories, or those it is held to
    if (asked instanceof Response) return asked;
    return c.json(listRuns(db, { verdict: q.verdict, repo: q.repo, since: q.since, until: q.until, group_id: q.group_id, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor, view: asked.view,
      ...runFilterQuery(q) })); // RELEASE C: runner, actor, model
  });
  const canReach = (source: string) => !!opts.queue || !!sqlite.query("select 1 from local_repos where source_id = ?").get(source);
  const detail = (c: { json: (b: unknown, s?: 404) => Response }, source: string, run: string) => {
    const d = runDetail(db, source, run);
    const actor = currentActor();
    const question = d?.question && actor && actor.kind !== "owner"
      ? { ...d.question, can_answer: actor.scopes.includes("runs:write") && runInOrg(db, source, run, actor, true) && canReach(source) }
      : d?.question;
    // HUB-QUEUE local_repo: this Hub's machine has the run's folder or the base its worktree was cut from; false: an act on it goes through the work queue
    return d ? c.json({ ...d, question, local_repo: !!runFolderOf(db, source, run) || !!runBaseOf(db, source, run) }) : c.json({ error: "run not found", code: "run_not_found" }, 404); // code: the UI names what is missing, never "older version"
  };
  app.get("/v1/runs/:source/:run", (c) => detail(c, c.req.param("source"), c.req.param("run")));
  app.use("/v1/runs/:source/:run/answer", async (c, next) => {
    await next();
    if (c.req.method !== "POST") return;
    const who = c.get("answeredBy" as never) as { by: string; from: string } | undefined;
    audit(db, { kind: "run.answer", target: `${c.req.param("source")}/${c.req.param("run")}`.slice(0, 300), result: String(c.res.status), ...(who ? { detail: `by ${who.by} from ${who.from}` } : {}) });
  });
  // #1030: who answered what the run is waiting on, for everybody who may read the run
  app.get("/v1/runs/:source/:run/answers", (c) => c.json(answersOf(db, askedOf(db, c.req.param("source"), c.req.param("run")), actorLabel())));
  // BLOCKED answer: only for a run blocked on a question; JSON content type required (blocks cross-site form posts).
  app.post("/v1/runs/:source/:run/answer", async (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const text = await c.req.text();
    if (text.length > 20_000) return c.json({ error: "body too large" }, 413);
    let body: { answer?: unknown; decide?: unknown; choose?: unknown; revision?: unknown; candidates?: unknown } | null;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    // tenancy (M2): an answer file is read by `loki answer` in a checkout on this machine, so a scoped token may answer only a run of its
    // organisation (the guard checks that) whose source is a repository discovered here; the reply carries no server path for it. Every run
    // was shipped by the owner (no scoped ingest in this release), so no other check is needed.
    const actor = currentActor(), scoped = !!actor && actor.kind !== "owner";
    // HUB-QUEUE: with the work queue on, an answer for a run of another machine goes to that repository's worker (below), so it is allowed
    if (scoped && !canReach(source)) return c.json({ error: "a token can answer only a run of a repository on the Control Plane's machine", code: "source_not_local" }, 403);
    const d = runDetail(db, source, run);
    if (!d) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    if (!d.blocked_question) return c.json({ error: "This run is not waiting on a question any more. Reload the page to see where it stands." }, 409);
    if (body?.revision !== undefined && body.revision !== d.question?.revision) return c.json({ error: "The question changed. Your answer was not saved. Reload to review the latest question.", code: "question_changed" }, 409);
    const by = scoped ? { by: actor.label, from: "hub" as const } : stopOf(body); // #956: chat and the tracker name the person who answered
    c.set("answeredBy" as never, by as never);
    const decide = body?.decide === true; // #746 Let Loki decide: a structured flag, never answer text
    if (decide && d.question?.decidable === false) return c.json({ error: "Loki will not decide this one by itself; please answer it" }, 409);
    const at = askedOf(db, source, run) ?? { source, run, question: d.blocked_question };
    const deps = { db, sqlite, answerDir };
    const bad = body?.choose === undefined ? badAnswer(source, run, body?.answer, decide) : Number.isInteger(body.choose) && body.answer === undefined && !decide ? null : { status: 400 as const, body: { error: "choose is the id of one answer, sent alone" } };
    if (bad) return c.json(bad.body, bad.status);
    // Choosing from a conflict must not undo a decision someone made while this panel was open.
    if (typeof body?.choose === "number" && body.revision !== undefined) {
      const state = answersOf(db, at, by.by), choices = state.answers.filter((a) => a.state !== "set_aside").map((a) => a.id);
      if (!state.conflict || !choices.includes(body.choose) || JSON.stringify(body.candidates) !== JSON.stringify(choices))
        return c.json({ error: "The answers changed. Your choice was not saved. Review the latest decision.", code: "answers_changed" }, 409);
    }
    // review 4 item 3: a scoped caller never replaces an answer nobody is written down for (the owner may, as before)
    if (scoped && unnamedAnswer(deps, at)) return c.json({ error: "this run already has an answer; it was not replaced", code: "answer_exists" }, 409);
    const given = typeof body?.choose === "number" ? { by: by.by, choose: body.choose } : { by: by.by, answer: typeof body?.answer === "string" ? body.answer : undefined, decide };
    // an answer from team chat or from a phone has no resume of its own beside it, so a run whose folder is on this machine goes on at once; a service's is only kept
    const goOn = by.from === "chat" || (far && actor?.kind !== "service") ? (s: string, r: string) => continueHere(sqlite, s, r, actor, c.req.url) : null;
    const { status, body: out } = await giveAnswer(deps, at, given, by, { origin: d.origin_repo ?? null, queue: !!opts.queue, goOn });
    if (scoped && status === 200) {
      const { path: _path, ...rest } = out;
      return c.json(rest, 200);
    }
    return c.json(out, status);
  });
  // Machine-touching actions exist ONLY on a loopback-bound server (otherwise they are never registered: 404).
  // Each request must also come from a loopback peer (the real socket address, not the spoofable Host header; unknown peer fails closed) and carry JSON (blocks cross-site form posts).
  const act = opts.loopbackOnly ? app : new Hono();
  const local = (c: Context) => peerIsLoopback(c) && isLoopbackHost(c.req.header("host")) && (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
  const repoDir = opts.repoDir ?? process.cwd();
  act.post("/v1/import", async (c) => {
    if (!local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    const r = await backfill({
      repoDir,
      env: { LOKI_CONTROL_URL: "http://127.0.0.1", LOKI_CONTROL_TOKEN: opts.token },
      fetchImpl: ((u: string, init: RequestInit) => app.fetch(new Request(u, { ...init, headers: { ...(init.headers as Record<string, string>), host: "127.0.0.1" } }))) as unknown as typeof fetch,
    });
    audit(db, { kind: "runs.import", target: repoDir, result: r.failed.length ? "failed" : "ok", detail: `${r.runs} runs, ${r.sent} events` });
    return c.json({ runs: r.runs, sent: r.sent, failed: r.failed });
  });
  // Remove one run (and its events). Loopback-only like /v1/start (never registered on a non-loopback server). JSON content type blocks cross-site form posts;
  // a browser Origin must match the host this server is served on. Absent Origin (curl, the CLI) is allowed. The audit row is written inside the delete transaction, before the rows go.
  act.delete("/v1/runs/:source/:run", async (c) => {
    if (!peerIsLoopback(c) || !isLoopbackHost(c.req.header("host"))) return c.json({ error: "loopback only" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const origin = c.req.header("origin");
    if (origin !== undefined) {
      let oh = "";
      try { oh = new URL(origin).host.toLowerCase(); } catch { /* refused below */ }
      if (!oh || oh !== (c.req.header("host") ?? "").toLowerCase()) return c.json({ error: "origin not allowed" }, 403);
    }
    const source = c.req.param("source"), run = c.req.param("run");
    const org = db.select({ o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.o;
    const r = removeRun(sqlite, source, run, actorLabel());
    if (r) dropSeen(seenHome(requestsDir), [{ source_id: source, run_id: run }]);
    audit(db, { kind: "run.remove", target: `${source}/${run}`.slice(0, 300), result: r ? "ok" : "not_found", org });
    if (!r) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const left = (sqlite.query("select count(*) n from runs").get() as { n: number }).n;
    return c.json({ ok: true, removed: r, remaining_runs: left });
  });
  // Local discovery fills local_repos (never /v1/ingest). GET /v1/repos (names only, loopback guard) is mounted by routes/index.ts.
  if (!far) syncLocalRepos(db, repoDir);
  receipts();
  // on the app other machines reach nobody is at this computer: a carrier or a proxy that runs here connects from 127.0.0.1 too
  const stops: Array<() => void> = [];
  registerRoutes({ app, act, db, repoDir, prProofSource: opts.token && !far ? opts.prProofSource : undefined, onClose: (stop) => stops.push(stop), token: opts.token, loopback: !!opts.loopbackOnly && !far, far, secure, owner: opts.owner ?? "owner", shareFile: opts.shareFile ?? null, shareState: opts.shareState, publicUrl: opts.far?.public_url ?? opts.publicUrl ?? null, door: opts.door, tenancy: !!opts.tenancy, queue: !!opts.queue, sqlite, peerIsLoopback: far ? () => false : peerIsLoopback, local: far ? () => false : local, startBin: opts.startBin, localGoalInject: far ? undefined : opts.localGoalInject, localOutcomeCorrection: opts.loopbackOnly && !far ? opts.localOutcomeCorrection : undefined, incidentProvider: far ? undefined : opts.incidentProvider, incidentEnrollment: far ? undefined : opts.incidentEnrollment, spawnImpl: opts.spawnImpl, checkImpl: opts.checkImpl, ghImpl: opts.ghImpl, answerDir, requestsDir, startWatchMs: opts.startWatchMs ?? (opts.spawnImpl ? 0 : START_WATCH_MS), service: opts.service, versions: () => ({ version: startVersion, installed_version: readInstalled(), latest_version: opts.latestVersion?.() ?? null }) });
  // :id is `source:run` (run ids never contain a colon), or a run id alone: the newest run of that id the caller may see
  app.get("/v1/runs/:id", (c) => {
    const id = c.req.param("id"), i = id.indexOf(":"), actor = currentActor();
    if (i >= 0) return detail(c, id.slice(0, i), id.slice(i + 1));
    const named = db.select({ s: runs.sourceId }).from(runs).where(eq(runs.runId, id)).orderBy(desc(runs.startedAt)).all();
    return detail(c, named.find((r) => !actor || actor.kind === "owner" || runInOrg(db, r.s, id, actor))?.s ?? "", id);
  });

  // The page's files. Hashed names under /assets never change, so a phone keeps them; the page itself and the manifest are asked for again each time.
  const zipped = new Map<string, { mtime: number; body: Uint8Array<ArrayBuffer> }>();
  const page = (file: string) => new Response(Bun.file(file), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  const asset = (c: Context, f: string, p: string): Response => {
    if (p === "/manifest.webmanifest") return new Response(Bun.file(f), { headers: { "content-type": "application/manifest+json", "cache-control": "no-cache" } });
    // the worker that shows notices: the whole Hub is its scope, and a browser asks for it again each time
    if (p === "/sw.js") return new Response(Bun.file(f), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/" } });
    if (p.startsWith("/icons/")) return new Response(Bun.file(f), { headers: { "content-type": f.endsWith(".svg") ? "image/svg+xml" : "image/png", "cache-control": "public, max-age=86400" } });
    if (p.startsWith("/fonts/") && p.endsWith(".woff2")) return new Response(Bun.file(f), { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=86400" } });
    if (!p.startsWith("/assets/")) return new Response(Bun.file(f));
    const headers = new Headers({ "cache-control": "public, max-age=31536000, immutable" });
    const kind = p.endsWith(".js") ? "text/javascript; charset=utf-8" : p.endsWith(".css") ? "text/css; charset=utf-8" : null;
    if (!kind) return new Response(Bun.file(f), { headers });
    headers.set("content-type", kind);
    headers.set("vary", "accept-encoding");
    if (!/\bgzip\b/.test(c.req.header("accept-encoding") ?? "")) return new Response(Bun.file(f), { headers });
    const mtime = statSync(f).mtimeMs;
    let z = zipped.get(f);
    if (z?.mtime !== mtime) {
      z = { mtime, body: Bun.gzipSync(readFileSync(f)) };
      zipped.set(f, z);
    }
    headers.set("content-encoding", "gzip");
    return new Response(z.body, { headers });
  };
  // Static UI with SPA fallback. Registered last so /v1, /health, /live and /ready always win.
  app.get("*", (c) => {
    let p: string;
    try { p = decodeURIComponent(new URL(c.req.url).pathname); } catch { return c.json({ error: "malformed URL encoding" }, 400); }
    if (!uiDir || /^\/(v1|auth|scim)\//.test(p)) return c.json({ error: "not found" }, 404);
    const root = resolve(uiDir);
    const f = resolve(root, `.${p}`);
    if (f.startsWith(root + sep) && existsSync(f) && statSync(f).isFile()) return f === join(root, "index.html") ? page(f) : asset(c, f, f.slice(root.length).split(sep).join("/"));
    if (/\.[a-z0-9]+$/i.test(p)) return c.json({ error: "not found" }, 404); // a missing asset is a 404, not index.html
    if (!existsSync(join(root, "index.html"))) {
      // The page was there when this server started and is not now: the install was deleted (a test install in a temp directory, an uninstall) while
      // the server kept running. Say so in plain words instead of a raw ENOENT error page, and let the server stop itself when the install is gone.
      const gone = !!opts.installDir && !existsSync(opts.installDir);
      if (gone) opts.onInstallGone?.();
      return c.text(`This dashboard was started from an install that no longer exists${gone ? "" : " in full (its dashboard page is missing)"}; run \`loki dashboard\` to start the current one.\n`, 503);
    }
    return page(join(root, "index.html"));
  });

  // Defer until the Hub has opened successfully. A failed start must not settle work.
  const firstPayments = paymentTick ? setImmediate(payments) : null;
  const workerStop = new AbortController();
  // A local worker registers capabilities directly. The HTTP requester can
  // select only that exact assignment and cannot set the execution environment.
  const offerGoalWorker: WorkerOffer = (details, agreement, worker) =>
    closed || far || !opts.loopbackOnly || !opts.queue || !opts.token ? null :
      registerLeasedGoalWorker(sqlite, details, agreement, { ...worker, signal: AbortSignal.any([worker.signal, workerStop.signal]) });
  return { app, db, offerGoalWorker, accuracyTick: accTick, close: () => {
    if (closed) return;
    closed = true;
    workerStop.abort();
    if (firstPayments) clearImmediate(firstPayments);
    clearInterval(reconciler);
    clearInterval(streams);
    for (const stop of stops) try { stop(); } catch (err) { background("stopping a Hub route", err); }
    if (!opts.far?.shared) sqlite.close();
  } };
}
