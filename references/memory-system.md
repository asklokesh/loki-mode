# Memory System Reference

What Loki keeps between tasks and how it reads it back. The code is `loki-ts/src/mcp/memory_store.ts` (store, retrieval, consolidation), `loki-ts/src/mcp/tools_memory.ts` (MCP tools) and `loki-ts/src/commands/memory.ts` (the `loki memory` command). The Python engine is gone; the on-disk files are unchanged.

## Three kinds of memory

| Kind | Where | What it answers |
|------|-------|-----------------|
| Working | `CONTINUITY.md` | What am I doing right now |
| Episodic | `.loki/memory/episodic/<date>/task-<id>.json` | What happened when I tried X |
| Semantic | `.loki/memory/semantic/patterns.json`, `anti-patterns.json` | How X works in general, and what not to do |
| Procedural | `.loki/memory/skills/` | How to do X successfully |

## Directory structure

```
.loki/memory/
  episodic/<date>/task-<id>.json
  semantic/patterns.json
  semantic/anti-patterns.json
  skills/
  ledgers/        agent checkpoints
  handoffs/       agent to agent transfers
  learnings/      lessons extracted from errors
  index.json      topics, episode ids per topic, total_memories
  timeline.json   recent actions (newest first, 100), key decisions (50), active context
```

`LOKI_MEMORY_BASE_PATH` moves the whole folder, so repositories of one app share a store.

## Writing

- `storeEpisode` writes the episode file, then updates `index.json` (one topic per phase) and `timeline.json`.
- `storePattern` writes into `patterns.json` and updates the index (one topic per category).
- `ingestFromSummary` builds an episode from a session summary (goal, outcome, files modified and read, tool call summary, duration). Secrets and sensitive paths are scrubbed first. `LOKI_MEMORY_CAPTURE_DISABLED` or `memory.disabled` in `.loki/config.json` turns capture off.
- `rebuildIndex` (`loki memory index rebuild`) recreates `index.json` from the episodes and patterns on disk.

## Retrieval

`retrieveTaskAware(base, context, topK)` detects the task type from the context (exploration, implementation, debugging, review, refactoring) and weights four sources by it:

| Task type | Episodic | Semantic | Skills | Anti-patterns |
|-----------|----------|----------|--------|---------------|
| exploration | 0.6 | 0.3 | 0.1 | 0.0 |
| implementation | 0.15 | 0.5 | 0.35 | 0.0 |
| debugging | 0.4 | 0.2 | 0.0 | 0.4 |
| review | 0.3 | 0.5 | 0.0 | 0.2 |
| refactoring | 0.25 | 0.45 | 0.3 | 0.0 |

Matching is by keyword; the score also uses importance, confidence, outcome and recency. There is no vector index and no embedding step.

## Consolidation

`consolidate(base, sinceHours)` turns recent episodes into patterns. Successful episodes cluster by task type and two or more make a pattern. Failures with errors make anti-patterns. A pattern similar to an existing one is merged into it, and new patterns are linked to related ones (at most ten links each). `loki memory consolidate [--since-hours N]` runs it.

## Reading it back

- MCP: `loki_memory_retrieve`, `mem_search`, `mem_get`, `mem_timeline`; writing: `loki_memory_store_pattern`, `loki_consolidate_memory`, `loki_memory_capture_session_summary`.
- Command line: see `skills/memory.md`.
- Lessons from merged pull requests are a separate store (`loki memory lessons`, `loki memory brief`); runs read approved ones in their brief.

## Not carried from the Python engine

Embeddings and the vector index, namespaces, token economics, replay and the episode hook were removed: no stage of the engine, no MCP tool and no Hub page used them. `loki memory economics|vectors|namespace|replay|enable-hook|disable-hook` exit 2 with a line that says what to use instead.
