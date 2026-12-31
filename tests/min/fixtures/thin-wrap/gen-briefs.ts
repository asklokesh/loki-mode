import "../home-guard.ts";
// The implement briefs this lane pins (tests/min/context-pack.sh THIN-BRIEF cell 3). The .txt files beside this one were written from the 11.185.0 tree
// (origin/main 05ba77321) with `bun tests/min/fixtures/thin-wrap/gen-briefs.ts <out dir>`; the cell imports `briefs` and compares byte for byte. Every
// LOKI_ variable is cleared first (written again for 13.76.0: the loki_measure lines of 13.71.0 and the .loki-knowledge line of 13.76.0), so the text does not depend on the caller's environment.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
for (const k of Object.keys(process.env)) if (k.startsWith("LOKI_")) delete process.env[k];
const here = import.meta.dir, src = join(here, "..", "..", "..", "..", "loki-ts", "src");
const { buildImplementBrief } = await import(join(src, "engine10/stages/implement.ts"));
const cx = await import(join(src, "e10ext/context.ts")), ty = await import(join(src, "engine10/types.ts")), pf = await import(join(src, "features/issue_preflight.ts"));
export const task = readFileSync(join(here, "task.md"), "utf8"), card = "Server programs this repository needs that are not on PATH: none.";
// BARE-SESSION S0 (written from the unmodified d4de2714f tree): the thin route's first brief as implement.ts builds it (the quoted task and a preflight block, a
// two-line contract, the card line) and the same brief with no contract. Pinned so the split constants of the bare brief recompose to these bytes.
export const preflightIntake = { issue_preflight: { v: 1, issue: "acme/calc#7", calls: 3, seconds: 1, stop: null,
  freshness: [{ label: "VERIFIED", source: "git ls-files", text: "calc.ts exists on this base" }],
  thread: [{ label: "REPORTED", source: "issue comment", text: "multiply is missing" }],
  prior_art: [{ kind: "pr", label: "REPORTED", source: "gh pr list", number: 9, state: "OPEN", draft: false, author: "NONE", age_days: 2, review: "NONE", ci: "UNKNOWN", mergeable: "UNKNOWN", closes: "yes", found_by: ["closing link"], title: "Add multiply" }],
  unknown: [], coverage: [{ label: "UNKNOWN", source: "none", text: "no coverage data" }] } };
export const contractAsks = ["multiply(a, b) returns the product of a and b", "multiply is exported from calc.ts"];
export const quotedThin = (): string => [...ty.taskBlock(task), ...pf.preflightBriefBlock(preflightIntake)].join("\n\n");
export const briefs: Record<string, () => string> = {
  "brief-issue.txt": () => buildImplementBrief(task, null, [], "", cx.proveByRunningBlock("claude", "issue", {}, card), undefined, undefined, true),
  "brief-text.txt": () => buildImplementBrief(task, null, [], "", cx.proveByRunningBlock("claude", "text", { LOKI_E10_WORK_ROAD: "1" }, card), undefined, undefined, "text"),
  "brief-plan.txt": () => buildImplementBrief(task, "1. add multiply beside add in calc.ts", [], "", cx.proveByRunningBlock("claude", "issue", {}, card), undefined, undefined, true),
  "brief-thin.txt": () => cx.thinImplementBrief(quotedThin(), card, cx.contractBlock(contractAsks)),
  "brief-thin-nocontract.txt": () => cx.thinImplementBrief(quotedThin(), card, ""),
};
const out = import.meta.main ? process.argv[2] : undefined;
if (out) for (const [f, b] of Object.entries(briefs)) writeFileSync(join(out, f), b());
