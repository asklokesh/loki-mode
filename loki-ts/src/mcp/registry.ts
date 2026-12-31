// The one list of tools the Loki MCP server offers. server.json carries the same names (tests/min/mcp-server.sh compares the list a running server
// answers with to server.json and to docs/dev/mcp-capabilities.md), so a tool cannot be added or dropped in one place only. A removed name stays listed
// and answers one line, so a client that lists and then calls it does not fail.
import { type ToolDef } from "./contract.ts";
import { CODE_TOOLS } from "./tools_code.ts";
import { cpTools } from "./tools_cp.ts";
import { MAGIC_TOOLS } from "./tools_magic.ts";
import { PROJECT_TOOLS } from "./tools_project.ts";
import { RUN_TOOLS } from "./tools_run.ts";
import { workTools } from "./tools_work.ts";

export const REMOVED_TOOL_LINE = "Removed: what Loki remembers about a repository is the folder .loki-knowledge/ in the checkout. Read and search it as files.";
const REMOVED_LINES: Readonly<Record<string, string>> = {
  loki_start_project: "Removed: it started nothing. Start a run with loki_v10_run.",
  loki_complete_task: "Removed: nothing read what it wrote. Read how a run ended with loki_v10_status.",
};
export const REMOVED_TOOLS = ["loki_memory_retrieve", "loki_memory_store_pattern", "loki_memory_capture_session_summary", "loki_consolidate_memory", "mem_search", "mem_timeline", "mem_get", "loki_memory_redact", "loki_start_project", "loki_complete_task"] as const;
const REMOVED_READ: ReadonlySet<string> = new Set(["loki_memory_retrieve", "mem_search", "mem_timeline", "mem_get"]);

const removedTools = (): ToolDef[] => REMOVED_TOOLS.map((name) => {
  const line = REMOVED_LINES[name] ?? REMOVED_TOOL_LINE;
  return { name, description: line, params: [], trusted: true, ...(REMOVED_READ.has(name) ? { readOnly: true as const } : {}), run: () => ({ removed: true, message: line }) };
});

/** Every tool, in the order a client lists them. */
export function allTools(): readonly ToolDef[] {
  const tools = [...removedTools(), ...PROJECT_TOOLS, ...RUN_TOOLS, ...CODE_TOOLS, ...MAGIC_TOOLS, ...cpTools(), ...workTools()];
  return unique(tools);
}

function unique(tools: readonly ToolDef[]): readonly ToolDef[] {
  const seen = new Set<string>();
  const out: ToolDef[] = [];
  for (const t of tools) {
    if (seen.has(t.name))
      throw new Error(`tool ${t.name} is registered twice`);
    seen.add(t.name);
    out.push(t);
  }
  for (const t of out)
    if (!t.trusted && !t.untrusted)
      throw new Error(`tool ${t.name} is not classified: give it untrusted keys (it returns stored or external text) or mark it trusted (a payload Loki computed)`);
  return out;
}

export const toolNames = (): string[] => allTools().map((t) => t.name);
