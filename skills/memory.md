# Memory

Loki keeps project memory in `.loki/memory/` (or the folder `LOKI_MEMORY_BASE_PATH` names, so the repositories of one app can share a store). It is plain JSON on disk, read and written by TypeScript only: `loki-ts/src/mcp/memory_store.ts`. Nothing in the store needs Python.

## What is stored

- Episodes: one JSON file per task under `episodic/<date>/task-<id>.json` (goal, outcome, files, cost).
- Patterns: `semantic/patterns.json`, with `semantic/anti-patterns.json` for what not to do.
- Skills: `skills/*.md` or `skills/*.json`, reusable step lists.
- `index.json` and `timeline.json`: the topic index and the recent actions.
- `learnings/`, `ledgers/`, `handoffs/`: extracted lessons, agent checkpoints, agent to agent transfers.

## How to use it

- MCP tools: `loki_memory_retrieve` (task-aware ranking), `loki_memory_store_pattern`, `loki_consolidate_memory`, `loki_memory_capture_session_summary`, `mem_search`, `mem_get`, `mem_timeline`.
- Command line: `loki memory` (bare summary), `list`, `search <text>`, `lessons`, `brief`, `learn <owner/repo#PR>`, `promote`, `forget`, `index [rebuild]`, `show <patterns|mistakes|successes>`, `stats`, `timeline`, `consolidate [--since-hours N]`, `retrieve <text> [--top N]`, `episode|pattern|skill <id>`, `ingest --from-stdin`, `clear`, `export`, `dedupe`.
- Removed with the Python engine, each answered with a one-line pointer and exit 2: `economics`, `vectors`, `namespace`, `replay`, `enable-hook`, `disable-hook`, `compound`, `graph`.
- The Hub's memory page reads the same files.

## Redaction in a managed store

The MCP tool `loki_memory_redact(pattern, scope)` matches a regular expression (JavaScript syntax, at most 512 characters) against the versions of an Anthropic managed memory store and redacts the matches. It needs `LOKI_MANAGED_AGENTS=true`, `LOKI_MANAGED_MEMORY=true` and `ANTHROPIC_API_KEY` in the environment of the MCP server, and it is the only managed-memory code that remains (`loki-ts/src/mcp/tools_memory.ts`).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `loki_memory_redact` answers "disabled" | Set both managed flags to true and export `ANTHROPIC_API_KEY` for the server. |
| `loki memory index` shows a stale topic list | Run `loki memory index rebuild`; it rebuilds `index.json` from the episodes and patterns on disk. |
| A memory write is refused | The MCP server runs with `--read-only`; start it without the flag. |
