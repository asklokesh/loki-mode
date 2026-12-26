#!/usr/bin/env bash
# New file: no tests/min suite owns the fix brief's failure excerpt or the provider failover walk (model-gates.ts covers only the named stand-in).
# F1 to F3: failureExcerpt on output no pattern knows. P1 to P9: provider_failover.ts skips a down provider, walks the list, asks before a new host, keeps to the person's own list and to each provider's own session.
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
const { loopEnded } = await import(`${root}/loki-ts/src/runner/retry_class.ts`);
say("P9 a turn the loop ended itself is not a failed resume", loopEnded({ stderrTail: "x\nstuck: one call repeated" }) && !loopEnded({ stderrTail: "no conversation found" }));
TS
out="$(PROBE_ROOT="$ROOT" bun "$T/probe.ts" 2>&1)" || bad "probe crashed: $out"
while IFS= read -r l; do
    case "$l" in PASS*) ok "${l#PASS }" ;; FAIL*) bad "${l#FAIL }" ;; esac
done <<<"$out"
[ "$(grep -c '^PASS\|^FAIL' <<<"$out")" = 12 ] || bad "expected 12 legs: $out"
finish
