import "./home-guard.ts";
// Outside results against hold kinds (metrics/improve_causes.ts), run by tests/min/learn-from-runs.sh. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no fixture seeds outside results against hold kinds. No model, no network. HOME must be a throwaway directory. Usage: bun contradicted-holds.ts <temp dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const TMP = process.argv[2]!, ROOT = resolve(import.meta.dir, "../../..");
const src = (p: string) => join(ROOT, "loki-ts/src", p);
const causes = await import(src("metrics/improve_causes.ts"));
const { holdKindsOf } = await import(src("metrics/blame.ts"));
const { SupervisorLog } = await import(src("engine10/supervisor.ts"));
const { readEvents } = await import(src("engine10/events.ts"));
const { receiptSha256 } = await import(src("engine10/stages/seal.ts"));
const { pubkeysFromEnv } = await import(join(ROOT, "packages/control-plane/src/server/integrity.ts"));
(await import(src("util/receipt_signer.ts"))).loadSigningKey(true); // the throwaway HOME gets a key, so the log is sealed as a run's is

const leg = async (name: string, f: () => void) => { try { f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

const row = (run: string, kind: string, outside: "right" | "wrong") => ({ run, version: "1.0.0", label: "NOT_PROVEN", held_by: [{ kind, cause: "change" }], outside });
const seeded = [row("a", "open note", "right"), row("b", "open note", "right"), row("c", "verify not proven", "wrong"), row("d", "verify not proven", "wrong"), row("e", "open note", "wrong")];
const swapped = seeded.map((r) => ({ ...r, outside: r.outside === "right" ? "wrong" as const : "right" as const }));
await leg("rank: the kind accepted changes contradict is first, and swapped outside results change the order", () => {
  eq(causes.contradictedHolds(seeded)[0], { version: "1.0.0", kind: "open note", contradicted: 2, judged: 3, runs: ["a", "b"] }, "seeded");
  eq(causes.contradictedHolds(swapped)[0].kind, "verify not proven", "swapped");
  eq(causes.wrongHolds(seeded)[0], { version: "1.0.0", kind: "verify not proven", contradicted: 2, judged: 2, runs: ["c", "d"] }, "twin");
  eq(causes.contradictedHolds([{ ...seeded[0]!, label: "VERIFIED" }, { ...seeded[1]!, outside: null }]), [], "a VERIFIED or unjudged run is in no cut");
});

const receipt = { run_id: "r1", verdict: "NOT_PROVEN", held_by: [{ kind: "verify not proven", detail: "suite or check timed out: bun test", cause: "loki" }] };
const sha = receiptSha256(receipt);
const run = (name: string): string => {
  const dir = join(TMP, name); mkdirSync(dir, { recursive: true });
  const log = new SupervisorLog(join(dir, "events.jsonl"), "r1");
  log.append("run.started", null, {});
  log.append("session.started", "implement", { session_id: "s" });
  log.append("receipt.sealed", "seal", { receipt_sha256: sha, signed: true, verdict: "NOT_PROVEN", not_proven: [], held_by: receipt.held_by.map((h) => ({ kind: h.kind, cause: h.cause })) });
  log.checkpoint(sha);
  log.append("run.completed", null, { verdict: "NOT_PROVEN" });
  log.sealLog();
  return join(dir, "events.jsonl");
};
const view = (file: string, rc: unknown, outsideIntact = true) => causes.factsOf(readEvents(file), rc, { outsideIntact, pubkeyFor: pubkeysFromEnv() });
const broken = (v: any, w: string) => eq([v.trust, v.held_by, Object.values(v.facts).every((x) => x === null)], ["broken", null, true], w);
await leg("kinds: the events alone give the kinds the receipt gives", () => {
  const ev = readEvents(run("kinds"));
  eq(holdKindsOf(ev, null), holdKindsOf(ev, receipt), "parity");
  eq(holdKindsOf(ev, null), ["verify not proven"], "kinds");
  const last = ev.findLast((e: any) => e.type === "receipt.sealed")!, late = (held_by: unknown[], more = {}) => [...ev, { ...last, seq: ev.length, data: { ...last.data, ...more, held_by } }];
  eq(holdKindsOf(late([{ kind: "open note", cause: "change" }]), receipt), ["verify not proven"], "a line added later names nothing over an intact receipt");
  eq(holdKindsOf(late([], { not_proven: ["no tests executed"] }), null), ["no tests executed"], "an empty list below VERIFIED reads the not proven lines");
});
await leg("trust: sealed reads; a forged line after the seal, a swapped receipt and a broken outside chain read broken", () => {
  const file = run("trust"), good = view(file, receipt);
  eq([good.trust, good.held_by?.[0]?.kind, good.facts.fix_rounds], ["sealed", "verify not proven", 0], "sealed");
  eq([view(file, null).facts.stages_s, view(file, null).facts.unnamed_s], [null, null], "no receipt: the time split is unknown, never 0");
  broken(view(file, { ...receipt, verdict: "VERIFIED" }), "swapped receipt");
  broken(view(file, receipt, false), "outside chain");
  const forged = join(TMP, "trust", "forged.jsonl"), last = readEvents(file).at(-1)!;
  writeFileSync(forged, readFileSync(file, "utf8") + JSON.stringify({ ...last, seq: last.seq + 1, type: "fix.round", stage: "fix", data: { round: 1 } }) + "\n");
  broken(view(forged, receipt), "forged line");
});
