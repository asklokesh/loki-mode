# MCP capability list (the 43 tools of `server.json`)

The Loki MCP server is TypeScript: `loki-ts/src/mcp/`, started by `loki mcp` over stdio (or loopback HTTP with `--transport http`). The language-server
proxy is a second server, `loki mcp lsp` (section at the end). `tests/min/mcp-server.sh` starts the server, lists its tools and checks that the list equals
`server.json` (`_meta` publisher-provided `tools`), this table and the code registry (`loki-ts/src/mcp/registry.ts`). Add a tool in all four places or the
test fails.

Read-only column: offered by `loki mcp --read-only` (the 20 tools of the former allowlist; every other tool is absent there).

| Tool | Group | Read-only | Backing | Port status |
|---|---|---|---|---|
| loki_memory_retrieve | memory | yes | files under .loki/memory (memory_store.ts) | kept |
| loki_memory_store_pattern | memory | no | files under .loki/memory | kept |
| loki_memory_capture_session_summary | memory | no | files under .loki/memory | kept |
| loki_consolidate_memory | memory | no | files under .loki/memory | kept |
| mem_search | memory | yes | files under .loki/memory | kept |
| mem_timeline | memory | yes | files under .loki/memory | kept |
| mem_get | memory | yes | files under .loki/memory | kept |
| loki_memory_redact | memory | no | Anthropic managed-agents memory stores (API key and LOKI_MANAGED_AGENTS and LOKI_MANAGED_MEMORY) | kept, outside system |
| loki_task_queue_list | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_task_queue_add | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_task_queue_update | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_state_get | project | yes | .loki/runs/<id>/events.jsonl of engine10 | kept |
| loki_metrics_efficiency | project | yes | .loki/metrics (tool-usage.jsonl, result-cost-*.json) | kept |
| loki_complete_task | project | no | .loki/signals/TASK_COMPLETION_CLAIMED and .loki/events.jsonl | kept, lead to decide (no reader) |
| loki_start_project | project | no | .loki/state/prd.md and project.json | kept |
| loki_project_status | project | yes | .loki/state/orchestrator.json, project.json, task-queue.json | kept |
| loki_agent_metrics | project | yes | .loki/metrics/efficiency and token-economics.json | kept, token_economics has no writer |
| loki_checkpoint_restore | project | no | .loki/state/checkpoints (runner/checkpoint.ts) | kept |
| loki_quality_report | project | yes | .loki/state/quality-gates.json, council-results.json, metrics/coverage.json | kept, council has no writer |
| loki_get_doc_coverage | project | yes | .loki/docs/docs-manifest.json (written by loki docs) | kept |
| loki_v10_run | run | no | bin/loki | kept |
| loki_v10_status | run | yes | .loki/runs/<id>/events.jsonl | kept |
| loki_v10_verify | run | no | bin/loki verify | kept |
| loki_seal_diff | run | no | bin/loki --seal-existing on a scratch clone | kept |
| loki_verify_fast | run | no | python3 autonomy/lib/fast_verify.py (kept until the 13.0 diet moves it) | kept |
| loki_code_search | code | yes | a ChromaDB container and the chromadb Python client (tools/index-codebase.py builds the index) | kept, outside system |
| loki_code_search_stats | code | no | a ChromaDB container and the chromadb Python client | kept, outside system |
| loki_graph_query | code | no | the graphify command and graphify-out/graph.json | kept |
| loki_magic_generate | magic | no | loki magic generate (bash command, Python magic/ package) | kept |
| loki_magic_list | magic | no | .loki/magic/registry.json | kept |
| loki_magic_get | magic | no | .loki/magic/registry.json | kept |
| loki_magic_update | magic | no | loki magic update | kept |
| loki_magic_debate | magic | no | loki magic debate | kept |
| loki_magic_tokens_extract | magic | no | the project's css, scss, tsx and jsx files | kept |
| loki_magic_stats | magic | no | .loki/magic/registry.json | kept |
| cp_runs_search | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_run_get | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_run_events | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_run_artifact | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_runs_compare | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_stats | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_cost | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |
| cp_repos_list | control plane | yes | the Hub read API (LOKI_CONTROL_URL) | kept |

## Where the backing is gone or outside Loki (for the lead to decide)

These tools are ported, so the count stays 43, but what stands behind them is thin. Each line names the command that shows it.

1. `loki_task_queue_list`, `loki_task_queue_add`, `loki_task_queue_update` and the `loki://queue/pending` resource read and write `.loki/state/task-queue.json`.
   `grep -rIl "task-queue.json" loki-ts/src autonomy packages/control-plane/src tools scripts providers` finds only these tools (`loki-ts/src/mcp/tools_project.ts`):
   the engine, the commands and the Hub keep no such queue (`loki queue` holds issue refs in another store). A client can use them as a scratch task list; nothing else acts on it.
2. `loki_complete_task` writes `.loki/signals/TASK_COMPLETION_CLAIMED` and one line in `.loki/events.jsonl`. The same grep for `TASK_COMPLETION_CLAIMED` finds no reader:
   the loop that stopped on this signal was removed with the legacy loop.
3. `loki_quality_report` field `council` reads `.loki/state/council-results.json`: no writer exists (`grep -rIl council-results ...` finds only the tool); the `loki council` command is removed. `gates` is written by `autonomy/hooks/quality-gate.sh`.
4. `loki_agent_metrics` field `token_economics` reads `.loki/metrics/token-economics.json`: no writer exists.
5. `loki_code_search` and `loki_code_search_stats` need a ChromaDB container (`docker start loki-chroma`), the `chromadb` Python client (it embeds the query text) and an index built by `tools/index-codebase.py`, which indexes the loki-mode repository only.
   They cannot be proven without that container. PLAN-FINAL section 5 keeps the vector path "only if test D shows it wins".
6. `loki_memory_redact` needs a real API key and a managed-memory store; it is tested with a stand-in client only.
7. `loki_magic_generate`, `loki_magic_update` and `loki_magic_debate` run `loki magic`, a bash command on the Python `magic/` package (class HIDE, "Legacy UI generator" in the registry). `loki_magic_tokens_extract`, `_list`, `_get` and `_stats` are TypeScript and need no Python.

## Where the TypeScript tool differs from the Python one

- Memory retrieval is the keyword path, as the Python tools always ran it (they never turned embeddings on). Per-namespace stores and the cross-project index are not carried.
  `LOKI_MEMORY_BASE_PATH` (one store for the repositories of an app) is honored, as `memory/storage.py` does.
  The files written are the same ones (`episodic/<date>/task-<id>.json`, `semantic/patterns.json`, `skills/*.json`, `index.json`, `timeline.json`), so either side reads the other's store.
- `mem_timeline` reads `phase` and `goal` from the episode's `context` when the top level has none (the Python tool returned null for both).
- `loki_magic_list` and `loki_magic_get` return the entries as objects (the Python tool returned the dataclass repr as a string).
  `loki_magic_update` and `loki_magic_debate` call `loki magic update --name N [--force]` and `loki magic debate N --rounds R`, the flags the command takes; `spec_update` and `personas` are refused with a plain error because the command has no such flag.
- `loki_memory_redact` takes a JavaScript regular expression (Python took `re` syntax); `\A` and `\Z`, which would match nothing, are refused.
- `loki_code_search` runs the `python3` on PATH. The Python server's own virtualenv (`.loki/mcp-venv`) and the Docker images had the `chromadb` client; neither has it now, so a user of code
  search installs it (`python3 -m pip install 'chromadb>=1.5.9,<2.0.0'`), and the tool says so when it is missing.
- `loki mcp --yes` and `--` (flags of the Python launcher) are accepted and do nothing, so an older client config still starts the server.
- `loki_start_project` extracts a PDF or DOCX spec in-process with the same extractor `loki start` uses (the Python tool ran `loki internal spec-text`).
- `loki_verify_fast` still runs `python3 autonomy/lib/fast_verify.py` (488 lines, also called by `autonomy/verify.sh`); it leaves with the 13.0 diet line.
- The HTTP transport is stateless: a server and transport per request, loopback only, `/mcp`, bearer token from `LOKI_MCP_AUTH_TOKEN`. A request whose Host or Origin is not a loopback name is refused with 403, so a web page cannot reach it.

## Language-server proxy (`loki mcp lsp`)

A second MCP server, name `loki-mode-lsp-proxy`, in `loki-ts/src/mcp/lsp.ts` and `lsp_server.ts`. It answers with the plain JSON of each tool (no result contract), as the
Python proxy did. What the Python proxy (`mcp/lsp_proxy.py`) did, and the leg of `tests/min/fixtures/mcp-lsp.ts` that covers it:

| Capability | Covered by |
|---|---|
| Seven tools with the Python names, argument names, defaults and required arguments: `lsp_find_references`, `lsp_go_to_definition`, `lsp_symbol_at_position`, `lsp_check_exists`, `lsp_get_diagnostics`, `lsp_workspace_symbols`, `lsp_find_definition_by_name` | the tool-shapes leg |
| References (with `include_declaration`), definition and hover come back as `{result, language}`; an unsupported file type and a language with no server answer `{error}` | the position-tools leg |
| `check_exists` with the `kind` filter (an unknown kind filters nothing), `workspace_symbols` limit (default 20, hard cap 100, 0 means 20), `find_definition_by_name` (first match, or `location: null`) | the workspace-symbols leg |
| Diagnostics: error and warning counts, at most 50 entries, one second of polling, an edited file re-synced with `didChange` so its old diagnostics are not returned | the diagnostics leg |
| Requests from many callers at once are matched to their own answers; writes to a server never interleave | the concurrency leg |
| The pid of each language server in `.loki/lsp/pids.json`, shut down (`shutdown`, `exit`, SIGTERM after 2 s, SIGKILL after 1 s more) and the file removed when the proxy stops | the pid leg |
| No language server on PATH: the proxy stays up and every tool says so | the no-server leg |
| `--write-diagnostics [--root R]`: the gate artifact `.loki/quality/lsp-diagnostics.json` for the changed files (HEAD~1..HEAD, else staged, else tracked), sorted, with only `file`, `severity` and `message`; no artifact (and a stale one removed) when nothing can be measured | the write-diagnostics leg |
| `--check-symbols [--root R]`: names on stdin, `{"available", "results"}` out, `null` for a name when no server answered | the check-symbols leg |
| `--transport http --port N`, loopback, bearer token from `LOKI_MCP_AUTH_TOKEN` | the http leg |

Languages and servers: `.ts .tsx` and `.js .jsx .mjs .cjs` typescript-language-server, `.py` pyright-langserver (else pylsp), `.go` gopls, `.rs` rust-analyzer, `.java` jdtls.
None of the real servers was run: the legs use a stand-in server (`tests/min/fixtures/fake-lsp.js`).

No caller of `--write-diagnostics` or `--check-symbols` exists in the tree today (`grep -rIn "write-diagnostics\|check-symbols" autonomy loki-ts/src scripts packages` finds nothing outside this proxy): the modes stay because the diagnostics gate artifact path is documented, and the lead can drop them.
