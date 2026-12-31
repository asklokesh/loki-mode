// Prints generated command lists from the registry for scripts/generate-stale-zero.sh.
// Usage: bun loki-ts/scripts/gen-command-lists.ts inline|table|settings|settings-count|run-exits|pr-exits|verify-exits
//   settings        the text of docs/environment-variables.md, from SETTINGS
//   settings-count  how many distinct LOKI_ names the code reads, and how many of them are supported
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SETTINGS, renderSettingsPage, visibleCommands } from "../src/cli/registry.ts";

const ROOT = resolve(import.meta.dir, "../..");
/** Distinct LOKI_ names in the code the program ships (not tests, docs or built output). */
export function codeNames(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      if (["node_modules", "dist", ".git", "__pycache__", "drizzle", "tests"].includes(e)) continue;
      const p = join(dir, e);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 3_000_000 && /\.(ts|tsx|sh|py|js|mjs|json|yml|yaml)$|^loki$/.test(e)) for (const m of readFileSync(p, "utf8").matchAll(/LOKI_[A-Z0-9_]+/g)) found.add(m[0]);
    }
  };
  for (const d of ["autonomy", "bin", "scripts", "loki-ts/src", "providers", "dashboard", "packages/control-plane/src", "packages/control-plane/ui/src", "memory", "magic"]) {
    try { walk(join(ROOT, d)); } catch { /* a folder this install does not ship */ }
  }
  return found;
}

const mode = process.argv[2];
const cmds = visibleCommands();
if (mode === "inline") {
  console.log("Commands (generated from `loki-ts/src/cli/registry.ts`; full reference in `docs/CLI-REFERENCE.md`):");
  console.log("");
  console.log(cmds.map((c) => `\`${c.name}\``).join(", "));
} else if (mode === "table") {
  console.log("| Command | Description |");
  console.log("| --- | --- |");
  for (const c of cmds) {
    const aliases = (c.aliases ?? []).filter((a) => !a.startsWith("-"));
    const alias = aliases.length ? ` (alias: ${aliases.map((a) => `\`${a}\``).join(", ")})` : "";
    console.log(`| \`loki ${c.name}\`${alias} | ${c.desc.replace(/\|/g, "\\|")} |`);
    for (const s of c.subcommands ?? []) {
      const text = s.desc.replace(/\|/g, "\\|");
      const description = s.reference ? `[${text}](${s.reference})` : text;
      console.log(`| \`loki ${c.name} ${s.name}\` | ${description} |`);
    }
  }
} else if (mode === "run-exits") {
  const { exitCodeOf, EXIT } = await import("../src/engine10/output.ts");
  const next = {
    VERIFIED: "Check the signed result, target and merge policy for this head.",
    ALREADY_SATISFIED: "The behavior was already present. There may be no change to merge.",
    FAILED: "Inspect the failing check or event log before retrying.",
    BUDGET_STOP: "Review the time or cost limit before continuing.",
    BLOCKED: "Resolve the conflicting requirements.",
    STALLED: "The same failures remain after a fix. Investigate before retrying.",
    NOT_PROVEN: "Read what is left. A TESTED label also uses this code.",
    CANCELLED: "Inspect the last event and resume state. SIGTERM returns 143.",
  } satisfies Record<keyof typeof EXIT, string>;
  console.log("| Engine outcome | Default | Durable state | Next step |\n|---|---|---|---|");
  for (const k of Object.keys(EXIT) as (keyof typeof EXIT)[]) {
    console.log(`| ${k} | ${exitCodeOf(k, {})} | ${exitCodeOf(k, { LOKI_DURABLE_STATE: "1" })} | ${next[k]} |`);
  }
} else if (mode === "pr-exits") {
  const { PR_EXIT } = await import("../src/commands/verify_pr.ts");
  const next = {
    VERIFIED: ["VERIFIED", "Check the trusted failing example, head and target before using the result."],
    TESTED: ["TESTED", "The change's own tests distinguish the two revisions. Supply an independent example."],
    blocked: ["NOT PROVEN, blocked", "Correct the invocation or restore the sandbox and try again."],
    no_proof: ["NOT PROVEN, no proof", "Supply a trusted Check line or a test change."],
    not_proven: ["NOT PROVEN", "The checks ran and did not establish the change. Inspect both revisions."],
  } satisfies Record<keyof typeof PR_EXIT, [string, string]>;
  console.log("| Code | Result | Next step |\n|---|---|---|");
  for (const k of Object.keys(PR_EXIT) as (keyof typeof PR_EXIT)[]) console.log(`| ${PR_EXIT[k]} | ${next[k][0]} | ${next[k][1]} |`);
} else if (mode === "verify-exits") {
  const { EXIT } = await import("../src/verify/change.ts");
  const { FAST_EXIT } = await import("../src/verify/fast.ts");
  const { RECEIPT_EXIT } = await import("../src/engine10/verify_cmd.ts");
  function table<K extends string>(name: string, codes: Record<K, number>, meaning: Record<K, string>): void {
    console.log("### " + name + "\n\n| Code | Meaning |\n|---|---|");
    for (const k of Object.keys(codes) as K[]) console.log(`| ${codes[k]} | ${meaning[k]} |`);
  }
  table("Change verification", EXIT, {
    VERIFIED: "VERIFIED for the checked diff.",
    CONCERNS: "CONCERNS from a below-threshold finding, unresolved base or inconclusive evidence.",
    BLOCKED: "BLOCKED by a finding, or outside a Git repository.",
    ERROR: "No changes against the resolved base, or verification could not finish.",
    USAGE: "Unknown option, missing value or extra argument.",
  });
  console.log("");
  table("Run receipt verification", RECEIPT_EXIT, {
    VERIFIED: "The integrity and run outcome checks passed, or an unsigned receipt was explicitly accepted.",
    TAMPERED: "TAMPERED. Inspect the receipt, signed files and event log.",
    UNCHECKED: "UNCHECKED, including a named run with no receipt. Invalid receipt arguments also use this code.",
    UNSIGNED: "UNSIGNED and refused.",
    NOT_VERIFIED: "The run outcome or the required independent evidence did not qualify.",
    NO_RUNS: "No latest run exists for a receipt option without a target.",
  });
  console.log("");
  table("`loki verify --fast`", FAST_EXIT, {
    PASS: "PASS. Files were scanned with no blocking finding.",
    FAIL: "FAIL. At least one blocking finding.",
    NO_ROOT: "The scan root is missing or is not a directory.",
    INCONCLUSIVE: "INCONCLUSIVE. No files were scanned, or one could not be read.",
    USAGE: "Unsupported option or invalid arguments.",
  });
} else if (mode === "settings") {
  process.stdout.write(`${renderSettingsPage(codeNames().size)}\n`);
} else if (mode === "settings-count") {
  console.log(`LOKI_ names read by the code: ${codeNames().size}; supported: ${SETTINGS.length}`);
} else {
  console.error("usage: gen-command-lists.ts inline|table|settings|settings-count|run-exits|pr-exits|verify-exits");
  process.exit(64);
}
