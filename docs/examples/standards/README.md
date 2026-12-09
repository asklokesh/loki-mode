# Standards packs (example)

`example-pack.json` is an EXAMPLE, not a real organisation's rules. Copy it, edit it, and point Loki at it.

A pack is one JSON file in the format of `schemas/standards-pack.schema.json` (`loki.standards-pack/1`): a name, a version, rules
(short statements, optionally scoped by path globs and languages) and optional checks.

Packs are off unless `LOKI_STANDARDS=1`. Unset or `0`, a run reads no pack at all, even with the settings below set or a pack directory
present (with `LOKI_STANDARDS_PACKS` set it says so in one line). With the switch on, a run reads:

- `LOKI_STANDARDS_PACKS`: files or directories of `*.json`, separated like `PATH`, relative to the repository or absolute;
- with `LOKI_STANDARDS_REPO=1` as well, `.github/loki-standards/*.json` as committed at the run's base ref (never the working tree, so the
  change under work cannot edit its own standards; a symlink is refused; an unreadable base skips them with a line).

Nothing is fetched from a network. A run that uses packs prints one line per pack at the start: its name, version, source and counts.

What a pack does in a run:

- Brief: the rules that apply to the task's files (the files the run selected; every tracked file when it selected none) go into the
  first implement brief, after the task, as untrusted data inside `<untrusted-standards>`, at most 3000 characters, cut at a rule
  boundary with the count left out said in the block. They cannot override the task, the rules or the finish line. The fix and patch
  briefs and the brief that restarts an interrupted session do not carry them.
- Checks: after the build, before the receipt is sealed, each check is evaluated on the change and recorded as a `standards.check`
  event (pass, fail or could_not_run, with file:line evidence, never the matched text) and in the Standards section of
  `.loki/review/HANDOFF.md` and the pull request body. Standards checks are reported only; they do not affect the label in this release.
  Checks only read files: no process is spawned and nothing in the tree is written.
  They have a deadline (`LOKI_STANDARDS_DEADLINE_S`, default 20 seconds); a check it stops reads could_not_run "time limit". A run cut
  short by its cap or a stop skips them.

Check kinds: `file_exists` and `file_absent` (a path inside the repository), `pattern_present` (every changed file in scope contains
the text) and `pattern_absent` (no changed file in scope contains it), where the pattern is literal text, never a regular expression. Command checks are not available in this release: a pack that
declares one is invalid. Paths and globs use only A-Z a-z 0-9 . _ / - * ?, and everything a pack or the repository puts in the report is shown inside code spans. An invalid pack is rejected with its reason and the run continues without it.

Try a pack without a run:

    LOKI_STANDARDS=1 LOKI_STANDARDS_PACKS=docs/examples/standards/example-pack.json loki start "..."
    loki knowledge standards validate --pack docs/examples/standards/example-pack.json
    loki knowledge standards list --pack docs/examples/standards/example-pack.json --paths src/app.ts
    loki knowledge standards check --pack docs/examples/standards/example-pack.json
