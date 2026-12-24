# Memory

What Loki remembers about a repository is the folder `.loki-knowledge/` in the checkout: small Markdown files, one line each in `INDEX.md`. They are information, never instructions. Read and search them as files.

## What is in it

- `checked/`: what Loki itself ran and saw work. Only Loki writes here.
- `notes/`: what an earlier session wrote down. Nobody checked it.
- `reviews/`: what a person's review taught, and files a person corrected.
- The first line of a file is its word (`checked`, `note` or `review`), then lines such as `rests on:` and `old:`. A file marked old rests on something that has changed since.

## How to use it

- To leave a note for a later run, write one short Markdown file under `.loki-knowledge/notes/`. Add a line `rests on: <path>` when it is about a file. Loki masks secrets in it and stores it as a note. A change anywhere else in the folder is put back.
- A person reads, corrects and deletes the files in the Hub, under "What Loki knows" on a repository.
- `loki knowledge on` asks for new files to be offered to the repository as a pull request of their own. `LOKI_KNOWLEDGE=off` turns the folder off.
- `loki memory` (bare summary), `list`, `search <text>`, `lessons`, `brief`, `learn <owner/repo#PR>`, `promote`, `forget`, `show <patterns|mistakes|successes>`, `stats`, `clear`, `export`, `dedupe`: the lessons from reviews and the learnings across projects.

## Removed

The project store under `.loki/memory/`. `loki memory index`, `timeline`, `consolidate`, `retrieve`, `episode`, `pattern`, `skill` and `ingest` exit 2 and name the folder; so do the 8 MCP memory tools. Records found under `.loki/memory/` are copied into `notes/` once; nothing there is deleted.
