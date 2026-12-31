#!/usr/bin/env bash
# New file: no tests/min suite owns the fix brief's failure excerpt or the provider failover walk (model-gates.ts covers only the named stand-in).
# F1 to F3: failureExcerpt on output no pattern knows. P1 to P9: provider_failover.ts skips a down provider, walks the list, asks before a new host, keeps to the person's own list and to each provider's own session.
# P10 to P15: a stand-in that stops too, or cannot start, hands over to the next one with a yes, each once until its reset; with none left the work is kept and one sentence says so.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cat > "$T/probe.ts" <<'TS'
const root = process.env.PROBE_ROOT!;
const { failureExcerpt } = await import(`${root}/loki-ts/src/util/check_result.ts`);
const { withFailover } = await import(`${root}/loki-ts/src/runner/provider_failover.ts`);
const say = (id: string, ok: boolean, got: unknown = ""): void => console.log(ok ? `PASS ${id}` : `FAIL ${id} ${JSON.stringify(got)}`);
const noise = Array.from({ length: 20 }, (_, i) => `step ${i} done`), foot = ["a1", "a2", "a3", "a4", "a5", "a6"];
const out = [...noise, "before", "thread 'main' panicked at src/x.rs:3", "left: 1", "right: 2", ...noise, ...foot].join("\n");
const ex = failureExcerpt(out);
say("F1 the naming line and its neighbours, in order, then the last lines", ex === ["before", "thread 'main' panicked at src/x.rs:3", "left: 1", "right: 2", ...foot].join("\n"), ex);
say("F2 output naming no failure keeps the last six", failureExcerpt(noise.join("\n")) === noise.slice(-6).join("\n"));
const many = failureExcerpt([...Array.from({ length: 400 }, (_, i) => `error in part ${"x".repeat(i % 40)} ${i}`), ...foot].join("\n"), "", 300);
say("F3 the cap holds and the last lines stay", Buffer.byteLength(many) <= 300 && many.endsWith(foot.join("\n")), many);

const fail = (line: string) => ({ exit: 1, killed: false, markers: {}, durationS: 1, stderrTail: line });
const good = { exit: 0, killed: false, markers: {}, durationS: 1 };
const make = (o: { yes: boolean; second?: any; hosts?: Record<string, string> }) => {
  const ran: string[] = [], recs: any[] = [], t = { now: 0 };
  const hosts = o.hosts ?? { claude: "a.example", opencode: "b.example" };
  const s = withFailover({
    provider: "claude", env: {}, installed: () => true, now: () => t.now, hostOfProvider: (p: string) => hosts[p]!, saidYes: () => o.yes,
    base: { run: async () => (ran.push("claude"), t.now < 60_000 ? fail("HTTP 429 retry-after: 60") : good) },
    makeRunner: (p: string) => ({ run: async (x: any) => (ran.push(`${p}:${x.model ?? "own"}`), o.second ?? good) }),
    onFailover: (r: any) => recs.push(r),
  });
  const run = () => s.run({ stage: "implement", model: "m1", signal: new AbortController().signal } as any);
  return { ran, recs, t, run };
};
const no = make({ yes: false });
const r1 = await no.run();
say("P1 a new host with no yes gets no code and the record says which host waits", r1.exit === 1 && no.ran.join() === "claude" && no.recs[0].waits_for_yes === "b.example" && no.recs[0].to === null, [no.ran, no.recs]);
const yes = make({ yes: true });
await yes.run(); await yes.run();
say("P2 with a yes it takes over on its own model, and the down provider is not asked again", yes.ran.join() === "claude,opencode:own,opencode:own", yes.ran);
yes.t.now = 61_000; await yes.run();
say("P3 after the reset time the first provider is used again", yes.ran.at(-1) === "claude", yes.ran);
const same = make({ yes: false, hosts: { claude: "a.example", opencode: "a.example" } });
await same.run();
say("P4 the same host needs no second yes", same.ran.join() === "claude,opencode:own", same.ran);
const both = make({ yes: true, second: fail("HTTP 529 overloaded") });
const r5 = await both.run();
say("P5 a stand-by that is down too ends with none available", r5.exit === 1 && both.recs.at(-1).to === null && both.recs.at(-1).from === "opencode", both.recs);
const listed = (o: { yes: boolean; hosts?: Record<string, string> }) => { // the policy file lists m1 then m2; m1 answers 429
  const ran: string[] = [], recs: any[] = [], end = (m: string) => (m === "m1" ? fail("HTTP 429 retry-after: 60") : good);
  const s = withFailover({
    provider: "claude", env: {}, installed: () => true, now: () => 0, hostOfProvider: (p: string) => (p === "claude" ? "a.example" : "b.example"), saidYes: () => o.yes,
    base: { run: async (x: any) => (ran.push(`base:${x.model}`), end(x.model)) }, makeRunner: (p: string) => ({ run: async () => (ran.push(p), good) }),
    standIn: (stage: string, m = "m1") => (stage === "plan" ? null : { role: "build", from: m, to: m === "m1" ? "m2" : null }), endpointOf: (m: string) => o.hosts?.[m] ?? null,
    makeModelRunner: (m: string) => ({ run: async () => (ran.push(m), end(m)) }), onFailover: (r: any) => recs.push(r),
  });
  return { ran, recs, run: (stage: string, model = "m1") => s.run({ stage, model, signal: new AbortController().signal } as any) };
};
const own = listed({ yes: true });
await own.run("implement"); await own.run("fix"); await own.run("fix", "m2"); await own.run("plan", "m3");
say("P6 a second stage keeps to the model the person named, and one that did not stop is still asked", own.ran.join() === "base:m1,m2,m2,base:m2,base:m3" && own.recs[1].from_model === "m1" && own.recs[1].to_model === "m2" && own.recs[1].role === "build", [own.ran, own.recs]);
const held = listed({ yes: false, hosts: { m1: "a.example", m2: "c.example" } });
await held.run("implement"); await held.run("fix");
say("P7 a named model that waits for a yes never hands the code to another agent", held.ran.join() === "base:m1,base:m1" && held.recs.every((r) => r.to === null && r.waits_for_yes === "c.example"), [held.ran, held.recs]);
const resumed: string[] = [], clock = { now: 0 };
const kept = withFailover({
  provider: "claude", env: {}, installed: (p: string) => p === "opencode", now: () => clock.now, hostOfProvider: () => "a.example", sessionIdOf: () => "OC1", onFailover: () => {},
  base: { run: async (x: any) => (resumed.push(`claude ${x.resumeSessionId}`), clock.now ? good : fail("HTTP 429 retry-after: 60")) },
  makeRunner: (p: string) => ({ run: async (x: any) => (resumed.push(`${p} ${x.resumeSessionId}`), good) }),
});
const go = (resumeSessionId?: string) => kept.run({ stage: "fix", iterationId: "i", ...(resumeSessionId ? { resumeSessionId } : {}), signal: new AbortController().signal } as any);
await go("CC1"); await go("OC1"); clock.now = 61_000; await go("OC1"); await go("CC1");
say("P8 a session is resumed only by the provider that holds it", resumed.join() === "claude CC1,opencode undefined,opencode OC1,claude undefined,claude CC1", resumed);
const walk = (o: { down: string[]; hosts?: Record<string, string>; yes?: string[] }) => { // the list m1, m2, m3; the names in down answer 429
  const ran: string[] = [], recs: any[] = [], end = (m: string) => (ran.push(m), o.down.includes(m) ? fail("HTTP 429 retry-after: 60") : good), after: Record<string, string> = { m1: "m2", m2: "m3" };
  const s = withFailover({
    provider: "claude", env: {}, installed: (p: string) => p === "opencode", now: () => 0, hostOfProvider: (p: string) => (p === "claude" ? "a.example" : "b.example"), saidYes: (h: string) => (o.yes ?? []).includes(h),
    base: { run: async (x: any) => end(x.model) }, makeRunner: (p: string) => ({ run: async () => end(p) }), makeModelRunner: (m: string) => ({ run: async () => end(m) }),
    standIn: (_s: string, m = "m1") => ({ role: "build", from: m, to: after[m] ?? null }), endpointOf: (m: string) => o.hosts?.[m] ?? null, onFailover: (r: any) => recs.push(r),
  });
  return { ran, recs, run: () => s.run({ stage: "implement", model: "m1", signal: new AbortController().signal } as any) };
};
const w10 = walk({ down: ["m1", "m2"] }), r10 = await w10.run(); await w10.run();
say("P10 a stand-in that stops too hands over to the next one listed, and neither is asked again before its reset", r10.exit === 0 && w10.ran.join() === "m1,m2,m3,m3" && w10.recs[1].from_model === "m2" && w10.recs[1].to_model === "m3", [w10.ran, w10.recs]);
const w11 = walk({ down: ["m1"], hosts: { m1: "a.example", m2: "c.example", m3: "d.example" }, yes: ["d.example"] });
await w11.run();
say("P11 one that lacks a yes is passed over for the next one with a yes, and gets no code", w11.ran.join() === "m1,m3", [w11.ran, w11.recs]);
const w12 = walk({ down: ["m1", "m2", "m3", "opencode"], yes: ["b.example"] }), r12 = await w12.run(), once = w12.ran.join(); await w12.run();
say("P12 after the whole list the next agent with a yes is asked; each stand-in once until its reset, however many sessions follow", r12.exit === 1 && once === "m1,m2,m3,opencode" && w12.ran.filter((x) => x !== "m1").join() === "m2,m3,opencode" && w12.recs[3].to === null && w12.recs[3].stopped?.join() === "m1,m2,m3,opencode" && w12.recs[3].back_at === "1970-01-01T00:01:00.000Z", [w12.ran, w12.recs]);
const cannot = { exit: 1, killed: false, durationS: 0, markers: {}, stderrTail: "m2 runs only in a container, but none answered; start Docker. Nothing was run.", neverStarted: true };
const go15 = async (o: string[]) => { const ran: string[] = [], recs: any[] = []; const s = withFailover({
  provider: "claude", env: {}, installed: () => false, now: () => 0, base: { run: async () => (ran.push("m1"), fail("HTTP 429 retry-after: 60")) }, makeRunner: () => ({ run: async () => good }),
  makeModelRunner: (m: string) => ({ run: async () => (ran.push(m), m === "m2" ? cannot : o.includes(m) ? fail("HTTP 503") : good) }), standIn: (_s: string, m = "m1") => ({ role: "build", from: m, to: ({ m1: "m2", m2: "m3" } as any)[m] ?? null }), endpointOf: () => null, onFailover: (r: any) => recs.push(r) });
  return { r: await s.run({ stage: "implement", model: "m1", signal: new AbortController().signal } as any), ran, recs }; };
const a15 = await go15([]), b15 = await go15(["m3"]);
const { runResultOf, fourLines } = await import(`${root}/loki-ts/src/engine10/hold_labels.ts`), { render, summarize } = await import(`${root}/loki-ts/src/commands/run_status.ts`);
const endOf = (rec: any) => {
  const ev = [["run.started", null, { branch: "loki/r" }], ["session.started", "implement", {}], ["session.ended", "implement", { exit: "error" }], ["provider.failover", "implement", rec], ["stage.failed", "implement", { reason: "session exited 1" }], ["run.completed", null, { verdict: "FAILED", not_proven: [] }]]
    .map(([type, stage, data], i) => ({ v: 1, run: "r", seq: i + 1, ts: `2026-12-21T10:00:0${i}.000Z`, type, stage, data })) as any[];
  const r = runResultOf({ runId: "r", events: ev, receipt: null }), four = Object.fromEntries(fourLines(r)) as Record<string, string>;
  return { r, four, status: render(summarize("r", ev, "/nowhere", Date.parse("2026-12-21T10:01:00Z")), r) as string };
};
const { plainHold, holdBasis, holdItemId } = await import(`${root}/loki-ts/src/engine10/hold_labels.ts`), { renderHandoff } = await import(`${root}/loki-ts/src/util/run_summary.ts`);
const comparison = (detail: string, held = true) => {
  const kind = "no fail-then-pass test", verdict = "NOT_PROVEN", raw = "no test shown to fail on the base commit and pass on the change, by a check that counts: " + detail;
  const receipt = { verdict, not_proven: [raw], ...(held ? { held_by: [{kind, detail, cause:"change"}] } : {}) };
  const r = runResultOf({ runId:"r", events:[{type:"run.completed", data:{verdict}}] as any, receipt });
  const four = Object.fromEntries(fourLines(r)), plain = plainHold(raw, {verdict, heldByKinds:[kind]});
  const md = renderHandoff({runId:"r", outcome:verdict, task:"calculate", result:r, checks:[], notProven:[raw], failures:[], filesChanged:1, hunks:[], usd:null, elapsedS:null, interventions:null});
  return {r, four, plain, md};
};
const gap = comparison("No check tells this change from one that ignores the limit. Add a value where they differ. The change's own tests: test fails without the fix: yes (counts.test.ts)");
say("F4 a passing test that misses a limit reports the actual gap in the summary, status and handoff", gap.r.label === "NOT_PROVEN" && gap.r.who === "loki" && gap.r.left.length === 1 && gap.four.Left.includes("ignores the limit") && gap.four.Next.includes("expected result") && gap.plain.holds === "yes" && gap.plain.plain.includes("ignores the limit") && gap.md.includes("ignores the limit") && !/no test (was )?shown/i.test(gap.md), gap.four);
const otherGap = comparison("No check tells this change from one that rounds instead of truncating. Add a value where they differ.", false);
say("F5 the comparison reason also survives a legacy receipt without held_by", otherGap.r.label === "NOT_PROVEN" && otherGap.four.Left.includes("rounds instead of truncating") && otherGap.four.Next.includes("expected result"), otherGap.four);
const ordinaryGap = comparison("no assertion ran");
say("F6 an ordinary missing test keeps the existing explanation", ordinaryGap.r.label === "NOT_PROVEN" && /no test was shown/i.test(ordinaryGap.four.Left) && !ordinaryGap.four.Next.includes("expected result"), ordinaryGap.four);
const quote = comparison("test output: No check tells this change from one that ignores the limit. Add a value where they differ.");
say("F7 a quoted phrase in an unrelated failure cannot replace the actual explanation", !quote.four.Left.includes("ignores the limit") && !quote.four.Next.includes("expected result"), quote.four);
// a provider stop names the sign-in command of the run's own provider, and none for one that reads an API key. Plant: hold_labels.ts: always "claude auth login".
const signIn = (provider: string) => runResultOf({ runId: "r", events: [["run.started", { provider }], ["escalated", { stop: "fatal:auth" }], ["run.completed", { verdict: "FAILED" }]].map(([type, data], i) => ({ v: 1, run: "r", seq: i + 1, ts: `2026-12-21T10:00:0${i}.000Z`, type, stage: null, data })) as any[], receipt: null }).next;
const cmds = ["claude", "opencode", "codex"].map((p) => signIn(p).command);
say("F8 a provider stop names the run's own sign-in command", JSON.stringify(cmds) === JSON.stringify(["claude auth login", "opencode auth login", null]), cmds);
const { noOwnProofNotes } = await import(`${root}/loki-ts/src/engine10/proof_rerun.ts`);
const absent = noOwnProofNotes("issue", 0, null, {}, true, 1)[0]!, ownMissing = noOwnProofNotes("text", 1, null, {})[0]!;
const proofSummary = (detail: string, held = true, verdict = "NOT_PROVEN") => {
  const receipt = { verdict, not_proven: [detail], ...(held ? { held_by: [{kind:"open note", detail, cause:"loki", rule:"open choice the issue does not decide", question:"Is this right?"}] } : {}) };
  const r = runResultOf({ runId:"r", events:[{type:"run.completed", data:{verdict}}] as any, receipt, facts:{acceptance:[{line:"calculate",status:"met"}]} });
  return {r, four:Object.fromEntries(fourLines(r))};
};
const basis = holdBasis("open note", absent), missing = proofSummary(absent), left = missing.r.left[0];
say("F8 a missing independent script stays unproven even with a met row and a stale choice", basis.rule === "missing proof script" && !!basis.check && !basis.question && missing.r.label === "NOT_PROVEN" && missing.r.who === "loki" && left?.id === holdItemId(absent) && left.raw === absent && left.check === basis.check && !left.question && !missing.four.Done.includes("passed") && missing.four.Left.includes("independent") && missing.four.Next.includes("script"), missing);
const old = proofSummary(absent, false), text = proofSummary(ownMissing), plain = plainHold(absent, {verdict:"NOT_PROVEN",heldByKinds:["open note"]});
say("F9 legacy and text runs also name the missing script without claiming independent authorship for text", old.r.cause === "loki" && old.r.label === "NOT_PROVEN" && old.four.Left === missing.four.Left && text.r.label === "NOT_PROVEN" && text.four.Left.includes("script") && !text.four.Left.includes("independent") && plain.holds === "yes" && plain.kind === basis.rule, [old, text, plain]);
const choice = holdBasis("open note", "open choice the issue does not decide, picked by the run: currency");
say("F10 true choices, quoted text, failed verdicts and disclosures keep their meaning", !!choice.question && !choice.check && holdBasis("open note", "quote: " + absent).rule !== basis.rule && proofSummary(absent, true, "FAILED").r.label === "FAILED" && plainHold(absent, {verdict:"VERIFIED",heldByKinds:[]}).holds === "no", choice);
const e12 = endOf(w12.recs[3]);
say("P13 with none left the end names who stopped, says the work is kept and when to start again, in the result and in loki status", e12.four.Left!.includes("m1, m2, m3 and opencode stopped answering, and no other model was there to take over") && e12.four.Next!.includes("What was done so far is kept") && e12.four.Next!.includes("after 1970-01-01 00:01 UTC") && e12.status.includes(e12.four.Left!) && e12.status.includes(e12.four.Next!) && e12.r.left.length === 1, [e12.four, e12.status]);
const e15 = endOf(b15.recs.at(-1));
say("P15 a stand-in that cannot start is passed over, and the end says which one and why", a15.r.exit === 0 && a15.ran.join() === "m1,m2,m3" && b15.recs.at(-1).stopped.join() === "m1,m3" && e15.four.Left!.includes("m1 and m3 stopped answering, m2 could not start (m2 runs only in a container, but none answered), and no other model"), [a15.ran, b15.recs, e15.four]);
const e1 = endOf(held.recs[0]), e2 = endOf({ ...held.recs[0], to_model: "opencode", waits_for_yes: "opencode" }); // an agent whose host Loki cannot name
say("P14 a run that only lacks a yes names the host and the command that says it", e1.r.asks_host?.host === "c.example" && e1.four.Left!.includes("m2 needs a yes for c.example") && e1.r.next.command === "loki doctor --model m2 --yes-stand-in" && !e2.four.Left!.includes("for opencode") && e2.four.Next!.includes("the service opencode uses"), [e1.r, e2.four]);
const spent = (...types: [string, object][]) => summarize("r", [["run.started", { branch: "loki/r" }] as [string, object], ["cost", { usd: 1.5 }] as [string, object], ...types]
  .map(([type, data], i) => ({ v: 1, run: "r", seq: i + 1, ts: `2026-12-21T10:00:0${i}.000Z`, type, stage: type === "cost" ? "implement" : null, data })) as any[], "/nowhere", Date.parse("2026-12-21T10:01:00Z"));
const unknown: [string, object] = ["run.completed", { verdict: "FAILED", not_proven: [], cost_usd: null }];
const lost = spent(unknown), live = spent(), again = spent(unknown, ["run.resumed", {}]);
say("S1 a run whose total was recorded as unknown shows no figure; a live or resumed run shows its spend so far, and status names the run folder", lost.cost_usd === null && lost.usd_so_far === null && lost.usd_projected === null && render(lost).includes("cost not recorded") && !render(lost).includes("$") && live.usd_so_far === 1.5 && again.usd_so_far === 1.5 && lost.run_dir === "/nowhere/r", [lost, live.usd_so_far, again.usd_so_far]);
const { loopEnded } = await import(`${root}/loki-ts/src/runner/retry_class.ts`);
say("P9 a turn the loop ended itself is not a failed resume", loopEnded({ stderrTail: "x\nstuck: one call repeated" }) && !loopEnded({ stderrTail: "no conversation found" }));
TS
out="$(PROBE_ROOT="$ROOT" bun "$T/probe.ts" 2>&1)" || bad "probe crashed: $out"
while IFS= read -r l; do
    case "$l" in PASS*) ok "${l#PASS }" ;; FAIL*) bad "${l#FAIL }" ;; esac
done <<<"$out"
[ "$(grep -c '^PASS\|^FAIL' <<<"$out")" = 26 ] || bad "expected 26 legs: $out"
# F1 (engine10/failures.ts): pytest parameters that hold a space keep their own test id, so a new failure is not taken for one the base already had.
cat > "$T/pyid.ts" <<'TS'
const f = await import(`${process.env.PROBE_ROOT!}/loki-ts/src/engine10/failures.ts`);
const red = (p: string): string => `FAILED t.py::test_x[${p}] - assert 1`, ids = f.failIds(`${red("hello world")}\n${red("hello there")}\n2 failed in 1s`);
const ok = ids.join("|") === "t.py::test_x[hello world]|t.py::test_x[hello there]" && f.sameFailures(red("hello there"), red("hello world"), ["t.py::test_x[hello there]"]).same === false;
const two = ["t.py::test_new", "t.py::test_x[cat a.js > out]"], group = "FAILED t.py::test_x[1]@g - assert x == [1]\n1 failed in 1s";
const stopped = "ERROR t.py::test_x[a - b] - ConnectionRefusedError: [Errno 111] Connection refused\n1 error in 1s";
const more = f.comparableIds(two).length === 2 && f.failIds(group).join("|") === "t.py::test_x[1]@g" && f.unstartedSignature(stopped) !== null;
console.log(ok && more ? "PASS F1 pytest parameters with a space keep their own id" : `FAIL F1 pytest parameters with a space keep their own id ${JSON.stringify(ids)}`);
TS
out="$(PROBE_ROOT="$ROOT" bun "$T/pyid.ts" 2>&1)" || bad "pytest id probe crashed: $out"
case "$out" in PASS*) ok "${out#PASS }" ;; *) bad "${out#FAIL }" ;; esac
finish
