// The code tool: loki_graph_query answers a codebase question from a graphify knowledge graph. It shells out to `graphify`, which parses the code
// deterministically (no model, no network).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../util/shell.ts";
import { validatePath, type ToolDef } from "./contract.ts";

// server.ts sets the mode for every tool group; the graph query only reads, so there is nothing to change here.
export const setCodeReadOnly = (_on: boolean): void => {};

const graphQuery: ToolDef = {
  name: "loki_graph_query",
  description: "Answer a codebase question from a knowledge graph instead of reading files.\nUse it for questions about structure and relationships, such as what calls what or what depends on what, without reading files. Do not use it for exact symbol lookups (use lsp_workspace_symbols). It needs a graph built by graphify (`graphify <path>`, deterministic AST parsing with no model and no network); the answer carries exact file:line citations and a provenance label on every edge (EXTRACTED, INFERRED or AMBIGUOUS). With no graph it returns a hint to build one, never a guess. Returns {ok, answer, tokens_estimate, budget, source} or {ok: false, hint}.",
  params: [
    { name: "question", type: "string", required: true, description: "Natural-language question about the codebase" },
    { name: "budget", type: "integer", default: 1500, description: "Cap the answer at roughly this many tokens" },
    { name: "path", type: "string", default: ".", description: "Repo root containing graphify-out/ (default: current directory)" },
  ],
  untrusted: ["answer"],
  log: ["question", "budget"],
  run: async (a) => {
    const path = validatePath(String(a["path"] || "."), ["."]);
    const graph = join(path, "graphify-out", "graph.json");
    if (!existsSync(graph))
      return { ok: false, hint: `no knowledge graph found at ${graph}. Build one first: \`graphify ${path}\` (deterministic AST parse, no LLM, no network).` };
    const tool = Bun.which("graphify", { PATH: process.env["PATH"] ?? "" });
    if (!tool)
      return { ok: false, hint: "graphify is not installed on PATH" };
    const p = await run([tool, "query", String(a["question"]), "--budget", String(a["budget"])], { cwd: path, timeoutMs: 120000 });
    if (p.timedOut)
      return { ok: false, error: "graphify query timed out after 120s" };
    const out = p.stdout.trim();
    if (p.exitCode !== 0) // a crash is an error to the caller, as the timeout is
      return { ok: false, error: (p.stderr.trim() || "graphify query failed").slice(0, 400) };
    if (!out)
      return { ok: false, hint: (p.stderr.trim() || "graphify query returned nothing").slice(0, 400) };
    // An ESTIMATE, labelled as one: bytes over 4, not a tokenizer count.
    return { ok: true, answer: out, tokens_estimate: Math.floor(Buffer.byteLength(out, "utf8") / 4), budget: a["budget"], source: "graphify knowledge graph (deterministic AST, no LLM)" };
  },
};

export const CODE_TOOLS: readonly ToolDef[] = [graphQuery];
