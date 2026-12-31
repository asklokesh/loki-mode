import "../home-guard.ts";
// Driver for the loki improve CORE checks (A1 to A4, A7, A8, A10 to A14), run by tests/min/engine10-e2e-stub.sh. Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: no driver owns the improve reader. No model, no network; every run folder is written under the temp dir given.
// Usage: bun core.ts <temp dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, RunBuilder, fixtureRuns, receipt, runIdOf, writeFixtureRuns, writeRun, type FixtureRun } from "./runs.ts";

const TMP = process.argv[2]!;
const src = (p: string) => join(ROOT, "loki-ts/src", p);
const blame = await import(src("metrics/blame.ts"));
const imp = await import(src("metrics/improve.ts"));
const cmd = await import(src("commands/improve.ts"));
const { HOLD_LABELS } = await import(src("engine10/hold_labels.ts"));
const { ownReason, LOKI_OWN_LEAD } = await import(src("engine10/closure.ts"));
const { runKindOf } = await import(src("util/run_identity.ts"));
const { redactSecrets } = await import(src("util/redact.ts"));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
type Rec = ReturnType<typeof imp.recordOf>;
const recOf = (r: FixtureRun): Rec => imp.recordOf({ run_id: r.id, events: r.events, receipt: r.receipt, applied: [], alive: !!r.alive, discarded: "discarded" in (r.files ?? {}) });
const runs = fixtureRuns(), byName = new Map(runs.map((r) => [r.name, r]));
const get = (name: string): FixtureRun => { const r = byName.get(name); if (!r) throw new Error(`no fixture ${name}`); return r; };
const steps = (name: string) => recOf(get(name)).blame?.steps ?? [];

/** Runs `loki improve` in `repo` and returns its exit code and what it printed. */
async function improve(argv: string[], repo: string): Promise<{ rc: number; stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  const ow = process.stdout.write.bind(process.stdout), ew = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => { stdout += String(s); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { stderr += String(s); return true; }) as typeof process.stderr.write;
  try { const rc = await cmd.runImprove(argv, repo, { ...process.env, LOKI_DIR: "" }); return { rc, stdout, stderr }; }
  finally { process.stdout.write = ow; process.stderr.write = ew; }
}
const repoWith = (name: string, list: FixtureRun[]): string => { const repo = join(TMP, name); mkdirSync(repo, { recursive: true }); for (const r of list) writeRun(join(repo, ".loki", "runs"), r.id, { events: r.events, receipt: r.receipt, files: r.files }); return repo; };

// ---- A1 blame table
for (const r of runs.filter((x) => x.expect.status === "blamed")) {
  await leg(`A1 ${r.name}`, () => {
    const rec = recOf(r), e = r.expect;
    eq(rec.status, "blamed", "status");
    const p = rec.blame!.primary;
    eq(p.layer, e.layer, "layer"); eq(p.cause, e.cause, "cause"); eq(p.rule, e.rule, "rule"); eq(p.confidence, e.confidence ?? null, "confidence");
    if (e.step !== undefined) eq(p.step, e.step, "step");
    if (e.subject !== undefined) eq(p.subject, e.subject, "subject");
  });
}
await leg("A1 stalled keeps the fix-rounds step", () => ok(steps("introduced check after two fix rounds, stalled").some((s: { rule: string; layer: string }) => s.rule === "B13" && s.layer === "model"), "no B13 model step"));
await leg("A1 25 failing checks: 5 steps, the first sentence says 25", () => {
  const s = steps("25 failing checks").filter((x: { rule: string }) => x.rule === "B07");
  eq(s.length, 5, "B07 steps"); ok(/\b25\b/.test(s[0].plain), `first sentence: ${s[0].plain}`);
});
await leg("A1 an empty spec_conflict_reason gives no task step", () => ok(!steps("empty spec_conflict_reason").some((s: { layer: string }) => s.layer === "task"), "task step present"));
await leg("A1 30 lines no rule knows: one unknown step, the count, three lines", () => {
  const s = steps("30 lines no rule knows");
  eq(s.length, 1, "steps"); ok(/\b30\b/.test(s[0].plain), `sentence: ${s[0].plain}`); eq(s[0].evidence.length, 3, "evidence lines");
});
await leg("A1 a pre-red failing check gives no failing-check step", () => ok(!steps("pre-red failing check only").some((s: { cause: string; rule: string }) => s.rule === "B07" || s.cause === "a check fails"), "a failing-check step"));
await leg("A1 the cascade run keeps the failing-check step after the routing step", () => ok(steps("implement cascade then a failing check").some((s: { rule: string }) => s.rule === "B07"), "no B07 step"));
await leg("A1 every HOLD_LABELS kind has a layer, and the layer counts match the plan", () => {
  const kinds: string[] = HOLD_LABELS.flatMap((r: { kinds: string[] }) => r.kinds);
  eq(kinds.length, 82, "HOLD_LABELS kind names");
  const missing = kinds.filter((k) => !(k in blame.LAYER_BY_KIND) && !blame.NO_STEP_KINDS.has(k));
  eq(missing, [], "kinds with no entry");
  const counts: Record<string, number> = { harness: 0, tool: 0, model: 0, environment: 0, routing: 0, task: 0, unknown: 0 };
  for (const k of kinds) if (k in blame.LAYER_BY_KIND) counts[blame.LAYER_BY_KIND[k]]! += 1;
  eq(counts, { harness: 18, tool: 3, model: 39, environment: 7, routing: 0, task: 5, unknown: 3 }, "layer counts");
  eq([...blame.NO_STEP_KINDS].filter((k: string) => kinds.includes(k)).length, 7, "no-step kinds");
});

// ---- A2 scope
await leg("A2 VERIFIED and ALREADY_SATISFIED give no blame", () => { for (const n of ["verified", "already satisfied"]) { const r = recOf(get(n)); eq([r.status, r.blame], ["ok", null], n); } });
await leg("A2 cancel, refused, discarded and running are skipped with their reason", () => {
  for (const [n, why] of [["SIGTERM cancel", "cancelled"], ["refused start", "refused"], ["discarded run", "discarded"], ["running run", "running"]] as const) { const r = recOf(get(n)); eq([r.status, r.skip, r.blame], ["skipped", why, null], n); }
});
await leg("A2 discarded and no-event-log are read from disk", () => {
  const repo = repoWith("a2", [get("discarded run")]), dir = join(repo, ".loki", "runs");
  writeRun(dir, runIdOf(900), { files: { "preflight.json": "{}" } });
  eq(imp.recordOf(imp.readRunDir(dir, get("discarded run").id)).skip, "discarded", "discarded mark");
  eq(imp.recordOf(imp.readRunDir(dir, runIdOf(900))).skip, "no_event_log", "preflight only");
});
await leg("A2 a resumed run whose second attempt is VERIFIED gives no blame", () => { const r = recOf(get("resumed run, second attempt VERIFIED")); eq([r.status, r.blame], ["ok", null], "resumed"); });
await leg("A2 a resumed run is blamed on its current attempt only", () => { const s = steps("resumed run, second attempt fails a check"); ok(!s.some((x: { rule: string }) => x.rule === "B02"), "an earlier attempt's usage limit was read"); });
await leg("A2 no run.completed and no live owner is blamed unknown", () => { const r = recOf(get("no run.completed, owner gone")); eq([r.status, r.finished, r.blame?.primary.layer], ["blamed", false, "unknown"], "unfinished"); });

// ---- A3 broken input
await leg("A3 broken input: never throws, exit 0, the other runs still reported", async () => {
  const good = get("introduced check after two fix rounds, stalled"), repo = repoWith("a3", [good, get("verified")]), dir = join(repo, ".loki", "runs");
  const tornB = new RunBuilder(runIdOf(901)).started().intake("1".repeat(64)).stage("implement").verify([{ name: "bun:x.test.ts", result: "fail" }], { introduced_checks: ["bun:x.test.ts"] }).completed("FAILED");
  writeRun(dir, runIdOf(901), { eventsRaw: tornB.events.map((e) => JSON.stringify(e)).join("\n") + "\n{\"v\":1,\"seq\":99,\"type\":\"run.comp" });
  const oddB = new RunBuilder(runIdOf(902)).started().intake("2".repeat(64)); oddB.add("something.new", null, { x: 1 }); oddB.completed("FAILED");
  writeRun(dir, runIdOf(902), { events: oddB.events });
  const corrupt = new RunBuilder(runIdOf(903)).started().intake("3".repeat(64)).stage("implement").verify([{ name: "bun:y.test.ts", result: "fail" }], { introduced_checks: ["bun:y.test.ts"] }).completed("FAILED");
  writeRun(dir, runIdOf(903), { events: corrupt.events, receiptRaw: "{ not json" });
  const badHash = new RunBuilder(runIdOf(904)).started().intake("4".repeat(64)).stage("implement").verify([{ name: "bun:z.test.ts", result: "fail" }], { introduced_checks: ["bun:z.test.ts"] }).completed("FAILED");
  writeRun(dir, runIdOf(904), { events: badHash.events, receipt: { ...receipt(runIdOf(904), { verdict: "FAILED" }), verdict: "VERIFIED" } });
  const old = new RunBuilder(runIdOf(905)).started().intake("5".repeat(64)).stage("implement").completed("NOT_PROVEN");
  writeRun(dir, runIdOf(905), { events: old.events, receipt: receipt(runIdOf(905), { verdict: "NOT_PROVEN", loki_version: undefined, not_proven: ["no tests executed"] }) });
  mkdirSync(join(dir, runIdOf(906)), { recursive: true });
  writeRun(dir, runIdOf(907), { files: { "preflight.json": "{\"ok\":false}" } });
  writeRun(dir, runIdOf(908), { eventsRaw: "garbage\nmore garbage\n" });
  const ids = [good.id, get("verified").id, ...[901, 902, 903, 904, 905, 906, 907, 908].map((n) => runIdOf(n))];
  for (const id of ids) imp.readRunDir(dir, id); // must not throw
  const recs = imp.recordsFor(repo, { limit: 50 }), by = new Map(recs.map((r: Rec) => [r.run_id, r]));
  eq(recs.length, ids.length, "records");
  eq(by.get(good.id)?.status, "blamed", "the good run");
  eq(by.get(runIdOf(901))?.blame?.primary.cause, "a check fails", "torn last line: the rest still read");
  eq(by.get(runIdOf(902))?.status, "blamed", "unknown event type");
  eq([by.get(runIdOf(903))?.sealed, by.get(runIdOf(903))?.blame?.primary.cause], [false, "a check fails"], "corrupt receipt: blamed from events");
  eq([by.get(runIdOf(904))?.sealed, by.get(runIdOf(904))?.verdict, by.get(runIdOf(904))?.status], [false, "FAILED", "blamed"], "hash does not recompute: the receipt is not used");
  eq([by.get(runIdOf(905))?.sealed, by.get(runIdOf(905))?.loki_version, by.get(runIdOf(905))?.blame?.primary.cause], [true, null, "no tests executed"], "older receipt");
  eq(by.get(runIdOf(906))?.skip, "no_event_log", "empty folder");
  eq(by.get(runIdOf(907))?.skip, "no_event_log", "preflight only");
  eq(by.get(runIdOf(908))?.skip, "unreadable", "no parseable line");
  for (const id of ids) { const r = await improve(["why", id], repo); eq(r.rc, 0, `why ${id} exit (${r.stderr.trim()})`); }
});

// ---- A4 evidence and determinism
const resolve = (obj: unknown, path: string): unknown => {
  let cur: unknown = obj;
  for (const tok of path.match(/[^.[\]]+/g) ?? []) { if (cur === null || typeof cur !== "object") return undefined; cur = (cur as Record<string, unknown>)[tok]; }
  return cur;
};
const asValue = (v: unknown): string => redactSecrets(String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, 200);
await leg("A4 every step with a known layer cites evidence that resolves", () => {
  for (const r of runs) {
    const rec = recOf(r);
    for (const s of rec.blame?.steps ?? []) {
      if (s.layer === "unknown") continue;
      ok(s.evidence.length > 0, `${r.name}: ${s.rule} has no evidence`);
      for (const ref of s.evidence) {
        if (ref.source === "event") {
          const e = r.events.find((x) => x.seq === ref.seq);
          ok(e && e.type === ref.type, `${r.name}: ${s.rule} cites seq ${ref.seq} ${ref.type}, not in the log`);
          eq(asValue(resolve(e, ref.field)), ref.value, `${r.name}: ${s.rule} ${ref.field}`);
        } else {
          ok(r.receipt, `${r.name}: ${s.rule} cites a receipt the run does not have`);
          eq(asValue(resolve(r.receipt, ref.field)), ref.value, `${r.name}: ${s.rule} receipt ${ref.field}`);
        }
      }
    }
  }
});
await leg("A4 two computations give the same bytes", () => { for (const r of runs) { const a = JSON.stringify(recOf(r)), b = JSON.stringify(recOf(r)); ok(a === b, `${r.name} differs`); eq(JSON.stringify(blame.blameRun(r.events, r.receipt)), JSON.stringify(blame.blameRun(r.events, r.receipt)), r.name); } });
await leg("A4 blame.ts reads no clock, randomness, setting, network or process", () => {
  const text = readFileSync(src("metrics/blame.ts"), "utf8");
  for (const w of ["Date", "Math.random", "process.env", "fetch(", "spawn"]) ok(!text.includes(w), `blame.ts contains ${w}`);
});

// ---- A7 plain first
await leg("A7 the default why text is plain; --detail has the rule and evidence; --json parses", async () => {
  const repo = repoWith("a7", [get("introduced check after two fix rounds, stalled"), get("verify at its limit, sealed NOT PROVEN")]);
  for (const id of [get("introduced check after two fix rounds, stalled").id, get("verify at its limit, sealed NOT PROVEN").id]) {
    const p = await improve(["why", id], repo);
    eq(p.rc, 0, "exit");
    ok(!/\bB\d\d\b/.test(p.stdout), `rule id in plain text: ${p.stdout}`);
    ok(!/[{}]/.test(p.stdout), "brace in plain text");
    ok(!/\blayer\b|\bconfidence\b|\brecorded\b|\bmapped\b/i.test(p.stdout), `layer or confidence key in plain text: ${p.stdout}`);
    ok(!/\b(harness|routing|environment)\b/.test(p.stdout), `layer key in plain text: ${p.stdout}`);
    const d = await improve(["why", id, "--detail"], repo);
    ok(/rule B\d\d/.test(d.stdout) && d.stdout.includes("evidence:"), `detail: ${d.stdout}`);
    const j = await improve(["why", id, "--json"], repo), parsed = JSON.parse(j.stdout);
    eq(parsed.schema, "loki.improve.why/1", "schema"); eq(parsed.record.run_id, id, "run id");
  }
  eq((await improve(["why", "no-such-run"], repo)).rc, 2, "an unknown run is a usage error");
  eq((await improve(["why"], repo)).rc, 2, "no run named is a usage error");
  eq((await improve(["nonsense"], repo)).rc, 2, "an unknown subcommand");
  eq((await improve(["--help"], repo)).rc, 0, "help");
});

// ---- A8 stamp
await leg("A8 run_kind stamp", () => {
  eq(runKindOf({}), "user", "unset"); eq(runKindOf({ LOKI_RUN_KIND: "eval" }), "eval", "eval"); eq(runKindOf({ LOKI_RUN_KIND: "bench" }), "eval", "bench");
  eq(runKindOf({ LOKI_RUN_KIND: "test" }), "test", "test"); eq(runKindOf({ LOKI_RUN_KIND: "nightly" }), "user", "other value");
  const b = new RunBuilder(runIdOf(950), { run_kind: "eval" }).started().completed("FAILED");
  eq(imp.recordOf({ run_id: runIdOf(950), events: b.events, receipt: null, applied: [], alive: false, discarded: false }).run_kind, "eval", "record reads the stamp");
  const u = new RunBuilder(runIdOf(951)).started().completed("FAILED");
  eq(imp.recordOf({ run_id: runIdOf(951), events: u.events, receipt: null, applied: [], alive: false, discarded: false }).run_kind, "unknown", "no stamp");
});

// ---- A10 not terminal
await leg("A10 a verify limit then a seal with a failing check: model primary, the limit step kept", () => {
  const s = recOf(get("verify limit, then a seal with a failing introduced check")).blame!;
  eq(s.primary.rule, "B07", "primary"); ok(s.steps.some((x: { rule: string }) => x.rule === "B10"), "no B10 step");
});
await leg("A10 a limit followed by a completed stage gives no limit step", () => {
  for (const n of ["fix limit followed by a completed fix round", "verify limit, then a completed verify with a failing introduced check", "verify limit, then verify completed, sealed with the time-limit line"]) ok(!steps(n).some((x: { rule: string }) => x.rule === "B10"), `${n}: B10 step`);
});

// ---- A11 fix place
await leg("A11 fixPlaceOf table", () => {
  const top = 2; // the rank of the escalation target (opus) as modelRank gives it
  const f = (layer: string, models: (string | null)[], hasRunLesson = false) => imp.fixPlaceOf({ layer, models, hasRunLesson, topRank: top });
  eq(f("task", []), "users_task", "task"); eq(f("harness", []), "loki_bug", "harness"); eq(f("routing", []), "route", "routing");
  eq(f("tool", []), "tool_or_setup", "tool"); eq(f("environment", []), "tool_or_setup", "environment"); eq(f("unknown", []), "not_known", "unknown");
  eq(f("model", ["claude-opus-5-5", "claude-fable-5-2"]), "training_data", "every run on the top model");
  eq(f("model", ["claude-sonnet-5-5"], true), "brief_or_lesson", "a lesson");
  eq(f("model", ["claude-sonnet-5-5"]), "route", "a weaker model, no lesson");
  eq(f("model", ["claude (provider default)"]), "route", "a label never counts as the top model");
  eq(f("model", ["acme-large-1"]), "route", "an id modelRank does not know never counts");
  eq(f("model", ["claude-opus-5-5", null]), "route", "a run with no model");
  eq(f("model", []), "route", "no runs");
});

// ---- A12 default pins
await leg("A12 default pins are not routing; a route escalation is not routing", () => {
  for (const n of ["default pins only, then a failing check", "route escalated with a cascade"]) ok(!steps(n).some((x: { layer: string }) => x.layer === "routing"), `${n}: routing step`);
  eq(recOf(get("downgrade pin on implement")).blame!.primary.layer, "routing", "a pin on implement,fix is routing");
});

// ---- A13 no-step kinds
await leg("A13 deep-check lines produce no step", () => {
  for (const n of ["FAILED held only by deep-check lines", "NOT_PROVEN held only by deep-check lines"]) { const s = steps(n); eq(s.map((x: { rule: string }) => x.rule), ["B99"], n); }
  const b = new RunBuilder(runIdOf(960)).started().intake("6".repeat(64)).sealed(["app boot", "no tests executed"], "NOT_PROVEN").completed("NOT_PROVEN");
  const s = blame.blameRun(b.events, null).steps;
  eq(s.map((x: { cause: string }) => x.cause), ["no tests executed"], "app boot beside a known line");
});

// ---- A14 one owner
await leg("A14 the limit owner in why and in ownReason agree", async () => {
  for (const st of ["verify", "implement", "fix"]) ok(String(ownReason(st, "limit")).startsWith(LOKI_OWN_LEAD), `ownReason ${st}`);
  const repo = repoWith("a14", [get("verify at its limit, sealed NOT PROVEN"), get("implement at its limit")]);
  for (const n of ["verify at its limit, sealed NOT PROVEN", "implement at its limit"]) {
    const p = await improve(["why", get(n).id], repo);
    ok(p.stdout.includes(`Responsible: ${blame.LAYER_PLAIN.harness}.`), `${n}: ${p.stdout}`);
  }
});

// ---- record fields the lanes read
await leg("CORE record fields: cost, applied, findings, log seal, hold kinds", () => {
  const repo = repoWith("fields", [get("priced run with a reviewer flag and an applied lesson"), get("every cost unmetered"), get("verified"), get("held_by check fails"), get("check that ran no tests")]), dir = join(repo, ".loki", "runs");
  const p = imp.recordOf(imp.readRunDir(dir, get("priced run with a reviewer flag and an applied lesson").id));
  eq(p.cost_usd, 0.75, "priced cost"); eq([p.sessions, p.fix_rounds, p.wall_s], [2, 0, 42], "sessions, fix rounds, wall");
  eq(p.applied, [{ id: "run-0123456789ab", kind: "lesson", mode: "applied" }, { id: "run-ba9876543210", kind: "lesson", mode: "observe" }], "applied: the valid entries only");
  eq(p.findings.map((f: { text: string }) => f.text), ["cross-review flag (claude): multiply ignores negative numbers"], "findings");
  ok(/^[0-9a-f]{12}$/.test(p.findings[0].key), "finding key"); eq(p.events_sha256, "e".repeat(64), "events_sha256 from log.sealed");
  eq(p.hold_kinds, ["review block or UNMET", "no tests executed"], "hold kinds on the events path, in record order (closure.ts classes a reviewer flag line as a hold)");
  eq(imp.recordOf(imp.readRunDir(dir, get("every cost unmetered").id)).cost_usd, null, "every cost unmetered is not measured");
  eq(recOf(get("tamper detected")).cost_usd, null, "no cost event is not measured");
  const v = imp.recordOf(imp.readRunDir(dir, get("verified").id));
  eq([v.hold_kinds, v.applied, v.sealed, v.loki_version, v.receipt_sha256 === get("verified").receipt!["receipt_sha256"]], [[], [], true, "11.200.0", true], "an ok run holds nothing");
  eq(imp.recordOf(imp.readRunDir(dir, get("held_by check fails").id)).hold_kinds, [], "a failing check is not a hold kind");
  eq(imp.recordOf(imp.readRunDir(dir, get("check that ran no tests").id)).hold_kinds, ["check not run"], "a check that did not run");
  const t = recOf(get("VERIFIED on the record, event log changed during the run"));
  eq([t.verdict, t.status], ["VERIFIED", "blamed"], "a tampered run is blamed whatever it recorded");
});

// ---- helpers the lanes build on
await leg("CORE helpers: improveDir, marks, wrongBlameRuns, loopMode, runLessonIdsOf", () => {
  const repo = join(TMP, "helpers"); mkdirSync(repo, { recursive: true });
  const d1 = imp.improveDir(repo); ok(d1.startsWith(join(process.env.HOME ?? "", ".loki", "improve")), `improveDir ${d1}`); eq(imp.improveDir(repo), d1, "stable");
  eq(imp.marksPath(repo), join(d1, "labels.jsonl"), "marksPath");
  eq([...imp.wrongBlameRuns(repo, new Map())], [], "no marks file");
  mkdirSync(d1, { recursive: true });
  const m = (run: string, key: string, mark: string, rules_v = 1) => JSON.stringify({ v: 1, at: "2026-12-01T00:00:00Z", run_id: run, target: "blame", key, mark, rules_v, layer: "model", note: null });
  writeFileSync(imp.marksPath(repo), [m("r1", "B07:a check fails", "right"), m("r1", "B07:a check fails", "wrong"), m("r2", "B07:a check fails", "wrong"), m("r2", "B07:a check fails", "right"), m("r3", "B10:verify reached its time limit", "wrong"), m("r4", "B07:a check fails", "wrong", 0), "{torn"].join("\n") + "\n");
  const cur = new Map([["r1", "B07:a check fails"], ["r2", "B07:a check fails"], ["r3", "B07:a check fails"], ["r4", "B07:a check fails"]]);
  eq([...imp.wrongBlameRuns(repo, cur)], ["r1"], "only a current wrong mark counts");
  eq(imp.loopMode({}), imp.LOOP_DEFAULT, "default"); eq(imp.LOOP_DEFAULT, "observe", "default is observe");
  eq(imp.loopMode({ LOKI_IMPROVE_LOOP: "off" }), "off", "env off"); eq(imp.loopMode({ LOKI_IMPROVE_LOOP: "enforce" }), "enforce", "env enforce");
  mkdirSync(join(process.env.HOME ?? "", ".loki", "improve"), { recursive: true });
  writeFileSync(imp.switchPath(), JSON.stringify({ mode: "off" }));
  eq(imp.loopMode({}), "off", "switch file"); eq(imp.loopMode({ LOKI_IMPROVE_LOOP: "observe" }), "observe", "env wins");
  writeFileSync(imp.switchPath(), "{bad"); eq(imp.loopMode({}), "observe", "a corrupt switch file is the default");
  const ids = imp.runLessonIdsOf(repo, get("introduced check after two fix rounds, stalled").events);
  ok(ids.length === 1 && /^run-[0-9a-f]{12}$/.test(ids[0]), `lesson ids ${JSON.stringify(ids)}`);
  eq(imp.runLessonIdsOf(repo, get("tamper detected").events), [], "no lesson");
  eq(imp.improveWindow({}), 30, "window"); eq(imp.improveWindow({ LOKI_IMPROVE_WINDOW: "7" }), 7, "window env"); eq(imp.improveWindow({ LOKI_IMPROVE_WINDOW: "x" }), 30, "bad window");
});
await leg("CORE the shared fixture repo writes and reads back", () => {
  const repo = join(TMP, "shared"); const list = writeFixtureRuns(repo);
  const recs = imp.recordsFor(repo, { limit: 100 });
  eq(recs.length, list.length, "records"); eq(recs[0].run_id, list[list.length - 1]!.id, "newest first");
  eq(imp.recordsFor(repo).length, Math.min(30, list.length), "default window");
});

process.stdout.write(out.join("\n") + "\n");
