import "../home-guard.ts";
// Shared fixture runs for loki improve (CORE, TRIAGE, LOOP and DATA drivers). New file: no fixture owns run folders shaped like real engine
// records for the improve reader. Exported builders (one event, one run folder, one receipt with a recomputed hash) and the shared runs, written
// into a directory the caller gives. Lanes import it and never edit it; a lane that needs another run builds it in its own driver with these builders.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../../../..");
const { canonicalJson } = (await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"))) as { canonicalJson: (x: unknown) => string };

export interface Ev { v: 1; seq: number; ts: string; run: string; type: string; stage: string | null; data: Record<string, unknown> }
export interface RunOpts {
  start?: string;              // ISO time of seq 0 (each later event is one second later)
  model?: string | null;       // run.started.model (null: field absent)
  provider?: string;
  task_source?: string;
  run_kind?: string | null;    // run.started.run_kind (null or absent: no stamp, as every run before this version)
  downgrades?: { stage: string; model: string; reason: string }[];
  refused?: boolean;
  started?: Record<string, unknown>;   // any other run.started field
}
/** A run id that sorts by its number: e10-20261201T000NNNZ-<tag>. */
export const runIdOf = (n: number, tag = "fx00"): string => `e10-20261201T${String(n).padStart(6, "0")}Z-${tag}`;

/** One run's event log, built in order. seq starts at 0; ts is start + seq seconds. */
export class RunBuilder {
  readonly events: Ev[] = [];
  private readonly t0: number;
  constructor(readonly runId: string, readonly o: RunOpts = {}) { this.t0 = Date.parse(o.start ?? "2026-12-01T00:00:00.000Z"); }
  add(type: string, stage: string | null = null, data: Record<string, unknown> = {}): Ev {
    const seq = this.events.length, e: Ev = { v: 1, seq, ts: new Date(this.t0 + seq * 1000).toISOString(), run: this.runId, type, stage, data };
    this.events.push(e);
    return e;
  }
  started(extra: Record<string, unknown> = {}): this {
    const o = this.o;
    this.add("run.started", null, {
      task_source: o.task_source ?? "text", provider: o.provider ?? "claude", ...(o.model === null ? {} : { model: o.model ?? "claude-sonnet-5-5" }),
      ...(o.run_kind ? { run_kind: o.run_kind } : {}), ...(o.downgrades ? { downgrades: o.downgrades } : {}), ...(o.refused ? { refused: true } : {}), ...(o.started ?? {}), ...extra,
    });
    return this;
  }
  /** A stage that started and completed with `data`. */
  stage(name: string, data: Record<string, unknown> = {}): this { this.add("stage.started", name, { limit_s: 600 }); this.add("stage.completed", name, { duration_s: 1, ...data }); return this; }
  intake(task_sha256: string | null = "a".repeat(64), extra: Record<string, unknown> = {}): this { return this.stage("intake", { ...(task_sha256 ? { task_sha256 } : {}), source: "text", base_sha: "b".repeat(40), task: "add multiply to calc.ts", ...extra }); }
  failed(name: string, reason: string, data: Record<string, unknown> = {}): this { this.add("stage.started", name, { limit_s: 600 }); this.add("stage.failed", name, { reason, duration_s: 1, ...data }); return this; }
  verify(checks: Record<string, unknown>[], extra: Record<string, unknown> = {}): this { return this.stage("verify", { checks: checks.map((c) => ({ cmd: "test", duration_s: 1, ...c })), pre_red_checks: [], changed_files: ["calc.ts"], not_proven: [], ...extra }); }
  cost(usd: number | null, model = "claude-sonnet-5-5", stage = "implement", source = "result"): this { this.add("cost", stage, { usd, model, source, input_tokens: 10, output_tokens: 10 }); return this; }
  session(stage = "implement", model = "claude-sonnet-5-5"): this { this.add("session.started", stage, { model, provider: "claude", session_id: `s${this.events.length}` }); return this; }
  sealed(not_proven: string[], verdict: string): this { this.add("receipt.sealed", null, { path: "receipt.json", receipt_sha256: "0".repeat(64), signed: false, kid: null, verdict, not_proven }); return this; }
  completed(verdict: string, extra: Record<string, unknown> = {}): this { this.add("run.completed", null, { verdict, pr_url: null, not_proven: [], cost_usd: null, wall_s: 30, ...extra }); return this; }
  logSealed(): this { this.add("log.sealed", null, { events_sha256: "e".repeat(64), kid: null, sig: null, tampered: false }); return this; }
}

/** The receipt's own hash (history_store.ts receiptSealIntact recomputes the same): canonical JSON of the body without verification and receipt_sha256. */
export function sealReceipt(r: Record<string, unknown>): Record<string, unknown> {
  const { verification: _v, receipt_sha256: _h, ...body } = r;
  return { ...body, receipt_sha256: createHash("sha256").update(canonicalJson(body)).digest("hex") };
}
/** A receipt with the fields the improve reader uses, sealed. `overrides` replace any field (pass undefined to drop one). */
export function receipt(runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schema: "loki.v10.receipt/1", run_id: runId, task: { source: "text", sha256: "a".repeat(64) }, repo: "/repo", base_sha: "b".repeat(40), head_sha: "c".repeat(40),
    tree: "d".repeat(40), diff_sha256: "f".repeat(64), wall: { files: [], passed: null }, checks: [], not_proven: [], evidence: [], verdict: "NOT_PROVEN",
    provider: "claude", model: "claude-sonnet-5-5", loki_version: "11.200.0", cost: { usd: null, input_tokens: 0, output_tokens: 0, measured_sessions: 0, total_sessions: 0 },
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return sealReceipt(merged);
}

export interface RunFolder { events?: Ev[]; receipt?: Record<string, unknown> | null; eventsRaw?: string; receiptRaw?: string; files?: Record<string, string> }
/** Writes one run folder under `runsDir`. Raw text wins over the structured value (for torn or corrupt files). */
export function writeRun(runsDir: string, runId: string, f: RunFolder): string {
  const dir = join(runsDir, runId);
  mkdirSync(dir, { recursive: true });
  if (f.eventsRaw !== undefined) writeFileSync(join(dir, "events.jsonl"), f.eventsRaw);
  else if (f.events) writeFileSync(join(dir, "events.jsonl"), f.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  if (f.receiptRaw !== undefined) writeFileSync(join(dir, "receipt.json"), f.receiptRaw);
  else if (f.receipt) writeFileSync(join(dir, "receipt.json"), JSON.stringify(f.receipt, null, 2) + "\n");
  for (const [name, text] of Object.entries(f.files ?? {})) writeFileSync(join(dir, name), text);
  return dir;
}

/** What a shared run should read as. layer, cause, rule, confidence and step are of the primary step; status and skip of the record. */
export interface Expect { status: "ok" | "blamed" | "skipped"; skip?: string; layer?: string; cause?: string; rule?: string; confidence?: string | null; step?: string; subject?: string | null }
export interface FixtureRun { name: string; id: string; events: Ev[]; receipt: Record<string, unknown> | null; alive?: boolean; files?: Record<string, string>; expect: Expect }

const check = (name: string, result: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, cmd: "test", result, duration_s: 1, ...extra });
const DEFAULT_PINS = [{ stage: "plan", model: "sonnet", reason: "fast tier" }, { stage: "wall", model: "claude-sonnet-5-5", reason: "Wall pin" }, { stage: "already_done", model: "claude-sonnet-5-5", reason: "already-done check pin" }];

/** The shared fixture runs, each with what it must read as. Every id is distinct and sorts in list order. Each task differs unless a case needs the same one. */
export function fixtureRuns(): FixtureRun[] {
  const out: FixtureRun[] = [];
  let n = 0;
  const task = (i: number): string => createHash("sha256").update(`task ${i}`).digest("hex");
  const mk = (name: string, build: (b: RunBuilder, id: string) => Record<string, unknown> | null, expect: Expect, o: RunOpts & { alive?: boolean; files?: Record<string, string> } = {}): void => {
    n += 1;
    const id = runIdOf(n), b = new RunBuilder(id, { start: new Date(Date.parse("2026-12-01T00:00:00Z") + n * 3600_000).toISOString(), ...o });
    const rc = build(b, id);
    out.push({ name, id, events: b.events, receipt: rc, ...(o.alive ? { alive: true } : {}), ...(o.files ? { files: o.files } : {}), expect });
  };
  const failing = (name: string, extra: Record<string, unknown> = {}) => check(name, "fail", { first_error: "expected 12, got 7", ...extra });

  // A1: the blame table
  mk("intake dirty tree", (b) => { b.started({ downgrades: DEFAULT_PINS }); b.failed("intake", "dirty tracked tree: M calc.ts", { blocker: "dirty_tracked_tree" }); b.add("escalated", null, { stop: "intake failed" }); b.completed("FAILED"); b.logSealed(); return null; },
    { status: "blamed", layer: "environment", cause: "dirty_tracked_tree", rule: "B04", confidence: "recorded", step: "intake", subject: "dirty_tracked_tree" });
  mk("verify at its limit, sealed NOT PROVEN", (b) => { b.started().intake(task(2)).stage("implement").failed("verify", "limit").sealed(["verify stopped at its time limit (600s)"], "NOT_PROVEN").completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "harness", cause: "verify reached its time limit", rule: "B10", confidence: "mapped", step: "verify" });
  mk("verify limit, then verify completed, sealed with the time-limit line", (b) => { b.started().intake(task(3)).stage("implement").failed("verify", "limit").stage("verify", { checks: [], not_proven: ["verify stopped at its time limit (600s)"] }).sealed(["verify stopped at its time limit (600s)"], "NOT_PROVEN").completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "harness", cause: "verify stopped at its time limit", rule: "B12", confidence: "mapped", step: "run" });
  mk("implement at its limit", (b, id) => { b.started().intake(task(4)).failed("implement", "limit").completed("NOT_PROVEN"); return receipt(id, { verdict: "NOT_PROVEN", implement_limit: { limit_s: 600, elapsed_s: 601, owner: "harness" } }); },
    { status: "blamed", layer: "harness", cause: "implement reached its time limit", rule: "B10", confidence: "recorded", step: "implement" });
  mk("run cap before a receipt", (b) => { b.started().intake(task(5)); b.add("stage.started", "implement", {}); b.add("cap.hit", "implement", { elapsed_s: 900 }); b.completed("FAILED"); return null; },
    { status: "blamed", layer: "environment", cause: "the run's time or cost cap was reached", rule: "B09", confidence: "mapped", step: "implement", subject: "implement" });
  mk("introduced check after two fix rounds, stalled", (b) => {
    b.started().intake(task(6)).stage("implement");
    const v = { introduced_checks: ["bun:calc.test.ts"] };
    b.verify([failing("bun:calc.test.ts")], v).stage("fix").verify([failing("bun:calc.test.ts")], v).stage("fix").verify([failing("bun:calc.test.ts")], v);
    b.add("escalated", null, { stop: "stalled" }); b.completed("FAILED"); return null;
  }, { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify", subject: "bun:calc.test.ts" });
  mk("held_by check fails", (b, id) => { b.started().intake(task(7)).stage("implement").completed("FAILED"); return receipt(id, { verdict: "FAILED", checks: [check("bun:calc.test.ts", "fail")], held_by: [{ kind: "check fails", detail: "bun:calc.test.ts" }], failure_classes: { introduced: ["bun:calc.test.ts"], pre_existing: [], unknown: [] } }); },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "seal", subject: "bun:calc.test.ts" });
  mk("pre-existing failing check", (b) => { b.started().intake(task(8)).stage("implement").verify([failing("pytest:tests/test_old.py")], { exogenous_attribution: { "pytest:tests/test_old.py": { state: "compared", fresh: 0 } }, known_red_same_error: ["pytest:tests/test_old.py"] }).completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "environment", cause: "a failing check also fails without the change", rule: "B07", confidence: "recorded", step: "verify", subject: "pytest:tests/test_old.py" });
  mk("failing check whose error differs from base", (b) => { b.started().intake(task(9)).stage("implement").verify([failing("pytest:tests/test_old.py")], { exogenous_attribution: { "pytest:tests/test_old.py": { state: "compared", fresh: 0 } } }).completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "unknown", cause: "a failing check Loki could not compare with the base", rule: "B07", confidence: null, step: "verify", subject: "pytest:tests/test_old.py" });
  mk("failing check, FAILED, no base comparison", (b) => { b.started().intake(task(10)).stage("implement").verify([failing("pytest:tests/test_other.py")]).completed("FAILED"); return null; },
    // a FAILED run alone does not say the change broke the check: with no base comparison nobody is blamed
    { status: "blamed", layer: "unknown", cause: "a failing check Loki could not compare with the base", rule: "B07", confidence: null, step: "verify", subject: "pytest:tests/test_other.py" });
  mk("failing Wall check not in introduced_checks", (b) => { b.started().intake(task(11)).stage("wall", { files: [{ path: "loki_wall_multiply.test.ts" }] }).stage("implement").verify([failing("bun:loki_wall_multiply.test.ts")], { introduced_checks: [] }).completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify", subject: "bun:loki_wall_multiply.test.ts" });
  mk("25 failing checks", (b) => { const names = Array.from({ length: 25 }, (_, i) => `bun:t${String(i).padStart(2, "0")}.test.ts`); b.started().intake(task(12)).stage("implement").verify(names.map((x) => failing(x)), { introduced_checks: names }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify", subject: "bun:t00.test.ts" });
  mk("spec conflict", (b) => { b.started().intake(task(13)).stage("implement", { spec_conflict_reason: "calc.test.ts:7 expects multiply(3, 4) to be 12" }).completed("SPEC_CONFLICT"); return null; },
    { status: "blamed", layer: "task", cause: "needs a decision", rule: "B05", confidence: "recorded", step: "implement" });
  mk("empty spec_conflict_reason", (b) => { b.started().intake(task(14)).stage("implement", { spec_conflict_reason: "" }).verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify" });
  mk("harness-owned check", (b) => { b.started().intake(task(15)).stage("implement").verify([check("holdout:store", "not_run", { owner: "harness", reason: "holdout store missing" }), check("bun:calc.test.ts", "pass")]).completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "harness", cause: "a check Loki owns did not pass", rule: "B08", confidence: "recorded", step: "verify", subject: "holdout:store" });
  mk("check that ran no tests", (b) => { b.started().intake(task(16)).stage("implement").verify([check("bun:calc.test.ts", "not_run", { reason: "no tests executed" })]).completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "tool", cause: "a check did not run", rule: "B11", confidence: "mapped", step: "verify", subject: "bun:calc.test.ts" });
  mk("not_proven line no tests executed", (b) => { b.started().intake(task(17)).stage("implement").sealed(["no tests executed"], "NOT_PROVEN").completed("NOT_PROVEN", { not_proven: ["no tests executed"] }); return null; },
    { status: "blamed", layer: "model", cause: "no tests executed", rule: "B12", confidence: "mapped", step: "run" });
  mk("usage limit pause", (b) => { b.started().intake(task(18)); b.add("stage.started", "implement", {}); b.add("escalated", null, { stop: "usage_limit", usage_limit: { stage: "implement", line: "You have hit your usage limit", resets: "3pm" } }); b.completed("FAILED", { cancelled: true, paused: "usage_limit" }); return null; },
    { status: "blamed", layer: "environment", cause: "provider usage limit", rule: "B02", confidence: "recorded", step: "run", subject: "implement" });
  mk("implement cascade then a failing check", (b) => { b.started().intake(task(19)).stage("implement", { cascade: true }).verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "routing", cause: "started on a weaker model, then a check failed", rule: "B06", confidence: "mapped", step: "implement" });
  mk("held_by open note a rule knows", (b, id) => { b.started().intake(task(20)).stage("implement").completed("NOT_PROVEN"); return receipt(id, { verdict: "NOT_PROVEN", not_proven: ["no tests executed"], held_by: [{ kind: "open note", detail: "time ran out before the last fix round" }] }); },
    { status: "blamed", layer: "environment", cause: "time ran out", rule: "B12", confidence: "mapped", step: "seal" });
  mk("held_by open note no rule knows", (b, id) => { b.started().intake(task(21)).stage("implement").completed("NOT_PROVEN"); return receipt(id, { verdict: "NOT_PROVEN", not_proven: ["no tests executed"], held_by: [{ kind: "open note", detail: "the session left a note nobody wrote a rule for" }] }); },
    { status: "blamed", layer: "unknown", cause: "open note", rule: "B12", confidence: null, step: "seal" });
  mk("30 lines no rule knows", (b) => { const lines = Array.from({ length: 30 }, (_, i) => `council ${i + 1}: a line no rule knows`); b.started().intake(task(22)).stage("implement").sealed(lines, "NOT_PROVEN").completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "unknown", cause: "lines no rule knows", rule: "B12", confidence: null, step: "run" });
  mk("tamper detected", (b) => { b.started().intake(task(23)); b.add("tamper.detected", null, { expected_sha256: "1".repeat(64), actual_sha256: "2".repeat(64) }); b.completed("FAILED"); return null; },
    { status: "blamed", layer: "environment", cause: "event log changed outside Loki", rule: "B01", confidence: "recorded", step: "run" });
  mk("pre-red failing check only", (b) => { b.started().intake(task(24)).stage("implement").verify([failing("bun:old.test.ts")], { pre_red_checks: ["bun:old.test.ts"] }).sealed(["no test shown to fail on the base commit and pass on the change"], "NOT_PROVEN").completed("NOT_PROVEN"); return null; },
    { status: "blamed", layer: "model", cause: "no fail-then-pass test", rule: "B12", confidence: "mapped", step: "run" });
  // A12: default pins are not routing
  mk("default pins only, then a failing check", (b) => { b.started().intake(task(25)).stage("implement", { cascade: false }).verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify" }, { downgrades: DEFAULT_PINS });
  mk("route escalated with a cascade", (b) => { b.started().intake(task(26)).stage("implement", { cascade: true }); b.add("route.escalated", "implement", { from: "claude-haiku-4-5", to: "claude-sonnet-5-5" }); b.verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify" }, { downgrades: DEFAULT_PINS });
  mk("downgrade pin on implement", (b) => { b.started().intake(task(27)).stage("implement").verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "routing", cause: "started on a weaker model, then a check failed", rule: "B06", confidence: "mapped", step: "run", subject: "claude-haiku-4-5" }, { downgrades: [...DEFAULT_PINS, { stage: "implement,fix", model: "claude-haiku-4-5", reason: "pin" }] });
  // A13: no-step kinds
  mk("FAILED held only by deep-check lines", (b) => { const np = ["app boot", "full suite", "security scan", "one reviewer"]; b.started().intake(task(28)).stage("implement").sealed(np, "FAILED").completed("FAILED", { not_proven: np }); return null; },
    { status: "blamed", layer: "unknown", cause: "no record says why", rule: "B99", confidence: null });
  mk("NOT_PROVEN held only by deep-check lines", (b, id) => { const np = ["app boot", "full suite", "security scan", "one reviewer"]; b.started().intake(task(29)).stage("implement").completed("NOT_PROVEN"); return receipt(id, { verdict: "NOT_PROVEN", not_proven: np }); },
    { status: "blamed", layer: "unknown", cause: "no record says why", rule: "B99", confidence: null });
  // A10: not terminal
  mk("verify limit, then a completed verify with a failing introduced check", (b) => { b.started().intake(task(30)).stage("implement").failed("verify", "limit"); b.add("stage.started", "seal", {}); b.add("stage.completed", "verify", { checks: [failing("bun:calc.test.ts")], pre_red_checks: [], introduced_checks: ["bun:calc.test.ts"], changed_files: ["calc.ts"] }); b.completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded" });
  mk("verify limit, then a seal with a failing introduced check", (b, id) => { b.started().intake(task(31)).stage("implement").failed("verify", "limit").completed("FAILED"); return receipt(id, { verdict: "FAILED", checks: [check("bun:calc.test.ts", "fail")], held_by: [{ kind: "check fails", detail: "bun:calc.test.ts" }], failure_classes: { introduced: ["bun:calc.test.ts"], pre_existing: [], unknown: [] } }); },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "seal" });
  mk("fix limit followed by a completed fix round", (b) => { b.started().intake(task(32)).stage("implement").verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).failed("fix", "limit").stage("fix").verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded" });
  // A2: scope
  mk("verified", (b, id) => { b.started().intake(task(33)).stage("implement").verify([check("bun:calc.test.ts", "pass")]).completed("VERIFIED"); return receipt(id, { verdict: "VERIFIED", checks: [check("bun:calc.test.ts", "pass")] }); }, { status: "ok" });
  mk("already satisfied", (b) => { b.started().intake(task(34)).completed("ALREADY_SATISFIED"); return null; }, { status: "ok" });
  mk("SIGTERM cancel", (b) => { b.started().intake(task(35)); b.add("stage.started", "implement", {}); b.completed("FAILED", { cancelled: true, signal: "SIGTERM", outcome: "CANCELLED", not_proven: ["run cancelled by SIGTERM"] }); return null; }, { status: "skipped", skip: "cancelled" });
  mk("refused start", (b) => { b.started(); b.completed("FAILED"); return null; }, { status: "skipped", skip: "refused" }, { refused: true });
  mk("discarded run", (b) => { b.started().intake(task(37)).verify([failing("bun:calc.test.ts")]).completed("FAILED"); return null; }, { status: "skipped", skip: "discarded" }, { files: { discarded: "" } });
  mk("running run", (b) => { b.started().intake(task(38)); b.add("stage.started", "implement", {}); return null; }, { status: "skipped", skip: "running" }, { alive: true });
  mk("resumed run, second attempt VERIFIED", (b) => { b.started().intake(task(39)); b.add("escalated", null, { stop: "usage_limit", usage_limit: { stage: "implement", line: "limit", resets: null } }); b.completed("FAILED", { cancelled: true, paused: "usage_limit" }); b.add("run.resumed", null, {}); b.stage("implement").verify([check("bun:calc.test.ts", "pass")]).completed("VERIFIED"); return null; }, { status: "ok" });
  mk("resumed run, second attempt fails a check", (b) => { b.started().intake(task(40)); b.add("escalated", null, { stop: "usage_limit", usage_limit: { stage: "implement", line: "limit", resets: null } }); b.completed("FAILED", { cancelled: true, paused: "usage_limit" }); b.add("run.resumed", null, {}); b.stage("implement").verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded" });
  mk("no run.completed, owner gone", (b) => { b.started().intake(task(41)); b.add("stage.started", "implement", {}); return null; },
    { status: "blamed", layer: "unknown", cause: "no record says why", rule: "B99", confidence: null });
  // record fields the lanes read: cost (priced, all unmetered), applied items, reviewer findings, the log seal
  mk("priced run with a reviewer flag and an applied lesson", (b) => {
    b.started().intake(task(42)).session("implement").cost(0.5).stage("implement").session("fix").cost(0.25, "claude-sonnet-5-5", "fix");
    b.verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).sealed(["cross-review flag (claude): multiply ignores negative numbers", "no tests executed"], "FAILED").completed("FAILED", { wall_s: 42 }).logSealed();
    return null;
  }, { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify" },
    { files: { "lessons-injected.json": JSON.stringify({ improve: [{ id: "run-0123456789ab", mode: "applied" }, { id: "run-ba9876543210", kind: "lesson", mode: "observe" }, { id: 7, mode: "applied" }, { id: "run-x", mode: "sideways" }] }) } });
  mk("every cost unmetered", (b) => { b.started().intake(task(43)).cost(0, "claude-sonnet-5-5", "implement", "cli-invoker-unmetered").stage("implement").verify([failing("bun:calc.test.ts")], { introduced_checks: ["bun:calc.test.ts"] }).completed("FAILED"); return null; },
    { status: "blamed", layer: "model", cause: "a check fails", rule: "B07", confidence: "recorded", step: "verify" });
  mk("VERIFIED on the record, event log changed during the run", (b, id) => { b.started().intake(task(44)).stage("implement"); b.add("tamper.detected", null, { expected_sha256: "1".repeat(64), actual_sha256: "2".repeat(64) }); b.sealed([], "VERIFIED").completed("VERIFIED"); return receipt(id, { verdict: "VERIFIED" }); },
    { status: "blamed", layer: "environment", cause: "event log changed outside Loki", rule: "B01", confidence: "recorded", step: "run" });
  return out;
}

/** Writes every shared run into `<repoDir>/.loki/runs` and returns them. The running run is written too (no live owner on disk, so read from disk it is not running). */
export function writeFixtureRuns(repoDir: string): FixtureRun[] {
  const runs = fixtureRuns(), dir = join(repoDir, ".loki", "runs");
  for (const r of runs) writeRun(dir, r.id, { events: r.events, receipt: r.receipt, files: r.files });
  return runs;
}
