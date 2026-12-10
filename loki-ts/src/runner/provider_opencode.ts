// opencode provider for the Bun runner and engine10 (mirrors providers/opencode.sh).
//   opencode run --auto [-m provider/model] [LOKI_OPENCODE_FLAGS...] <prompt>
// Verified flags (opencode 1.18.9): `run` takes the prompt positionally,
// --auto auto-approves permissions, -m takes "provider/model". Claude stays the
// default provider; this is an additive route. Cost is not measured and kill
// blocking is not enforced (the engine10 seal records both as NOT PROVEN).
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { filesAtRef, instructionRef } from "../e10ext/knowledge_facts.ts";
import { stripInvisible } from "../util/redact.ts";
import { run as shellRun } from "../util/shell.ts";
import { effortArgv } from "../providers/model_routes.ts";
import { GUIDANCE_BASE_NOTE, GUIDANCE_FILE_CAP, GUIDANCE_LEAD, PROVIDER_COMMIT_HYGIENE } from "./providers.ts";
import type { ProviderInvocation, ProviderInvoker, ProviderResult } from "./types.ts";

export const OPENCODE_CAPABILITIES = {
  subagents: false,
  parallel: false,
  taskTool: false,
  mcp: true,
  maxParallel: 1,
  degraded: false,
  costMeasured: false,
  killBlockingEnforced: false,
} as const;

/** Pure argv builder so the invocation shape is unit-testable without spawning. */
export function buildOpencodeArgv(prompt: string, env: Record<string, string | undefined> = process.env): string[] {
  const cliOverride = env["LOKI_OPENCODE_CLI"];
  const cli = cliOverride && cliOverride.length > 0 ? cliOverride : "opencode";
  const argv: string[] = [cli, "run", "--auto"];
  // Provider-scoped model only: opencode ids are "provider/model"; the global tier vars carry Claude aliases.
  const model = (env["LOKI_OPENCODE_MODEL"] ?? "").trim();
  if (model.length > 0) argv.push("-m", model);
  argv.push(...effortArgv("opencode", model, "development", env)); // LOKI_EFFORT -> --variant (catalog-clamped)
  for (const tok of (env["LOKI_OPENCODE_FLAGS"] ?? "").split(/\s+/)) if (tok.length > 0) argv.push(tok);
  argv.push(`${PROVIDER_COMMIT_HYGIENE}\n\n${prompt}`);
  return argv;
}

/** READ PATH (ADR-0007 section 5): opencode reads AGENTS.md and CLAUDE.md from its working folder itself, which Loki does not control. When the work
 *  branch's copy differs from the default branch's at the run's base (added, changed or removed there), the base copies ride at the front of the prompt
 *  as the authoritative text, with one line saying the work branch's files are unreviewed data. "" when they match or outside a repository: no change. */
export function opencodeBaseGuidance(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const ref = instructionRef(cwd, env); if (!ref) return "";
    const names = ["AGENTS.md", "CLAUDE.md"], base = new Map(filesAtRef(cwd, ref, names).map((f) => [f.path, f.text]));
    const tree = (n: string): string | undefined => { try { const p = resolve(cwd, n); return lstatSync(p).isFile() ? stripInvisible(readFileSync(p, "utf8")) : undefined; } catch { return undefined; } };
    if (names.every((n) => (base.get(n) ?? "").trim() === (tree(n) ?? "").trim())) return "";
    const parts = names.flatMap((n) => { const t = base.get(n); if (t === undefined || !t.trim()) return []; const c = t.slice(0, GUIDANCE_FILE_CAP).replace(/<\/repository-instructions/gi, "</repository-instructions_"); return [`<repository-instructions file="${n}">\n${c}${t.length > GUIDANCE_FILE_CAP ? `\n[cut at ${GUIDANCE_FILE_CAP} characters]` : ""}\n</repository-instructions>`]; });
    return `${GUIDANCE_LEAD}\n${GUIDANCE_BASE_NOTE}${parts.length ? "" : " The default branch has none of these files at the base commit."}\n${parts.join("\n")}\n\n`;
  } catch { return ""; }
}

export function opencodeProvider(): ProviderInvoker {
  return {
    async invoke(call: ProviderInvocation): Promise<ProviderResult> {
      const r = await shellRun(buildOpencodeArgv(opencodeBaseGuidance(call.cwd) + call.prompt), { cwd: call.cwd });
      mkdirSync(dirname(call.iterationOutputPath), { recursive: true });
      await Bun.write(call.iterationOutputPath, r.stderr.length > 0 ? `${r.stderr}\n${r.stdout}` : r.stdout);
      return { exitCode: r.exitCode, capturedOutputPath: call.iterationOutputPath };
    },
  };
}
