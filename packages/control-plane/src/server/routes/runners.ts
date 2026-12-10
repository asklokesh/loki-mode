// Runner registry (Loki Hub). New file: no route module owns the machines that report runs. A CLI run, a queue worker, or a CI run with
// LOKI_CONTROL_URL set reports a small identity (loki-ts/src/e10ext/runner_report.ts) to POST /v1/runners/report at start and every 60 s; this
// module keeps the runners table from those reports and serves GET /v1/runners and DELETE /v1/runners/:id (forget a gone runner).
// Trust: the report is the owner's (declared machine in auth.ts ROUTE_SCOPES, so a scoped token is refused before a handler runs, as for /v1/ingest).
// A run link names a source and a run id the caller chose; it is stored as a claim and counted only where the server's own runs table holds that
// run, and a scoped reader's organisation comes from that runs row (origin_repo), never from report text. First claim of a run wins.
// Mounted as the work queue is: a non-loopback bind needs the owner token (else nothing is mounted); a loopback bind answers loopback requests only.
// Nothing here touches a receipt, a verdict or a gate.
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { audit } from "../audit.ts";
import { currentActor } from "../actor.ts";
import { isLoopbackHost } from "../auth.ts";
import { orgRepos } from "../../db/tenancy.ts";
import type { RouteCtx } from "./index.ts";
import { originOk } from "./start.ts";
import { sameOrigin } from "./session_control.ts";

/** live: heard within 3 report intervals (the CLI and the worker report every 60 s). quiet: heard within a day. gone: older; only gone can be forgotten. */
export const LIVE_MS = 3 * 60_000;
export const GONE_MS = 24 * 60 * 60_000;
export const MAX_BODY = 8_000;
export const MAX_RUNNERS = 10_000;
export const UNNAMED = "unnamed runner (older Loki)";
export const KINDS = ["cli", "queue", "ci"] as const;
export type State = "live" | "quiet" | "gone";
export const ID_RE = /^rn_[A-Za-z0-9_-]{16,40}(\.(queue|ci))?$/;
const SOURCE_RE = /^[0-9a-f]{16}$/;
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/;

export interface RunnerRow {
  id: string; name: string; kind: string; version: string | null; running: number; capacity: number | null; holding: number | null;
  last_heard_at: string; state: State; version_behind: boolean; identity: "reported" | "none"; source: string | null;
}
type Result = { status: number; body: Record<string, unknown> };
const bad = (error: string, code = "bad_request"): Result => ({ status: 400, body: { error, code } });

export const stateOf = (lastHeard: string, now: Date): State => {
  const age = now.getTime() - Date.parse(lastHeard);
  if (!Number.isFinite(age)) return "gone";
  return age <= LIVE_MS ? "live" : age < GONE_MS ? "quiet" : "gone";
};
const cleanName = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const ver = (v: string | null): [number, number, number] | null => { const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(v ?? ""); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const older = (a: [number, number, number], b: [number, number, number]): boolean => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
const intIn = (v: unknown, lo: number, hi: number): number | null | undefined => v === undefined || v === null ? undefined : Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : null;

/** Records one report. Idempotent: the same report twice leaves one row (last_heard_at moves) and one run claim. */
export function report(sqlite: Database, db: RouteCtx["db"], b: Record<string, unknown>, o: { now?: Date; orgId?: string } = {}): Result {
  const r = b.runner as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object" || Array.isArray(r)) return bad("runner must be an object");
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return bad("runner.id must be rn_ followed by 16 to 40 of A-Z a-z 0-9 _ -, optionally .queue or .ci");
  if (typeof r.kind !== "string" || !(KINDS as readonly string[]).includes(r.kind)) return bad(`runner.kind must be one of ${KINDS.join(", ")}`);
  if (r.id.endsWith(".queue") !== (r.kind === "queue") || r.id.endsWith(".ci") !== (r.kind === "ci")) return bad("runner.id suffix does not match runner.kind");
  const name = typeof r.name === "string" ? cleanName(r.name) || "unnamed" : "unnamed";
  const version = typeof r.version === "string" && VERSION_RE.test(r.version) ? r.version : null;
  const capacity = intIn(r.capacity, 0, 1000), holding = intIn(r.holding, 0, 1000);
  if (capacity === null || holding === null) return bad("runner.capacity and runner.holding must be integers from 0 to 1000");
  if (r.kind !== "queue" && (capacity !== undefined || holding !== undefined)) return bad("only a queue runner reports capacity and holding");
  if (capacity !== undefined && holding !== undefined && holding > capacity) return bad("runner.holding is over runner.capacity");
  const hasRun = b.source !== undefined || b.run_id !== undefined;
  if (hasRun && (typeof b.source !== "string" || !SOURCE_RE.test(b.source) || typeof b.run_id !== "string" || !RUN_RE.test(b.run_id))) return bad("source must be 16 hex and run_id a run id (both or neither)");
  const now = (o.now ?? new Date()).toISOString(), org = o.orgId ?? "";
  let first = false, changed: string | null = null, refused = false;
  sqlite.transaction(() => {
    const prev = sqlite.query("select name, kind, version from runners where org_id = ? and id = ?").get(org, r.id as string) as { name: string; kind: string; version: string | null } | null;
    if (!prev && (sqlite.query("select count(*) n from runners where org_id = ?").get(org) as { n: number }).n >= MAX_RUNNERS) { refused = true; return; }
    if (!prev) {
      first = true;
      sqlite.query("insert into runners (org_id, id, name, kind, version, capacity, holding, first_seen, last_heard_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(org, r.id as string, name, r.kind as string, version, capacity ?? null, holding ?? null, now, now);
      audit(db, { kind: "runner.seen", target: r.id as string, result: "ok", detail: `${r.kind} ${name} ${version ?? "?"}` });
    } else {
      // a run under a queue worker reports the worker's id without capacity: it keeps the worker's capacity and holding
      sqlite.query("update runners set name = ?, kind = ?, version = ?, capacity = coalesce(?, capacity), holding = coalesce(?, holding), last_heard_at = ? where org_id = ? and id = ?")
        .run(name, r.kind as string, version, capacity ?? null, holding ?? null, now, org, r.id as string);
      if (prev.name !== name || prev.kind !== r.kind || prev.version !== version) {
        changed = `${prev.kind} ${prev.name} ${prev.version ?? "?"} -> ${r.kind} ${name} ${version ?? "?"}`;
        audit(db, { kind: "runner.changed", target: r.id as string, result: "ok", detail: changed });
      }
    }
    if (hasRun) sqlite.query("insert or ignore into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values (?, ?, ?, ?, ?)").run(org, b.source as string, b.run_id as string, r.id as string, now);
  }).immediate();
  if (refused) return { status: 429, body: { error: `this store already holds ${MAX_RUNNERS} runners; forget gone ones first`, code: "runner_limit" } };
  pruneClaims(sqlite, o.now ?? new Date());
  return { status: 200, body: { ok: true, id: r.id, first_seen: first } };
}

let lastPrune = 0;
/** A claim whose run never reached the store within a day is dropped (at most once every 10 minutes). */
function pruneClaims(sqlite: Database, now: Date): void {
  if (now.getTime() - lastPrune < 10 * 60_000) return;
  lastPrune = now.getTime();
  try {
    sqlite.query("delete from runner_runs where linked_at < ? and not exists (select 1 from runs r where r.source_id = runner_runs.source_id and r.run_id = runner_runs.run_id)").run(new Date(now.getTime() - GONE_MS).toISOString());
  } catch { /* best effort */ }
}

/** Every runner the caller may see, newest first. A scoped reader (tenancy) sees runners with a run of its organisation, counted over those runs
 *  only, and the unnamed groups of its organisation's runs. Runs no report claimed are grouped by source as the unnamed runner. */
export function listRunners(sqlite: Database, db: RouteCtx["db"], o: { now?: Date; orgId?: string | null } = {}): { runners: RunnerRow[]; thresholds: { live_s: number; gone_s: number } } {
  const now = o.now ?? new Date();
  const scoped = o.orgId !== undefined && o.orgId !== null;
  const repos = scoped ? new Set(orgRepos(db, o.orgId as string)) : null;
  const inOrg = (repo: string | null): boolean => !repos || (!!repo && repos.has(repo.toLowerCase()));
  const active = (x: { ended_at: string | null }): boolean => x.ended_at === null; // the same rule as a run's status "running" (runs.ts)
  const links = sqlite.query(`select rr.org_id, rr.runner_id, r.origin_repo, r.ended_at, r.verdict from runner_runs rr
    join runs r on r.source_id = rr.source_id and r.run_id = rr.run_id`).all() as { org_id: string; runner_id: string; origin_repo: string | null; ended_at: string | null; verdict: string | null }[];
  const byRunner = new Map<string, { visible: boolean; running: number }>();
  for (const l of links) {
    const k = `${l.org_id}\0${l.runner_id}`, e = byRunner.get(k) ?? { visible: false, running: 0 };
    if (inOrg(l.origin_repo)) { e.visible = true; if (active(l)) e.running++; }
    byRunner.set(k, e);
  }
  const rows = sqlite.query("select org_id, id, name, kind, version, capacity, holding, last_heard_at from runners").all() as { org_id: string; id: string; name: string; kind: string; version: string | null; capacity: number | null; holding: number | null; last_heard_at: string }[];
  const out: RunnerRow[] = [];
  for (const r of rows) {
    const l = byRunner.get(`${r.org_id}\0${r.id}`);
    if (scoped && !(r.org_id === o.orgId || l?.visible)) continue;
    out.push({ id: r.id, name: r.name, kind: r.kind, version: r.version, running: l?.running ?? 0, capacity: r.kind === "queue" ? r.capacity : null, holding: r.kind === "queue" ? r.holding : null,
      last_heard_at: r.last_heard_at, state: stateOf(r.last_heard_at, now), version_behind: false, identity: "reported", source: null });
  }
  const loose = sqlite.query(`select r.source_id, r.origin_repo, r.ended_at, r.verdict, coalesce(r.last_event_at, r.started_at) at from runs r
    where not exists (select 1 from runner_runs rr where rr.source_id = r.source_id and rr.run_id = r.run_id)`).all() as { source_id: string; origin_repo: string | null; ended_at: string | null; verdict: string | null; at: string | null }[];
  const groups = new Map<string, { running: number; at: string }>();
  for (const x of loose) {
    if (!inOrg(x.origin_repo)) continue;
    const g = groups.get(x.source_id) ?? { running: 0, at: "" };
    if (active(x)) g.running++;
    if (x.at && x.at > g.at) g.at = x.at;
    groups.set(x.source_id, g);
  }
  for (const [src, g] of groups) {
    const at = g.at || new Date(0).toISOString();
    out.push({ id: `source:${src}`, name: UNNAMED, kind: "unknown", version: null, running: g.running, capacity: null, holding: null, last_heard_at: at, state: stateOf(at, now), version_behind: false, identity: "none", source: src });
  }
  let newest: [number, number, number] | null = null;
  for (const r of out) { const v = ver(r.version); if (v && (!newest || older(newest, v))) newest = v; }
  if (newest) for (const r of out) { const v = ver(r.version); r.version_behind = !!v && older(v, newest); }
  out.sort((a, b) => (a.last_heard_at < b.last_heard_at ? 1 : a.last_heard_at > b.last_heard_at ? -1 : a.id.localeCompare(b.id)));
  return { runners: out.slice(0, 1000), thresholds: { live_s: LIVE_MS / 1000, gone_s: GONE_MS / 1000 } };
}

/** Forget one gone runner (owner only). Its run claims stay, so its runs never reappear as an unnamed runner; a later report brings it back. */
export function forget(sqlite: Database, db: RouteCtx["db"], id: string, o: { now?: Date } = {}): Result {
  if (id.startsWith("source:")) return { status: 400, body: { error: "an unnamed runner is the runs of an older Loki; it cannot be forgotten (remove the runs instead)", code: "unnamed_runner" } };
  if (!ID_RE.test(id)) return { status: 404, body: { error: "runner not found", code: "runner_not_found" } };
  const now = o.now ?? new Date();
  let out: Result = { status: 404, body: { error: "runner not found", code: "runner_not_found" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select org_id, last_heard_at from runners where org_id = '' and id = ?").get(id) as { org_id: string; last_heard_at: string } | null;
    if (!r) { audit(db, { kind: "runner.forget", target: id, result: "not_found" }); return; }
    const st = stateOf(r.last_heard_at, now);
    if (st !== "gone") {
      audit(db, { kind: "runner.forget", target: id, result: "refused", detail: `runner is ${st}` });
      out = { status: 409, body: { error: `this runner is ${st} (last heard ${r.last_heard_at}); only a gone runner can be forgotten`, code: "runner_not_gone", state: st } };
      return;
    }
    sqlite.query("delete from runners where org_id = '' and id = ?").run(id);
    audit(db, { kind: "runner.forget", target: id, result: "ok", detail: `last heard ${r.last_heard_at}` });
    out = { status: 200, body: { ok: true, forgotten: id } };
  }).immediate();
  return out;
}

/** Mounts the three routes (see the header). */
export function registerRunners(ctx: RouteCtx): void {
  const sqlite = ctx.sqlite;
  if (!sqlite) return;
  const loopback = ctx.act === ctx.app;
  if (!loopback && !ctx.token) { process.stderr.write("loki-control: the runner registry is not mounted: a non-loopback bind needs LOKI_CONTROL_TOKEN\n"); return; }
  const app = ctx.app;
  const refusal = (c: Context, kind: "report" | "read" | "forget"): string | null => {
    if (loopback && (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")))) return "loopback requests only";
    const origin = c.req.header("origin");
    if (kind === "report" ? origin !== undefined : loopback ? !originOk(origin) : !sameOrigin(c)) return "origin not allowed";
    if (kind !== "read" && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return "content-type must be application/json";
    return null;
  };
  let warned = false;
  const safe = (c: Context, f: () => Result): Response => {
    let r: Result;
    try { r = f(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!warned) { warned = true; process.stderr.write(`loki-control: runner registry unavailable: ${msg}\n`); }
      r = { status: 503, body: { error: `runner registry unavailable: ${msg.slice(0, 200)}`, code: "runners_unavailable" } };
    }
    return c.json(r.body, r.status as 200);
  };
  app.post("/v1/runners/report", async (c) => {
    const no = refusal(c, "report");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "runner reports are the owner's", code: "owner_only" }, 403);
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: `body over ${MAX_BODY} characters`, code: "body_too_large" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON", code: "bad_request" }, 400); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be a JSON object", code: "bad_request" }, 400);
    return safe(c, () => report(sqlite, ctx.db, body as Record<string, unknown>));
  });
  app.get("/v1/runners", (c) => {
    const no = refusal(c, "read");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    return safe(c, () => ({ status: 200, body: listRunners(sqlite, ctx.db, { orgId: a && a.kind !== "owner" ? a.orgId : null }) as unknown as Record<string, unknown> }));
  });
  app.delete("/v1/runners/:id", (c) => {
    const no = refusal(c, "forget");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "only the owner can forget a runner", code: "owner_only" }, 403);
    return safe(c, () => forget(sqlite, ctx.db, c.req.param("id")));
  });
}

/** The lines for auth.ts ROUTE_SCOPES: a scoped token may read the list (filtered to its organisation here); the report and forget are the owner's. */
export const RUNNER_ROUTE_SCOPES = [["GET", "/v1/runners", "runs:read"], ["POST", "/v1/runners/report", "machine"], ["DELETE", "/v1/runners/:id", "machine"]] as const;
