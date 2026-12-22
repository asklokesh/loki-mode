// The code tools: loki_graph_query (answers a codebase question from a graphify knowledge graph), and loki_code_search and loki_code_search_stats (semantic
// search over a ChromaDB index of the loki-mode code). Graph query shells out to `graphify`, which parses the code deterministically (no model, no network).
// Code search needs a running ChromaDB and the chromadb Python client, because the query text is embedded by that client; a small inline script does the
// call (arguments go in as JSON on stdin, never into the script text).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { run, type ShellResult } from "../util/shell.ts";
import { LokiToolError, validatePath, type ToolDef } from "./contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;
let readOnlyMode = false;
export const setCodeReadOnly = (on: boolean): void => { readOnlyMode = on; };
const chroma = (env: NodeJS.ProcessEnv = process.env): {
  host: string;
  port: number;
  collection: string;
} => ({
  host: env["LOKI_CHROMA_HOST"] || "localhost", port: Number.parseInt(env["LOKI_CHROMA_PORT"] ?? "", 10) || 8100, collection: env["LOKI_CHROMA_COLLECTION"] || "loki-codebase",
});
const hostIsLoopback = (env: NodeJS.ProcessEnv = process.env): boolean => ["", "localhost", "127.0.0.1", "::1"].includes((env["LOKI_CHROMA_HOST"] ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase());

// ---- Index freshness: the manifest tools/index-codebase.py writes ----
const manifestPath = (): string => join(REPO_ROOT, ".loki", "state", "code-index-manifest.json");

export function codeIndexStaleness(): {
  stale: boolean;
  stale_files: number;
} {
  let files: Rec;
  try {
    files = JSON.parse(readFileSync(manifestPath(), "utf8"))["files"];
  }
  catch {
    return { stale: false, stale_files: 0 };
  }
  if (!files || typeof files !== "object" || !Object.keys(files).length)
    return { stale: false, stale_files: 0 };
  let stale = 0;
  for (const [rel, entry] of Object.entries(files)) {
    try {
      const p = join(REPO_ROOT, rel);
      if (!existsSync(p) || statSync(p).mtimeMs / 1000 !== (entry as Rec)["mtime"])
        stale += 1;
    }
    catch {
      stale += 1;
    }
  }
  return { stale: stale > 0, stale_files: stale };
}

async function maybeAutoreindex(): Promise<void> {
  if (readOnlyMode || process.env["LOKI_CODE_INDEX_AUTOREINDEX"] !== "1" || !codeIndexStaleness().stale)
    return;
  try {
    await run(["python3", join(REPO_ROOT, "tools", "index-codebase.py"), "--changed"], { cwd: REPO_ROOT, timeoutMs: 300000 });
  }
  catch { /* best effort, never reaches the call */ }
}

// ---- The ChromaDB call ----
// The first line drops the current folder from the module path: it is the user's project, and a json.py or chromadb.py in it must not run here.
const CHROMA_PY = `
import sys; sys.path[:] = [p for p in sys.path if p not in ("", ".")]
import json
a = json.load(sys.stdin)
try:
    import chromadb
except ImportError:
    print(json.dumps({"no_client": True}))
    sys.exit(0)
try:
    from chromadb.config import Settings
    client = chromadb.HttpClient(host=a["host"], port=a["port"], settings=Settings(chroma_client_auth_provider=None, anonymized_telemetry=False))
    client.heartbeat()
    col = client.get_collection(name=a["collection"])
except Exception as e:
    print(json.dumps({"unavailable": str(e)}))
    sys.exit(0)
try:
    if a["op"] == "search":
        r = col.query(query_texts=[a["query"]], n_results=a["n"], where=a.get("where"), include=["documents", "metadatas", "distances"])
        print(json.dumps({"ids": r["ids"][0], "metadatas": r["metadatas"][0], "documents": r["documents"][0], "distances": r["distances"][0]}))
    else:
        count = col.count()
        metas = col.get(limit=count, include=["metadatas"])["metadatas"] if count else []
        print(json.dumps({"count": count, "metadatas": metas}))
except Exception as e:
    print(json.dumps({"failed": str(e)}))
`;
async function chromaCall(req: Rec): Promise<Rec> {
  let p: ShellResult;
  try {
    p = await run(["python3", "-c", CHROMA_PY], { input: JSON.stringify(req), timeoutMs: 60000 });
  }
  catch (e) {
    return { unavailable: (e as Error).message };
  }
  if (p.exitCode !== 0)
    return { unavailable: p.stderr.trim().slice(0, 200) || `python3 exited ${p.exitCode}` };
  try {
    return JSON.parse(p.stdout) as Rec;
  }
  catch {
    return { unavailable: "no answer from the ChromaDB client" };
  }
}

/** A missing Python client is not a stopped container: say which of the two it is. */
function needClient(r: Rec): void {
  if (r["no_client"])
    throw new LokiToolError("unavailable", "The chromadb Python client is not installed for the python3 on PATH", "Install it: python3 -m pip install 'chromadb>=1.5.9,<2.0.0'");
}
const REINDEX = "python3 tools/index-codebase.py --reset";
const startHint = "docker start loki-chroma";
const codeSearch: ToolDef = {
  name: "loki_code_search",
  description: "Search the loki-mode codebase semantically.\nUse it when you know what the code does but not its name, because it ranks by meaning. Do not use it for relationship questions across files (use loki_graph_query), for exact names (use lsp_workspace_symbols) or to check index health (use loki_code_search_stats). Returns file paths, line numbers and code snippets ranked by relevance. Needs ChromaDB running (docker start loki-chroma).",
  params: [
    { name: "query", type: "string", required: true, description: "Natural language search query (e.g. \"rate limit detection\", \"how does the council vote\")" },
    { name: "n_results", type: "integer", default: 10, description: "Number of results to return (default 10, max 30)" },
    { name: "language", type: "string", nullable: true, description: "Filter by language: shell, python, markdown" },
    { name: "file_filter", type: "string", nullable: true, description: "Filter by file path substring (e.g. autonomy/, dashboard/)" },
    { name: "type_filter", type: "string", nullable: true, description: "Filter by chunk type: function, class, header, section, file" },
  ],
  untrusted: ["results"],
  readOnly: true,
  log: ["query", "n_results", "language", "file_filter", "type_filter"],
  run: async (a) => {
    await maybeAutoreindex();
    const staleness = codeIndexStaleness();
    if (readOnlyMode && !hostIsLoopback())
      throw new LokiToolError("forbidden", "read-only mode: code search refuses a non-loopback LOKI_CHROMA_HOST", "Set LOKI_CHROMA_HOST to localhost or unset it.");
    const n = Math.min(Math.max(1, Number(a["n_results"])), 30);
    const clauses: Rec[] = [];
    if (a["language"])
      clauses.push({ language: a["language"] });
    if (a["type_filter"])
      clauses.push({ type: a["type_filter"] });
    const where = clauses.length === 1 ? clauses[0] : clauses.length > 1 ? { $and: clauses } : null;
    const r = await chromaCall({ op: "search", ...chroma(), query: a["query"], n, where });
    needClient(r);
    if (r["unavailable"] !== undefined)
      throw new LokiToolError("unavailable", `ChromaDB not available. Start it with: ${startHint}`, `Re-index with: ${REINDEX}`);
    if (r["failed"] !== undefined)
      throw new LokiToolError("chroma_query_error", "Code search failed", "Ensure ChromaDB is running: docker start loki-chroma");
    const out: Rec[] = [];
    for (let i = 0; i < (r["ids"] ?? []).length; i++) {
      const meta: Rec = r["metadatas"][i] ?? {};
      const doc: string = r["documents"][i] ?? "";
      const dist: number = r["distances"][i];
      if (a["file_filter"] && !String(meta["file"] ?? "").includes(String(a["file_filter"])))
        continue; // the where filter has no substring match
      out.push({ file: meta["file"] ?? "", line: meta["line"] ?? 0, name: meta["name"] ?? "", type: meta["type"] ?? "", language: meta["language"] ?? "", relevance: Math.round(Math.max(0, 1 - dist / 2) * 10000) / 10000, preview: doc.length > 500 ? `${doc.slice(0, 500)}...` : doc });
    }
    return { query: a["query"], results: out, total: out.length, stale: staleness.stale, stale_files: staleness.stale_files };
  },
};

const codeSearchStats: ToolDef = {
  name: "loki_code_search_stats",
  description: "Get statistics about the code search index.\nUse it to confirm the code search index exists and is up to date before trusting results. Do not use it to search code (use loki_code_search); it returns counts only: total chunks, files indexed, breakdown by language and type.",
  params: [],
  trusted: true,
  run: async () => {
    const staleness = codeIndexStaleness();
    const r = await chromaCall({ op: "stats", ...chroma() });
    needClient(r);
    if (r["unavailable"] !== undefined)
      throw new LokiToolError("unavailable", "ChromaDB not available", `Start it with: ${startHint}`);
    if (r["failed"] !== undefined)
      throw new LokiToolError("chroma_stats_error", "Index unavailable", startHint);
    const langs: Rec = {};
    const types: Rec = {};
    const files = new Set<string>();
    for (const m of (r["metadatas"] ?? []) as Rec[]) {
      const l = m["language"] ?? "unknown";
      const t = m["type"] ?? "unknown";
      langs[l] = (langs[l] ?? 0) + 1;
      types[t] = (types[t] ?? 0) + 1;
      files.add(m["file"] ?? "");
    }
    return { total_chunks: r["count"], unique_files: files.size, by_language: langs, by_type: types, reindex_command: REINDEX, stale: staleness.stale, stale_files: staleness.stale_files };
  },
};

const graphQuery: ToolDef = {
  name: "loki_graph_query",
  description: "Answer a codebase question from a knowledge graph instead of reading files.\nUse it for questions about structure and relationships, such as what calls what or what depends on what, without reading files. Do not use it to find code by meaning (use loki_code_search) or for exact symbol lookups (use lsp_workspace_symbols). It needs a graph built by graphify (`graphify <path>`, deterministic AST parsing with no model and no network); the answer carries exact file:line citations and a provenance label on every edge (EXTRACTED, INFERRED or AMBIGUOUS). With no graph it returns a hint to build one, never a guess. Returns {ok, answer, tokens_estimate, budget, source} or {ok: false, hint}.",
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
    if (!Bun.which("graphify"))
      return { ok: false, hint: "graphify is not installed on PATH" };
    const p = await run(["graphify", "query", String(a["question"]), "--budget", String(a["budget"])], { cwd: path, timeoutMs: 120000 });
    if (p.timedOut)
      return { ok: false, error: "graphify query timed out after 120s" };
    const out = p.stdout.trim();
    if (p.exitCode !== 0 || !out)
      return { ok: false, hint: (p.stderr.trim() || "graphify query returned nothing").slice(0, 400) };
    // An ESTIMATE, labelled as one: bytes over 4, not a tokenizer count.
    return { ok: true, answer: out, tokens_estimate: Math.floor(Buffer.byteLength(out, "utf8") / 4), budget: a["budget"], source: "graphify knowledge graph (deterministic AST, no LLM)" };
  },
};

export const CODE_TOOLS: readonly ToolDef[] = [codeSearch, codeSearchStats, graphQuery];
