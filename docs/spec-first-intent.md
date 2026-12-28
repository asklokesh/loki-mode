# Spec-first intent

The intent card (`LOKI_INTENT_CARD`, `LOKI_CONFIRM`) shows what the plan model thinks you want and the acceptance checks it will hold itself to. Spec-first intent turns those checks into a file you can edit before any code is written.

## Flow

```bash
loki plan "add search ranking" --spec     # or: loki start --spec-first "add search ranking"
# edit .loki/specs/add-search-ranking.md
loki start --spec .loki/specs/add-search-ranking.md --no-pr --dry-run --json
loki start --spec .loki/specs/add-search-ranking.md
```

1. `loki plan <task> --spec` runs one model session. The model writes the intent sentence and 2 to 6 criteria as JSON; the engine checks that JSON against a schema and renders `.loki/specs/<slug>.md`. The model never writes the markdown itself. An existing spec is never overwritten unless you pass `--force`.
2. You edit the file. Keep the marker comment on line 1 and the three headings (`## Task`, `## Intent`, `## Acceptance criteria`). Task lines start with `> `; criteria are `- ` bullets.
3. Preview the edited file with `--dry-run` before starting work. The text preview numbers the criteria. The JSON preview returns `spec_sha256` and the ordered `acceptance` rows with source `spec`. Check the file again if you edit it after previewing.
4. `loki start --spec FILE` takes the intent and criteria from that file. A positional task can supply context. The edited criteria still decide what is required. The plan, the implementation and the independent checker receive the same requirements.

## Example

An invoice normally charges unit price times quantity. The customer also sets a ceiling of 50 per invoice. Checking that three units at four cost twelve cannot establish that the ceiling works. Add a separate condition such as `total(7,10) returns 50` and check the actual return value. Test values below and above the ceiling and at the boundary. Keep an independent customer test on the reviewed base when possible.

The receipt must have evidence for each condition. Supplying only a passing example for the first line can leave the second unresolved. A file hash establishes which request the run used. It cannot establish that the implementation obeyed it. Free-form prose can still be misunderstood.

When a criterion names a literal call and expected answer, the checker needs to show which value it observed. For example, a numbered check for `total(7,10) returns 50` can use one of these commands against the changed module.

```sh
node -e 'const {total}=require("./src/price");const got=total(7,10);console.log(got);if(got!==50)process.exit(1)'
python3 -c 'from price import total; got=total(7,10); print(got); assert got==50'
```

Use only synthetic, non-sensitive values. Keep a separate invocation for each criterion. Printing the example and testing a different calculation does not prove the example. The direct comparison check recognizes a narrow set of JavaScript and Python commands. An indirect helper, another language or even a valid but unrecognized comparison can leave the change on hold. The full approval also needs evidence beyond the exact example.

## Refusals

A spec that does not parse exits 2 before any run state is created, naming the file and line, for example `loki: .loki/specs/a.md: line 14: criteria must be bullet lines starting with "- "`. `--spec` and `--spec-first` cannot be combined.

## Evidence

- The receipt gains an additive `spec` block: `{ "path": ".loki/specs/<slug>.md", "sha256": "<hex>" }`. The hash covers the exact bytes the run started from (the engine snapshots them into the run directory), so later edits to the file do not change what the receipt vouches for. Runs without `--spec` have no `spec` key and their receipt hashes are unchanged.
- To resume interrupted work, use `loki start --resume RUN_ID --no-pr` with the recorded ID. Loki reads the saved snapshot. Editing the original file does not update the run. A missing or altered snapshot stops recovery. If you want different conditions, start a fresh run and supply the new file there. Passing `--spec` to `loki resume` is an error.
- An independent script must cover the criteria. A check for each line and a failing-to-passing test for the change are different requirements. The latter need not be demonstrated separately for every line.
- If Wall has supplied test files and the run has no independent script, the criteria remain unproved. An unchanged project can also need review even when it already meets the request. Neither case authorizes an automatic merge.
- The PR body gains a `Spec:` line linking the file with the first 12 hex characters of its hash, next to the `## Intent` section.

## Unchanged without the flags

Without `--spec` or `--spec-first`, `loki plan` stays on its existing route, `loki start` behaves as before, and the plan and implement briefs are byte-identical.

## Requirement-to-check map (REQTRACE)

File: `.loki/state/requirements-map.json`. Written after verification, before the run summary. Read-only view: `loki plan --requirements` (add `--json` for the raw file). Code: `loki-ts/src/features/contract.ts`.

```json
{"version":1,"revision":"<git sha at write time, or \"unknown\">","requirements":[
  {"id":"R1","text":"...","checks":["<check id>"],"status":"covered","method":"explicit"}
]}
```

- `status` is `covered` only when at least one check that actually ran and passed maps to the requirement. `checks` lists only those passing checks. A failed, flaky, not_run or pending check never covers.
- `method` is `explicit` when the requirement carries its own link to checks, `heuristic` otherwise. An uncovered requirement with no link is `heuristic` with `checks: []`.
- Ids `R1..Rn` are assigned in source order. At most 40 requirements are taken from PRD text.
- The file is never written when there is no requirement source, and a write failure never fails a run.

Requirements and checks come from existing extractors, with no second parser:

| Run | Requirements | Checks that ran | Link |
|---|---|---|---|
| Bun runner (`loki start`, default) | `.loki/checklist/checklist.json` items | that item's `verification[]` entries, id `<item id>:<type>:<n>`; `passed === true` counts | explicit, by construction |
| engine10 with `--spec` | acceptance criteria of the spec snapshot (`spec_file.ts` parseSpec) | `test.result` events of the run, id = check name (`runner:path`) | explicit if the criterion ends with `[check: id1, id2]`, else heuristic |
| engine10 text or PRD task | units from `autonomy/lib/requirements_contract.py` `extract_bound_requirement_units`; needs 2 or more units | same `test.result` events | heuristic |

Heuristic rule: a passing check matches when it shares at least 2 significant words (4 or more letters, minus a small stop list; all of them when the requirement has only one) with the check id plus command. It is a hint, not proof, which is why `method` is recorded.

Surfaces: the run summary next-step line reads `N requirement(s) uncovered, see: loki plan --requirements` when `N > 0`, inside the 8-line cap (engine10 `withNextLine` / `formatRunSummary`, and `autonomy/lib/run-summary.sh` for the bash summary). The JSON summary adds `requirements_uncovered` only when `N > 0`.

Known gaps: Heuristic matching is word overlap only and can both miss and over-claim, so use explicit `[check: id]` links for requirements that matter.
