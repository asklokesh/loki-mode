# Diet ledger: shipped Python

One row for each folder of shipped Python that a release removes, moves or keeps. A row names the lines, the action and the reason, and the reason is a command anyone can run.
Counts are `wc -l` of the files named, taken from the commit before the change.

## 12.1 (MCP server in TypeScript, #969 #979 #970)

| Folder or file | Lines | Action | Reason |
|---|---|---|---|
| `mcp/*.py` (`server.py` 3341, `lsp_proxy.py` 1700, `learning_collector.py` 660, `magic_tools.py` 496, `cp_tools.py` 384, `v10_tools.py` 307, `managed_tools.py` 249, `_sdk_loader.py` 157, `__init__.py` 78) | 7,372 | deleted | Replaced by `loki-ts/src/mcp/` (`loki mcp`, `loki mcp lsp`). `tests/min/mcp-server.sh` starts the server and compares its tool list to `server.json` and `docs/dev/mcp-capabilities.md`; `tests/min/pack-contents.sh` asserts no `mcp/` path is packed. |
| `mcp/requirements.txt` | 10 | deleted | It pinned the Python MCP SDK; the server now bundles the TypeScript SDK (`loki-ts/package.json`). The Docker images no longer run `pip install -r mcp/requirements.txt`. |
| `autonomy/mcp-launch.sh` | 559 | deleted | The venv bootstrap for the Python SDK. `loki mcp` is routed by `bin/loki` to bun; without bun `cmd_mcp` says so. |
| `state/manager.py` | 1,921 | deleted | Its one shipped caller was `mcp/server.py`: `grep -rIn "state.manager\|state/manager" --include=*.py --include=*.sh --include=*.ts . ` finds nothing else outside `state/`. The TypeScript tools read and write `.loki/state` files directly. |
| `state/manager.ts`, `state/index.ts` | 1,835 | deleted | The TypeScript twin of the same manager; nothing in `loki-ts/src`, `packages` or `autonomy` imports it (the only mention is a test-selection row in `scripts/select-tests.sh` for a test file that does not exist). |
| `state/sqlite_backend.py` (188) and `state/__init__.py` (3) | 191 | kept | `autonomy/loki` (`loki state query`, the `STATE_QUERY_PY` block) imports `state.sqlite_backend`. `__init__.py` no longer imports the manager. |
| `magic/` | 3,316 | kept | `loki magic generate`, `update` and `debate` (bash, class HIDE, `autonomy/loki` `cmd_magic`) run on it, and the MCP tools `loki_magic_generate`, `loki_magic_update` and `loki_magic_debate` call that command (`docs/dev/mcp-capabilities.md`). The four other `loki_magic_*` tools are TypeScript. If the lead removes the legacy UI generator, the command, these three tools and `magic/` go together. |
| `memory/` (16,486) and `learning/` (3,254) | 19,740 | kept | They wait for the Knowledge release (PLAN-FINAL section 6). The MCP memory tools no longer import them: `loki-ts/src/mcp/memory_store.ts` reads and writes the same files. `learning/aggregator.py` still reads the learning signals the tools write. |
| `autonomy/lib/fast_verify.py` | 488 | kept | `loki_verify_fast` and `autonomy/verify.sh` call it; the 13.0 diet line moves it. |

Net, from the commit before #969 to the end of #970 (`git diff --numstat <before> HEAD`): Python lines deleted 9,293 (`mcp/*.py` 7,372 and `state/manager.py` 1,921),
TypeScript lines deleted 1,835 (`state/manager.ts`, `state/index.ts`), bash lines deleted 559 (`autonomy/mcp-launch.sh`); TypeScript added in `loki-ts/src/mcp` and
`loki-ts/src/commands/mcp.ts`: see the release notes line "Shipped Python since <tag>", which `scripts/release-notes.sh --net-python-from` counts from git.
