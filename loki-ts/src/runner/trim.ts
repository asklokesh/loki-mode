// S41-11: LOKI_E10_TRIM=1 rule-based trajectory trimming (flag), D41 item 2 / D42.
// A PostToolUse hook that shortens NEW tool results before they enter the
// transcript. It never rewrites history -- rewriting history would break the
// cache-stable prefix (D41) -- so it only acts on the result of the call it
// fires for. Card: docs/v10/SCORECARD-PLAN.md S41-11.
//
// Verified Agent SDK PostToolUse contract (loki-ts/node_modules/@anthropic-ai/
// claude-agent-sdk/sdk.d.ts and sdk-tools.d.ts, package.json version 0.3.283 /
// claudeCodeVersion 2.1.283):
//   - Replacement field: PostToolUseHookSpecificOutput.updatedToolOutput
//     (sdk.d.ts:2677) -- "Replaces the tool output before it is sent to the
//     model". NOT updatedMCPToolOutput (sdk.d.ts:2681, MCP-only).
//   - Tool name: PostToolUseHookInput.tool_name (sdk.d.ts:2656). tool_response
//     is typed `unknown` (sdk.d.ts:2658); its concrete shape for Bash is
//     BashOutput (sdk-tools.d.ts:3236: stdout, stderr, interrupted,
//     returnCodeInterpretation?, ...), for Read is FileReadOutput
//     (sdk-tools.d.ts:205: {type:"text", file:{content, numLines, ...}} |
//     {type:"image", ...}), for Grep is GrepOutput (sdk-tools.d.ts:3495:
//     {filenames, content?, numMatches?, ...}).
//   - Callback signature: HookCallback = (input, toolUseID, options) =>
//     Promise<HookJSONOutput> (sdk.d.ts:961).
//   - NO numeric exit code is exposed to PostToolUse hooks in this SDK
//     version: confirmed absent from BashOutput and from every hook-input
//     type in sdk.d.ts/sdk-tools.d.ts. "Exits nonzero" below is therefore
//     a failing command cannot be detected reliably (pytest and npm test
//     print failures to stdout with an empty stderr), so the Bash tail is
//     never halved: it stays 120 lines in both regimes. Only the head and the
//     threshold halve, which keeps a failing command's tail intact.
//     ponytail: upgrade to a real field the day BashOutput/PostToolUseHookInput
//     grows one.
//
// Every cut says what was left out and how to get the rest. The CLI (bundled
// 2.1.336) checks updatedToolOutput against the tool's output schema and uses
// the original when it does not match, so each notice goes into a string the
// schema already has: Bash stdout, Read file.content (the CLI numbers it like a
// file line), Grep content, or a last Grep filenames entry.
//
// Never returns an identity rewrite: hooks run in parallel on the ORIGINAL
// output, so an identity updatedToolOutput would last-write-wins clobber a
// sibling hook's real rewrite (sdk.d.ts:2671). An untrimmed call returns {}.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { maskOutbound } from "../util/redact.ts";
import { OWN_FOLDER_ENV } from "../util/withheld.ts";

/** Keeps a command's whole output and returns the file's path, or null when it could not be kept. */
export type KeepOutput = (text: string) => string | null;
/** The folder inside the run's own folder (.loki/runs/<id>), so it stays out of the commit and the patch and goes when the run folder goes. */
export const OUTPUT_DIR = "output";
/** The keeper of a building session (implement or fix), or null. Any other session may print what the builder must not read (the withheld tests, a proof), and
 *  its output is never put where the builder can read it. The text is masked before anything is written; the folder is 0700, each file 0600. */
export function outputKeeper(env: NodeJS.ProcessEnv = process.env): KeepOutput | null {
  const runDir = (env["LOKI_E10_RUN_DIR"] ?? "").trim(), stage = env["LOKI_E10_STAGE"];
  if (!isAbsolute(runDir) || (stage !== "implement" && stage !== "fix") || env[OWN_FOLDER_ENV]) return null;
  return (text) => {
    let file: string | null = null;
    try {
      const masked = maskOutbound(text), dir = join(runDir, OUTPUT_DIR);
      if (!lstatSync(runDir).isDirectory()) return null;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) return null; // a link would put it somewhere else
      const at = join(dir, `bash-${randomBytes(6).toString("hex")}.txt`);
      writeFileSync(at, "", { mode: 0o600, flag: "wx" });
      file = at;
      writeFileSync(at, masked);
      return at;
    } catch {
      if (file !== null) { try { rmSync(file, { force: true }); } catch { /* half a file nobody is told about */ } }
      return null;
    }
  };
}

export interface TrimPostToolUseInput {
  tool_name: string;
  tool_response: unknown;
}

export interface TrimResult {
  hookSpecificOutput?: {
    hookEventName: "PostToolUse";
    updatedToolOutput: unknown;
  };
}

// From this 1-indexed call number on, every limit below halves.
const HALVE_FROM_CALL = 25;

interface Limits {
  bashThreshold: number;
  bashHead: number;
  bashTail: number;
  readKeep: number;
  grepKeep: number;
}

const BASE_LIMITS: Limits = {
  bashThreshold: 200,
  bashHead: 40,
  bashTail: 120,
  readKeep: 400,
  grepKeep: 100,
};

function limitsForCall(callNumber: number): Limits {
  if (callNumber < HALVE_FROM_CALL) return BASE_LIMITS;
  return {
    bashThreshold: BASE_LIMITS.bashThreshold / 2,
    bashHead: BASE_LIMITS.bashHead / 2,
    bashTail: BASE_LIMITS.bashTail, // never halves, see the exit-code note above
    readKeep: BASE_LIMITS.readKeep / 2,
    grepKeep: BASE_LIMITS.grepKeep / 2,
  };
}

// One trailing newline ends the last line, it does not start another.
function splitLines(text: string): string[] {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

function trimBash(resp: Record<string, unknown>, limits: Limits, keep: KeepOutput | null): Record<string, unknown> | undefined {
  const stdout = resp["stdout"];
  if (typeof stdout !== "string") return undefined;
  const lines = splitLines(stdout);
  if (lines.length <= limits.bashThreshold) return undefined;
  const { bashHead: head, bashTail: tail } = limits;
  const kept = lines.length - head - tail;
  if (kept <= 0) return undefined;
  const at = resp["persistedOutputPath"] ? null : keep?.(stdout) ?? null; // with that field set, stdout may be only part of what was printed
  const rest = at ? `all of them, secrets masked, are in ${at}: Read it with offset and limit, or search it, instead of running the command again` : "rerun with a narrower filter to see them";
  return {
    ...resp,
    stdout: [...lines.slice(0, head), `[loki trimmed ${kept} of ${lines.length} lines; ${rest}]`, ...lines.slice(lines.length - tail)].join(
      "\n",
    ),
  };
}

function trimRead(resp: Record<string, unknown>, limits: Limits): Record<string, unknown> | undefined {
  if (resp["type"] !== "text") return undefined; // image reads are untouched
  const file = resp["file"];
  if (file === null || typeof file !== "object") return undefined;
  const f = file as Record<string, unknown>;
  const content = f["content"];
  if (typeof content !== "string") return undefined;
  const lines = splitLines(content);
  if (lines.length <= limits.readKeep) return undefined;
  const first = typeof f["startLine"] === "number" ? f["startLine"] : 1;
  const total = typeof f["totalLines"] === "number" ? f["totalLines"] : first - 1 + lines.length;
  const note = `[loki: lines ${first}-${first + limits.readKeep - 1} of ${total} shown; Read again with offset and limit]`;
  return {
    ...resp,
    file: { ...f, content: [...lines.slice(0, limits.readKeep), note].join("\n"), numLines: limits.readKeep },
  };
}

// Content and count results render `content`; the default mode renders `filenames`.
function trimGrep(resp: Record<string, unknown>, limits: Limits): Record<string, unknown> | undefined {
  const note = (shown: number, total: number, what: string): string =>
    `[loki: ${shown} of ${total} ${what} shown; narrow the pattern, path or glob to see the rest]`;
  const filenames = resp["filenames"];
  if (Array.isArray(filenames) && filenames.length > limits.grepKeep) {
    const kept = filenames.slice(0, limits.grepKeep);
    return { ...resp, filenames: [...kept, note(kept.length, filenames.length, "files")] };
  }
  const content = resp["content"];
  if (typeof content === "string") {
    const lines = splitLines(content);
    if (lines.length > limits.grepKeep) {
      const kept = lines.slice(0, limits.grepKeep);
      return { ...resp, content: [...kept, note(kept.length, lines.length, "lines")].join("\n") };
    }
  }
  return undefined;
}

// Pure rule application: given the PostToolUse input and this session's
// 1-indexed call number (every PostToolUse call counts, trimmable or not),
// returns the hook's JSON output. {} means "pass through unchanged". `keep`
// is called only for a Bash result that is shortened.
export function trimToolOutput(input: TrimPostToolUseInput, callNumber: number, keep: KeepOutput | null = null): TrimResult {
  const resp = input.tool_response;
  if (resp === null || typeof resp !== "object") return {};
  const r = resp as Record<string, unknown>;
  const limits = limitsForCall(callNumber);
  let trimmed: Record<string, unknown> | undefined;
  switch (input.tool_name) {
    case "Bash":
      trimmed = trimBash(r, limits, keep);
      break;
    case "Read":
      trimmed = trimRead(r, limits);
      break;
    case "Grep":
      trimmed = trimGrep(r, limits);
      break;
    default:
      return {};
  }
  if (!trimmed) return {};
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: trimmed } };
}

// Builds one PostToolUse hook callback with its own call counter, closed over
// per session/query() call (never module state -- concurrent sessions must
// not share a counter).
export function createTrimHook(keep: KeepOutput | null = outputKeeper()): (input: unknown) => Promise<TrimResult> {
  let callCount = 0;
  return async (input: unknown) => {
    callCount += 1;
    return trimToolOutput(input as TrimPostToolUseInput, callCount, keep);
  };
}
