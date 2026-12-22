# Diet ledger: shipped Python

One row for each folder of shipped Python that a release removes, moves or keeps. A row names the lines, the action and the reason, and the reason is a command anyone can run.
Counts are `wc -l` of the files named, taken from the commit before the change.

## 13.0 (MCP server in TypeScript, #969 #979 #970)

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `mcp/*.py` (`server.py` 3341, `lsp_proxy.py` 1700, `learning_collector.py` 660, `magic_tools.py` 496, `cp_tools.py` 384, `v10_tools.py` 307, `managed_tools.py` 249, `_sdk_loader.py` 157, `__init__.py` 78) | 7,372 | deleted | Replaced by `loki-ts/src/mcp/` (`loki mcp`, `loki mcp lsp`). `tests/min/mcp-server.sh` starts the server and compares its tool list to `server.json` and `docs/dev/mcp-capabilities.md`; `tests/min/pack-contents.sh` asserts no `mcp/` path is packed. |
| `mcp/requirements.txt` | 10 | deleted | It pinned the Python MCP SDK; the server now bundles the TypeScript SDK (`loki-ts/package.json`). The Docker images no longer run `pip install -r mcp/requirements.txt`. |
| `mcp-launch.sh` (in autonomy) | 559 | deleted | The venv bootstrap for the Python SDK. `loki mcp` is routed by `bin/loki` to bun; without bun `cmd_mcp` says so. |
| `state/manager.py` | 1,921 | deleted | Its one shipped caller was `mcp/server.py`: `grep -rIn "state.manager\|state/manager" --include=*.py --include=*.sh --include=*.ts . ` finds nothing else outside `state/`. The TypeScript tools read and write `.loki/state` files directly. |
| `state/manager.ts`, `state/index.ts` | 1,835 | deleted | The TypeScript twin of the same manager; nothing in `loki-ts/src`, `packages` or `autonomy` imports it. |
| `state/sqlite_backend.py` (188) and `state/__init__.py` (3) | 191 | kept | `autonomy/loki` (`loki state query`, the `STATE_QUERY_PY` block) imports `state.sqlite_backend`. `__init__.py` no longer imports the manager. |
| `magic/` | 3,316 | kept | `loki magic generate`, `update` and `debate` (bash, class HIDE, `autonomy/loki` `cmd_magic`) run on it, and the MCP tools `loki_magic_generate`, `loki_magic_update` and `loki_magic_debate` call that command (`docs/dev/mcp-capabilities.md`). The four other `loki_magic_*` tools are TypeScript. If the lead removes the legacy UI generator, the command, these three tools and `magic/` go together. |
| `memory/` (16,486) and `learning/` (3,254) | 19,740 | kept | They wait for the Knowledge release (PLAN-FINAL section 6). The MCP memory tools no longer import them: `loki-ts/src/mcp/memory_store.ts` reads and writes the same files. `learning/aggregator.py` still reads the learning signals the tools write. |
| `verify.sh` (in autonomy, 3,271), `proof-verify.py` (1,794) and `fast_verify.py` (488), both in autonomy/lib | 5,553 | deleted | 13.1. Every form of `loki verify` runs in `loki-ts/src/verify/`, and so do the MCP tool `loki_verify_fast` and `loki edit --verify`. The list of what they did is in `docs/dev/diet-capability-lists.md`; `tests/min/pack-contents.sh` asserts none is packed or called. They stay runnable from the v13.0.1 tag. |
| `no_mock_scan.py` (813), `tree_digest.py` (266) and `workspace_diff.py` (265), in autonomy/lib | 1,344 | deleted | 13.1. Only the three files above used them. |

Net, from the commit before #969 to the end of #970 (`git diff --numstat <before> HEAD`): Python lines deleted 9,293 (`mcp/*.py` 7,372 and `state/manager.py` 1,921),
TypeScript lines deleted 1,835 (`state/manager.ts`, `state/index.ts`), bash lines deleted 559 (`mcp-launch.sh`); TypeScript added in `loki-ts/src/mcp` and
`loki-ts/src/commands/mcp.ts`: see the `### Diet` section of the release notes, which `scripts/diet-ledger.py` counts from git.

## Kept for now: the workspace runner (#965)

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `loki-ts/src/workspace/` | see `wc -l loki-ts/src/workspace/*.ts` | kept | `loki-ts/src/workspace/run.ts:1` to `5` runs one issue as a separate engine run in each repository of a `loki.yaml` workspace, with one integration command and its own signed composite. It is reached from `loki workspace` (`loki-ts/src/cli.ts:419`) and from `loki start --workspace` (`loki-ts/src/ship/front.ts:147`), and it has its own suite, `tests/min/workspace.sh`. `plan/` delivers one goal in change order and already reads the same repository list (`workspaceOf`, `loki-ts/src/plan/orders.ts:215`). It goes when a workspace start is planned as work orders by `plan/` and `tests/min/workspace.sh` passes on that path; the two signed composites then become one. |
