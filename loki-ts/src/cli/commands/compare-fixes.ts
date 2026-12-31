// The `loki compare-fixes` registry row (cli/registry.ts puts it in REGISTRY). The command is features/compare_fixes.ts.
// Type-only import with no file ending: no runtime cycle, and the Hub page compiles this file through registry.ts.
import type { CmdSpec } from "../registry";

export const COMPARE_FIXES: CmdSpec = {
  name: "compare-fixes", cls: "HIDE", where: "bun",
  desc: "Compare two or more candidate fixes on one base commit with the same checks, each in a container with no network",
  reason: "No existing command compares fixes made outside one run",
  evidence: { cls: "code-only", basis: "New. It has not been run on a real pull request." },
  flags: [
    { name: "--repo", type: "string", placeholder: "<owner/name>", desc: "The repository" },
    { name: "--base", type: "string", placeholder: "<sha>", desc: "The base commit every candidate is compared on" },
    { name: "--check", type: "string", placeholder: "<cmd>", desc: "A check command; repeat for more" },
    { name: "--pr", type: "string", placeholder: "<n|url>", desc: "A candidate pull request; repeat" },
    { name: "--patch", type: "string", placeholder: "<file>", desc: "A candidate patch file; repeat" },
    { name: "--out", type: "path", desc: "Where compare.json and compare.md go" },
  ],
};
