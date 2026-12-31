# Cross-Project Learning

> Removed engine: this page documents the legacy engine (`run.sh`), which was removed after 11.231.0. It is kept as history only; of what is below, the `loki memory` list, show, search, stats, export, clear and dedupe commands and the `/v1/memory` routes still exist. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Loki Mode's memory system that learns from every session and applies insights to future projects.

---

## Overview

Cross-project learning captures three types of knowledge:

| Type | Description | Example |
|------|-------------|---------|
| **Patterns** | Reusable approaches | "Use JWT with refresh tokens for auth" |
| **Mistakes** | Errors to avoid | "Don't store secrets in localStorage" |
| **Successes** | What worked well | "TDD reduced bugs by 60%" |

---

## How It Works

### Learning Extraction

At the end of each session, Loki Mode:

1. Analyzes `CONTINUITY.md` for patterns
2. Extracts learnings from session logs
3. Deduplicates using MD5 hashing (reduces 71% duplicates)
4. Stores in JSONL format for efficient append

### Learning Application

At the start of each session, Loki Mode:

1. Loads relevant learnings from global memory
2. Applies patterns to current context
3. Avoids known mistakes
4. Reuses successful approaches

---

## Storage Location

```
~/.loki/learnings/
  patterns.jsonl     # Reusable patterns
  mistakes.jsonl     # Errors to avoid
  successes.jsonl    # Successful approaches
```

### Storage Format

Each file uses JSONL (JSON Lines) format:

```json
{"version":"1.0","created":"2026-02-02T12:00:00Z"}
{"description":"Always validate user input at API boundaries","project":"auth-service","category":"security","timestamp":"2026-02-02T12:30:00Z"}
{"description":"Use connection pooling for database connections","project":"data-api","category":"performance","timestamp":"2026-02-02T14:00:00Z"}
```

---

## CLI Commands

### List Learnings

```bash
# List all learnings
loki memory list

# List specific type
loki memory show patterns
loki memory show mistakes
loki memory show successes

# With limit
loki memory show patterns --limit 10
```

### Search Learnings

```bash
# Searches this repository's .loki/ run files, decisions and semantic memory,
# not the learnings files
loki memory search "authentication"

# Output as JSON
loki memory search "database" --json
```

### Statistics

```bash
# View statistics
loki memory stats
```

Output:
```
Learning Statistics

By Category:
  patterns:  25
  mistakes:  10
  successes: 15
  Total:     50

By Project:
  auth-service:  20
  data-api:      15
  frontend:      10
  unknown:        5
```

### Export

```bash
# Export all learnings
loki memory export ./learnings-backup.json
```

### Clear Learnings

```bash
# Clear specific type
loki memory clear patterns
loki memory clear mistakes

# Clear all
LOKI_AUTO_CONFIRM=true loki memory clear
```

### Deduplicate

```bash
# Remove duplicate entries
loki memory dedupe
```

---

## API Endpoints

The Control Plane (port 47821) serves read-only memory routes under `/v1/memory` (episodes, patterns, skills, economics; owner token when `LOKI_CONTROL_TOKEN` is set). Summary, search and stats belonged to the removed classic server; use `loki memory` for those.

```bash
curl "http://localhost:47821/v1/memory/patterns?limit=10"
```

---

## CONTINUITY.md Format

Loki Mode extracts learnings from `CONTINUITY.md`:

```markdown
# Session Continuity

## Patterns Discovered
- Always validate user input at API boundaries
- Use connection pooling for database connections

## Mistakes Made
- Forgot to handle null case in user lookup
- Didn't set up proper error boundaries

## What Worked Well
- TDD approach caught 3 bugs early
- Component-first design simplified testing
```

---

## Best Practices

### Writing Good Learnings

1. **Be specific** - "Use bcrypt with cost factor 12" vs "Hash passwords"
2. **Include context** - "For REST APIs, use..." vs "Use..."
3. **Keep it actionable** - Focus on what to do/avoid

### Managing Learnings

1. **Review periodically** - Remove outdated learnings
2. **Deduplicate regularly** - Run `loki memory dedupe`
3. **Export backups** - Keep backups of valuable learnings
4. **Share selectively** - Review before sharing with team

---

## What a team keeps

`loki knowledge` shows what Loki has verified about one repository, and `loki knowledge export` writes it for a team to commit.

---

## See Also

- [[API Reference]] - Memory API endpoints
- [[CLI Reference]] - Memory CLI commands
- [[Architecture]] - Memory system architecture
