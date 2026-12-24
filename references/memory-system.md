# Memory System Reference

What Loki keeps between tasks and how it is read back. The code is `loki-ts/src/e10ext/knowledge_facts.ts` (the folder) and `loki-ts/src/commands/memory.ts` (the `loki memory` command). How a session uses the folder: `skills/memory.md`.

| Kind | Where | What it answers |
|------|-------|-----------------|
| Working | `CONTINUITY.md` | What am I doing right now |
| About this repository | `.loki-knowledge/checked`, `notes`, `reviews` | What Loki saw work, what an earlier session noted, what a review taught |
| Lessons from pull requests | `loki memory lessons` | What reviewers asked for; one a person approved is also a file under `reviews/` |
| Across projects | `~/.loki/learnings` (`loki memory list`) | Patterns, mistakes and successes |

A file of the folder:

```
note
subject: the test database needs the uuid extension
run: e10-20261224-ab12
commit: 5f4ae0573
rests on: db/schema.sql

Free Markdown for people and models. Never parsed.
```

- The files are kept on this machine and laid into the checkout before each session; git does not show them.
- A file whose `rests on` path changed since its commit gets an `old:` line; one whose path is gone is left out.
- Nothing in the folder changes a label, a check or a permission.

The older project store under `.loki/memory/` (episodes, patterns, skills, retrieval and consolidation), embeddings, namespaces, token economics, replay and the episode hook were removed.
