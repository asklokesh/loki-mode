// Runner registry (Loki Hub). New file: no route module owns the machines that report runs. A CLI run, a queue worker, or a CI run with
// LOKI_CONTROL_URL set reports a small identity (loki-ts/src/e10ext/runner_report.ts) to POST /v1/runners/report at start and every 60 s; this
// module keeps the runners table from those reports and serves GET /v1/runners and DELETE /v1/runners/:id (forget a gone runner).
// Trust: the report is the owner's (declared machine in auth.ts ROUTE_SCOPES, so a scoped token is refused before a handler runs, as for /v1/ingest).
// A run link names a source and a run id the caller chose; it is stored as a claim and counted only where the server's own runs table holds that
// run, and a scoped reader's organisation comes from that runs row (origin_repo), never from report text. First claim of a run wins.
// Mounted as the work queue is: a non-loopback bind needs the owner token (else nothing is mounted); a loopback bind answers loopback requests only.
// Nothing here touches a receipt, a verdict or a gate. F5 (#828): a queue worker's report may carry its receipt key; it is stored as a claim, and only the
// owner marks it trusted or revoked (POST /v1/runners/:id/key); a driver of a remote program reads the trusted keys (GET /v1/runners/keys).
import type { Database } from "bun:sqlite";
import { createPublicKey } from "node:crypto";
import type { Context } from "hono";
import { audit } from "../audit.ts";
import { currentActor } from "../actor.ts";
import { isLoopbackHost } from "../auth.ts";
import { recomputeLegacy } from "../runs.ts";
import type { RouteCtx } from "./index.ts";
import { hubVersion } from "../repos.ts";
import { doingReader } from "./work.ts";
import { originOk } from "./start.ts";
import { sameOrigin } from "./session_control.ts";
import { readRunnerBaseId, runnerName } from "../../../../../loki-ts/src/e10ext/runner_report.ts";
import { kidOf } from "../../../../../loki-ts/src/util/receipt_signer.ts";

/** Regional enrollment belongs to the authenticated worker token. Runner
 * reports and their display names or pools cannot grant placement. */
export interface WorkerRegion { region: string; workers: string[]; repos: string[] }
export function placement(value: unknown): WorkerRegion[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const workers = new Set<string>(), repos = new Set<string>(), regions = new Set<string>();
  for (const p of value) {
    if (!p || typeof p !== "object" || Object.keys(p).length !== 3 || typeof p.region !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,39}$/.test(p.region) || regions.has(p.region) ||
        !Array.isArray(p.workers) || !Array.isArray(p.repos) || !p.repos.length ||
        p.workers.length > 100 || p.repos.length > 100) return null;
    regions.add(p.region);
    for (const id of p.workers) {
      if (typeof id !== "string" || !/^[a-f0-9]{12}$/.test(id) || workers.has(id)) return null;
      workers.add(id);
    }
    for (const repo of p.repos) {
      if (typeof repo !== "string" || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9_.-]+$/.test(repo) || repos.has(repo)) return null;
      repos.add(repo);
    }
  }
  return value;
}

export function liveWorker(sqlite: Database, org: string, id: string, now: Date): boolean {
  return !!sqlite.query(`select 1 from api_tokens where org_id = ? and id = ? and role = 'worker'
    and user_id is null and revoked_at is null and (expires_at is null or expires_at > ?)`).get(org, id, now.toISOString());
}

/** live: heard within 3 report intervals (the CLI and the worker report every 60 s). quiet: heard within a day. gone: older; only gone can be forgotten (forget, and forgetGone by itself). */
export const LIVE_MS = 3 * 60_000;
export const GONE_MS = 24 * 60 * 60_000;
export const MAX_BODY = 8_000;
export const MAX_RUNNERS = 10_000;
export const UNNAMED = "no runner identity reported"; // RELEASE C: never "older Loki" (a current run reached the Hub without a report before this release)
export const WHERE_KINDS = ["machine", "container", "pod", "ci"] as const;
export const KINDS = ["cli", "queue", "ci"] as const;
export type State = "live" | "quiet" | "gone";
export const ID_RE = /^rn_[A-Za-z0-9_-]{16,40}(\.(queue|ci))?$/;
const SOURCE_RE = /^[0-9a-f]{16}$/;
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/;

export interface RunnerRow {
  id: string; name: string; kind: string; version: string | null; running: number; capacity: number | null; holding: number | null;
  last_heard_at: string; state: State; version_behind: boolean; source: string | null;
  /** reported: it sent live reports; recorded: known only from its runs' run.started; local: this Hub's own machine; none: no identity at all. */
  identity: "reported" | "recorded" | "local" | "none";
  where: string | null; pool: string | null; repos: string[]; runs_total: number; last_run_at: string | null;
  /** S8: the work running on it now, newest first, at most WORK_NOW_MAX (running is the full count); the change id opens the piece of work. A gone runner holds none. */
  work_now: { source_id: string; run_id: string; change_id: string | null }[];
  /** What it says it waits for, and since when (audit rows runner.waits). A gone runner waits for nothing. */
  waits: "sign_in" | null; waits_since: string | null;
}
export const WORK_NOW_MAX = 5;
/** S8: how many of the runners that match every filter but the state are live, quiet and gone, for the side bar and the page head. */
export interface RunnerCounts { live: number; quiet: number; gone: number }
/** GET /v1/runners filters (RELEASE C). Gone rows are left out unless include_gone or state=gone; the response counts them in hidden_gone. */
export interface RunnerFilter { state?: string; repo?: string; kind?: string; where?: string; pool?: string; version?: string; q?: string; include_gone?: boolean }
type Result = { status: number; body: Record<string, unknown> };
const bad = (error: string, code = "bad_request"): Result => ({ status: 400, body: { error, code } });

export const stateOf = (lastHeard: string, now: Date): State => {
  const age = now.getTime() - Date.parse(lastHeard);
  if (!Number.isFinite(age)) return "gone";
  return age >= 0 && age <= LIVE_MS ? "live" : age < GONE_MS ? "quiet" : "gone";
};
const cleanName = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const ver = (v: string | null): [number, number, number] | null => { const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(v ?? ""); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const older = (a: [number, number, number], b: [number, number, number]): boolean => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
/** Whether version a is older than b; false when either cannot be read. */
export const olderThan = (a: string | null, b: string | null): boolean => { const x = ver(a), y = ver(b); return !!x && !!y && older(x, y); };
const intIn = (v: unknown, lo: number, hi: number): number | null | undefined => v === undefined || v === null ? undefined : Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : null;

/** The changes of what runners wait for, oldest first, kept in the audit list. org is as in the runners table: '' for the owner's. */
function waitRows(sqlite: Database, target: string | null = null): { org: string; target: string; detail: string; ts: string }[] {
  return sqlite.query(`select case when o.owner = 1 or a.org_id is null then '' else a.org_id end org, a.target, a.detail, a.ts from actions a left join orgs o on o.id = a.org_id
    where a.kind = 'runner.waits' and a.target = coalesce(?, a.target) order by a.id`).all(target) as { org: string; target: string; detail: string; ts: string }[];
}

/** Records one report. Repeated reports keep one runner row and one claim per run. */
export function report(sqlite: Database, db: RouteCtx["db"], b: Record<string, unknown>, o: { now?: Date; orgId?: string; runToken?: boolean } = {}): Result {
  const r = b.runner as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object" || Array.isArray(r)) return bad("runner must be an object");
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return bad("runner.id must be rn_ followed by 16 to 40 of A-Z a-z 0-9 _ -, optionally .queue or .ci");
  if (typeof r.kind !== "string" || !(KINDS as readonly string[]).includes(r.kind)) return bad(`runner.kind must be one of ${KINDS.join(", ")}`);
  if (r.id.endsWith(".queue") !== (r.kind === "queue") || r.id.endsWith(".ci") !== (r.kind === "ci")) return bad("runner.id suffix does not match runner.kind");
  const name = typeof r.name === "string" ? cleanName(r.name) || "unnamed" : "unnamed";
  const version = typeof r.version === "string" && VERSION_RE.test(r.version) ? r.version : null;
  const capacity = intIn(r.capacity, 0, 1000), holding = intIn(r.holding, 0, 1000);
  const where = typeof r.where === "string" && (WHERE_KINDS as readonly string[]).includes(r.where) ? r.where : null, pool = typeof r.pool === "string" ? cleanName(r.pool) || null : null; // RELEASE C: optional; anything else is ignored
  if (capacity === null || holding === null) return bad("runner.capacity and runner.holding must be integers from 0 to 1000");
  if (r.kind !== "queue" && (capacity !== undefined || holding !== undefined)) return bad("only a queue runner reports capacity and holding");
  if (capacity !== undefined && holding !== undefined && holding > capacity) return bad("runner.holding is over runner.capacity");
  if (o.runToken && (capacity !== undefined || holding !== undefined || r.waits === "sign_in")) {
    return { status: 403, body: { error: "queue status requires the owner token", code: "owner_only" } };
  }
  const slots = capacity !== undefined && holding !== undefined ? { capacity, holding } : null;
  const key = r.key === undefined ? undefined : keyClaim(r.key);
  if (key === null) return bad("runner.key must be { kid, jwk } with a public Ed25519 JWK whose kid it is");
  const hasRun = b.source !== undefined || b.run_id !== undefined;
  if (hasRun && (typeof b.source !== "string" || !SOURCE_RE.test(b.source) || typeof b.run_id !== "string" || !RUN_RE.test(b.run_id))) return bad("source must be 16 hex and run_id a run id (both or neither)");
  const now = (o.now ?? new Date()).toISOString(), org = o.orgId ?? "";
  let first = false, changed: string | null = null, full = 0;
  sqlite.transaction(() => {
    const prev = sqlite.query("select name, kind, version, where_kind, pool from runners where org_id = ? and id = ?").get(org, r.id as string) as { name: string; kind: string; version: string | null; where_kind: string | null; pool: string | null } | null;
    const held = (): number => (sqlite.query("select count(*) n from runners where org_id = ?").get(org) as { n: number }).n;
    if (!prev && held() >= MAX_RUNNERS) {
      forgetGone(sqlite, db, o.now ?? new Date(), org); // a full store first drops what it would forget anyway, then counts again
      const n = held();
      if (n >= MAX_RUNNERS) { full = n; return; }
    }
    if (!prev) {
      first = true;
      sqlite.query("insert into runners (org_id, id, name, kind, version, capacity, holding, where_kind, pool, first_seen, last_heard_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(org, r.id as string, name, r.kind as string, version, slots?.capacity ?? null, slots?.holding ?? null, where, pool, now, now);
      audit(db, { kind: "runner.seen", target: r.id as string, result: "ok", detail: `${r.kind} ${name} ${version ?? "?"}` });
    } else {
      // Child runs can report the worker's id. Once the worker has reported slots, only another complete sample refreshes them.
      sqlite.query(`update runners set name = ?, kind = ?, version = ?, capacity = coalesce(?, capacity), holding = coalesce(?, holding),
        where_kind = coalesce(?, where_kind), pool = ?,
        last_heard_at = case when kind = 'queue' and capacity is not null and holding is not null and ? = 0 then last_heard_at else ? end
        where org_id = ? and id = ?`)
        .run(name, r.kind as string, version, slots?.capacity ?? null, slots?.holding ?? null, where, pool, slots ? 1 : 0, now, org, r.id as string);
      if (prev.name !== name || prev.kind !== r.kind || prev.version !== version || (where !== null && prev.where_kind !== where) || prev.pool !== pool) {
        changed = `${prev.kind} ${prev.name} ${prev.version ?? "?"} ${prev.where_kind ?? "?"} ${prev.pool ?? "-"} -> ${r.kind} ${name} ${version ?? "?"} ${where ?? prev.where_kind ?? "?"} ${pool ?? "-"}`;
        audit(db, { kind: "runner.changed", target: r.id as string, result: "ok", detail: changed });
      }
    }
    // Only the fixed word counts. A run under a queue worker reports the worker's id with no capacity and no word: it changes nothing here.
    const waits = r.waits === "sign_in" ? "sign_in" : "none";
    if (waits === "sign_in" || r.kind !== "queue" || slots !== null) {
      const said = waitRows(sqlite, r.id as string).filter((x) => x.org === org).at(-1)?.detail.startsWith("sign_in") ? "sign_in" : "none";
      if (said !== waits) audit(db, { kind: "runner.waits", target: r.id as string, result: "ok", detail: waits, org: org || null });
    }
    if (key) { // F5 (#828): a reported key is a claim. The same kid keeps its state (trusted stays trusted); a new kid replaces the key, unmarked.
      const cur = sqlite.query("select key_kid from runners where org_id = ? and id = ?").get(org, r.id as string) as { key_kid: string | null } | null;
      if (cur?.key_kid !== key.kid) {
        sqlite.query("update runners set key_kid = ?, key_jwk = ?, key_state = 'claimed', key_state_at = ? where org_id = ? and id = ?").run(key.kid, JSON.stringify(key.jwk), now, org, r.id as string);
        audit(db, { kind: "runner.key", target: r.id as string, result: "claimed", detail: `kid ${key.kid}${cur?.key_kid ? ` (replaces ${cur.key_kid})` : ""}` });
      }
    }
    if (hasRun) sqlite.query("insert or ignore into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values (?, ?, ?, ?, ?)").run(org, b.source as string, b.run_id as string, r.id as string, now);
  }).immediate();
  if (full) return { status: 429, body: { error: `this store already holds ${full} runners that are live, quiet or machines; forget gone machines first`, code: "runner_limit" } };
  pruneClaims(sqlite, db, o.now ?? new Date(), org);
  return { status: 200, body: { ok: true, id: r.id, first_seen: first } };
}

/** F5 (#828): a reported receipt key, checked: a public Ed25519 JWK (no private part) and the kid the signer derives from it (receipt_signer.ts kidOf),
 *  so a report cannot pair a key with another key's kid. null: malformed. */
function keyClaim(v: unknown): { kid: string; jwk: { kty: "OKP"; crv: "Ed25519"; x: string } } | null {
  const k = v as { kid?: unknown; jwk?: Record<string, unknown> } | null;
  if (!k || typeof k !== "object" || typeof k.kid !== "string" || !k.jwk || typeof k.jwk !== "object") return null;
  const j = k.jwk;
  if (j.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(j.x) || "d" in j) return null;
  try { return kidOf(createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: j.x }, format: "jwk" })) === k.kid ? { kid: k.kid, jwk: { kty: "OKP", crv: "Ed25519", x: j.x } } : null; } catch { return null; }
}
export type RunnerKey = { id: string; name: string; kid: string; jwk: { kty: string; crv: string; x: string }; state: "claimed" | "trusted" | "revoked"; state_at: string | null };
/** Every runner key the Hub holds (owner only): claimed, trusted and revoked, so a driver can name the runner behind an unregistered kid. */
export function runnerKeys(sqlite: Database): RunnerKey[] {
  return (sqlite.query("select id, name, key_kid, key_jwk, key_state, key_state_at from runners where org_id = '' and key_kid is not null order by id").all() as { id: string; name: string; key_kid: string; key_jwk: string; key_state: string; key_state_at: string | null }[])
    .flatMap((r) => { try { return [{ id: r.id, name: r.name, kid: r.key_kid, jwk: JSON.parse(r.key_jwk), state: (["claimed", "trusted", "revoked"].includes(r.key_state) ? r.key_state : "claimed") as RunnerKey["state"], state_at: r.key_state_at }]; } catch { return []; } });
}
/** The owner marks a runner's reported key trusted or revoked. The kid must be the one the runner reported (a key replaced since is never trusted by an
 *  old click). One actions row (audit) per change. */
export function setRunnerKey(sqlite: Database, db: RouteCtx["db"], id: string, b: Record<string, unknown>, o: { now?: Date } = {}): Result {
  if (typeof b.kid !== "string" || (b.state !== "trusted" && b.state !== "revoked")) return bad("give the kid the runner reported and state trusted or revoked");
  const now = (o.now ?? new Date()).toISOString();
  let out: Result = { status: 404, body: { error: "runner not found", code: "runner_not_found" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select key_kid, key_state from runners where org_id = '' and id = ?").get(id) as { key_kid: string | null; key_state: string | null } | null;
    if (!r) return;
    if (r.key_kid !== b.kid) { out = { status: 409, body: { error: r.key_kid ? `this runner now reports kid ${r.key_kid}, not ${String(b.kid)}` : "this runner reported no key", code: "kid_mismatch" } }; audit(db, { kind: "runner.key", target: id, result: "refused", detail: `kid ${String(b.kid)} is not the reported kid` }); return; }
    sqlite.query("update runners set key_state = ?, key_state_at = ? where org_id = '' and id = ?").run(b.state as string, now, id);
    audit(db, { kind: "runner.key", target: id, result: b.state as string, detail: `kid ${String(b.kid)}${r.key_state ? ` (was ${r.key_state})` : ""}` });
    out = { status: 200, body: { id, kid: b.kid, state: b.state, state_at: now } };
  }).immediate();
  return out;
}

/** Forgets by itself the gone rows that are replaced rather than return: a pod, a container, a CI runner. A gone machine stays for the owner, and a row
 *  whose key the owner trusted or revoked stays, so the mark is never lost. Run claims stay, as in forget; a later report brings a runner back. */
export function forgetGone(sqlite: Database, db: RouteCtx["db"], now: Date, orgId = ""): number {
  const where = "from runners where org_id = ? and last_heard_at <= ? and where_kind in ('pod', 'container', 'ci') and (key_state is null or key_state = 'claimed')";
  const cut = new Date(now.getTime() - GONE_MS).toISOString();
  let n = 0;
  sqlite.transaction(() => {
    n = (sqlite.query(`select count(*) n ${where}`).get(orgId, cut) as { n: number }).n;
    if (!n) return;
    audit(db, { kind: "runner.forget", target: "gone", result: "ok", detail: `by itself: ${n} gone pod, container or CI runners` });
    sqlite.query(`delete ${where}`).run(orgId, cut);
  }).immediate();
  return n;
}

const lastPrune = new Map<string, number>(); // by organisation, so a busy one does not use up the turn of another
/** At most once every 10 minutes for each organisation: a claim whose run never reached the store within a day is dropped, and gone pods are forgotten (forgetGone). */
function pruneClaims(sqlite: Database, db: RouteCtx["db"], now: Date, orgId: string): void {
  if (now.getTime() - (lastPrune.get(orgId) ?? 0) < 10 * 60_000) return;
  lastPrune.set(orgId, now.getTime());
  try {
    sqlite.query("delete from runner_runs where linked_at < ? and not exists (select 1 from runs r where r.source_id = runner_runs.source_id and r.run_id = runner_runs.run_id)").run(new Date(now.getTime() - GONE_MS).toISOString());
    forgetGone(sqlite, db, now, orgId);
  } catch { /* best effort */ }
}

/** Every runner the caller may see, newest first. A scoped reader (tenancy) sees runners with a run of its organisation, counted over those runs
 *  only, and the groups of its organisation's runs. RELEASE C: a run is attributed to the runner that claimed it in a live report, else to the runner its
 *  run.started recorded (runs.runner_id, identity "recorded"), else, when its source is a checkout on this Hub's own machine (local_repos), to this
 *  machine's runner (`local`, read with readRunnerBaseId: no write on a GET), else it joins its source's "no runner identity reported" group. A gone
 *  row never counts running work. Filters narrow the list; gone rows are hidden unless asked for, and counted in hidden_gone. */
export function listRunners(sqlite: Database, db: RouteCtx["db"], o: { now?: Date; orgId?: string | null; filter?: RunnerFilter; localId?: string | null; localName?: string } = {}): { runners: RunnerRow[]; hidden_gone: number; counts: RunnerCounts; thresholds: { live_s: number; gone_s: number }; newest_version: string | null } {
  const now = o.now ?? new Date();
  const scoped = o.orgId !== undefined && o.orgId !== null;
  const inOrg = (org: string | null): boolean => !scoped || org === o.orgId;
  type Agg = { visible: boolean; running: number; repos: Set<string>; total: number; last: string; now: { at: string; source_id: string; run_id: string; change_id: string | null }[] };
  const agg = new Map<string, Agg>(), bump = (k: string, x: { source_id: string; run_id: string; change_id: string | null; org_id: string | null; origin_repo: string | null; ended_at: string | null; at: string | null; working: boolean }): void => {
    const e = agg.get(k) ?? { visible: false, running: 0, repos: new Set<string>(), total: 0, last: "", now: [] };
    if (inOrg(x.org_id)) { e.visible = true; e.total++; if (x.working) { e.running++; e.now.push({ at: x.at ?? "", source_id: x.source_id, run_id: x.run_id, change_id: x.change_id }); } if (x.origin_repo) e.repos.add(x.origin_repo); if (x.at && x.at > e.last) e.last = x.at; } // running: the word Work writes on the same run (routes/work.ts doingOf)
    agg.set(k, e);
  };
  const doing = doingReader(db);
  const runRows = (sqlite.query(`select r.source_id, r.run_id, r.org_id, r.trace_id, r.change_id, r.origin_repo, r.ended_at, coalesce(r.last_event_at, r.started_at) at, r.runner_id, r.runner_name, r.runner_where, r.runner_pool, r.loki_version,
    (select group_concat(rr.org_id || char(2) || rr.runner_id, char(1)) from runner_runs rr where rr.source_id = r.source_id and rr.run_id = r.run_id) claims,
    exists (select 1 from local_repos l where l.source_id = r.source_id) local from runs r`).all() as { source_id: string; run_id: string; org_id: string | null; trace_id: string | null; change_id: string | null; origin_repo: string | null; ended_at: string | null; at: string | null; runner_id: string | null; runner_name: string | null; runner_where: string | null; runner_pool: string | null; loki_version: string | null; claims: string | null; local: number }[]).map((x) => ({ ...x, working: doing({ sourceId: x.source_id, runId: x.run_id, endedAt: x.ended_at, traceId: x.trace_id, changeId: x.change_id, orgId: x.org_id }) === "RUNNING" }));
  const recorded = new Map<string, { name: string | null; where: string | null; pool: string | null; version: string | null; at: string }>(), loose = new Map<string, Agg>();
  for (const x of runRows) {
    if (x.claims) { for (const c of x.claims.split("\u0001")) bump(c.replace("\u0002", "\0"), x); continue; }
    if (x.runner_id) { bump(`\0${x.runner_id}`, x); const p = recorded.get(x.runner_id); if (!p || (x.at ?? "") > p.at) recorded.set(x.runner_id, { name: x.runner_name, where: x.runner_where, pool: x.runner_pool, version: x.loki_version, at: x.at ?? "" }); continue; }
    if (x.local && o.localId) { bump(`\0${o.localId}`, x); continue; }
    const g = loose.get(x.source_id) ?? { visible: false, running: 0, repos: new Set<string>(), total: 0, last: "", now: [] };
    if (inOrg(x.org_id)) { g.visible = true; g.total++; if (x.working) { g.running++; g.now.push({ at: x.at ?? "", source_id: x.source_id, run_id: x.run_id, change_id: x.change_id }); } if (x.origin_repo) g.repos.add(x.origin_repo); if (x.at && x.at > g.last) g.last = x.at; }
    loose.set(x.source_id, g);
  }
  const rows = sqlite.query("select org_id, id, name, kind, version, capacity, holding, where_kind, pool, last_heard_at from runners").all() as { org_id: string; id: string; name: string; kind: string; version: string | null; capacity: number | null; holding: number | null; where_kind: string | null; pool: string | null; last_heard_at: string }[];
  const out: RunnerRow[] = [], seen = new Set<string>();
  const shape = (a: Agg | undefined): Pick<RunnerRow, "repos" | "runs_total" | "last_run_at" | "work_now" | "waits" | "waits_since"> => ({ repos: [...(a?.repos ?? [])].sort().slice(0, 20), runs_total: a?.total ?? 0, last_run_at: a?.last || null, work_now: (a?.now ?? []).sort((p, q) => (p.at < q.at ? 1 : p.at > q.at ? -1 : 0)).slice(0, WORK_NOW_MAX).map(({ source_id, run_id, change_id }) => ({ source_id, run_id, change_id })), waits: null, waits_since: null });
  const said = new Map(waitRows(sqlite).map((x) => [`${x.org}\0${x.target}`, x])); // the newest row of each runner wins
  for (const r of rows) {
    const l = agg.get(`${r.org_id}\0${r.id}`), w = said.get(`${r.org_id}\0${r.id}`);
    if (scoped && !(r.org_id === o.orgId || l?.visible)) continue;
    seen.add(`${r.org_id}\0${r.id}`);
    const state = stateOf(r.last_heard_at, now);
    const liveStatus = state === "live" && inOrg(r.org_id);
    const liveSlots = liveStatus && r.kind === "queue" && r.capacity !== null && r.holding !== null && r.holding <= r.capacity;
    out.push({ id: r.id, name: r.name, kind: r.kind, version: r.version, running: l?.running ?? 0, capacity: liveSlots ? r.capacity : null, holding: liveSlots ? r.holding : null,
      last_heard_at: r.last_heard_at, state, version_behind: false, identity: "reported", source: null, where: r.where_kind, pool: r.pool, ...shape(l), ...(liveStatus && w?.detail.startsWith("sign_in") ? { waits: "sign_in" as const, waits_since: w.ts } : {}) });
  }
  for (const [id, rec] of recorded) { // known only from run.started: heard when its newest run last wrote an event
    const l = agg.get(`\0${id}`); if (seen.has(`\0${id}`) || !l?.visible) continue;
    seen.add(`\0${id}`); const at = l.last || rec.at || new Date(0).toISOString();
    out.push({ id, name: rec.name ?? `runner-${id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`, kind: id.endsWith(".queue") ? "queue" : id.endsWith(".ci") ? "ci" : "cli", version: rec.version, running: l.running, capacity: null, holding: null,
      last_heard_at: at, state: stateOf(at, now), version_behind: false, identity: "recorded", source: null, where: rec.where, pool: rec.pool, ...shape(l) });
  }
  if (o.localId && !seen.has(`\0${o.localId}`)) { // this Hub's own machine, for its checkouts' runs that carry no identity
    const l = agg.get(`\0${o.localId}`);
    if (l?.visible) { const at = l.last || new Date(0).toISOString(); out.push({ id: o.localId, name: o.localName ?? "this machine", kind: "cli", version: null, running: l.running, capacity: null, holding: null, last_heard_at: at, state: stateOf(at, now), version_behind: false, identity: "local", source: null, where: "machine", pool: null, ...shape(l) }); }
  } else if (o.localId) { const row = out.find((x) => x.id === o.localId); const l = agg.get(`\0${o.localId}`); if (row && l && row.identity === "reported") Object.assign(row, { running: l.running, ...shape(l) }); }
  for (const [src, g] of loose) {
    if (!g.visible) continue;
    const at = g.last || new Date(0).toISOString();
    out.push({ id: `source:${src}`, name: UNNAMED, kind: "unknown", version: null, running: g.running, capacity: null, holding: null, last_heard_at: at, state: stateOf(at, now), version_behind: false, identity: "none", source: src, where: null, pool: null, ...shape(g) });
  }
  for (const r of out) if (r.state === "gone") { r.running = 0; r.work_now = []; r.waits = null; r.waits_since = null; } // a gone row never counts running work (a run killed without run.completed stays "open" forever)
  let newest = ver(hubVersion()); // the Hub's own version counts: a lone worker behind the Hub is not current
  for (const r of out) { const v = ver(r.version); if (v && (!newest || older(newest, v))) newest = v; }
  if (newest) for (const r of out) { const v = ver(r.version); r.version_behind = !!v && older(v, newest); }
  const f = o.filter ?? {}, q = (f.q ?? "").trim().toLowerCase(), showGone = !!f.include_gone || f.state === "gone";
  const matchBase = (r: RunnerRow): boolean => (!f.kind || r.kind === f.kind) && (!f.where || r.where === f.where) && (!f.pool || r.pool === f.pool)
    && (!f.version || r.version === f.version) && (!f.repo || r.repos.some((x) => x.toLowerCase() === f.repo!.toLowerCase())) && (!q || r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q));
  const match = (r: RunnerRow): boolean => (!f.state || r.state === f.state) && matchBase(r);
  const matched = out.filter(match), hidden = showGone ? 0 : matched.filter((r) => r.state === "gone").length;
  const counts: RunnerCounts = { live: 0, quiet: 0, gone: 0 };
  for (const r of out) if (matchBase(r)) counts[r.state]++;
  const shown = showGone ? matched : matched.filter((r) => r.state !== "gone");
  shown.sort((a, b) => (a.last_heard_at < b.last_heard_at ? 1 : a.last_heard_at > b.last_heard_at ? -1 : a.id.localeCompare(b.id)));
  return { runners: shown.slice(0, 1000), hidden_gone: hidden, counts, thresholds: { live_s: LIVE_MS / 1000, gone_s: GONE_MS / 1000 }, newest_version: newest ? (newest as [number, number, number]).join(".") : null };
}

/** Forget one gone runner (owner only). Its run claims stay, so its runs never reappear as an unnamed runner; a later report brings it back. */
export function forget(sqlite: Database, db: RouteCtx["db"], id: string, o: { now?: Date } = {}): Result {
  if (id.startsWith("source:")) return { status: 400, body: { error: "this group is the runs that reported no runner identity; it cannot be forgotten (remove the runs instead)", code: "unnamed_runner" } };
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
      r = { status: 503, body: { error: "runner registry unavailable", code: "runners_unavailable" } };
    }
    return c.json(r.body, r.status as 200);
  };
  app.post("/v1/runners/report", async (c) => {
    const no = refusal(c, "report");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner" && !a.item) return c.json({ error: "runner reports are the owner's or a run token's", code: "owner_only" }, 403); // #792: a run actor carries its item id
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: `body over ${MAX_BODY} characters`, code: "body_too_large" }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return c.json({ error: "invalid JSON", code: "bad_request" }, 400); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be a JSON object", code: "bad_request" }, 400);
    return safe(c, () => report(sqlite, ctx.db, body as Record<string, unknown>, { runToken: !!(a && a.kind !== "owner") }));
  });
  app.get("/v1/runners", (c) => {
    const no = refusal(c, "read");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    const q = (k: string): string | undefined => { const v = c.req.query(k); return v && v.length <= 200 ? v : undefined; };
    const filter: RunnerFilter = { state: q("state"), repo: q("repo"), kind: q("kind"), where: q("where"), pool: q("pool"), version: q("version"), q: q("q"), include_gone: q("include_gone") === "1" };
    const localId = readRunnerBaseId(process.env); // RELEASE C: this Hub's own machine; read only, a GET never writes the id file
    return safe(c, () => ({ status: 200, body: listRunners(sqlite, ctx.db, { orgId: a && a.kind !== "owner" ? a.orgId : null, filter, localId, ...(localId ? { localName: runnerName(process.env, localId, loopback) } : {}) }) as unknown as Record<string, unknown> }));
  });
  // F5 (#828): the runners' receipt keys (a driver of a remote program reads them with the owner token) and the owner's trust or revocation of one
  app.get("/v1/runners/keys", (c) => {
    const no = refusal(c, "read");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "runner keys are the owner's", code: "owner_only" }, 403);
    return safe(c, () => ({ status: 200, body: { keys: runnerKeys(sqlite) } }));
  });
  app.post("/v1/runners/:id/key", async (c) => {
    const no = refusal(c, "forget");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "only the owner can trust or revoke a runner's key", code: "owner_only" }, 403);
    let body: unknown; try { body = JSON.parse(await c.req.text()); } catch { return c.json({ error: "invalid JSON", code: "bad_request" }, 400); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be a JSON object", code: "bad_request" }, 400);
    return safe(c, () => {
      const out = setRunnerKey(sqlite, ctx.db, c.req.param("id"), body as Record<string, unknown>);
      if (out.status === 200) recomputeLegacy(ctx.db); // the runs this key sealed are judged again now, not at the next start
      return out;
    });
  });
  app.delete("/v1/runners/:id", (c) => {
    const no = refusal(c, "forget");
    if (no) return c.json({ error: no, code: "refused" }, 403);
    const a = currentActor();
    if (a && a.kind !== "owner") return c.json({ error: "only the owner can forget a runner", code: "owner_only" }, 403);
    return safe(c, () => forget(sqlite, ctx.db, c.req.param("id")));
  });
}

/** The lines for auth.ts ROUTE_SCOPES: a scoped token may read the list (filtered to its organisation here); the report is the owner's or a run token's
 *  (runs:ingest, #792: a queue worker's run reports itself without the worker's own token); forget is the owner's. */
export const RUNNER_ROUTE_SCOPES = [["GET", "/v1/runners", "runs:read"], ["POST", "/v1/runners/report", "runs:ingest"], ["DELETE", "/v1/runners/:id", "machine"], ["GET", "/v1/runners/keys", "machine"], ["POST", "/v1/runners/:id/key", "machine"]] as const;
