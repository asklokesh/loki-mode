// What `loki review` takes (its registry row stays in cli/registry.ts, where the capability list check reads it).
// Type-only import with no file ending: no runtime cycle, and the Hub page compiles this file through registry.ts.
import type { CmdSpec, FlagSpec } from "../registry";

const JSON_FLAG: FlagSpec = { name: "--json", type: "bool", desc: "Machine-readable JSON output" };
const REPO_DIR: FlagSpec = { name: "--repo", type: "string", placeholder: "<dir>", desc: "Repository" };
const CASES_DIR: FlagSpec = { name: "--cases", type: "string", placeholder: "<dir>", desc: "Case folder" };

export const REVIEW_SUBCOMMANDS: CmdSpec[] = [
  { name: "queue", desc: "Open Loki PRs ranked by risk; low-risk passport-verified PRs marked ready", flags: [
    JSON_FLAG,
    { name: "--repo", type: "string", placeholder: "<owner/repo>", desc: "Repository" },
    { name: "--pubkey", type: "path", desc: "Trusted receipt public key" },
    { name: "--mark", type: "bool", desc: "Apply the loki-ready label" },
  ] },
  { name: "eval", desc: "Measure a reviewer on changes whose outcome is known: build cases from fix commits, run an arm, report recall and noise", subcommands: [
    { name: "build", desc: "Mine bug and healthy cases from the repository's fix commits", flags: [
      REPO_DIR,
      { name: "--out", type: "string", placeholder: "<dir>", desc: "Case folder" },
      { name: "--max", type: "string", placeholder: "<n>", desc: "Commits to read" },
      { name: "--healthy", type: "string", placeholder: "<n>", desc: "Healthy cases" },
    ] },
    { name: "run", desc: "Review every case N times with one arm (calls the reviewer model)", flags: [
      CASES_DIR,
      { name: "--arm", type: "string", placeholder: "<A|B>", desc: "A: Loki's reviewer prompt, B: a plain review prompt" },
      { name: "--runs", type: "string", placeholder: "<n>", desc: "Runs per case" },
      REPO_DIR,
      { name: "--out", type: "string", placeholder: "<dir>", desc: "Results folder" },
      { name: "--model", type: "string", placeholder: "<model>", desc: "Reviewer model" },
      { name: "--include-held", type: "bool", desc: "Also review held-back cases" },
    ] },
    { name: "report", desc: "Recall, noise, spread, cost and a grader sample from one or more results folders", flags: [
      JSON_FLAG,
      { name: "--results", type: "string", placeholder: "<dir>", desc: "Results folder (repeatable)" },
      { name: "--out", type: "string", placeholder: "<dir>", desc: "Report folder" },
      REPO_DIR,
    ] },
    { name: "propose", desc: "One case for each change of Loki that was taken back (no model call)", flags: [JSON_FLAG, REPO_DIR] },
    { name: "confirm", desc: "A person's yes to one case", positionals: [{ name: "id", type: "string" }], flags: [
      { name: "--bug", type: "string", placeholder: "<sentence>", desc: "The bug in one sentence" },
      { name: "--failure-type", type: "string", placeholder: "<text>", desc: "Kind of failure" },
      { name: "--stack", type: "string", placeholder: "<text>", desc: "Stack" },
      { name: "--risk", type: "string", placeholder: "<low|medium|high>", desc: "Risk" },
      { name: "--labeller", type: "string", placeholder: "<name>", desc: "Who labelled it" },
      REPO_DIR,
      CASES_DIR,
    ] },
    { name: "permit", desc: "A person's permission to use cases in review eval", positionals: [{ name: "id", type: "string" }], flags: [
      { name: "--all", type: "bool", desc: "Every case that states nothing" },
      { name: "--refuse", type: "bool", desc: "Take permission away" },
      REPO_DIR,
      CASES_DIR,
    ] },
  ] },
];
