// The one list of tools the Loki MCP server offers. server.json carries the same names (tests/min/mcp-server.sh compares the list a running server
// answers with to server.json and to docs/dev/mcp-capabilities.md), so a tool cannot be added or dropped in one place only.
import { type ToolDef } from "./contract.ts";
import { CODE_TOOLS } from "./tools_code.ts";
import { cpTools } from "./tools_cp.ts";
import { MAGIC_TOOLS } from "./tools_magic.ts";
import { MEMORY_TOOLS } from "./tools_memory.ts";
import { PROJECT_TOOLS } from "./tools_project.ts";
import { RUN_TOOLS } from "./tools_run.ts";

/** Every tool, in the order a client lists them. */
export function allTools(): readonly ToolDef[] {
  const tools = [...MEMORY_TOOLS, ...PROJECT_TOOLS, ...RUN_TOOLS, ...CODE_TOOLS, ...MAGIC_TOOLS, ...cpTools()];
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
