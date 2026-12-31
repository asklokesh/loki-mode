import "./home-guard.ts";
// Driver for the A1 Change graph checks (C1 to C10), run by tests/min/outcome-metrics.sh. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no driver owns the Change graph (the change_id on run.started, the change event shapes, migration 0009, the changes projection and
// GET /v1/changes). No model, no network, no server socket: every store is a file under the temp dir given, served by createApp in this process.
// Usage: bun change-graph.ts <temp dir> <signing key pem>
import { Database } from "bun:sqlite";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../.."), controlPlane = join(ROOT, "packages/control-plane");
const [TMP, KEYFILE] = process.argv.slice(2) as [string, string];
const ev = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
const { pruneRuns } = await import(join(ROOT, "packages/control-plane/src/db/prune.ts"));
const { reconcileDeadRuns, mayGoOnCut, goOnCut, CUT_AGAIN, CUT_REASON, OFF_REASON, OFF_WHY } = await import(join(ROOT, "packages/control-plane/src/server/reconcile.ts"));
const { pubkeysFromEnv } = await import(join(ROOT, "packages/control-plane/src/server/integrity.ts"));
const { localRepos } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
const { ensureOwnerTenant } = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts"));
const { drizzle } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite", controlPlane));
const { migrate } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite/migrator", controlPlane));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const env0 = (o: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...o });
// stderr is silenced until f's result settles (a promise included), so a line an async call writes later does not leak into the suite output
const quiet = <T>(f: () => T): T => {
  const w = process.stderr.write; process.stderr.write = (() => true) as typeof w;
  let r: T;
  try { r = f(); } catch (e) { process.stderr.write = w; throw e; }
  if (r instanceof Promise) return r.finally(() => { process.stderr.write = w; }) as T;
  process.stderr.write = w;
  return r;
};

// ---- an engine-shaped event log: envelopes in the engine's key order, ended by receipt.sealed, run.completed and a signed log.sealed
const KEY = createPrivateKey(readFileSync(KEYFILE));
const KID = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${createPublicKey(KEY).export({ format: "jwk" }).x}"}`).digest("base64url"); // the kid the engine records (as outcome-metrics gen.ts)
type E = { v: 1; seq: number; ts: string; run: string; type: string; stage: string | null; data: Record<string, unknown> };
class Run {
  evs: E[] = [];
  constructor(readonly id: string, readonly day: number) {}
  add(type: string, data: Record<string, unknown> = {}, stage: string | null = null): this {
    const n = this.evs.length;
    this.evs.push({ v: 1, seq: n, ts: `2026-11-${String(this.day).padStart(2, "0")}T10:00:${String(n).padStart(2, "0")}.000Z`, run: this.id, type, stage, data });
    return this;
  }
  started(d: Record<string, unknown>): this { return this.add("run.started", { task_source: "text", provider: "claude", model: "sonnet", ...d }); }
  cost(usd: number | null): this { this.add("session.started", { session_id: `${this.id}-s0`, provider: "claude", model: "sonnet", pgid: null }, "implement"); return this.add("cost", { session_id: `${this.id}-s0`, model: "sonnet", ...(usd === null ? {} : { usd }), input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 }, "implement"); }
  seal(verdict: string, prUrl: string | null = null): this {
    this.add("receipt.sealed", { verdict, signed: true, kid: KID, receipt_sha256: createHash("sha256").update(this.id).digest("hex"), path: `.loki/runs/${this.id}/receipt.json` }, "seal");
    if (prUrl) this.add("pr.opened", { url: prUrl, draft: false });
    this.add("run.completed", { verdict, not_proven: [], wall_s: 30, ...(prUrl ? { pr_url: prUrl } : {}) });
    const sha = createHash("sha256").update(this.evs.map((e) => JSON.stringify(e)).join("\n") + "\n").digest("hex");
    return this.add("log.sealed", { tampered: false, kid: KID, events_sha256: sha, sig: sign(null, Buffer.from(`${sha}:false`), KEY).toString("base64url") });
  }
}
const ingest = async (app: { request: (p: string, i?: RequestInit) => Promise<Response> }, run: string, evs: E[], source = "cg-src") =>
  app.request("/v1/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source, run_id: run, events: evs }) });
const getJ = async (app: { request: (p: string) => Promise<Response> }, p: string) => { const r = await app.request(p); return { status: r.status, body: await r.json() as Record<string, any> }; };
const rid = (n: number) => `e10-20261120T1000${String(n).padStart(2, "0")}Z-cg${String(n).padStart(2, "0")}`;

// C1 envelope: change_id and the four change event shapes; extra keys are kept; unknown types stay accepted.
await leg("C1 validateEnvelope checks change_id and the required keys of the four change event types, and nothing more", () => {
  const env = (type: string, data: Record<string, unknown>, run = "e10-x") => ev.validateEnvelope({ v: 1, seq: 0, ts: "2026-11-20T10:00:00.000Z", run, type, stage: null, data });
  eq(env("run.started", { change_id: "chg-0123abcd" }), null, "valid change_id");
  ok(env("run.started", { change_id: "has space" }), "a change_id with a space is refused");
  ok(env("run.started", { change_id: "a/b" }), "a change_id with a slash is refused (it is a URL path segment)");
  ok(env("run.started", { change_id: "x".repeat(129) }), "a 129-character change_id is refused");
  eq(env("policy.decided", { action: "pr", decision: "allow", future_key: { any: 1 } }), null, "policy.decided with an extra key");
  ok(env("policy.decided", { action: "pr" }), "policy.decided without decision is refused");
  ok(env("approval.recorded", { action: "merge", decision: "approved" }), "approval.recorded without approver is refused");
  ok(env("deploy.recorded", { environment: "prod", status: "" }), "deploy.recorded with an empty status is refused");
  ok(env("change.linked", { rel: "pr", ref: "x", verdict: "VERIFIED" }), "a change event carrying a verdict key is refused");
  eq(env("deploy.recorded", { environment: "prod", status: "brand_new_status" }), null, "a status value no reader knows is accepted (no enum)");
  ok(env("deploy.recorded", { environment: "prod", status: "succeeded" }, "change-s1"), "a change stream event without change_id is refused");
  eq(env("deploy.recorded", { environment: "prod", status: "succeeded", change_id: "CHG0030001" }, "change-s1"), null, "a change stream event with change_id");
  eq(env("some.future.type", { anything: true }), null, "an unknown type is still accepted");
});

// C2 the change_id a run records: LOKI_CHANGE_ID, else the canonical issue, else the run id.
await leg("C2 changeIdFor: a valid LOKI_CHANGE_ID wins, an invalid one is ignored, one issue named five ways is one id, a text task is its run id", () => {
  eq(ev.changeIdFor({ env: env0({ LOKI_CHANGE_ID: "CHG0030001" }), issueRef: "acme/api#12", runId: "r1" }), "CHG0030001", "env wins");
  eq(quiet(() => ev.changeIdFor({ env: env0({ LOKI_CHANGE_ID: "bad id!" }), issueRef: null, runId: "r1" })), "r1", "an invalid env value falls back");
  const ways = ["acme/api#12", "Acme/API#12", "https://github.com/acme/api/issues/12", "https://github.com/Acme/Api/issues/12/", "#12"];
  const ids = ways.map((w) => ev.changeIdFor({ env: env0(), issueRef: w, originRepo: "acme/api", runId: "rX" }));
  eq(new Set(ids).size, 1, `one id for ${ways.join(", ")}`);
  ok(/^chg-[0-9a-f]{20}$/.test(ids[0]!), `the derived id has the chg- form: ${ids[0]}`);
  ok(ev.changeIdFor({ env: env0(), issueRef: "acme/api#13", runId: "rX" }) !== ids[0], "another issue gives another id");
  eq(ev.changeIdFor({ env: env0(), issueRef: "jira:proj-7", runId: "a" }), ev.changeIdFor({ env: env0(), issueRef: "https://acme.atlassian.net/browse/PROJ-7", runId: "b" }), "jira key and browse URL");
  eq(ev.changeIdFor({ env: env0(), issueRef: null, runId: "e10-run-1" }), "e10-run-1", "text task");
  ok(ev.validateEnvelope({ v: 1, seq: 0, ts: "2026-11-20T10:00:00.000Z", run: "r", type: "run.started", stage: null, data: { change_id: ids[0] } }) === null, "a derived id passes validateEnvelope");
});

// C3 the emitter never throws: a bad shape or a failing log records nothing and returns false.
await leg("C3 recordChangeEvent never throws: a bad shape is not appended, a throwing log returns false, a good event is appended once", () => {
  const got: unknown[] = [];
  const log = { append: (t: string, _s: unknown, d: unknown) => { got.push([t, d]); } };
  eq(quiet(() => ev.recordChangeEvent(log, "policy.decided", { action: "pr" } as never)), false, "missing decision");
  eq(quiet(() => ev.recordChangeEvent(log, "change.linked", { rel: "pr", ref: "x", change_id: "no spaces allowed" })), false, "bad change_id");
  eq(got.length, 0, "nothing appended for a bad shape");
  eq(quiet(() => ev.recordChangeEvent({ append: () => { throw new Error("disk full"); } }, "deploy.recorded", { environment: "prod", status: "started" })), false, "a log that throws");
  eq(ev.recordChangeEvent(log, "approval.recorded", { action: "merge", decision: "approved", approver: "octocat" }), true, "good event");
  eq(got, [["approval.recorded", { action: "merge", decision: "approved", approver: "octocat" }]], "appended as given");
});

// C13 (review S5): a pull request URL and owner/repo#N are one id; a bare number with no repository is never a shared id.
await leg("C13 a pull request URL, its owner/repo#N and its files tab give one id; a bare 12 or #12 with no origin repo gives the run's own id", () => {
  const id = (r: string, origin: string | null, run = "rX") => ev.changeIdFor({ env: env0(), issueRef: r, originRepo: origin, runId: run });
  const ways = ["https://github.com/acme/api/pull/7", "acme/api#7", "https://github.com/Acme/Api/pull/7/files", "https://github.com/acme/api/issues/7", "7"];
  eq(new Set(ways.map((w) => id(w, "acme/api"))).size, 1, `one id for ${ways.join(", ")}`);
  eq(id("12", null, "run-a"), "run-a", "bare 12, no origin");
  eq(id("#12", null, "run-b"), "run-b", "bare #12, no origin");
  eq(ev.canonicalIssueRef("12", null), null, "canonical form of a bare number with no repository");
});

// C12 (review S2): null data and an unknown type are reported, never thrown.
await leg("C12 recordChangeEvent never throws on null data, a non-object or an unknown type", () => {
  const log = { append: () => { throw new Error("must not be reached"); } };
  eq(quiet(() => ev.recordChangeEvent(log, "policy.decided", null as never)), false, "null data");
  eq(quiet(() => ev.recordChangeEvent(log, "deploy.recorded", "text" as never)), false, "string data");
  eq(quiet(() => ev.recordChangeEvent(log, "no.such.type" as never, { action: "x" } as never)), false, "unknown type");
});

// C11 (review S6): a worker line of any other type carrying a bad change_id is appended as at 67eaf6a71, never refused or thrown on.
await leg("C11 a worker line of another type with an invalid data.change_id is accepted and appended by the supervisor log, as before change_id existed", async () => {
  const env = (type: string, data: Record<string, unknown>) => ev.validateEnvelope({ v: 1, seq: 0, ts: "2026-11-20T10:00:00.000Z", run: "e10-x", type, stage: "implement", data });
  eq(env("stage.completed", { change_id: "not a valid id" }), null, "stage.completed with a bad change_id");
  ok(env("run.started", { change_id: "not a valid id" }) !== null, "run.started still checks change_id");
  const { SupervisorLog } = await import(join(ROOT, "loki-ts/src/engine10/supervisor.ts"));
  const dir = join(TMP, "s6"); mkdirSync(dir, { recursive: true });
  const log = new SupervisorLog(join(dir, "events.jsonl"), "e10-s6");
  const got = log.ingest(JSON.stringify({ type: "stage.completed", stage: "implement", data: { change_id: "not a valid id", summary: "x" } }));
  ok(got !== null, "the worker line is appended");
  eq(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").length, 1, "one line in the log");
});

// A store at 11.208.0's schema: migrations 0000 to 0008 only (a copy of drizzle/ without 0009).
const OLD_MIG = join(TMP, "drizzle-0008");
rmSync(OLD_MIG, { recursive: true, force: true });
cpSync(join(ROOT, "packages/control-plane/drizzle"), OLD_MIG, { recursive: true });
rmSync(join(OLD_MIG, "0009_change_graph.sql"), { force: true });
rmSync(join(OLD_MIG, "meta/0009_snapshot.json"), { force: true });
const journal = JSON.parse(readFileSync(join(OLD_MIG, "meta/_journal.json"), "utf8"));
journal.entries = journal.entries.filter((e: { tag: string }) => Number(e.tag.slice(0, 4)) <= 8); // 11.208.0 had 0000 to 0008; later migrations (0010 tenancy) are not in it either
writeFileSync(join(OLD_MIG, "meta/_journal.json"), JSON.stringify(journal));
const oldMigrate = (path: string) => { const s = new Database(path, { create: true }); migrate(drizzle(s), { migrationsFolder: OLD_MIG }); return s; };
const insertOld = (s: Database, row: Record<string, unknown>) => {
  const cols = (s.query("pragma table_info(runs)").all() as { name: string; notnull: number }[]);
  const base: Record<string, unknown> = { partial_usd: 0, measured_sessions: 0, total_sessions: 0, input_tokens: 0, output_tokens: 0, last_seq: 0, tampered: 0, conflict: 0, cache_read_tokens: 0, cache_creation_tokens: 0, fix_rounds: 0, escalations: 0 };
  const full = { ...base, ...row }, names = cols.map((c) => c.name).filter((n) => n in full);
  s.query(`insert into runs (${names.join(", ")}) values (${names.map(() => "?").join(", ")})`).run(...names.map((n) => full[n] as never));
};
const cwd = join(TMP, "cwd"); mkdirSync(cwd, { recursive: true }); process.chdir(cwd); // createApp discovers local repos from the cwd: an empty folder

// C4 upgrade: a store 11.208.0 wrote opens, migrates, and every existing run is a Change of its own (the list is never empty after upgrade).
const UP = join(TMP, "upgrade.db");
await leg("C4 a store written at 11.208.0 migrates to 0009 and lists each existing run as a Change of its own, events kept or gone", async () => {
  const s = oldMigrate(UP);
  ok(!(s.query("pragma table_info(runs)").all() as { name: string }[]).some((c) => c.name === "change_id"), "the 0008 store has no change_id column");
  const fp = pubkeysFromEnv().fingerprint ?? "";
  // attested set and the current key fingerprint: recomputeLegacy skips these rows, so only the change sync can fill them
  const at = (n: number) => `2026-11-0${n}T10:00:00.000Z`;
  insertOld(s, { source_id: "old-src", run_id: "e10-old-1", origin_repo: "acme/api", issue_ref: "acme/api#1", started_at: at(1), ended_at: at(1), verdict: "VERIFIED", cost_usd: 0.5, partial_usd: 0.5, last_event_at: at(1), attested: 1, sig_checked: 1, integrity_key_fp: fp, integrity_reasons: "[]" });
  insertOld(s, { source_id: "old-src", run_id: "e10-old-2", origin_repo: "acme/api", issue_ref: "acme/api#1", started_at: at(2), ended_at: at(2), verdict: "FAILED", cost_usd: null, last_event_at: at(2), attested: 1, sig_checked: 1, integrity_key_fp: fp, integrity_reasons: "[]" });
  const r3 = new Run("e10-old-3", 3).started({ origin_repo: "acme/web" }).cost(0.2).seal("VERIFIED");
  for (const e of r3.evs) s.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("old-src", e.run, e.seq, e.ts, e.type, e.stage, JSON.stringify(e.data), createHash("sha256").update(JSON.stringify(e)).digest("hex"), e.ts);
  insertOld(s, { source_id: "old-src", run_id: "e10-old-3", origin_repo: "acme/web", started_at: r3.evs[0]!.ts, ended_at: r3.evs.at(-1)!.ts, verdict: "VERIFIED", cost_usd: 0.2, partial_usd: 0.2, last_event_at: r3.evs.at(-1)!.ts, attested: 1, sig_checked: 1, integrity_key_fp: fp, integrity_reasons: "[]" });
  s.close();
  const cp = createApp({ dbPath: UP });
  try {
    const l = await getJ(cp.app, "/v1/changes?limit=200");
    eq(l.status, 200, "GET /v1/changes status");
    eq(l.body.total, 3, "one Change per existing run");
    eq(l.body.changes.map((c: { change_id: string }) => c.change_id).sort(), ["e10-old-1", "e10-old-2", "e10-old-3"], "change ids are the run ids");
    const c1 = l.body.changes.find((c: { change_id: string }) => c.change_id === "e10-old-1");
    eq([c1.run_count, c1.verdict, c1.cost_usd, c1.request_ref, c1.status], [1, "VERIFIED", 0.5, "acme/api#1", "completed"], "a row without events still folds from its runs row");
    const runsNow = (await getJ(cp.app, "/v1/runs?limit=200")).body.runs as { run_id: string; change_id: string }[];
    eq(runsNow.map((r) => [r.run_id, r.change_id]).sort(), [["e10-old-1", "e10-old-1"], ["e10-old-2", "e10-old-2"], ["e10-old-3", "e10-old-3"]], "runs carry their change_id");
  } finally { cp.close(); }
});

// C5 the other direction: 11.208.0's migrator opens the migrated file, applies nothing, and inserts with its own column set; this version then picks the row up.
await leg("C5 an older Loki opens the 0009 store (applies nothing, writes runs with its own columns), and the next start of this version folds that run in", async () => {
  const before = (() => { const s = new Database(UP); const n = (s.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n; s.close(); return n; })();
  const s = oldMigrate(UP);
  eq((s.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n, before, "the 0008 migrator applies nothing");
  insertOld(s, { source_id: "old-src", run_id: "e10-old-4", origin_repo: "acme/api", started_at: "2026-11-04T10:00:00.000Z", ended_at: "2026-11-04T10:00:09.000Z", verdict: "NOT_PROVEN", last_event_at: "2026-11-04T10:00:09.000Z", attested: 1, sig_checked: 1, integrity_key_fp: pubkeysFromEnv().fingerprint ?? "", integrity_reasons: "[]" });
  eq((s.query("select change_id c from runs where run_id = 'e10-old-4'").get() as { c: string | null }).c, null, "an older Loki leaves change_id empty");
  s.close();
  const cp = createApp({ dbPath: UP });
  try {
    const d = await getJ(cp.app, "/v1/changes/e10-old-4");
    eq([d.status, d.body.change_id, d.body.verdict, d.body.runs?.length], [200, "e10-old-4", "NOT_PROVEN", 1], "the run an older Loki wrote is a Change after the next start");
    eq((await getJ(cp.app, "/v1/changes")).body.total, 4, "four Changes");
  } finally { cp.close(); }
});

// C6 to C10 on one fresh store fed through POST /v1/ingest.
const DB = join(TMP, "graph.db");
const cp = createApp({ dbPath: DB });
const ISSUE = ev.changeIdFor({ env: env0(), issueRef: "https://github.com/acme/api/issues/42", originRepo: "acme/api", runId: "unused" });
const a1 = new Run(rid(1), 11).started({ task_source: "issue", issue_ref: "acme/api#42", origin_repo: "acme/api", change_id: ISSUE }).cost(0.3)
  .add("policy.decided", { action: "pr", decision: "require_approval", policy_revision: "ab".repeat(32) }).seal("NOT_PROVEN", "https://github.com/acme/api/pull/7");
const a2 = new Run(rid(2), 12).started({ task_source: "issue", issue_ref: "https://github.com/acme/api/issues/42", origin_repo: "acme/api", change_id: ISSUE }).cost(0.2)
  .add("policy.decided", { action: "pr", decision: "allow" }).seal("VERIFIED", "https://github.com/acme/api/pull/8")
  .add("approval.recorded", { action: "merge", decision: "approved", approver: "late-writer" }); // after the end seal: listed, never counted
const a3 = new Run(rid(3), 13).started({ task_source: "issue", issue_ref: "acme/api#42", origin_repo: "acme/api", change_id: ISSUE }).cost(null).seal("VERIFIED");
const t1 = new Run(rid(4), 14).started({ origin_repo: "acme/web", change_id: rid(4) }).cost(0.1).add("change.linked", { rel: "request", ref: "CHG0030001" }).seal("VERIFIED");
const tz = new Run(rid(5), 15).started({ origin_repo: "acme/web", change_id: "camp-1" }).cost(0.1).add("policy.decided", { action: "pr", decision: "allow" }).add("tamper.detected", { reason: "fixture" }).seal("FAILED");
const stream = new Run("change-deploy-1", 16).add("deploy.recorded", { change_id: ISSUE, environment: "production", status: "started" }).add("deploy.recorded", { change_id: ISSUE, environment: "production", status: "succeeded", commit: "abc123" });

await leg("C6 runs of one issue are one Change: count, verdict of the last finished run, cost null when one run is unpriced, PR, request, tokens", async () => {
  for (const r of [a1, a2, t1, tz]) { const x = await ingest(cp.app, r.id, r.evs); eq(x.status, 200, `ingest ${r.id}`); }
  let d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  eq([d.run_count, d.verdict, d.cost_usd, d.partial_usd, d.pr_url, d.request_ref, d.status, d.input_tokens], [2, "VERIFIED", 0.5, 0.5, "https://github.com/acme/api/pull/8", "acme/api#42", "pr_opened", 20], "two priced runs");
  eq(d.runs.map((r: { run_id: string }) => r.run_id), [a1.id, a2.id], "runs oldest first");
  eq(d.last_run?.run_id, a2.id, "last_run names the newest run of the Change (the assignment once sat behind a trailing comment and was always null)");
  eq((await ingest(cp.app, a3.id, a3.evs)).status, 200, "ingest the unpriced run");
  d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  eq([d.run_count, d.cost_usd, d.partial_usd, d.measured_sessions, d.total_sessions], [3, null, 0.5, 2, 3], "one unpriced run makes the cost unknown, never a fake sum");
  const t = (await getJ(cp.app, `/v1/changes/${rid(4)}`)).body;
  eq([t.run_count, t.request_ref, t.status], [1, "CHG0030001", "completed"], "a text run is its own Change; change.linked rel request names its ticket");
});

await leg("C7 change events: a decision in the signed log counts, one after the seal is listed but not counted, a tampered run's decision is not counted", async () => {
  const d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  eq([d.decision_count, d.approval_count], [2, 0], "two decisions in signed logs, the late approval not counted");
  eq(d.policy_decisions.map((x: { data: { decision: string }; counted: boolean; in_signed_log: boolean }) => [x.data.decision, x.counted, x.in_signed_log]), [["require_approval", true, true], ["allow", true, true]], "decisions");
  eq(d.approvals.map((x: { counted: boolean; in_signed_log: boolean; data: { approver: string } }) => [x.data.approver, x.counted, x.in_signed_log]), [["late-writer", false, false]], "the approval after the seal");
  const z = (await getJ(cp.app, "/v1/changes/camp-1")).body;
  eq([z.tampered, z.decision_count, z.policy_decisions[0]?.counted], [true, 0, false], "tampered run");
});

await leg("C8 a change stream is not a run: no runs row; its deploys are listed on the named Change as unsigned and never set its status (review S3)", async () => {
  eq((await ingest(cp.app, stream.id, stream.evs, "cg-deployer")).status, 200, "ingest the stream");
  const runIds = ((await getJ(cp.app, "/v1/runs?limit=200")).body.runs as { run_id: string }[]).map((r) => r.run_id);
  ok(!runIds.includes(stream.id), "GET /v1/runs does not list the change stream");
  const d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  eq([d.status, d.deploy, d.deploys.length, d.deploys[1]?.from_stream, d.deploys[1]?.counted, d.unsigned_deploy_count, d.run_count], ["pr_opened", null, 2, true, false, 2, 3], "unsigned deploys on the Change");
  const bad = await ingest(cp.app, "change-deploy-2", [new Run("change-deploy-2", 17).add("deploy.recorded", { environment: "production", status: "failed" }).evs[0]!], "cg-deployer");
  eq(bad.status, 400, "a stream deploy without change_id is refused at ingest");
});

await leg("C9 the list: newest first, repo and status filters, paging, unknown id 404 with a code", async () => {
  const l = (await getJ(cp.app, "/v1/changes")).body;
  eq(l.changes.map((c: { change_id: string }) => c.change_id), [ISSUE, "camp-1", rid(4)], "ordered by last seen, newest first");
  eq((await getJ(cp.app, "/v1/changes?repo=acme/web")).body.changes.map((c: { change_id: string }) => c.change_id), ["camp-1", rid(4)], "repo filter");
  eq((await getJ(cp.app, "/v1/changes?status=completed")).body.total, 2, "status filter");
  const p = (await getJ(cp.app, "/v1/changes?limit=2")).body;
  eq([p.changes.length, p.next_cursor, p.total], [2, "2", 3], "paging");
  const nf = await getJ(cp.app, "/v1/changes/no-such-change");
  eq([nf.status, nf.body.code], [404, "change_not_found"], "unknown change");
  const bad = await ingest(cp.app, rid(9), [new Run(rid(9), 19).started({ change_id: "bad id" }).evs[0]!]);
  eq(bad.status, 400, "a run.started with an invalid change_id is refused at ingest");
});

await leg("C10 removing a run re-sums its Change, removing the last run of a Change drops it, a run stopped by reconcile stops its Change running", async () => {
  const live = new Run(rid(6), 18).started({ origin_repo: "acme/api", change_id: "live-1" }).cost(0.1);
  eq((await ingest(cp.app, live.id, live.evs)).status, 200, "ingest a run that never ends");
  eq((await getJ(cp.app, "/v1/changes/live-1")).body.status, "running", "running");
  const { sqlite, db } = openDb(DB);
  try {
    db.insert(localRepos).values({ sourceId: "cg-src", realpath: cwd, name: "cg", discoveredAt: "2026-11-20T10:00:00.000Z" }).run();
    eq(reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), verify: () => ({ ok: false }) as never }), 1, "reconcile stops one run");
    eq((await getJ(cp.app, "/v1/changes/live-1")).body.status, "completed", "the Change of the stopped run");
    sqlite.query("delete from local_repos where source_id = 'cg-src'").run();
    const c = pruneRuns(sqlite, { repo: "acme/web" }, { actor: "test" });
    eq(c.runs, 2, "pruned the two acme/web runs");
    eq((await getJ(cp.app, `/v1/changes/${rid(4)}`)).status, 404, "the Change of a removed run is gone");
    eq((await getJ(cp.app, "/v1/changes/camp-1")).status, 404, "camp-1 gone");
    sqlite.query("delete from events where run_id = ?").run(a3.id);
    pruneRuns(sqlite, { before: "2026-11-13T00:00:00Z" }, { actor: "test" });
    const d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
    eq([d.run_count, d.runs.map((r: { run_id: string }) => r.run_id), d.cost_usd, d.status, d.unsigned_deploy_count], [1, [a3.id], null, "completed", 2], "re-summed after removing two of its three runs; the stream deploys stay listed");
  } finally { sqlite.close(); }
});
// C17 (review S4): the Change verdict is the effective verdict of its last finished run.
await leg("C17 a run sealed VERIFIED with tamper.detected gives the Change TAMPERED; a VERIFIED run with no signed log seal gives UNVERIFIED", async () => {
  const t = new Run(rid(17), 22).started({ origin_repo: "acme/api", change_id: "tamp-1" }).add("tamper.detected", { reason: "fixture" }).seal("VERIFIED");
  const u = new Run(rid(18), 23).started({ origin_repo: "acme/api", change_id: "unsig-1" }).add("receipt.sealed", { verdict: "VERIFIED", signed: false, receipt_sha256: "a".repeat(64), path: "r.json" }, "seal").add("run.completed", { verdict: "VERIFIED", not_proven: [] });
  for (const r of [t, u]) eq((await ingest(cp.app, r.id, r.evs)).status, 200, `ingest ${r.id}`);
  const runV = async (id: string) => ((await getJ(cp.app, "/v1/runs?limit=200")).body.runs as { run_id: string; effective_verdict: string }[]).find((r) => r.run_id === id)?.effective_verdict;
  eq([(await getJ(cp.app, "/v1/changes/tamp-1")).body.verdict, await runV(t.id)], ["TAMPERED", "TAMPERED"], "tampered");
  eq([(await getJ(cp.app, "/v1/changes/unsig-1")).body.verdict, await runV(u.id)], ["UNVERIFIED", "UNVERIFIED"], "unsigned seal");
});

// C18 (review S1): pruning a run re-folds the Changes its change events named, not only its own.
await leg("C18 pruning a run whose policy.decided named another Change removes that decision from it", async () => {
  const r = new Run(rid(19), 24).started({ origin_repo: "acme/s1", change_id: "s1-a" }).add("policy.decided", { action: "pr", decision: "allow", change_id: "s1-b" }).seal("VERIFIED");
  eq((await ingest(cp.app, r.id, r.evs)).status, 200, "ingest");
  eq((await getJ(cp.app, "/v1/changes/s1-b")).body.decision_count, 1, "the named Change counts the decision");
  const { sqlite } = openDb(DB);
  try { eq(pruneRuns(sqlite, { repo: "acme/s1" }, { actor: "test" }).runs, 1, "pruned"); } finally { sqlite.close(); }
  eq([(await getJ(cp.app, "/v1/changes/s1-b")).status, (await getJ(cp.app, "/v1/changes/s1-a")).status], [404, 404], "both Changes are gone");
});

// C19 (review N1): a fractional limit and an oversized cursor are clamped, never a 500.
await leg("C19 /v1/changes answers 200 for limit=1.5, limit=abc, a 20-digit cursor and a negative cursor", async () => {
  for (const q of ["limit=1.5", "limit=abc", "cursor=99999999999999999999", "cursor=-5"]) eq((await cp.app.request(`/v1/changes?${q}`)).status, 200, q);
  eq((await getJ(cp.app, "/v1/changes?limit=1.5")).body.changes.length, 1, "limit 1.5 reads as 1");
  eq((await getJ(cp.app, "/v1/changes?cursor=99999999999999999999")).body.changes.length, 0, "a cursor past the end is an empty page");
});

// C20 (review N2): the status names the code writes are the ones the schema comment names.
await leg("C20 a signed deploy succeeded is status deployed, rolled_back is deploy_rolled_back, and schema.ts names both", async () => {
  const mk = (n: number, id: string, status: string) => new Run(rid(n), 25).started({ origin_repo: "acme/dep", change_id: id }).add("deploy.recorded", { environment: "production", status }).seal("VERIFIED");
  for (const r of [mk(20, "dep-ok", "succeeded"), mk(21, "dep-rb", "rolled_back")]) eq((await ingest(cp.app, r.id, r.evs)).status, 200, `ingest ${r.id}`);
  eq([(await getJ(cp.app, "/v1/changes/dep-ok")).body.status, (await getJ(cp.app, "/v1/changes/dep-rb")).body.status], ["deployed", "deploy_rolled_back"], "statuses");
  const line = readFileSync(join(ROOT, "packages/control-plane/src/db/schema.ts"), "utf8").split("\n").find((l) => l.includes('status: text("status").notNull(), // running')) ?? "";
  ok(line.includes("deployed") && line.includes("deploy_rolled_back") && !/\| rolled_back \|/.test(line), `schema.ts comment: ${line.trim()}`);
});

// C16 (review S3): an unsigned run from another source cannot raise another Change's signed counts.
await leg("C16 an approval from an unsigned run of another source is listed on the Change it names but counted only as unsigned", async () => {
  const before = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  const u = new Run(rid(16), 21).started({ origin_repo: "evil/repo" }).add("approval.recorded", { action: "merge", decision: "approved", approver: "mallory", change_id: ISSUE });
  eq((await ingest(cp.app, u.id, u.evs, "other-src")).status, 200, "ingest the unsigned run");
  const d = (await getJ(cp.app, `/v1/changes/${ISSUE}`)).body;
  eq([d.approval_count, d.unsigned_approval_count, d.approvals.at(-1)?.data.approver, d.approvals.at(-1)?.in_signed_log], [before.approval_count, before.unsigned_approval_count + 1, "mallory", false], "counts");
});
// Planted defects for C21 to C26 (lane C2; each reverted, each turned the named legs red):
//   Q5 changes.ts factsOf: count a change-stream deploy without checking its signature: C22, C23. Q6 changes.ts factsOf: drop the
//   performed:loki source check: C23. Q8 repos.ts observeDeploys: drop the per-pass limit: C26. Q9 changes.ts factsOf: drop the repeated-signature
//   check: C27. Q12 changes.ts foldChange: order deploys by the envelope ts: C27. Q13 repos.ts observeDeploys: never advance the cursor: C28.
//   Q15 changes.ts factsOf: signed only from the run log (a verified stream deploy counted but signed false): C29. Q16 repos.ts deliveryPage:
//   order by merged_at again (a scan of changes): C26 C28 query plan. Q19 delivery.ts signatureHolds: accept any encoding of the signature bytes,
//   and changes.ts dedupe on the signature string: C30. Q20 changes.ts: order a stream deploy by started_at, then the envelope ts, when it has no
//   finished_at, and count it: C31. Q21 changes.ts laterDeploy: break a finish-time tie by arrival order: C31. Q22 changes.ts signedTimeOk: no
//   future bound: C31. Q32 changes.ts: a replay is marked signed false with no reason: C27. Q31 repos.ts observeDeploys: report an invalid settings file on every pass: C26. Q29 repos.ts deliveryWhere: any failed observation ends the watch for good: C33. Q24 changes.ts sealingRunBinds: always bind: C32 (and the victim case the review reproduced).
// C21 to C25 (lane C2 delivery): a deploy.recorded in a change stream counts only when its data is signed with a key the Control Plane holds
// and its source is performed:loki. Each fact carries source and signed; in_signed_log stays false (it is not a run log).
const { canonicalJson } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
const { generateKeyPairSync } = await import("node:crypto");
const signed = (d: Record<string, unknown>, key = KEY) => {
  const kid = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${createPublicKey(key).export({ format: "jwk" }).x}"}`).digest("base64url");
  return { ...d, signature: { alg: "EdDSA", kid, sig: sign(null, Buffer.from(canonicalJson(d)), key).toString("base64url") } };
};
// M3: a stream deploy binds to the run that sealed its commit (run_id and that run's receipt digest); each Change below gets one sealed run first
const SEALED = new Map<string, { run_id: string; receipt_sha256: string }>();
let sealN = 0;
const sealFor = async (cid: string, src = "cg-src") => {
  const n = sealN++, r = new Run(`e10-20261126T09${String(n).padStart(4, "0")}Z-dlv${n}`, 26).started({ origin_repo: "acme/dep", change_id: cid }).seal("VERIFIED");
  eq((await ingest(cp.app, r.id, r.evs, src)).status, 200, `seal ${cid}`);
  const b = { run_id: r.id, receipt_sha256: createHash("sha256").update(r.id).digest("hex") };
  if (src === "cg-src") SEALED.set(cid, b);
  return b;
};
for (const cid of ["dlv-ok", "dlv-other", "dlv-edit", "dlv-obs", "dlv-obs2", "dlv-fail", "dlv-rb", "dlv-rp", "dlv-enc", "dlv-nt", "dlv-tie1", "dlv-tie2"]) await sealFor(cid);
const dep = (cid: string, status: string, extra: Record<string, unknown> = {}) => ({ change_id: cid, environment: "production", status, commit: "a".repeat(40), source: "performed:loki", record_sha256: "b".repeat(64), decision_id: null, finished_at: "2026-11-26T07:00:00Z", ...SEALED.get(cid), ...extra });
let dseq = 0;
const dstream = async (data: Record<string, unknown>, src = "cg-src") => { const r = await ingest(cp.app, "change-delivery", [{ v: 1, seq: dseq++, ts: `2026-11-26T10:00:${String(dseq).padStart(2, "0")}.000Z`, run: "change-delivery", type: "deploy.recorded", stage: null, data }], src); eq(r.status, 200, `ingest ${JSON.stringify(data).slice(0, 60)}`); };
const detail = async (id: string) => (await getJ(cp.app, `/v1/changes/${id}`)).body;
await leg("C21 a performed deploy signed with the receipt key counts on its Change: signed true, in_signed_log false, status deployed", async () => {
  await dstream(signed(dep("dlv-ok", "succeeded")));
  const d = await detail("dlv-ok"), f = d.deploys.at(-1);
  eq([d.status, d.deploy?.status, f.counted, f.signed, f.in_signed_log, f.source, d.unsigned_deploy_count], ["deployed", "succeeded", true, true, false, "performed:loki", 0], "performed signed");
});
await leg("C22 a deploy signed by another key, or edited after signing, is listed and not counted", async () => {
  await dstream(signed(dep("dlv-other", "succeeded"), generateKeyPairSync("ed25519").privateKey));
  const forged = { ...signed(dep("dlv-edit", "failed")), status: "succeeded" };
  await dstream(forged);
  for (const id of ["dlv-other", "dlv-edit"]) {
    const d = await detail(id), f = d.deploys.at(-1);
    eq([d.status, d.deploy, f.counted, f.signed, d.unsigned_deploy_count], ["completed", null, false, false, 1], id);
  }
});
await leg("C23 an observed pipeline deploy is listed as observed and never counted, even with a valid signature", async () => {
  await dstream({ ...dep("dlv-obs", "succeeded"), source: "observed:github_actions", pipeline_run_id: "123", url: "https://github.com/acme/dep/actions/runs/123" });
  await dstream(signed({ ...dep("dlv-obs2", "succeeded"), source: "observed:github_actions" }));
  for (const id of ["dlv-obs", "dlv-obs2"]) {
    const d = await detail(id), f = d.deploys.at(-1);
    eq([d.status, f.counted, f.signed, f.source, d.unsigned_deploy_count], ["completed", false, false, "observed:github_actions", 1], id);
  }
});
await leg("C24 a failed performed deploy is recorded failed: status deploy_failed", async () => {
  await dstream(signed(dep("dlv-fail", "failed")));
  const d = await detail("dlv-fail");
  eq([d.status, d.deploy?.status, d.deploys.at(-1).counted], ["deploy_failed", "failed", true], "failed");
});
await leg("C25 a rolled back deploy is recorded and the Change shows it: deploy_rolled_back with the rollback facts", async () => {
  await dstream(signed(dep("dlv-rb", "rolled_back", { rollback: { exit: 0, post_health: "healthy" } })));
  const d = await detail("dlv-rb");
  eq([d.status, d.deploys.at(-1).data.rollback], ["deploy_rolled_back", { exit: 0, post_health: "healthy" }], "rolled back");
});
await leg("C27 a signed deploy copied into a later event (another source) counts once, and the Change's deploy is the one with the latest signed finished_at", async () => {
  const first = signed(dep("dlv-rp", "succeeded", { finished_at: "2026-11-26T09:00:00Z" })), second = signed(dep("dlv-rp", "failed", { finished_at: "2026-11-26T09:30:00Z" }));
  await dstream(first); await dstream(second); await dstream(first, "replay-src"); await dstream(first);
  const d = await detail("dlv-rp");
  eq([d.status, d.deploy?.at, d.deploys.map((f: any) => f.counted), d.unsigned_deploy_count], ["deploy_failed", "2026-11-26T09:30:00Z", [true, true, false, false], 2], "replay");
  const rp = d.deploys[3];
  ok(rp.signed === true && /^replay of cg-src\/change-delivery\/\d+$/.test(String(rp.not_counted_reason)), `N2: a replay keeps signed and names what it repeats: ${rp.signed} ${rp.not_counted_reason}`);
});
await leg("C30 one signed deploy sent again with its signature re-encoded (padding, two pads, flipped unused bits, the standard alphabet) is listed, never counted again", async () => {
  let ev: Record<string, unknown> & { signature: { sig: string } };
  let i = 0;
  do ev = signed(dep("dlv-enc", "failed", { finished_at: "2026-11-26T08:00:00Z", n: i++ })) as typeof ev; while (!/[-_]/.test(ev.signature.sig));
  const s = ev.signature.sig, A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const flip = s.slice(0, -1) + A[A.indexOf(s.at(-1)!) ^ 1];
  const variants = [s + "=", s + "==", flip, s.replace(/-/g, "+").replace(/_/g, "/")];
  ok(variants.every((v) => v !== s && Buffer.from(v, "base64url").equals(Buffer.from(s, "base64url")) || Buffer.from(v, "base64").equals(Buffer.from(s, "base64url"))), "every variant decodes to the same bytes");
  await dstream(ev);
  for (const v of variants) await dstream({ ...ev, signature: { ...ev.signature, sig: v } }, `enc-${v.length}-${v.at(-1)}`);
  const d = await detail("dlv-enc");
  eq([d.deploys.length, d.deploys.filter((f: any) => f.counted).length, d.deploys.filter((f: any) => f.signed).length, d.status], [5, 1, 1, "deploy_failed"], "one counted of five");
});
await leg("C31 time: a signed deploy with no finished_at or one in the future is listed, not counted; at one finish time a failure outranks a success in either arrival order", async () => {
  await dstream(signed(dep("dlv-nt", "failed")));
  const noTime = { ...dep("dlv-nt", "succeeded") } as Record<string, unknown>; delete noTime.finished_at;
  await dstream(signed(noTime));
  await dstream(signed(dep("dlv-nt", "succeeded", { finished_at: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, "Z") })));
  const d = await detail("dlv-nt");
  eq([d.status, d.deploys.map((f: any) => f.counted)], ["deploy_failed", [true, false, false]], "no time and a future time are not counted");
  for (const [id, order] of [["dlv-tie1", ["failed", "succeeded"]], ["dlv-tie2", ["succeeded", "failed"]]] as const) {
    for (const st of order) await dstream(signed(dep(id, st, { finished_at: "2026-11-26T06:00:00Z" })));
    eq((await detail(id)).status, "deploy_failed", `${id}: a failure and a success at one finish time`);
  }
});
await leg("C32 a signed deploy counts only through its sealing run: another Change's run, a wrong receipt digest, another source, an unsealed run or no run_id is listed, not counted", async () => {
  const mine = await sealFor("dlv-bind"), theirs = await sealFor("dlv-victim"), elsewhere = await sealFor("dlv-bind", "other-src");
  const open = new Run("e10-20261126T095999Z-dlvopen", 26).started({ origin_repo: "acme/dep", change_id: "dlv-bind" });
  eq((await ingest(cp.app, open.id, open.evs)).status, 200, "unsealed run");
  const cases: Array<[string, Record<string, unknown>]> = [
    ["another Change's run", { ...theirs }], ["a wrong digest", { ...mine, receipt_sha256: "f".repeat(64) }], ["a run of another source", { ...elsewhere }],
    ["an unsealed run", { run_id: open.id, receipt_sha256: mine.receipt_sha256 }], ["no run_id", { run_id: undefined, receipt_sha256: undefined }],
  ];
  for (const [i, [, b]] of cases.entries()) await dstream(signed(JSON.parse(JSON.stringify(dep("dlv-bind", "succeeded", { ...b, n: i })))));
  let d = await detail("dlv-bind");
  eq([d.deploy, d.deploys.map((f: any) => f.counted)], [null, [false, false, false, false, false]], "none binds (the unsealed run keeps the Change running)");
  await dstream(signed(dep("dlv-victim", "succeeded", { ...mine })));
  eq((await detail("dlv-victim")).status, "completed", "an event naming the victim with another Change's run does not count on the victim");
  await dstream(signed(dep("dlv-bind", "succeeded", { ...mine, n: 9 })));
  d = await detail("dlv-bind");
  eq([d.deploy?.status, d.deploys.at(-1).counted], ["succeeded", true], "its own sealing run binds");
});
await leg("C29 every fact the fold counts is in a signed run log or carries a verified signature (all four kinds, every Change of this store)", async () => {
  const list = (await getJ(cp.app, "/v1/changes?limit=200")).body.changes as { change_id: string }[];
  let n = 0;
  for (const c of list) {
    const d = await detail(c.change_id);
    for (const k of ["policy_decisions", "approvals", "deploys", "links"]) for (const f of d[k] as any[]) {
      if (f.counted) { n++; ok(f.in_signed_log === true || f.signed === true, `${c.change_id} ${k} seq ${f.seq}: counted with in_signed_log ${f.in_signed_log} signed ${f.signed}`); }
      if (f.in_signed_log) ok(f.signed === true, `${c.change_id} ${k} seq ${f.seq}: in a signed log but signed false`);
    }
  }
  ok(n > 5, `only ${n} counted facts were checked`);
});
cp.close();

// C26 (lane C2): the Control Plane pipeline watch. No settings file: no gh call. Configured: at most DELIVERY_PER_PASS Changes per pass, two gh
// calls each, an observed event that is listed and never counted; a gh failure writes nothing.
await leg("C26 C28 C33 the Control Plane pipeline watch: zero gh calls unconfigured, 10 Changes and 20 calls per pass, observed never counted, a failure writes nothing, no Change starves", async () => {
  const { observeDeploys, DELIVERY_PER_PASS } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
  const { prState } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const p = join(TMP, "dlv.db"), w = createApp({ dbPath: p }), M = "c".repeat(40);
  try {
    for (let i = 0; i < 12; i++) { const r = new Run(rid(60 + i), 26).started({ origin_repo: "acme/web", change_id: `w-${i}` }).seal("VERIFIED", `https://github.com/acme/web/pull/${100 + i}`); eq((await ingest(w.app, r.id, r.evs)).status, 200, `ingest ${i}`); }
    const { sqlite, db } = openDb(p);
    try {
      for (let i = 0; i < 12; i++) db.insert(prState).values({ prUrl: `https://github.com/acme/web/pull/${100 + i}`, state: "merged", mergedAt: `2026-11-26T1${String(i).padStart(1, "0")}:00:00Z`, checkedAt: "2026-11-26T12:00:00Z" }).run();
      const calls: string[][] = [];
      let fail = false, concl = "success";
      const gh = async (argv: string[]) => { calls.push(argv); if (fail) return { code: 1, stdout: "", stderr: "API rate limit exceeded" };
        return argv[0] === "pr" ? { code: 0, stdout: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-26T12:00:00Z", mergeCommit: { oid: M } }), stderr: "" }
          : { code: 0, stdout: JSON.stringify([{ databaseId: 77, status: "completed", conclusion: concl, url: "https://github.com/acme/web/actions/runs/77", createdAt: "2026-11-26T12:01:00Z", headSha: M }]), stderr: "" }; };
      const home = join(TMP, "dlv-home"); mkdirSync(home, { recursive: true });
      eq(await quiet(() => observeDeploys(db, gh, { LOKI_DATA_DIR: home })), 0, "no settings file: nothing written");
      writeFileSync(join(home, "delivery.json"), JSON.stringify({ c26_unknown_key: true }));
      const w0 = process.stderr.write; let warned = 0;
      process.stderr.write = ((x: string) => { if (String(x).includes("delivery settings ignored")) warned++; return true; }) as typeof w0;
      try { for (let k = 0; k < 3; k++) await observeDeploys(db, gh, { LOKI_DATA_DIR: home }); } finally { process.stderr.write = w0; }
      eq([warned, calls.length], [1, 0], "an invalid settings file: one line in three passes, no gh call");
      rmSync(join(home, "delivery.json"));
      eq(calls.length, 0, "no settings file: zero gh calls");
      writeFileSync(join(home, "delivery.json"), JSON.stringify({ repos: { "acme/web": { provider: "github_actions", workflow: "deploy.yml", environment: "production" } } }));
      fail = true;
      eq(await quiet(() => observeDeploys(db, gh, { LOKI_DATA_DIR: home })), 0, "a rate limit writes nothing");
      eq(calls.length, 1, "a rate limit ends the pass after one call");
      fail = false; calls.length = 0;
      eq(await observeDeploys(db, gh, { LOKI_DATA_DIR: home }), DELIVERY_PER_PASS, "one pass records 10 Changes");
      eq(calls.length, DELIVERY_PER_PASS * 2, "two gh calls per Change");
      const d = (await getJ(w.app, "/v1/changes/w-11")).body, f = d.deploys.at(-1);
      eq([d.status, f?.counted, f?.signed, f?.source, f?.data.status, d.unsigned_deploy_count], ["pr_opened", false, false, "observed:github_actions", "succeeded", 1], "observed, not counted");
      calls.length = 0;
      eq(await observeDeploys(db, gh, { LOKI_DATA_DIR: home }), 2, "the next pass takes the 2 left");
      eq(calls.length, 4, "and only those");
      // C28: Changes whose workflow run never appears do not starve the rest: a kept cursor reaches every candidate in turn
      for (let i = 0; i < 12; i++) { const r = new Run(rid(80 + i), 27).started({ origin_repo: "acme/web", change_id: `s-${i}` }).seal("VERIFIED", `https://github.com/acme/web/pull/${200 + i}`); eq((await ingest(w.app, r.id, r.evs)).status, 200, `ingest s${i}`);
        db.insert(prState).values({ prUrl: `https://github.com/acme/web/pull/${200 + i}`, state: "merged", mergedAt: `2026-11-27T${String(10 + i).padStart(2, "0")}:00:00Z`, checkedAt: "2026-11-27T23:00:00Z" }).run(); }
      const none = async (argv: string[]) => { calls.push(argv); return argv[0] === "pr" ? { code: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: M } }), stderr: "" } : { code: 0, stdout: "[]", stderr: "" }; };
      const cur = { after: "" }, seen = new Set<string>();
      for (let pass = 0; pass < 2; pass++) { calls.length = 0; await observeDeploys(db, none, { LOKI_DATA_DIR: home }, cur); for (const c of calls) if (c[0] === "pr") seen.add(c[2]!); }
      eq([...seen].sort(), Array.from({ length: 12 }, (_, i) => String(200 + i)).sort(), "two passes reach all 12 pending Changes");
      // C33 (S5): a failed observation is read again within failed_recheck_hours, so a re-run that succeeds is recorded; a success ends it
      const r33 = new Run(rid(99), 28).started({ origin_repo: "acme/web", change_id: "rr-1" }).seal("VERIFIED", "https://github.com/acme/web/pull/300");
      eq((await ingest(w.app, r33.id, r33.evs)).status, 200, "ingest rr-1");
      db.insert(prState).values({ prUrl: "https://github.com/acme/web/pull/300", state: "merged", mergedAt: "2026-11-28T10:00:00Z", checkedAt: "2026-11-28T23:00:00Z" }).run();
      const sweep = async (cfg: object) => { writeFileSync(join(home, "delivery.json"), JSON.stringify(cfg)); const c = { after: "" }; for (let p = 0; p < 4; p++) await observeDeploys(db, gh, { LOKI_DATA_DIR: home }, c); };
      const repo = { repos: { "acme/web": { provider: "github_actions", workflow: "deploy.yml", environment: "production" } } };
      concl = "failure"; await sweep(repo);
      eq((await getJ(w.app, "/v1/changes/rr-1")).body.deploys.map((f: any) => f.data.status), ["failed"], "the failure is recorded");
      concl = "success"; await sweep({ ...repo, failed_recheck_hours: 0 });
      eq((await getJ(w.app, "/v1/changes/rr-1")).body.deploys.map((f: any) => f.data.status), ["failed"], "failed_recheck_hours 0: not read again");
      await sweep(repo);
      eq((await getJ(w.app, "/v1/changes/rr-1")).body.deploys.map((f: any) => f.data.status), ["failed", "succeeded"], "within 24 h the re-run's success is recorded");
      calls.length = 0; await sweep(repo);
      ok(!calls.some((c) => c[2] === "300"), "after a success the Change is not read again");
      // the page is a keyset read: the changes primary key from the cursor and pr_state by its primary key, never a scan of changes
      const { deliveryPage, deliveryWhere } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
      const q = deliveryPage(db, deliveryWhere(["acme/web"]), "s-3").toSQL();
      const plan = (sqlite.query(`explain query plan ${q.sql}`).all(...(q.params as never[])) as { detail: string }[]).map((r) => r.detail);
      ok(plan.some((d) => /SEARCH changes USING INDEX sqlite_autoindex_changes_1 \(change_id>\?\)/.test(d)) && plan.some((d) => /SEARCH pr_state USING INDEX sqlite_autoindex_pr_state_1 \(pr_url=\?\)/.test(d)) && !plan.some((d) => /SCAN changes\b/.test(d)), `query plan: ${plan.join(" ; ")}`);
    } finally { sqlite.close(); }
  } finally { w.close(); }
});

await leg("C34 a merge request on a host the Hub does not read is not called missing: the answer says it cannot be read or updated here yet", async () => {
  const w = createApp({ dbPath: join(TMP, "mr.db") }), why = async (id: string) => (await getJ(w.app, `/v1/changes/${id}`)).body.update;
  try {
    const url = "https://gitlab.example.com/acme/web/-/merge_requests/12";
    for (const r of [new Run(rid(90), 26).started({ origin_repo: "gitlab.example.com/acme/web", change_id: "mr-1" }).seal("VERIFIED", url), new Run(rid(91), 26).started({ origin_repo: "acme/web", change_id: "mr-2" }).seal("VERIFIED")]) eq((await ingest(w.app, r.id, r.evs)).status, 200, `ingest ${r.id}`);
    eq((await getJ(w.app, "/v1/changes/mr-1")).body.pr_url, url, "the stored link");
    eq([(await why("mr-1")).can, (await why("mr-1")).why, (await why("mr-2")).why], [false, "Loki cannot update a pull request on this host yet.", "This change has no pull request yet."], "why it cannot be updated");
  } finally { w.close(); }
});

// C14 (review M1): one change_id on many runs (a nightly job with a fixed LOKI_CHANGE_ID). The fold once built an OR per run and failed at run 996.
await leg("C14 1200 runs with one change_id all ingest, the Change counts 1200, and its detail lists the newest 200 with runs_truncated", async () => {
  const big = createApp({ dbPath: join(TMP, "big.db") });
  try {
    for (let i = 0; i < 1200; i++) {
      const id = `e10-20261122T${String(i).padStart(6, "0")}Z-big1`;
      const r = await ingest(big.app, id, [{ v: 1, seq: 0, ts: `2026-11-22T10:00:00.000Z`, run: id, type: "run.started", stage: null, data: { task_source: "text", origin_repo: "acme/api", change_id: "nightly-1" } }]);
      if (r.status !== 200) throw new Error(`run ${i + 1}: HTTP ${r.status} ${(await r.text()).slice(0, 100)}`);
    }
    const d = (await getJ(big.app, "/v1/changes/nightly-1")).body;
    eq([d.run_count, d.runs.length, d.runs_truncated, d.runs.at(-1).run_id], [1200, 200, true, "e10-20261122T001199Z-big1"], "the Change and its capped detail");
  } finally { big.close(); }
});

// C15 (review M1): a fold that fails (here: the changes table is gone) never fails ingest, prune, reconcile or the server start.
await leg("C15 with the fold failing, the server starts, ingest stores the events, reconcile and prune still work", async () => {
  const path = join(TMP, "broken.db");
  { const { sqlite } = openDb(path); sqlite.exec("drop table changes"); sqlite.close(); }
  const b = quiet(() => createApp({ dbPath: path }));
  try {
    const r = new Run(rid(30), 20).started({ origin_repo: "acme/api", change_id: "broken-1" }).cost(0.1);
    const x = await quiet(() => ingest(b.app, r.id, r.evs));
    eq(x.status, 200, "ingest answers 200");
    const runIds = ((await getJ(b.app, "/v1/runs?limit=200")).body.runs as { run_id: string }[]).map((y) => y.run_id);
    ok(runIds.includes(r.id), "the run is stored and readable");
    const { sqlite, db } = openDb(path);
    try {
      eq((sqlite.query("select count(*) n from events where run_id = ?").get(r.id) as { n: number }).n, r.evs.length, "every event stored");
      db.insert(localRepos).values({ sourceId: "cg-src", realpath: cwd, name: "cg", discoveredAt: "2026-11-20T10:00:00.000Z" }).run();
      eq(quiet(() => reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), verify: () => ({ ok: false }) as never })), 1, "reconcile stops the run");
      sqlite.query("delete from local_repos where source_id = 'cg-src'").run();
      eq(quiet(() => pruneRuns(sqlite, { repo: "acme/api" }, { actor: "test" })).runs, 1, "prune removes the run");
    } finally { sqlite.close(); }
  } finally { b.close(); }
});

// A run that a restart cut goes on only where the switch allows it. Red when: the start time test (bootAt > last) is removed (the third check).
await leg("after a restart: cut is told only for a run older than the computer's start, and every guard names its reason", async () => {
  const path = join(TMP, "cut.db");
  const b = quiet(() => createApp({ dbPath: path }));
  try {
    const r = new Run(rid(31), 20).started({ origin_repo: "acme/api", change_id: "cut-1" }).cost(0.1);
    await quiet(() => ingest(b.app, r.id, r.evs));
    const { sqlite, db } = openDb(path);
    ensureOwnerTenant(db, "owner"); // a Hub that serves gives its owner an organisation at its start
    try {
      db.insert(localRepos).values({ sourceId: "cg-src", realpath: cwd, name: "cg", discoveredAt: "2026-11-20T10:00:00.000Z" }).run();
      const told: any[] = [];
      const run = (bootAt: number) => { sqlite.query("update runs set ended_at = null, verdict = null").run(); quiet(() => reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), bootAt, verify: () => ({ ok: false }) as never, cut: (c: unknown) => { told.push(c); } })); };
      run(Date.parse("2029-01-01T00:00:00Z"));
      eq(told.length, 1, "cut is called with the switch off");
      ok(String(mayGoOnCut(db, told[0])).includes("switched off"), "the switch is named");
      run(Date.parse("2000-01-01T00:00:00Z"));
      eq(told.length, 1, "a run that died while the computer stayed up is not cut");
      // red when cutNow drops its look at the audit list: a row made again from its events would start old work
      run(Date.parse("2029-01-01T00:00:00Z"));
      eq(told.length, 1, "a run already ended here after its last event is not cut again");
      // red when cutNow drops its look at received_at: a folder added after the restart would start its old runs
      sqlite.query("delete from actions where kind = 'run.stopped'").run();
      sqlite.query("update events set received_at = '2029-06-01T00:00:00.000Z'").run();
      run(Date.parse("2029-01-01T00:00:00Z"));
      eq(told.length, 1, "a run this Hub first heard of after the restart is not cut");
      const org = (sqlite.query("select id from orgs where owner = 1").get() as { id: string }).id;
      sqlite.query("delete from memberships").run(); // first an organisation with no members, where every start is the owner's own
      sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, 'after_restart', 'on', 'test', '2029-01-01T00:00:00Z')").run(org);
      // red when goOnCut reads the work list as it stands: nobody opened a page since the run began, so its work is not in the list yet (this store has no Hub, so the start itself is refused)
      await goOnCut(db, told[0]);
      eq(sqlite.query("select result, detail from actions where kind = 'run.went_on' order by id").all().map((x: any) => x.result), ["intent", "failed"], "it was tried");
      sqlite.query("delete from actions where kind = 'run.went_on'").run();
      eq(mayGoOnCut(db, told[0]), null, "on, and nothing covers it");
      sqlite.query("insert into stops (id, kind, target, stopped_by, stopped_at) values ('cut-stop', 'all', '', 'test', '2029-01-01T00:00:00Z')").run();
      eq(mayGoOnCut(db, told[0]), "a stop covers it", "an open stop");
      sqlite.query("delete from stops where id = 'cut-stop'").run();
      // red when mayGoOnCut does not read the run's control file, or run_trust
      const held = join(cwd, ".loki", "runs", told[0].runId);
      mkdirSync(held, { recursive: true });
      for (const action of ["pause", "cancel"]) {
        writeFileSync(join(held, "control-request.json"), JSON.stringify({ action, ts: 1 }));
        ok(String(mayGoOnCut(db, told[0])).includes("paused or told to stop"), `${action} asked for before the restart stands`);
      }
      rmSync(join(held, "control-request.json"));
      sqlite.query("insert into run_trust (source_id, run_id, org_id, state, marked_by, marked_at) values (?, ?, ?, 'not_trusted', 'test', '2029-01-01T00:00:00Z')").run(told[0].sourceId, told[0].runId, org);
      ok(String(mayGoOnCut(db, told[0])).includes("not trusted"), "a run a person does not trust");
      sqlite.query("delete from run_trust").run();
      sqlite.query("insert into users (id, email, name, created_at) values ('u-in', null, 'In', '2029-01-01T00:00:00Z')").run();
      sqlite.query("insert into memberships (org_id, user_id, role, created_at) values (?, 'u-in', 'operator', '2029-01-01T00:00:00Z')").run(org);
      sqlite.query("update work_index set asked_by = 'u-gone' where latest_run = ?").run(told[0].runId);
      ok(String(mayGoOnCut(db, told[0])).includes("may no longer start work"), "a person without the right");
      sqlite.query("update work_index set asked_by = null where latest_run = ?").run(told[0].runId);
      // red when nobody on the row reads as the owner in an organisation with members
      ok(String(mayGoOnCut(db, told[0])).includes("cannot be read"), "nobody asked for it and nobody turned the switch on");
      sqlite.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values ('2029-01-01T00:00:00Z', 'test', 'switch.after_restart_by', 'after_restart', 'ok', 'u-in', ?)").run(org);
      eq(mayGoOnCut(db, told[0]), null, "nobody asked for it, and who turned the switch on may start work");
      sqlite.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values ('2029-01-01T00:00:00Z', 'test', 'run.went_on', ?, 'ok', ?, ?)").run(`${told[0].sourceId}/${told[0].runId}`, `settled ${told[0].settled}`, org);
      eq(mayGoOnCut(db, told[0]), CUT_AGAIN, "a second cut with no new settled step");
      // red when wentInCircle reads the rows of this run only: a start that made a new run would go on at every restart
      const next = new Run(rid(32), 21).started({ origin_repo: "acme/api", change_id: "cut-1" }).cost(0.1);
      await quiet(() => ingest(b.app, next.id, next.evs));
      sqlite.query("update runs set verdict = 'STOPPED' where run_id = ?").run(told[0].runId);
      sqlite.query("update work_index set latest_run = ? where latest_run = ?").run(next.id, told[0].runId);
      eq(mayGoOnCut(db, { ...told[0], runId: next.id }), CUT_AGAIN, "a new run of the same change that settled no more");
      eq(mayGoOnCut(db, { ...told[0], runId: next.id, settled: told[0].settled + 1 }), null, "one that settled a step goes on");
    } finally { sqlite.close(); }
  } finally { b.close(); }
});

// A run whose process ended before it did waits on a person with why, and can be started again. Red when: waitingOf files it under History as a stopped run, or a standing stop is not asked.
await leg("a run whose process died waits in Needs you with why; one a standing stop covers does not", async () => {
  const path = join(TMP, "died.db");
  const b = quiet(() => createApp({ dbPath: path }));
  try {
    const r = new Run(rid(35), 23).started({ origin_repo: "acme/api", change_id: "died-1" }).cost(0.1);
    await quiet(() => ingest(b.app, r.id, r.evs));
    const { sqlite, db } = openDb(path);
    ensureOwnerTenant(db, "owner");
    try {
      db.insert(localRepos).values({ sourceId: "cg-src", realpath: cwd, name: "cg", discoveredAt: "2026-11-20T10:00:00.000Z" }).run();
      quiet(() => reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), bootAt: 0, verify: () => ({ ok: false }) as never }));
      const { listWork } = await import(join(ROOT, "packages/control-plane/src/server/routes/work.ts"));
      const piece = () => listWork(db, { include_hidden: true }).work.find((w: any) => w.latest.run_id === r.id);
      eq([piece().bucket, piece().waiting?.on, piece().waiting?.died, /nothing says why/.test(piece().waiting?.why)], ["needs", "start_again", true, true], "it waits, with why");
      const { audit } = await import(join(ROOT, "packages/control-plane/src/server/audit.ts"));
      audit(db, { kind: "run.stop", target: `cg-src/${r.id}`, result: "ok" });
      eq([piece().bucket, piece().waiting], ["history", null], "a person pressed Stop before the process died");
      sqlite.query("delete from actions where kind = 'run.stop'").run();
      sqlite.query("insert into stops (id, kind, target, stopped_by, stopped_at) values ('died-stop', 'all', '', 'test', '2029-01-01T00:00:00Z')").run();
      eq([piece().bucket, piece().waiting], ["history", null], "a person stopped it");
    } finally { sqlite.close(); }
  } finally { b.close(); }
});

// A run that was last alive while this Hub was off is not called cut by the restart. Red when: hubWasOff is not asked, or it reads the last event only and not the sign of life.
await leg("after a restart: a run that died while the Hub was off asks a person and starts nothing", async () => {
  const path = join(TMP, "off.db");
  const b = quiet(() => createApp({ dbPath: path }));
  try {
    const r = new Run(rid(33), 22).started({ origin_repo: "acme/api", change_id: "off-1" }).cost(0.1);
    await quiet(() => ingest(b.app, r.id, r.evs));
    const { sqlite, db } = openDb(path);
    ensureOwnerTenant(db, "owner"); // a Hub that serves gives its owner an organisation at its start
    try {
      db.insert(localRepos).values({ sourceId: "cg-src", realpath: cwd, name: "cg", discoveredAt: "2025-01-01T00:00:00.000Z" }).run();
      // in the past, because a sign of life from the future is refused
      const boot = Date.parse("2026-01-01T00:00:00Z"), at = (ms: number) => new Date(boot - ms).toISOString();
      const told: any[] = [];
      const run = (hubWrote: number) => {
        sqlite.query("delete from actions").run();
        sqlite.query("update events set received_at = ?").run(at(hubWrote));
        sqlite.query("update runs set ended_at = null, verdict = null, last_event_at = ?").run(at(20_000));
        told.length = 0;
        quiet(() => reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), bootAt: boot, verify: () => ({ ok: false }) as never, cut: (c: unknown) => { told.push(c); } }));
      };
      const stopped = () => (sqlite.query("select detail from actions where kind = 'run.stopped'").get() as { detail: string }).detail;
      const went = () => sqlite.query("select result from actions where kind = 'run.went_on'").all().map((x: any) => x.result).join(",");
      run(10_000);
      eq(told[0]?.unsure, undefined, "the Hub was writing when the run was last alive");
      eq(stopped(), CUT_REASON, "cut, as before");
      run(3_620_000);
      eq(told[0]?.unsure, true, "the Hub had gone quiet an hour before");
      eq(stopped(), OFF_REASON, "the audit list says so");
      await goOnCut(db, told[0]);
      eq(went(), "", "with the switch off no row is written");
      const org = (sqlite.query("select id from orgs where owner = 1").get() as { id: string }).id;
      sqlite.query("insert into org_switches (org_id, name, state, by, at) values (?, 'after_restart', 'on', 'test', '2025-01-01T00:00:00Z')").run(org);
      eq(mayGoOnCut(db, told[0]), OFF_WHY, "the reason is named");
      await goOnCut(db, told[0]);
      await goOnCut(db, told[0]);
      eq(went(), "failed", "one question and no start");
      const held = join(cwd, ".loki", "runs", r.id);
      mkdirSync(held, { recursive: true });
      writeFileSync(join(held, "alive"), `${boot - 5_000}\n`);
      run(160_000);
      eq(told[0]?.unsure, true, "a sign of life newer than the last event counts as the last sign");
      // red when the grace alone is allowed: a long quiet step writes an event only every two minutes
      run(135_000);
      eq(told[0]?.unsure, undefined, "a quiet step beside a Hub that runs is not a Hub that was off");
      rmSync(join(held, "alive"));
    } finally { sqlite.close(); }
  } finally { b.close(); }
});

console.log(out.join("\n"));
process.exit(0);
