# MCP capability list (the 46 tools of `server.json`)

The Loki MCP server is TypeScript: `loki-ts/src/mcp/`, started by `loki mcp` over stdio (or loopback HTTP with `--transport http`). The language-server
proxy is a second server, `loki mcp lsp` (section at the end). `tests/min/mcp-server.sh` starts the server, lists its tools and checks that the list equals
`server.json` (`_meta` publisher-provided `tools`), this table and the code registry (`loki-ts/src/mcp/registry.ts`). Add a tool in all four places or the
test fails.

The table covers the writable stdio server. A read-only server or a server using an agent seat offers only the 21 tools marked yes in the read-only column. Loopback HTTP omits `loki_verify_pr`.

| Tool | Group | Read-only | Backing | Port status |
|---|---|---|---|---|
| loki_memory_retrieve | memory | yes | none: answers one line that names .loki-knowledge/ | removed, name kept |
| loki_memory_store_pattern | memory | no | none: answers one line that names .loki-knowledge/ | removed, name kept |
| loki_memory_capture_session_summary | memory | no | none: answers one line that names .loki-knowledge/ | removed, name kept |
| loki_consolidate_memory | memory | no | none: answers one line that names .loki-knowledge/ | removed, name kept |
| mem_search | memory | yes | none: answers one line that names .loki-knowledge/ | removed, name kept |
| mem_timeline | memory | yes | none: answers one line that names .loki-knowledge/ | removed, name kept |
| mem_get | memory | yes | none: answers one line that names .loki-knowledge/ | removed, name kept |
| loki_memory_redact | memory | no | none: answers one line that names .loki-knowledge/ | removed, name kept |
| loki_task_queue_list | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_task_queue_add | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_task_queue_update | project | no | the file .loki/state/task-queue.json | kept, lead to decide (no consumer) |
| loki_state_get | project | yes | .loki/runs/<id>/events.jsonl of engine10 | kept |
| loki_metrics_efficiency | project | yes | .loki/metrics (tool-usage.jsonl, result-cost-*.json) | kept |
| loki_complete_task | project | no | none: answers one line that names loki_v10_status | removed, name kept |
| loki_start_project | project | no | none: answers one line that names loki_v10_run | removed, name kept |
| loki_project_status | project | yes | .loki/state/orchestrator.json, task-queue.json | kept |
| loki_agent_metrics | project | yes | .loki/metrics/efficiency and token-economics.json | kept, token_economics has no writer |
| loki_checkpoint_restore | project | no | .loki/state/checkpoints (runner/checkpoint.ts) | kept |
| loki_quality_report | project | yes | .loki/state/quality-gates.json, council-results.json, metrics/coverage.json | kept, council has no writer |
| loki_v10_run | run | no | bin/loki | kept |
| loki_v10_status | run | yes | .loki/runs/<id>/events.jsonl | kept |
| loki_v10_tell | run | no | `loki answer` for a blocked run, else one direction in the run's .loki/HUMAN_INPUT.md | kept |
| loki_v10_verify | run | no | bin/loki verify | kept |
| loki_seal_diff | run | no | bin/loki --seal-existing on a scratch clone | kept |
| loki_verify_fast | run | no | loki-ts/src/verify/fast.ts, the code of `loki verify --fast` | kept |
| loki_verify_pr | run | no | `loki verify-pr` for the checkout's origin, pinned to the pull request head and default branch tip | stdio only, optional task |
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
| loki_work_list | work | yes | the Hub's /v1/work, with this person's sign-in | kept |
| loki_work_open | work | yes | the Hub's /v1/work/<id> | kept |
| loki_decisions_list | work | yes | the Hub's /v1/needs | kept |
| loki_decision_answer | work | no | the Hub's answer route, after the person confirms in the client | kept |

## The Hub tools and their errors

The `cp_*` tools read the Hub named by `LOKI_CONTROL_URL` in the server's environment; a client config needs it, with `LOKI_CONTROL_TOKEN` for a Hub on
another machine. The work tools also use a Hub this computer was connected to with `loki dashboard connect`. A failed call is an error result whose `code` is
`not_configured` (no Hub named), `hub_unreachable` (it did not answer) or the Hub's own, such as `token_required`.

## Verify a pull request from an MCP client

Start `loki mcp` over stdio in the repository with a writable, non-agent seat. The pull request must belong to the checkout's
`origin` on github.com or the server's configured `GH_HOST`. Supply `pr`, `head` and `base`, with an optional `request_id`
for a task. It accepts no
paths, command flags or posting options and writes nothing to GitHub.

Use the current pull request head for `head` and the current tip of the repository's default branch for `base`.
Pass the following parameters to the MCP tool call. Replace both sample values with full, 40-character lowercase hexadecimal commit IDs.

```json
{
  "name": "loki_verify_pr",
  "arguments": {
    "pr": "owner/repo#123",
    "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "base": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "request_id": "verify_123"
  },
  "task": {}
}
```

The example uses experimental MCP tasks from SDK 1.29. Omit `task` and `request_id` to wait for the verdict in the original call.
With `task`, keep the connection open. Use `tasks/list` to find its tasks and pass the returned `taskId` in `params`
to `tasks/get` for progress, `tasks/result` for the result or `tasks/cancel` to stop. Tasks and results belong to
that connection. Only one verification can run on it at a time. Cancellation lets the current step finish before cleanup.

If the submission reply is lost on an open connection, send the same task request with the same `request_id` and
revision pair to recover its task ID. A changed revision under the same ID is refused. Each connection keeps at most
64 IDs. A new connection has a new task store and can start a separate verification, even with the same request ID.

This runs the [Docker and GitHub checks](../verify-pr.md#verify-an-exact-pair-of-commits), including dependency setup.
Loki checks both commits at the start and end. Task completion alone says nothing about the verdict. Even a
`VERIFIED` result describes the commits at the time of the check and grants no merge permission.

Parse the JSON in `structuredContent.result` and follow the [agent decision](../verify-pr.md#route-the-result-to-an-agent).
Loki recomputes it from the checked result and omits PR text, commands and runner output. A task can complete with
a failed check or insufficient evidence. If `isError` is true, use `code` and `hint` instead. For `verification_stale`,
refresh both revisions. For `verification_blocked`, check repository access and the local environment.
`verification_stalled` means the worker exceeded its time budget. `verification_failed` means no usable result was
returned for this pair. None of these errors establishes a code defect.

## Checking a signed run

`loki_v10_verify` checks the named `receipt.json` or the newest Loki 10 run of `repo_path`. With no receipt for that run, it returns
`verified: false` and exit code 66. It never falls back to grading a diff. Use `loki_verify_fast` to check files.

A passing check requires a trusted signature and a current verdict of `VERIFIED` or `ALREADY_SATISFIED`. The two verdicts stay distinct.
A signed nonpassing result retains its verdict. An unconfirmed result has a null verdict.
`scope` identifies the commit checked in the requested checkout (`head`) or its managed worktree (`managed_head`).
If the managed worktree has been removed, its archived receipt must match the requested checkout.
A portable file outside a checkout has `scope: receipt` and makes no claim about a checkout.
The result covers the signed commit, including any matching published Wall tests. It does not cover uncommitted changes or authorize a merge or deployment.

## Where the backing is gone or outside Loki (for the lead to decide)

The count includes tools with limited backing. Each line names the command that shows it.

1. `loki_task_queue_list`, `loki_task_queue_add`, `loki_task_queue_update` and the `loki://queue/pending` resource read and write `.loki/state/task-queue.json`.
   `grep -rIl "task-queue.json" loki-ts/src autonomy packages/control-plane/src tools scripts providers` finds only these tools (`loki-ts/src/mcp/tools_project.ts`):
   the engine, the commands and the Hub keep no such queue (`loki queue` holds issue refs in another store). A client can use them as a scratch task list; nothing else acts on it.
2. `loki_quality_report` field `council` reads `.loki/state/council-results.json`: no writer exists (`grep -rIl council-results ...` finds only the tool); the `loki council` command is removed. `gates` reads `.loki/state/quality-gates.json`: no writer exists since 13.47.0 (the hook that wrote it was never started by Loki and is gone).
3. `loki_agent_metrics` field `token_economics` reads `.loki/metrics/token-economics.json`: no writer exists.
4. `loki_magic_generate`, `loki_magic_update` and `loki_magic_debate` run `loki magic`, a bash command on the Python `magic/` package (class HIDE, "Legacy UI generator" in the registry). `loki_magic_tokens_extract`, `_list`, `_get` and `_stats` are TypeScript and need no Python.

`loki_start_project` and `loki_complete_task`: the first started nothing and nothing read what the second wrote; each name answers one line that points to `loki_v10_run` or `loki_v10_status`.
Removed: `loki_get_doc_coverage`. It read `.loki/docs/docs-manifest.json`, which no Loki command writes.
The eight memory tools and the resource `loki://memory/index`: what Loki remembers is the folder `.loki-knowledge/` in the checkout; each old name answers one line that says so.
`loki_code_search` and `loki_code_search_stats`: they needed a ChromaDB container started by hand. Use `loki_graph_query` for structure, `lsp_workspace_symbols` (`loki mcp lsp`) for names, or the client's own search.

## Where the TypeScript tool differs from the Python one

- `loki_magic_list` and `loki_magic_get` return the entries as objects (the Python tool returned the dataclass repr as a string).
  `loki_magic_update` and `loki_magic_debate` call `loki magic update --name N [--force]` and `loki magic debate N --rounds R`, the flags the command takes; `spec_update` and `personas` are refused with a plain error because the command has no such flag.
- `loki mcp --yes` and `--` (flags of the Python launcher) are accepted and do nothing, so an older client config still starts the server.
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
