import "./home-guard.ts";
// Trace out (contract section 2). Usage: bun safe-trace.ts <repo root>. Run with a throwaway HOME. Prints ok or bad lines; exit 1 on any bad.
// Every send here goes to a stand-in collector (otlp-stand-in.ts) or a folder: a pass says the sender behaves, not that a real collector accepts it.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandIn } from "./otlp-stand-in.ts";
const root = process.argv[2] ?? process.cwd();
const send = await import(`${root}/loki-ts/src/trace/send.ts`);
const ids = await import(`${root}/loki-ts/src/trace/ids.ts`);
const sp = await import(`${root}/loki-ts/src/trace/spans.ts`);
const cred = await import(`${root}/loki-ts/src/util/credential_env.ts`);
let failed = 0;
const ok = (n: string) => console.log(`ok ${n}`);
const bad = (n: string) => { failed++; console.log(`bad ${n}`); };
const check = (c: boolean, n: string) => (c ? ok(n) : bad(n));

const SECRET_TASK = "rewrite the invoice parser for ACME-PRIVATE-TASK";
const SECRET_PATH = "/Users/someone/work/secret-repo/src/billing.ts";
let seq = 0;
const ev = (type: string, sec: number, stage: string | null, data: Record<string, unknown>, run = "run-1") => ({ v: 1 as const, seq: ++seq, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString(), run, type, stage, data });
const tid = "0123456789abcdef0123456789abcdef";
const eventsOf = (run: string) => [
  ev("run.started", 0, null, { task: SECRET_TASK, trace_id: tid }, run),
  ev("stage.started", 1, "intake", { brief: SECRET_TASK }, run),
  ev("stage.completed", 2, "intake", { path: SECRET_PATH }, run),
  ev("stage.started", 3, "implement", {}, run),
  ev("session.started", 4, "implement", { session_id: "s1", provider: "claude", model: "m-1", agent_id: `${run}/s1`, role: "builder", cwd: SECRET_PATH }, run),
  ev("session.ended", 20, "implement", { session_id: "s1", exit: "completed", brief: SECRET_TASK }, run),
  ev("cost", 21, "implement", { session_id: "s1", usd: 0.25, input_tokens: 10, output_tokens: 4 }, run),
  ev("stage.completed", 22, "implement", {}, run),
  ev("test.result", 30, "implement", { name: "vitest:src/billing.test.ts", result: "pass", output: SECRET_PATH, duration_s: 6 }, run),
  ev("run.completed", 32, null, { verdict: "VERIFIED" }, run),
];
const events = eventsOf("run-1");
const spans = sp.spansOf(events, tid);
check(spans.length > 0 && spans.every((s: { traceId: string }) => s.traceId === tid), "one trace id on every span");
check(JSON.stringify(sp.spansOf(events, tid)) === JSON.stringify(spans), "ids are deterministic");
check(!JSON.stringify(spans).includes("ACME-PRIVATE-TASK") && !JSON.stringify(spans).includes("secret-repo"), "task text and file path appear in no span");

// How it went: a success only for a run that reached its goal, "not known" for an act with no answer and a run with no end; a model's name with its maker leaves, a path does not.
const spanOf = (evs: unknown[], kind: string) => sp.spansOf(evs, tid).find((s: { kind: string }) => s.kind === kind), ends = (verdict: string) => spanOf([...events.slice(0, -1), ev("run.completed", 40, null, { verdict })], "run").ok;
check(ends("VERIFIED") === true && ends("ALREADY_SATISFIED") === true && ["NOT_PROVEN", "SPEC_CONFLICT", "TAMPERED", "CANCELLED", "FAILED"].every((v) => ends(v) === false) && spanOf(events.slice(0, -1), "run").ok === null, "a run is a success only when it reached its goal, and not known before it ends");
const act = (outcome?: string) => spanOf([events[0], ev("act.intent", 1, "pr", { key: "k", act: "push" }), ...(outcome ? [ev("act.result", 2, "pr", { key: "k", outcome })] : []), ev("cost", 3, null, {})], "act");
check(act().ok === null && act("unknown").ok === null && act("done").ok === true && act("absent").ok === false && /"status":\{"code":0\}/.test(send.bodyOf([act()])), "an outside act with no answer is not known, never failed");
const modelOf = (model: string) => spanOf([events[0], ev("model.call", 1, "plan", { call_id: "c", model, outcome: "ok" })], "model_call").attributes["loki.model"];
check(modelOf("maker/model-x") === "maker/model-x" && modelOf("service/maker/model-x:free") === "service/maker/model-x:free" && [SECRET_PATH, "../x/y", "a/b/c/d", "a b/c"].every((m) => modelOf(m) === undefined), "a model keeps its maker's name, and a path is still left out");

// The goal is a span of its own above the run, and every tool call is one span under its session.
const under = sp.spansOf(events, tid, "g1"), goals = under.filter((s: any) => s.kind === "goal");
check(goals.length === 1 && goals[0].spanId === ids.spanIdOf(tid, "goal", "g1") && goals[0].parentSpanId === undefined && under.find((s: any) => s.kind === "run").parentSpanId === goals[0].spanId && !spans.some((s: any) => s.kind === "goal"), "one goal span above the run, and none without a goal");
const calls = Array.from({ length: 7 }, (_, i) => ({ session: "s1", tool: "Bash", ts: "2026-01-01T00:00:20Z", seconds: i, n: i + 1 }));
const listed = [...events, ev("session.commands", 20, "implement", { session_id: "s1", commands: [{ tool: "Bash", seconds: 6, what: SECRET_PATH }], total: 7 })];
const each = sp.spansOf(listed, tid, undefined, calls).filter((s: any) => s.kind === "tool"), inSession = spans.find((s: any) => s.kind === "session").spanId;
check(each.length === 7 && new Set(each.map((s: any) => s.spanId)).size === 7 && each.every((s: any) => s.parentSpanId === inSession && !("what" in s.attributes) && Object.values(s.attributes).every((v) => !String(v).includes("/"))), "one tool span per call, with no command in it");
const summary = sp.spansOf(listed, tid).filter((s: any) => s.kind === "tool");
check(summary.length === 1, "with no list of calls, the rows of the event stand in");
const tools = [...each, ...summary];
check(tools.every((s: any) => s.ok === null) && JSON.parse(send.bodyOf(tools)).resourceSpans[0].scopeSpans[0].spans.every((s: any) => s.status.code === 0), "neither the outside log nor a session summary proves a tool exit, including in OTLP");
const partial = sp.spansOf(events.slice(0, 5), tid);
check(["session", "stage"].every((kind) => partial.some((s: any) => s.kind === kind && s.ok === null)), "open sessions and stages have no successful outcome");
const resumed = [...events, ev("run.resumed", 42, null, {})];
check(spanOf(resumed, "run").ok === null && !("loki.label" in spanOf(resumed, "run").attributes) && spanOf([...resumed, ev("run.completed", 44, null, { verdict: "FAILED" })], "run").ok === false, "a resumed run cannot inherit success from a previous completion");
const killed = sp.spansOf([ev("run.started", 0, null, {}), ev("stage.started", 1, "implement", {}), ev("model.call", 2, "implement", { call_id: "k" }), ev("run.resumed", 9, null, {}), ev("stage.started", 10, "implement", {}), ev("stage.completed", 11, "implement", {})], tid);
const stages = killed.filter((s: any) => s.kind === "stage");
check(stages.length === 2 && stages[0].ok === null && BigInt(stages[0].endUnixNano) - BigInt(stages[0].startUnixNano) === 1000000000n && killed.find((s: any) => s.kind === "model_call").parentSpanId === stages[0].spanId, "a stage a killed run left open is still a span after the resume, and keeps its children");
const resultOf = (result: string) => spanOf([ev("test.result", 1, null, { result })], "check").ok;
const modelResult = (outcome: string) => spanOf([ev("model.call", 1, null, { outcome })], "model_call").ok;
check(resultOf("pass") === true && resultOf("fail") === false && resultOf("not_run") === null && resultOf("flaky") === null && modelResult("unmeasured") === null && modelResult("failed") === false && modelResult("ok") === true, "only explicit outcomes count as successful tests or model calls");

// What became of a build: a signed line of the ship record is a span; a line from before lines named their work, one nobody can check and a move with no end are none.
const shipLine = (id: string, kind: string, data: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ v: 1, id, kind, at: "2026-01-02T00:00:00Z", target: "secret-target", environment: "production", commit: "a".repeat(40), by: "Dana Person", trusted: true, data: { ids: { goal: "g1", work: "w1", run: "run-1", session: null }, trace_id: tid, reason: SECRET_TASK, ...data }, ...more });
const ships = sp.spansOfShip([shipLine("d1", "deploy", { end: "started" }), shipLine("d1", "deploy", { end: "held" }, { at: "2026-01-02T00:01:00Z" }), shipLine("r1", "rollback", { end: "rolled back" }), shipLine("y1", "yes", {}), shipLine("old", "deploy", { end: "accepted", ids: undefined }), shipLine("fake", "deploy", { end: "accepted" }, { trusted: false }), shipLine("open", "deploy", { end: "started" })]);
check(JSON.stringify(ships.map((s: any) => [s.attributes["loki.act"], s.attributes["loki.outcome"], s.ok])) === JSON.stringify([["deploy", "held", null], ["deploy.take_back", "rolled back", true], ["deploy.yes", "done", true]]) && ships.every((s: any) => s.traceId === tid && s.parentSpanId === sp.spansOf(events, tid).find((x: any) => x.kind === "run").spanId), "a deploy, a take-back and a yes stand under their run in its trace, and a held one is not known yet");
check(!/Dana|secret-target|ACME/.test(JSON.stringify(ships)) && ships[0].startUnixNano !== ships[0].endUnixNano, "no name, target or reason is in them, and a deploy runs from its start to its end");

const base = mkdtempSync(join(tmpdir(), "loki-safe-trace-"));
const newRun = (lokiRoot: string, id: string) => { const d = join(lokiRoot, "runs", id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "events.jsonl"), `${eventsOf(id).map((e) => JSON.stringify(e)).join("\n")}\n`); return d; };
const play = async (runDir: string, id: string) => { for (const e of eventsOf(id)) send.onAppended(e, runDir); await send.flushTrace({ runDir, runId: id }); };
const state = (runDir: string) => JSON.parse(readFileSync(join(runDir, "trace-sent.json"), "utf8"));
const total = (id: string) => sp.spansOf(eventsOf(id), tid).length;
for (const k of ["LOKI_TRACE_ENDPOINT", "LOKI_OTEL_ENDPOINT", "LOKI_TRACE_HEADERS", "LOKI_TRACE_FILE", "LOKI_TRACE_ID", "LOKI_GOAL_ID", "OTEL_EXPORTER_OTLP_HEADERS"]) delete process.env[k];
try {
  // Unset: nothing is sent and no state is written.
  const rootA = join(base, "a"), dirA = newRun(rootA, "run-1");
  await play(dirA, "run-1");
  check(send.sinksFor({}).length === 0, "no address set: no sink");
  check((() => { try { readFileSync(join(dirA, "trace-sent.json")); return false; } catch { return true; } })(), "no address set: nothing is written");

  // Collector away, then back: everything arrives once.
  const rootB = join(base, "b"), dirB = newRun(rootB, "run-2");
  process.env["LOKI_TRACE_ENDPOINT"] = "http://127.0.0.1:1";
  await play(dirB, "run-2");
  const away = state(dirB);
  check(away.sent.length === 0 && away.kept === total("run-2"), "collector away: nothing is marked sent, every span is kept");
  const back = await startStandIn("200");
  process.env["LOKI_TRACE_ENDPOINT"] = back.url;
  process.env["LOKI_TRACE_HEADERS"] = "x-key=abc123";
  const early = await send.sendPending(rootB);
  check(early.runs === 0 && early.kept === total("run-2") && back.got.length === 0 && Date.parse(away.not_before) > Date.now() - 1000, "within the wait after a failed try, nothing is tried again and the spans stay kept");
  const r = await send.sendPending(rootB, process.env, 5000, true);
  const got = back.spanIds();
  check(r.sent === total("run-2") && r.kept === 0, "collector back: sendPending sends what was kept");
  check(got.length === total("run-2") && new Set(got).size === got.length, "collector back: every span arrives once");
  check(back.got[0]?.url === "/v1/traces" && back.got[0]?.headers["x-key"] === "abc123", "posted to /v1/traces with the headers");
  check(!back.got.map((g) => g.body).join("").includes("ACME-PRIVATE-TASK") && !back.got.map((g) => g.body).join("").includes("secret-repo"), "task text and path appear nowhere in what was sent");
  check(back.got.every((g) => /"service.name"/.test(g.body) && /"service.version"/.test(g.body) && /"scope":\{"name":"loki","version":"[^"]+"/.test(g.body)), "resource has service.name and service.version, scope has a version");
  const again = await send.sendPending(rootB);
  check(again.runs === 0 && back.spanIds().length === got.length, "a second start sends nothing more");
  check(state(dirB).kept === 0 && state(dirB).sent.length === total("run-2"), "state: all sent, none kept");

  // 503 with Retry-After is kept, not dropped.
  const rootC = join(base, "c"), dirC = newRun(rootC, "run-3");
  back.mode = "503";
  await play(dirC, "run-3");
  check(state(dirC).sent.length === 0 && state(dirC).kept === total("run-3") && state(dirC).dropped === 0, "503: kept for later, not dropped, none marked sent");
  back.mode = "500";
  const r500 = await send.sendPending(rootC, process.env, 5000, true);
  check(state(dirC).dropped === total("run-3") && r500.kept === 0, "500: dropped and counted");

  // 400 is dropped and counted, and never sent again.
  const rootD = join(base, "d"), dirD = newRun(rootD, "run-4");
  back.mode = "400";
  await play(dirD, "run-4");
  const st4 = state(dirD), sentTo = back.got.length;
  check(st4.dropped === total("run-4") && st4.sent.length === 0 && st4.kept === 0 && !!st4.last_error, "400: dropped, counted, with the reason");
  await send.sendPending(rootD);
  check(back.got.length === sentTo, "400: not tried again");
  await back.stop();

  // A folder beside a collector that is away: the folder gets every span once, however often the collector is tried, and the collector gets them all when it is back.
  const rootI = join(base, "i"), dirI = newRun(rootI, "run-9"), both = join(base, "both"), flaky = await startStandIn("503"), inFolder = (): string[] => readFileSync(join(both, "traces.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans.map((s: { spanId: string }) => s.spanId));
  process.env["LOKI_TRACE_ENDPOINT"] = flaky.url; process.env["LOKI_TRACE_FILE"] = both;
  await play(dirI, "run-9");
  for (let i = 0; i < 2; i++) await send.sendPending(rootI, process.env, 5000, true);
  const keptThen = state(dirI).kept;
  flaky.mode = "200"; const from = flaky.got.length, r9 = await send.sendPending(rootI, process.env, 5000, true), st9 = state(dirI);
  const arrived = flaky.got.slice(from).flatMap((g) => JSON.parse(g.body).resourceSpans[0].scopeSpans[0].spans.map((s: { spanId: string }) => s.spanId));
  check(keptThen === total("run-9") && inFolder().length === total("run-9") && new Set(inFolder()).size === total("run-9"), `a folder beside a collector that is away gets every span once (${inFolder().length} of ${total("run-9")})`);
  check(r9.sent === total("run-9") && arrived.length === total("run-9") && st9.kept === 0 && st9.dropped === 0 && JSON.stringify(st9.by) === "{}", "the collector gets them all when it is back, and nothing is left over");
  delete process.env["LOKI_TRACE_FILE"]; await flaky.stop();

  // What loki doctor says of each answer: the status and what to do, and "sent" only when the receiver took it.
  const said = await startStandIn("200");
  process.env["LOKI_TRACE_ENDPOINT"] = said.url;
  const answered = async (mode: string, id: string) => {
    const root = join(base, `doc-${id}`, ".loki"), dir = newRun(root, id);
    said.mode = mode as never;
    await play(dir, id);
    return { root, dir, st: state(dir), line: await send.doctorTraceLine(root) };
  };
  const took200 = await answered("200", "run-200");
  check(!took200.line.warn && /^Traces: sent to otlp-http \(last taken [^)]+Z\)$/.test(took200.line.text) && took200.st.last["otlp-http"].why === null, `200: doctor says sent (${took200.line.text})`);
  for (const [mode, todo] of [["401", "Check the key in LOKI_TRACE_HEADERS"], ["415", "does not take OTLP as JSON"], ["422", "could not read the request"], ["500", "collector's own log"], ["page", "sign-in page"]] as const) {
    const a = await answered(mode, `run-${mode}`);
    check(a.line.warn === true && a.line.text.includes(`answered ${mode === "page" ? "200 with a web page" : mode}`) && a.line.text.includes(todo) && !a.line.text.includes("sent to") && a.line.text.includes(`${total(`run-${mode}`)} spans were refused`) && a.st.sent.length === 0 && a.st.last["otlp-http"].status === (mode === "page" ? 200 : Number(mode)) && !a.line.text.includes(said.url), `${mode}: doctor says the status and what to do, never sent (${a.line.text})`);
  }
  // one batch of every span of a run (kept while the stand-in was busy, then sent): it takes all but two of them
  const part = await answered("503", "run-part");
  said.mode = "partial";
  const sentPart = await send.sendPending(part.root, process.env, 5000, true), after503 = state(part.dir);
  const partLine = await send.doctorTraceLine(part.root), all = total("run-part");
  check(sentPart.sent === all - 2 && after503.dropped === 2 && after503.sent.length === all - 2 && after503.kept === 0 && partLine.warn === true && partLine.text.includes(`answered 200 and rejected 2 of ${all} spans`) && !partLine.text.includes("sent to"), `partial success: the rejected spans are not counted as sent, and doctor says so (${sentPart.sent} sent; ${partLine.text})`);
  const lostBefore = 2;
  await new Promise((r) => setTimeout(r, 5));
  said.mode = "200";
  await play(newRun(part.root, "run-after"), "run-after");
  const after = await send.doctorTraceLine(part.root);
  check(!after.warn && after.text.replace(/ \(last taken [^)]+\)/, "") === `Traces: sent to otlp-http. ${lostBefore} spans were refused and will not be sent again`, `a later send that is taken reads sent, and the lost spans stay said (${after.text})`);
  // a folder that took the spans says nothing of a collector set afterwards
  delete process.env["LOKI_TRACE_ENDPOINT"]; process.env["LOKI_TRACE_FILE"] = join(base, "doc-folder");
  const otherRoot = join(base, "doc-other", ".loki");
  await play(newRun(otherRoot, "run-other"), "run-other");
  const folderLine = await send.doctorTraceLine(otherRoot);
  delete process.env["LOKI_TRACE_FILE"]; process.env["LOKI_TRACE_ENDPOINT"] = said.url;
  const newSink = await send.doctorTraceLine(otherRoot);
  check(folderLine.text.startsWith("Traces: sent to file (last taken ") && newSink.text === "Traces: set to go to otlp-http, no send on record yet", `a sink nothing was sent to is not read as sent (${newSink.text})`);
  const silentRoot = join(base, "doc-none", ".loki");
  process.env["LOKI_TRACE_ENDPOINT"] = "http://127.0.0.1:1";
  await play(newRun(silentRoot, "run-none"), "run-none");
  const silent = await send.doctorTraceLine(silentRoot);
  check(silent.warn === true && silent.text.includes("could not be reached") && silent.text.includes("running and reachable") && silent.text.includes(`${total("run-none")} spans kept`) && !silent.text.includes("sent to"), `no answer: doctor says so and keeps the spans (${silent.text})`);
  delete process.env["LOKI_TRACE_ENDPOINT"]; await said.stop();

  // Slow collector: the run's end waits no more than five seconds, spans kept.
  const rootE = join(base, "e"), dirE = newRun(rootE, "run-5");
  const slow = await startStandIn("slow");
  process.env["LOKI_TRACE_ENDPOINT"] = slow.url;
  const t0 = Date.now();
  await play(dirE, "run-5");
  const took = Date.now() - t0;
  check(took < 5800, `slow collector: the end waited ${took} ms, five seconds at most`);
  check(state(dirE).sent.length === 0 && state(dirE).kept === total("run-5"), "slow collector: spans kept, none marked sent");
  check(state(dirE).last?.["otlp-http"]?.status === null && !!state(dirE).last["otlp-http"].why, "slow collector: the send with no answer is on record for loki doctor");
  await slow.stop();

  // The older name still sends, and one line says the new one; the new name wins when both are set.
  const alias = await startStandIn("200"), told: string[] = [], write = process.stderr.write.bind(process.stderr);
  delete process.env["LOKI_TRACE_ENDPOINT"]; process.env["LOKI_OTEL_ENDPOINT"] = alias.url;
  process.stderr.write = ((s: string) => { told.push(String(s)); return true; }) as never;
  try { await play(newRun(join(base, "h"), "run-8"), "run-8"); } finally { process.stderr.write = write; }
  check(alias.spanIds().length === total("run-8") && told.filter((l) => l.includes("is now called LOKI_TRACE_ENDPOINT")).length === 1, `LOKI_OTEL_ENDPOINT still sends, and one line names LOKI_TRACE_ENDPOINT (${told.length} lines)`);
  check(send.oldNameLine({ LOKI_TRACE_ENDPOINT: "http://a", LOKI_OTEL_ENDPOINT: "http://b" }) === null && send.oldNameLine({}) === null, "no line when the new name is set, or neither");
  delete process.env["LOKI_OTEL_ENDPOINT"]; await alias.stop();
  const mid = () => 0.5;
  check([1, 2, 3, 30].map((n) => send.waitMs(n, mid)).join() === "2000,4000,8000,600000" && send.waitMs(1, () => 0) === 1000, "the wait grows from two seconds to ten minutes at most, spread so runs do not come back together");

  // A resume after the run span was sent: how the run ended is sent under it.
  const dirR = newRun(join(base, "r"), "run-10"), sunk = join(base, "resume-out"), first = [...eventsOf("run-10").slice(0, -1), ev("run.completed", 32, null, { verdict: "CANCELLED" }, "run-10")];
  const next = [ev("run.resumed", 40, null, {}, "run-10"), ev("run.completed", 44, null, { verdict: "VERIFIED" }, "run-10")];
  process.env["LOKI_TRACE_FILE"] = sunk;
  for (const [all, added] of [[first, first], [[...first, ...next], next]] as const) {
    writeFileSync(join(dirR, "events.jsonl"), `${all.map((e) => JSON.stringify(e)).join("\n")}\n`);
    for (const e of added) send.onAppended(e, dirR);
    await send.flushTrace({ runDir: dirR, runId: "run-10" });
  }
  const runSpans = readFileSync(join(sunk, "traces.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans).filter((s: any) => s.name === "loki.run");
  check(runSpans.length === 2 && runSpans[1].parentSpanId === runSpans[0].spanId && runSpans[1].status.code === 1, "a resumed run that verified sends its new end under the run span already sent");

  // Resumed before the run span was ever sent: one run span, not two.
  const dirU = newRun(join(base, "u"), "run-11"), once = join(base, "once-out");
  const before = [...eventsOf("run-11").slice(0, -1), ev("run.resumed", 40, null, {}, "run-11")];
  const last = ev("run.completed", 44, null, { verdict: "VERIFIED" }, "run-11"); // made after the lines before it: its seq is the log's highest, as a real line's is
  writeFileSync(join(dirU, "events.jsonl"), `${[...before, last].map((e) => JSON.stringify(e)).join("\n")}\n`);
  process.env["LOKI_TRACE_FILE"] = once;
  for (let n = 0; n < 2; n++) { send.onAppended(last, dirU); await send.flushTrace({ runDir: dirU, runId: "run-11" }); }
  check(readFileSync(join(once, "traces.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans).filter((s: any) => s.name === "loki.run").length === 1, "a run resumed before its run span was sent is sent once");
  delete process.env["LOKI_TRACE_FILE"];

  // A dead address never throws.
  process.env["LOKI_TRACE_ENDPOINT"] = "http://127.0.0.1:1";
  await play(newRun(join(base, "f"), "run-6"), "run-6");
  ok("a dead address does not throw");
  delete process.env["LOKI_TRACE_ENDPOINT"]; delete process.env["LOKI_TRACE_HEADERS"];

  // The file sink: the same lines, and the same conformance as the network sink.
  const folder = join(base, "out");
  process.env["LOKI_TRACE_FILE"] = folder;
  await play(newRun(join(base, "g"), "run-7"), "run-7");
  const lines = readFileSync(join(folder, "traces.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const fileIds = lines.flatMap((l) => l.resourceSpans[0].scopeSpans[0].spans.map((s: { spanId: string }) => s.spanId));
  check(fileIds.length === total("run-7") && new Set(fileIds).size === fileIds.length, "file sink: every span once, as OTLP JSON lines");
  delete process.env["LOKI_TRACE_FILE"];
  const stand = await startStandIn("200");
  const httpBad = await send.sinkConformance(send.otlpHttpSink({ LOKI_TRACE_ENDPOINT: stand.url }));
  const fileBad = await send.sinkConformance(send.fileSink(join(base, "conf")));
  check(httpBad.length === 0, `network sink conforms${httpBad.length ? `: ${httpBad.join("; ")}` : ""}`);
  check(fileBad.length === 0, `file sink conforms${fileBad.length ? `: ${fileBad.join("; ")}` : ""}`);
  await stand.stop();
} finally {
  rmSync(base, { recursive: true, force: true });
}

check(ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_ENDPOINT") && ids.TRACE_OUTER_ONLY.includes("LOKI_OTEL_ENDPOINT") && ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_HEADERS") && ids.TRACE_OUTER_ONLY.includes("LOKI_TRACE_FILE"), "endpoint, headers and folder are outer-only");
check(cred.secretShapedName("LOKI_TRACE_HEADERS", "x-key=abc") && cred.secretShapedName("OTEL_EXPORTER_OTLP_HEADERS", "x-key=abc"), "both header names are secrets by name");
check(cred.secretShapedName("OTEL_EXPORTER_OTLP_TRACES_HEADERS", "x-key=abc"), "the traces header variable is a secret by name");
check(ids.traceLink("https://t.example/{trace_id}", tid) === `https://t.example/${tid}` && ids.traceLink("http://t.example/{trace_id}", tid) === null, "traceLink is https only");
process.exit(failed > 0 ? 1 : 0);
