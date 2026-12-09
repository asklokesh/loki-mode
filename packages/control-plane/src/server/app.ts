import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { cleanupLeakedFixtures } from "../db/fixture-cleanup.ts";
import { openDb } from "../db/migrate.ts";
import { ingest } from "./ingest.ts";
import { defaultAnswerDir, writeAnswer } from "./answer.ts";
import { fillRun, listRuns, recomputeLegacy, runDetail } from "./runs.ts";
import { syncChanges } from "./changes.ts";
import { actorLabel, anyToken, claimSource, currentActor, hostGuard, tokenMatches, ingestRefusal, scopedShipped, sourceClaim, isLoopbackHost, peerIsLoopback, tenancyGuard, tokenGuard } from "./auth.ts";
import { orgRepos } from "../db/tenancy.ts";
import { audit } from "./audit.ts";
import { backfill } from "../shipper/backfill.ts";
import { removeRun } from "../db/prune.ts";
import type { runCheck, spawnStart } from "./spawn.ts";
import { reconcileDeadRuns } from "./reconcile.ts";
import { syncLocalRepos, type GhRunner } from "./repos.ts";
import { registerRoutes, type ServiceCtl } from "./routes/index.ts";
import { legacyShim } from "./legacy/shim.ts";

const MAX_BODY = 1_000_000;

/** The built UI: packages/control-plane/ui/dist, found from src/server (source run) or dist (bundled server). */
const defaultUiDir = () => [join(import.meta.dir, "../../ui/dist"), join(import.meta.dir, "../ui/dist")].find((d) => existsSync(join(d, "index.html")));

/** dbPath ":memory:" for tests. Migrations run here, so /ready is true as soon as this returns. uiDir overrides the built-UI location. */
export function createApp(opts: { dbPath: string; uiDir?: string; answerDir?: string; token?: string; loopbackOnly?: boolean; repoDir?: string; startBin?: string; spawnImpl?: typeof spawnStart; checkImpl?: typeof runCheck; ghImpl?: GhRunner; /** this server's own install directory (serve.ts passes it): once it is gone the page says so and onInstallGone runs */ installDir?: string; onInstallGone?: () => void; /** #743: the wrapper that keeps this server up, and how the server exits for a restart or a stop (serve.ts passes the real one, tests a recorder) */ service?: ServiceCtl; /** LOKI_TENANCY=1 (serve.ts): scoped API tokens from the store; off = the single-token behaviour, unchanged */ tenancy?: boolean }) {
  const uiDir = opts.uiDir ?? defaultUiDir();
  const { db, sqlite } = openDb(opts.dbPath);
  cleanupLeakedFixtures(sqlite);
  recomputeLegacy(db);
  try { syncChanges(db, fillRun); } catch (err) { process.stderr.write(`loki-control: change projection not rebuilt: ${err instanceof Error ? err.message : String(err)}\n`); } // A1: never blocks the server
  reconcileDeadRuns(db);
  const reconciler = setInterval(() => { try { reconcileDeadRuns(db); } catch { /* best effort */ } }, 60_000);
  reconciler.unref();
  let ready = true;
  const answerDir = opts.answerDir ?? defaultAnswerDir();
  const app = new Hono();
  // token: bearer required on /v1/*. loopbackOnly: reject a non-loopback Host (DNS rebinding). Both off by default; serve.ts sets them from env.
  if (opts.loopbackOnly) app.use("*", hostGuard());
  // tenancy (LOKI_TENANCY=1): tenancyGuard replaces tokenGuard; the owner token still passes, scoped tokens are checked per route. Off: unchanged.
  if (opts.tenancy) app.use("/v1/*", tenancyGuard({ db, ownerToken: opts.token }));
  else if (opts.token) app.use("/v1/*", tokenGuard(opts.token));
  // Malformed percent-encoding is a client error on every route, not a 500 (or a misleading 404).
  app.use("*", async (c, next) => {
    try { decodeURIComponent(new URL(c.req.url).pathname); } catch { return c.json({ error: "malformed URL encoding" }, 400); }
    await next();
  });

  // version = what this process started as; installed_version = what is on disk now. They differ after an upgrade while the CP kept running.
  const readInstalled = (): string => { for (const f of [process.env.LOKI_VERSION_FILE, join(import.meta.dir, "../../../../VERSION")]) { try { if (f) return readFileSync(f, "utf8").trim() || "unknown"; } catch { /* next */ } } return "unknown"; };
  const startVersion = process.env.LOKI_CONTROL_VERSION || readInstalled();
  // ui: whether the dashboard page this server answers "/" with is on disk now (false once the install it was started from was removed).
  // keeper_pid: the `loki control serve` wrapper that owns this server (null when not started by loki); a stop checks it equals the recorded PID.
  // tenancy: install_path helps compute a checkout's source id (sha256 of host and path), which a scoped token could squat; so once the store
  // holds an API token (LOKI_TENANCY on) only the owner gets it: the owner token holder, or on a server with no token anyone without an API
  // token. Tenancy off, or no token created yet: /health is unchanged.
  const healthOwner = (c: Context): boolean => !opts.tenancy || !anyToken(db) || (opts.token ? tokenMatches(c.req.header("authorization"), opts.token) : !/^Bearer lkt_/i.test(c.req.header("authorization") ?? ""));
  app.get("/health", (c) => c.json({ service: "loki-control", pid: process.pid, ...(healthOwner(c) ? { install_path: import.meta.dir } : {}), version: startVersion, installed_version: readInstalled(), ui: !!uiDir && existsSync(join(uiDir, "index.html")), keeper_pid: opts.service?.keeperPid ?? null, supervised: typeof opts.service?.keeperPid === "number" }));
  app.get("/ready", (c) => {
    try { sqlite.query("select 1").get(); } catch { ready = false; }
    return ready ? c.json({ ready: true }) : c.json({ ready: false }, 503);
  });

  app.post("/v1/ingest", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "body over 1 MB" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON" }, 400); }
    // tenancy: a scoped token ingests only its organisation's runs, and its refusals and new runs are audited (all null or skipped when off)
    const actor = currentActor(), scoped = !!actor && actor.kind !== "owner", b = body as { source?: unknown; source_id?: unknown; run_id?: unknown } | null;
    const target = `${String(b?.source ?? b?.source_id ?? "")}/${String(b?.run_id ?? "")}`.slice(0, 300);
    const refused = ingestRefusal(db, actor, body, { refreshLocal: () => syncLocalRepos(db, repoDir) });
    if (refused) { audit(db, { kind: "ingest", target, result: "refused", detail: refused.error }); return c.json({ error: refused.error, code: refused.code }, refused.status); }
    // review 2 item 1: the claim, the shipped-run record and the audit row are written inside the ingest transaction whenever an event was
    // stored, whatever the status (a 409 batch can store events), so no response code skips them
    const r = ingest(db, body, scoped ? { onAccepted: (tx, source, run, accepted, isNew) => {
      claimSource(tx, source, run, (actor as { orgId: string }).orgId);
      if (isNew) audit(tx, { kind: "ingest", target, result: "new run", detail: `${accepted} event(s)` });
    } } : {});
    return c.json(r.body, r.status);
  });

  app.get("/v1/runs", (c) => {
    const q = c.req.query(), actor = currentActor(); // tenancy: a scoped token sees only its organisation's repositories
    return c.json(listRuns(db, { verdict: q.verdict, repo: q.repo, since: q.since, until: q.until, group_id: q.group_id, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor, repos: actor && actor.kind !== "owner" ? orgRepos(db, actor.orgId) : undefined }));
  });
  const detail = (c: { json: (b: unknown, s?: 404) => Response }, source: string, run: string) => {
    const d = runDetail(db, source, run);
    return d ? c.json(d) : c.json({ error: "run not found", code: "run_not_found" }, 404); // code: the UI names what is missing, never "older version"
  };
  app.get("/v1/runs/:source/:run", (c) => detail(c, c.req.param("source"), c.req.param("run")));
  // tenancy: an answer sent with a scoped token is audited with its actor and status (the owner's answers are not, as before)
  if (opts.tenancy) app.use("/v1/runs/:source/:run/answer", async (c, next) => {
    await next();
    const a = currentActor();
    if (a && a.kind !== "owner" && c.req.method === "POST") audit(db, { kind: "run.answer", target: `${c.req.param("source")}/${c.req.param("run")}`.slice(0, 300), result: String(c.res.status) });
  });
  // BLOCKED answer: only for a run blocked on a question; JSON content type required (blocks cross-site form posts).
  app.post("/v1/runs/:source/:run/answer", async (c) => {
    const source = c.req.param("source"), run = c.req.param("run");
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const text = await c.req.text();
    if (text.length > 20_000) return c.json({ error: "body too large" }, 413);
    let body: { answer?: unknown; decide?: unknown } | null;
    try { body = JSON.parse(text) as { answer?: unknown; decide?: unknown } | null; } catch { return c.json({ error: "invalid JSON" }, 400); }
    // tenancy (M2): an answer file is read by `loki answer` in a checkout on this machine, so a scoped token may answer only a run whose source
    // is a repository discovered here and claimed by no organisation (a source a token chose or claimed is never read as anyone's answer); the
    // reply carries no server path for it.
    const actor = currentActor(), scoped = !!actor && actor.kind !== "owner";
    if (scoped && (!sqlite.query("select 1 from local_repos where source_id = ?").get(source) || sourceClaim(db, source) || scopedShipped(db, source, run))) return c.json({ error: "a token can answer only a run of a repository on the Control Plane's machine", code: "source_not_local" }, 403);
    const d = runDetail(db, source, run);
    if (!d) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    if (!d.blocked_question) return c.json({ error: "run is not blocked on a question" }, 409);
    const decide = body?.decide === true; // #746 Let Loki decide: a structured flag, never answer text
    if (decide && d.question?.decidable === false) return c.json({ error: "Loki will not decide this one by itself; please answer it" }, 409);
    const r = writeAnswer(answerDir, source, run, body?.answer, decide);
    if (scoped && r.status === 200) { const { path: _path, ...rest } = r.body; return c.json(rest, 200); }
    return c.json(r.body, r.status);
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
    return c.json({ runs: r.runs, sent: r.sent, failed: r.failed });
  });
  // Remove one run (and its events). Loopback-only like /v1/start (never registered on a non-loopback server); bearer via tokenGuard when a token is set. JSON content type blocks cross-site form posts;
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
    const r = removeRun(sqlite, source, run, actorLabel("http"));
    if (!r) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const left = (sqlite.query("select count(*) n from runs").get() as { n: number }).n;
    return c.json({ ok: true, removed: r, remaining_runs: left });
  });
  // Local discovery fills local_repos (never /v1/ingest). GET /v1/repos (names only, loopback guard) is mounted by routes/index.ts.
  syncLocalRepos(db, repoDir);
  registerRoutes({ app, act, db, repoDir, token: opts.token, tenancy: !!opts.tenancy, peerIsLoopback, local, startBin: opts.startBin, spawnImpl: opts.spawnImpl, checkImpl: opts.checkImpl, ghImpl: opts.ghImpl, answerDir, service: opts.service, versions: () => ({ version: startVersion, installed_version: readInstalled() }) });
  // :id is `source:run` (run ids never contain a colon)
  app.get("/v1/runs/:id", (c) => {
    const id = c.req.param("id");
    const i = id.indexOf(":");
    return i < 0 ? c.json({ error: "id must be source:run" }, 404) : detail(c, id.slice(0, i), id.slice(i + 1));
  });

  // Legacy dashboard paths (CPE-24) are answered by the shim; mounted before the SPA fallback so index.html never shadows them.
  app.route("/", legacyShim({ db, token: opts.token, repoDir, tenancy: !!opts.tenancy }));

  // Static UI with SPA fallback. Registered last so /v1, /health and /ready always win.
  app.get("*", (c) => {
    let p: string;
    try { p = decodeURIComponent(new URL(c.req.url).pathname); } catch { return c.json({ error: "malformed URL encoding" }, 400); }
    if (!uiDir || p.startsWith("/v1/")) return c.json({ error: "not found" }, 404);
    const root = resolve(uiDir);
    const f = resolve(root, `.${p}`);
    if (f.startsWith(root + sep) && existsSync(f) && statSync(f).isFile()) return new Response(Bun.file(f));
    if (/\.[a-z0-9]+$/i.test(p)) return c.json({ error: "not found" }, 404); // a missing asset is a 404, not index.html
    if (!existsSync(join(root, "index.html"))) {
      // The page was there when this server started and is not now: the install was deleted (a test install in a temp directory, an uninstall) while
      // the server kept running. Say so in plain words instead of a raw ENOENT error page, and let the server stop itself when the install is gone.
      const gone = !!opts.installDir && !existsSync(opts.installDir);
      if (gone) opts.onInstallGone?.();
      return c.text(`This dashboard was started from an install that no longer exists${gone ? "" : " in full (its dashboard page is missing)"}; run \`loki dashboard\` to start the current one.\n`, 503);
    }
    return new Response(Bun.file(join(root, "index.html")));
  });

  return { app, db, close: () => { clearInterval(reconciler); sqlite.close(); } };
}
