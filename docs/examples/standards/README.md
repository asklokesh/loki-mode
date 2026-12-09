# Standards packs (example)

`example-pack.json` is an EXAMPLE, not a real organisation's rules. Copy it, edit it, and point Loki at it.

A pack is one JSON file in the format of `schemas/standards-pack.schema.json` (`loki.standards-pack/1`): a name, a version, rules
(short statements, optionally scoped by path globs and languages) and optional checks. Loki reads packs from:

- `LOKI_STANDARDS_PACKS`: files or directories of `*.json`, separated like `PATH`, relative to the repository or absolute;
- `.github/loki-standards/*.json` in the repository.

Nothing is fetched from a network. With neither present Loki does one existence check and nothing else.

What a pack does in a run:

- Brief: the rules that apply to the task's files (the files the run selected; every tracked file when it selected none) go into the
  first implement brief, after the task, as untrusted data inside `<untrusted-standards>`, at most 3000 characters, cut at a rule
  boundary with the count left out said in the block. They cannot override the task, the rules or the finish line. The fix and patch
  briefs and the brief that restarts an interrupted session do not carry them.
- Checks: after the build, before the receipt is sealed, each check is evaluated on the change and recorded as a `standards.check`
  event (pass, fail or could_not_run, with file:line evidence, never the matched text) and in the Standards section of
  `.loki/review/HANDOFF.md` and the pull request body. Standards checks are reported only; they do not affect the label in this release.
  A command check runs at most 120 seconds and none runs when the run was cut short or made no change.

Check kinds: `file_exists` and `file_absent` (a path inside the repository), `pattern_present` (every changed file in scope contains
the text) and `pattern_absent` (no changed file in scope contains it), where the pattern is literal text, never a regular expression,
and `command` (`test`, `lint`, `typecheck` or `build`: the repository's own discovered command of that kind runs; a pack never supplies
a command line). An invalid pack is rejected with its reason and the run continues without it.

Try a pack without a run:

    loki knowledge standards validate --pack docs/examples/standards/example-pack.json
    loki knowledge standards list --pack docs/examples/standards/example-pack.json --paths src/app.ts
    loki knowledge standards check --pack docs/examples/standards/example-pack.json --no-commands
