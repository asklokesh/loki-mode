import "../home-guard.ts";
// The suite's stand-in model as a process of its own, for one engine run on Loki's own loop: it adds multiply() to calc.ts and says it is done.
// Usage: bun model.ts <file its port is written to>
import { writeFileSync } from "node:fs";
import { startStandIn } from "../../../../loki-ts/scripts/standin_model.ts";

const ADD = "grep -q multiply calc.ts || printf 'export function multiply(a: number, b: number): number {\\n  return a * b;\\n}\\n' >> calc.ts";
const model = startStandIn();
model.play((a) => (a.results.length > 0 ? { say: "LOKI_DONE" } : { run: ADD }));
writeFileSync(process.argv[2]!, String(model.port));
setTimeout(() => process.exit(0), 170_000);
