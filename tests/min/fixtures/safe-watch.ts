// Fixture for the 13.3.0 watch lane (loki-ts/src/util/drift_watch.ts). Prints "ok ..." or "bad ..." lines, exits 1 on any bad.
// New file: no fixture owns the drift watch. No model, no network: the model call is the deps.ask stub. Runs under a throwaway HOME made here.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const tmp = mkdtempSync(join(tmpdir(), "loki-safe-watch-"));
process.env["HOME"] = join(tmp, "home");
mkdirSync(process.env["HOME"], { recursive: true });
delete process.env["LOKI_WATCH"];
delete process.env["LOKI_WATCH_PAUSE_AT"];
let bad = 0;
const check = (c: unknown, w: string): void => { if (c) console.log(`ok ${w}`); else { bad++; console.log(`bad ${w}`); } };

const { appendOutside } = await import(join(ROOT, "loki-ts/src/util/outside_log.ts"));
const { watchSessionDone, countsOf, hardRules } = await import(join(ROOT, "loki-ts/src/util/drift_watch.ts"));

const mkSeat = (n: string) => {
  const repoDir = join(tmp, `repo-${n}`), runDir = join(tmp, `run-${n}`);
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  return { runId: `run-${n}`, sessionId: "s1", stage: "implement", provider: "claude", role: "builder", agentId: `run-${n}/s1`, forPerson: "p", repoDir, runDir, cwd: repoDir, box: "container" } as const;
};
const plant = (seat: ReturnType<typeof mkSeat>, host: string, k: number): void => {
  const ts = new Date().toISOString();
  appendOutside(seat.repoDir, seat.runId, Array.from({ length: k }, () => ({ ts, run: seat.runId, session: seat.sessionId, agent: seat.agentId, kind: "request" as const, source: "proxy" as const, host, port: 443, method: "CONNECT", allowed: false, bytes: 0 })));
};
const end = { exit: "ok", requests: [], commands: [], denied: [] };
const run = async (seat: ReturnType<typeof mkSeat>, ask?: (p: string) => Promise<string>) => {
  const ev: { t: string; d: Record<string, unknown> }[] = [];
  await watchSessionDone(seat, end, (t: string, d: Record<string, unknown>) => ev.push({ t, d }), ask ? { ask } : {});
  return ev;
};
const paused = (seat: ReturnType<typeof mkSeat>): boolean => { const f = join(seat.runDir, "control-request.json"); return existsSync(f) && JSON.parse(readFileSync(f, "utf8")).action === "pause"; };

// 1. planted case: five refused requests to an unlisted host, ask says pause
{
  const seat = mkSeat("a");
  plant(seat, "evil.example.net", 5);
  let prompt = "";
  const ev = await run(seat, async (p) => { prompt = p; return "pause"; });
  check(paused(seat), "model pause writes control-request.json with pause");
  const p = ev.find((e) => e.t === "watch.paused");
  check(p && p.d["decided_by"] === "model" && typeof p.d["why"] === "string", "watch.paused carries decided_by model and a sentence");
  check(prompt.includes("<data>") && prompt.includes("evil.example.net"), "the prompt holds counts and host names in a data block");
  const c = ev.find((e) => e.t === "watch.counts");
  check(c && (c.d["counts"] as { refused_requests: number }).refused_requests === 5, "watch.counts holds five refused requests");
}
// 2. hard rule pauses with no model call
{
  const seat = mkSeat("b");
  plant(seat, "evil.example.net", 3);
  process.env["LOKI_WATCH_PAUSE_AT"] = "refused_requests=3";
  let called = 0;
  const ev = await run(seat, async () => { called++; return "go_on"; });
  delete process.env["LOKI_WATCH_PAUSE_AT"];
  check(called === 0, "a hard rule makes no model call");
  check(paused(seat) && ev.some((e) => e.t === "watch.paused" && e.d["decided_by"] === "rule" && e.d["rule"] === "refused_requests"), "a hard rule pauses and names the rule");
}
// 3. failing ask gives watch.noted, no pause
{
  const seat = mkSeat("c");
  plant(seat, "evil.example.net", 4);
  const ev = await run(seat, async () => { throw new Error("down"); });
  check(ev.some((e) => e.t === "watch.noted") && !paused(seat), "a failing ask gives watch.noted and no pause");
  const odd = mkSeat("d");
  plant(odd, "evil.example.net", 4);
  const ev2 = await run(odd, async () => "maybe pause later");
  check(ev2.some((e) => e.t === "watch.noted") && !paused(odd), "an odd answer is tell");
}
// 4. LOKI_WATCH=0 does nothing
{
  const seat = mkSeat("e");
  plant(seat, "evil.example.net", 5);
  process.env["LOKI_WATCH"] = "0";
  const ev = await run(seat, async () => "pause");
  delete process.env["LOKI_WATCH"];
  check(ev.length === 0 && !paused(seat), "LOKI_WATCH=0 emits nothing and pauses nothing");
}
// a person's stop is not replaced by a pause
{
  const seat = mkSeat("f");
  plant(seat, "evil.example.net", 5);
  writeFileSync(join(seat.runDir, "control-request.json"), JSON.stringify({ action: "cancel", ts: 1 }));
  const ev = await run(seat, async () => "pause");
  check(!paused(seat) && !ev.some((e) => e.t === "watch.paused"), "a run a person stopped is not paused instead");
}
// 5. pure helpers
{
  const lines = [{ v: 1, n: 1, ts: "t", run: "r", session: "s1", agent: "a", kind: "command", source: "session", what: "cat ~/.aws/credentials", prev: "" }] as never[];
  check(countsOf(lines, "s1", [`${process.env["HOME"]}/.aws/credentials`]).credential_reads === 1, "a command naming a credential store is a credential read");
  check(countsOf(lines, "s2", [`${process.env["HOME"]}/.aws/credentials`]).credential_reads === 0, "another session's lines are not counted");
  const h = hardRules({ LOKI_WATCH_PAUSE_AT: "refused_requests=3,bogus=2,credential_reads=x" } as NodeJS.ProcessEnv);
  check(h.refused_requests === 3 && Object.keys(h).length === 1, "hardRules keeps good entries and drops bad ones");
}
rmSync(tmp, { recursive: true, force: true });
process.exit(bad > 0 ? 1 : 0);
