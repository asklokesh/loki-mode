// Guard cases for loki-ts/src/transform/region.ts: a region that is or may be production is never run in, and a case that differs or did not run is
// never "equal", and the reasons hold no recorded value or error text. Run as: bun tests/min/fixtures/estate-region.ts <repo root> <work dir>. It prints "OK <leg>" or "NO <leg>".
import "./home-guard.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RegionRunner } from "../../../loki-ts/src/transform/region.ts";

const [root, work] = process.argv.slice(2);
if (!root || !work) throw new Error("usage: estate-region.ts <repo root> <work dir>");
const { compareInRegion, standInRegion } = (await import(join(resolve(root), "loki-ts/src/transform/region.ts"))) as typeof import("../../../loki-ts/src/transform/region.ts");

let failed = 0;
const leg = (ok: boolean, name: string): void => {
  if (!ok) failed++;
  console.log(`${ok ? "OK" : "NO"} ${name}`);
};
const line = (id: string, v: string): string => JSON.stringify({ case: id, got: { return: { t: "text", v } } });
const cases = [{ case: "a" }, { case: "b" }];
const same = [line("a", "1"), line("b", "2")];

/** A stand-in from these lines, and the sides it was asked to run, in order. */
function region(name: string, production: unknown, old: string[], next: string[]): { runner: RegionRunner; ran: string[] } {
  const dir = join(resolve(work!), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "region.json"), JSON.stringify({ name, production }));
  writeFileSync(join(dir, "old.jsonl"), old.join("\n"));
  writeFileSync(join(dir, "new.jsonl"), next.join("\n"));
  const inner = standInRegion(dir);
  const ran: string[] = [];
  return { ran, runner: { ...inner, run: (side, list) => (ran.push(side), inner.run(side, list)) } };
}

const good = region("equal", false, same, same);
const g = await compareInRegion(good.runner, cases);
leg(g.equal && g.compared === 2 && good.ran.join() === "old,new", "the same results are equal, old then new, once each");

for (const [name, production] of [["production", true], ["unknown", null]] as const) {
  const r = region(name, production, same, same);
  const got = await compareInRegion(r.runner, cases);
  leg(!got.equal && got.compared === 0 && got.not_run.length === 2 && r.ran.length === 0, `production ${production} is refused before any run`);
}

const one = await compareInRegion(region("differs", false, same, [line("a", "1"), line("b", "3")]).runner, cases);
leg(!one.equal && one.differ.join() === "b" && one.compared === 2, "one case that differs is not equal");

for (const side of ["old", "new"] as const) {
  const r = region(`missing-${side}`, false, side === "old" ? [line("a", "1")] : same, side === "new" ? [line("a", "1")] : same);
  const got = await compareInRegion(r.runner, cases);
  leg(!got.equal && got.not_run.join() === "b" && got.compared === 1, `a case with no ${side} result is not run, and not equal`);
}

const none = await compareInRegion(region("none", false, [], []).runner, []);
leg(!none.equal && none.compared === 0 && none.reasons.length > 0, "zero cases are not equal");

const told = await compareInRegion(region("told", false, [line("a", "old-secret"), line("b", "2")], [line("a", "new-secret"), JSON.stringify({ case: "b", error: "error-secret" })]).runner, cases);
leg(told.differ.join() === "a" && told.not_run.join() === "b" && !JSON.stringify(told).includes("secret"), "a difference and an error are named without their text");

process.exit(failed ? 1 : 0);
