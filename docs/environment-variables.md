# Environment variables

The operator-facing knobs, with defaults read from the source rather than from
memory. Every variable on this page is asserted by a test to still exist, so
this document cannot quietly rot into fiction.

## What this page is not

The codebase references a few hundred `LOKI_*` tokens. Most are internal
plumbing between the CLI and the runner (`LOKI_REG_TARGET` and similar), or prefix fragments that are never a
whole variable. Publishing that number as an "operator surface" would be
misleading, so this page covers only what an operator would deliberately set.

`loki config schema` lists 64 more keys that map to environment variables and
can be written to `.loki/config.yaml`. Those are not repeated here. The
variables below are the ones **not** in that schema -- historically the ones
with nowhere to look them up.

## Running a build

| Variable | Default | Effect |
|---|---|---|
| `LOKI_PRD_FILE` | none | Path to a spec file, as an alternative to the positional argument. |
| `LOKI_MAX_ITERATIONS` | `1000` | Hard cap on iterations. Reaching it is a deterministic terminal failure, not a success. Also in `config schema`. |
| `LOKI_BUDGET_LIMIT` | none | Spend cap in USD. The Loki 10 engine sets no dollar cap by default, with an API key or on a subscription; `--max-cost`, this variable or `budgets.per_run` sets one, and an unusable value fails closed. |
| `LOKI_RUN_DEADLINE_S` | unset (no limit) | Loki 10 engine: an outer wall-clock limit the run finishes inside, sealing what is done with a draft PR. `loki start --max-time 90m` sets it. |
| `LOKI_E10_DEFAULT_BUDGETS` | unset (off) | `1` restores the Loki 10 engine's old default budgets (900 s run cap sized up to 3600 s, stage limits, 2 fix rounds, 3 proof re-runs, 4 continues and $5 continue line, turn caps, the 20-file dependents cap). Without it, and with no user time limit, a run has no budget and ends when it is done or makes no progress. |
| `LOKI_E10_VERIFY_MAX_S` | unset (no maximum) | Time limit in seconds for one verify stage; `loki start --verify-max-time 20m` sets it. Without it verify is bounded only by a run time limit you set. |
| `LOKI_E10_NO_PROGRESS_ROUNDS` | `2` | With no budget: fix rounds, proof re-runs and continues end after this many rounds in a row without progress (fewer failing checks or unmet acceptance lines than the best round so far, a check that now ran, a plan file that now exists, or new outstanding work named). |
| `LOKI_E10_STALL_KILL_S` | `1800` with no time limit, else off | A session with no new output and no tree change for this many seconds is ended. |
| `LOKI_E10_LOOP_KILL_S` | `3600` | With no time limit: a session that keeps printing but changes nothing in the tree for this long is ended. |
| `LOKI_E10_CMD_SILENCE_S` | `1800` | A test or check command with no time limit is stopped after this long with no output, reported as not run. |
| `LOKI_E10_HANG_SILENCE_S` | `1800` | With no time limit: the supervisor stops a worker that sent no event and runs no process for this long, and seals what is done. |
| `LOKI_MAX_DURATION` | unset (no cap) | Wall-clock cap in seconds. Stops cleanly at the next iteration boundary with a `max_duration_reached` terminal status. `loki start --max-duration` also accepts `90m` / `2h`. |
| `LOKI_AUTO_CONFIRM` | unset | `true`/`false` to control prompts. Takes precedence over `CI`. |
| `LOKI_CLAIM_STALE_MIN` | `1440` | Minutes after which an issue claim branch `loki/issue-<n>` made on another machine counts as stale when it is still a bare claim commit (no work pushed, no pull request), by the claim commit's committer time. A new run of that issue then deletes it, leased on that exact tip, and claims the issue itself, saying so in one line. A claim with an open pull request or with work on it is never taken over automatically (use `loki claim --takeover <n>`). `0` turns this off. A run pushes no work until its pull request stage, so a run on another machine that is still building after this many minutes can be taken over; its later push is then refused and it stops with `claim lost`. |
| `LOKI_CONFIG_DUMP` | `0` | `1` prints the resolved configuration and exits **without starting a run or spending anything**. |
| `LOKI_CONFIG_FILE` | unset | Path of a config file (YAML, JSON or `.env`, with the keys `loki config schema` lists) that the bash CLI exports before `loki run`, `loki quick` and the bash start paths; `--config`, `--vars` or `--env-file` on the line win. A plain `loki start`, which goes straight to the Loki 10 engine, does not load it. |
| `LOKI_KEEP_RUN_BRANCH` | unset | When a Loki 10 run ends, Loki returns your checkout to the branch you started from (only when it has no uncommitted changes; otherwise it prints how to return), removes the run's leftover temporary worktrees, and deletes the `loki/e10-*` run branch. A branch that was pushed is simply deleted; an unpushed one is first saved as a git bundle in `.loki/runs/<run-id>/branch.bundle` (with `branch.json` holding the branch name and head SHA), and the summary prints the restore command `git fetch .loki/runs/<run-id>/branch.bundle <branch>:<branch>`. If the bundle cannot be written, the branch is kept. Run branches left by earlier runs are saved and removed the same way at the end of the next run (bundles without a run directory go to `.loki/runs/legacy-branches/`). A run that passed but published nothing (no remote, or `--no-pr`) keeps its branch checked out, a run you can still resume keeps its branch, and a live run's branch or a branch checked out in any worktree is never touched; branches not named `loki/e10-*` are never touched. `1` turns all of this off and keeps every run branch, as before. Independently of this setting, session id files are written in the run directory instead of loose in `.loki/`, and the next run moves older loose ones there. |
| `LOKI_E10_NO_FETCH` | unset | `1`: the Loki 10 engine runs no `git fetch` of the pull request target. Resolving the base, the check that a run starts from the target's tip, `--base-current` and the base sync of a continued draft then use the local view of `origin` as it is. |
| `LOKI_E10_BASE` | unset | A branch that intake treats as the pull request target when it checks whether the run is stacked on another Loki run and whether already-done evidence is merged, and that the start line names. The pull request itself still goes to the default branch, or to `LOKI_PR_BASE`. |
| `LOKI_E10_PROVE_BY_RUNNING` | `1` | On an issue run with the Claude provider, the implement session may start the repository's own services (and must stop what it started), is asked to prove the change by running it the way its real caller does, to finish every item the issue lists or end with `LOKI_UNFINISHED: <what is left>`, and gets no time-budget sentence. `0` leaves the issue-run brief as before. |
| `LOKI_E10_ENV_CARD` | `1` | On an issue run with the Claude provider, database and cache servers the repository needs (Postgres, Redis, MySQL or MariaDB, MongoDB) that are installed off PATH, for example as a Homebrew keg-only package, are added to the end of the implement session's PATH and named in its brief. `0` turns this off. |
| `LOKI_APP_COMMAND` | unset (detected) | The command that starts the repository's app for the app boot check (`autonomy/app-runner.sh`, run by the deep verify after a pull request opens and by the opt-in boot during verify) and for the runtime gate of the bash `loki verify` (`autonomy/verify.sh`: a call with flags other than `--fast` and the ones that go to the Loki 10 verifier, or a bare call in a repository with no Loki 10 run newer than its last proof). In the app boot check it may hold only letters, digits, `_ . / - =` and spaces, or the boot is refused; the bash `loki verify` runs it with `sh -c` as given. |
| `LOKI_APP_PORT` | unset (detected) | The port those same checks probe. It wins over the port detected from the start command or the compose file. |
| `LOKI_COMPOSE_FILE` | unset | Path to a compose file. When the file exists, the app boot check runs its `docker compose` config, status and `down` calls in that file's directory. Detecting a compose project (a `docker-compose.yml` or `compose.yml` in the repository root) and `docker compose up` do not read it. |
| `LOKI_E10_PROVE` | `0` (off) | On an issue run with the Claude provider, the issue's asks are listed word for word, a separate session writes one script per ask and the harness runs them on a fresh environment and on the base commit; the run is VERIFIED only when every ask passes on the change and fails without it. Off by default; `1` turns the stage on. `LOKI_E10_PROVE_BUDGET_S` (default `600`) is the stage's time, added to a sized run cap; `LOKI_E10_PROVE_SCRIPT_S` (default `120`) is each script's limit. |
| `LOKI_E10_ISSUE_ACCEPTANCE` | on | On an issue run, the label is checked against the issue's own acceptance lines: one short check marks each line met (with evidence that it was exercised) or not met, and any line not met makes the run PARTIAL. `0` turns the check and the cap off. `LOKI_E10_ISSUE_ACCEPTANCE_MODEL` picks the model for the check (default: the run's own model). |
| `LOKI_PR_LABEL` | on | Loki sets a GitHub label on the pull request and the issue: `loki: safe to merge` on VERIFIED, `loki: needs you` otherwise. `0` turns it off. |
| `LOKI_PR_FOOTER` | on | The pull request body ends with a "Built with Loki Mode" line and link. `0` leaves it out. |
| `LOKI_RUNTIME_GATE` | `1` | `0` skips the app boot check of the bash `loki verify`. |
| `LOKI_RUNTIME_HEALTH_PATH` | `/` | URL path the bash `loki verify` requests on the booted app to call it healthy. |
| `LOKI_SCOPE_SOFT_FILES` | `25` | Changed files above which the scope record of the bash `loki verify` reads warn. |
| `LOKI_SCOPE_SOFT_NET_LINES` | `500` | Net changed lines above which that scope record reads warn. |
| `LOKI_SCOPE_MAX_FILES` | unset | Changed files above which that scope record reads block. |
| `LOKI_SCOPE_MAX_NET_LINES` | unset | Net changed lines above which that scope record reads block. |
| `LOKI_BEFORE_AFTER` | on | `0` leaves the before and after section out of the pull request body. |
| `LOKI_MIN_FREE_MB` | `200` | Free megabytes the volume holding the repository needs before a run starts; preflight blocks the run below it. |
| `LOKI_PREFLIGHT_PROBE` | on | `0` skips the preflight check that the provider CLI is signed in. |
| `LOKI_PR_AUTHOR` | `me` | `bot` opens the pull request as the bot account (`LOKI_PR_BOT_TOKEN`); anything else opens it as you. Wins over `pr.author` in loki.yaml. |
| `LOKI_E10_PROOF_RERUN` | on | On an issue run, Loki runs the session's proof script (`$TMPDIR/loki-proof.sh`) again by itself after the session and every fix round, in a new empty directory; the acceptance check uses that run's real output and a failing re-run keeps the run from VERIFIED. `0` turns it off. `LOKI_E10_PROOF_RERUN_S` is its time limit in seconds (default 600). |
| `LOKI_E10_PROOF_ENTRY_PATH` | on | On an issue run with an author session, the independent prover is told to also check the existing page, screen or command through which a user reaches the new behavior (checks described as `entry path:`), so a server error on that path fails the proof even when the issue never names it. Not sent on `--seal-existing` or the non-thin route. `0`/off/false/no restores the 11.193.0 prover brief. Not the same as `LOKI_E10_PROOF_REACH`. |
| `LOKI_E10_PROOF_PER_CASE` | on | A vitest test file that fails on the base counts as the change's fail-then-pass proof when at least one failing case fails by assertion and every other failing case fails with an absent-value error (`is not a function`, `Cannot read properties of undefined`), instead of requiring every error in the file to be an assertion. Any other error, a failed suite or an unhandled error still disqualifies the file. Vitest's default reporter only in this release. `0`/off/false/no restores the whole-file rule. |
| `LOKI_E10_RELEVANCE_PER_CASE` | on | A base-red, head-green vitest file leaves the fail-then-pass proof only when every case that failed on the base by assertion is shown to be about something the change invented: the case's own text (the file with the other cases blanked and every import reduced to its module string) neither names nor reaches a changed symbol, and its failing statement names a symbol the change invented. A case that cannot be read, or fails either test, keeps the whole-file relevance rule for that file, so the rule only removes a file. Before, an exists-only assertion on an invented function counted when any case, import line or dynamic import in the file named a changed symbol the base has. Vitest's default reporter only. `0`/off/false/no restores the whole-file relevance. |
| `LOKI_E10_PROOF_BARE_ERROR` | on | A vitest failure block with no error name at all (a thrown `DatabaseException`, `HTTP404Error` or a bare string, printed `Unknown Error: boom`) disqualifies the file as fail-then-pass proof when the `Failed Tests` section parses, as a sibling named `DatabaseError` already does. A lone assertion with a `Caused by:` line still counts. `0`/off/false/no restores the 11.195.0 reader (`LOKI_E10_PROOF_PER_CASE=0` still restores 11.194.0). |
| `LOKI_E10_PROOF_BASE` | off | Set to `1` to turn it on. On an issue run, after its own passing run of the proof script Loki runs the same script once more against the base commit, in a throwaway checkout with the installed `node_modules` copied in (the working tree is not touched), and compares check by check. A check that also passes there proves nothing about the change. An acceptance line whose passing checks all pass there too is handed back to the session during the run, told to the acceptance reviewer and listed on the receipt (`proof_base`). When the base run prints no check (its setup fails there) or every check passes there, the comparison is reported as not available and changes nothing. `0` turns the base run off. `LOKI_E10_PROOF_BASE_CAP=1` (off by default) also makes it a cap: such a line is not met, so the run is not VERIFIED. Lines that ask that something keeps working, and the fresh-install line Loki adds, are never listed. Only `node_modules` is carried over, so on other stacks the base run usually cannot start and the comparison is not available. |
| `LOKI_E10_OWN_PROOF` | on | Set to `0` to turn it off. When no test read through a known runner fails before the change and passes after it, Loki runs the kept proof script in a copy of the checkout with the change's non-test files put back to the base commit (and in an untouched copy, as a control). A step that ran repository code, passes on the change and in the control, and fails without the change for a reason other than a missing file, module, command or symbol is the change's own proof (`own_proof` on the receipt). The working tree is not touched. |
| `LOKI_E10_FN_STEPS` | on | A step of the proof script whose command is a function the script defines (`loki_cmd 1 "..." run_tests`) is judged by the commands in the function's body, with the rules a direct step gets: it counts when the body runs the repository's runner or a path of the repository, never when it only reads a file or tests fixed values. The words after the function name are arguments and are never read as commands. A function defined twice, one whose body cannot be read to its end, and every function of a script that uses `eval`, `alias`, `unalias`, `unset -f`, `enable` or `shopt -s expand_aliases` are not opened. `0`/off/false/no restores the 11.197.0 reading (such a step is never counted). |
| `LOKI_E10_OWN_CODE_NAMES` | on | A name inside backticks on an acceptance line is the change's own code, not an outside product, when the change declares a symbol with exactly that name in a non-test code file and the acceptance list writes it as a call inside backticks (`` `median(xs)` ``). The line is then not held for naming a product the repository never used. A name the list never writes as a call (`` Use `stripe` for payments ``) and every capitalized name stay as before. `0`/off/false/no restores the 11.197.0 reading. |
| `LOKI_E10_OWN_PROOF_ROWS` | off | Set to `1` to run the without-change proof copies for the per-row basis even when a fail-then-pass test already proved the change (the 11.192.0 behavior). By default the step runs only when it decides something. |
| `LOKI_E10_THIN_AUTHOR_PROVES` | off | Set to `1` to put the prove-by-running block back into the thin-route author brief (the 11.192.0 brief). By default the author runs its own tests and the separate prover session starts the product. |
| `LOKI_PREFLIGHT_NARROW` | off | Set to `1` to restore the 11.192.0 preflight rule that let an OWNER, MEMBER, COLLABORATOR or APPROVED pull request narrow the work to the slice it does not cover. |
| `LOKI_E10_HANDBACK_ALL` | off | Set to `1` to hand every reviewer finding of a flag review to the fix turn (the 11.192.0 behavior). By default only DEFECT, UNMET and untagged findings are handed back; LIMIT and INFO are disclosed in the receipt. `LOKI_E10_REVIEW_KINDS=0` has the same effect. |
| `LOKI_E10_UNRUNNABLE_CHECK` | on | Set to `0` to turn it off. A check that could not run on the base commit or on the change, with the same start failure on both sides, does not hold the label when the change has its own fail-before, pass-after proof, no changed file is in the check's package or named in its output, and nothing else holds the label. The receipt lists it under `could_not_run`; the check keeps its failed result. |
| `LOKI_E10_PROVE_REPAIR` | `1` | The prove stage sends asks its scripts did not prove back to the implement session, two rounds at most, and reruns the scripts. `0` keeps the first result. |
| `LOKI_RERUN_GUARD` | `1` | Before any model call, `loki start owner/repo#N` checks for an open Loki pull request from the same owner that already covers the issue. If it is a draft with open holds (read from the local receipt of the run that opened it, else from the held lines of its body), the run continues it: it builds on that branch, takes the holds as its task, and updates the same pull request, which stays a draft until a run proves it. `--fresh` starts over from the base instead, and the new pull request names the one it replaces. Any other open Loki pull request stops the run with its URL and both choices. It never closes or comments on that pull request. If the open pull requests cannot be listed it stops too. Skipped with `--no-pr` and when the origin is not on GitHub (a local mirror). `0` starts the run anyway. |
| `LOKI_ISSUE_WHOLE_FIRST` | unset (on for Sonnet and stronger models, off on Haiku) | `loki start owner/repo#N` (and the runs `loki backlog` and `loki issues run` start) runs the issue as one whole-issue run and never splits it up front, whatever its size, on Sonnet and stronger models. A run that implements on Haiku (`--session-model haiku` or `small`, `--haiku`, a Haiku model override) keeps the up-front split of a large issue. `1` forces the whole-issue run on any model; `0` restores the split everywhere. Sizing, the plan and the checks are unchanged. |
| `LOKI_EPIC_PARALLEL` | provider slots, at most 4 (claude 4, opencode 1) | How many slices of a split issue (`loki start owner/repo#N` on a large issue under `LOKI_ISSUE_WHOLE_FIRST=0`) run at once. Slices with no dependency run at the same time, each in its own worktree; a slice that depends on another waits for it and starts on its branch. `1` runs them one at a time. A failing or spec-conflicting slice skips only the slices that depend on it. Slices share one `--max-cost` cap, which can be passed by up to (slices in flight - 1) session costs because each running session sees the cap at its next cost event. |
| `LOKI_SPLIT_ONE_PR` | `1` | A split issue ends in ONE pull request for the issue, not one per slice. Each slice still runs and verifies on its own branch; at the end Loki builds `loki/<issue>-combined` from the issue's base, one commit per slice (`<slice id>: <slice title>`) in dependency order, reruns every slice's sealed tests plus the tests the combined change impacts, seals one combined receipt that lists each slice's verdict (the combined verdict is the weakest slice's, lowered by anything the combined tree breaks), and opens one PR with a section per slice. A merge conflict between slices gets one resolve session; if it still conflicts, that slice (and the slices stacked on it) opens its own PR and the `Combined:` line says why. When the push is refused as a non-fast-forward because the origin already holds `loki/<issue>-combined` from an earlier run of the issue, the rerun publishes on `loki/<issue>-combined-<run id>` (never a forced push), and its PR body links the earlier open combined PRs for you to close; Loki never closes, edits or deletes them. Any other push failure is not retried and the `Combined:` line gives its reason. `0` opens one PR per slice, as before. |
| `LOKI_SPLIT_ONE_PR_MAX_FILES` | `150` | When the combined diff of a split issue touches more files than this, the slices open one PR each instead of one combined PR, and the reason is printed. |
| `LOKI_SPLIT_MAX_SLICES` | `8` | The most slices one split (or one program wave) may have. A value below 2 or not a whole number keeps the default; any larger value is used as given. A split over the cap is re-asked once with the limit. |
| `LOKI_TEST_COMMAND` | unset (detected) | `loki modernize heal <path> --phase <next> --resume` (also `loki heal`): the test command the phase gate runs (with `eval`, as given) before a resumed heal moves to the next phase; a failing run blocks the move. Unset, it is detected from `package.json`, `pom.xml`, `build.gradle`, `Cargo.toml`, `setup.py` or `pyproject.toml`, `go.mod` or a `tests/` directory, and with none of them the gate blocks. |

For a cost estimate before committing to a run, `loki plan <spec> --json` is
the better tool: it reports complexity, iterations, tokens and cost without
executing. See [cost controls](./cost-controls.md) for how the three caps
interact and why hitting one is a failure rather than a success.

## Choosing a model and provider

| Variable | Default | Effect |
|---|---|---|
| `LOKI_PROVIDER` | `claude` | `claude` or `opencode`. `codex`, `cline`, `aider` and `gemini` were removed and exit 2 with a migration line. |
| `LOKI_SESSION_MODEL` | `medium` | The capability tier for the run: `small`, `medium`, or `high`. See below. |
| `LOKI_SESSION` | `full` | How the build (implement) session is set up: `full`, `bare` or `auto`; also `loki start --session`. See "Build session" below. |
| `LOKI_SESSION_METER` | on | `0` turns off the one-line turn meter a bare build session sees after a command. |
| `LOKI_DETACH_SETTLE_S` | `3` | Seconds `--detach` waits to see the run survive before it reports "Detached". An engine exit inside the window is reported with the log tail and the engine's exit code. |
| `LOKI_DETACH_CAFFEINATE` | `1` | On macOS, `--detach` holds `caffeinate -i` for the run (blocks idle sleep, not a closed lid). `0` turns it off. |
| `LOKI_DETACHED` | unset | Set to `1` on a detached run. Informational. |
| `LOKI_MAX_TIER` | unlimited | Caps model tier, so a run cannot escalate past what you are willing to pay for. |
| `LOKI_MODEL_OVERRIDE` | unset | Overrides the resolved model outright. A route spec (`ollama/<id>`) works too. |
| `LOKI_MODEL_FAST` | unset | The claude provider's fast-tier model (the plan session and project-model discovery use it) when `LOKI_CLAUDE_MODEL_FAST` and `LOKI_MODEL_OVERRIDE` are unset. With none of them the fast tier is `sonnet`, or `haiku` with `LOKI_ALLOW_HAIKU=true`, or with `LOKI_SESSION_MODEL=small` while `LOKI_ALLOW_HAIKU` is unset. `models.cheap` in loki.yaml sets it for the runs `loki backlog` starts. Also in `config schema` (key `model.fast`). |
| `LOKI_MODEL_ROUTE` | unset | `<kind>/<id>` with kind `openrouter`, `ollama`, `lmstudio`, `llamacpp`, `vllm` or `custom`. Routes the Claude harness to that endpoint; `loki models` lists them, `loki models --local` discovers local runtimes. |
| `LOKI_MODEL_BASE_URL` | unset | Base URL for a `custom/<id>` route (required for `custom`). |
| `LOKI_MODEL_API_KEY` | unset | Token for a `custom/<id>` route (optional). OpenRouter reads `OPENROUTER_API_KEY`. |
| `LOKI_OPENCODE_MODEL` | unset | `provider/model` id passed to opencode (for example `openrouter/deepseek/deepseek-v3.2`). Also `LOKI_OPENCODE_FLAGS` and `LOKI_OPENCODE_CLI`. |
| `LOKI_CLAUDE_CLI` | `claude` | The claude command Loki runs with `LOKI_E10_INVOKER=cli`: the sessions, the tool-less consult and patch calls, and the version check. The start preflight looks it up on PATH for every claude run; when it is not found, a run with an API key and the bundled Agent SDK binary still starts on the SDK. |
| `LOKI_ADD_DIRS` | unset | Colon-separated directories passed as `--add-dir` to the claude calls of the bash commands (`loki chat`, `loki grill`, `loki plan --fast`), so they can read sibling repositories; entries that are not directories are skipped with a note. Build sessions of `loki start` do not get them. |
| `LOKI_SUBAGENT_CAPACITY` | on | The bash commands set `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` to `LOKI_SUBAGENT_SPAWN_DEPTH` (default `2`) when it is unset, and `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` to `LOKI_SUBAGENT_CONCURRENCY` when that is set; `0` sets neither. Build sessions of `loki start` are not affected. |
| `LOKI_XVENDOR_DEFAULT` | off | `1` makes an explicit `off` for `LOKI_REVIEW_PROVIDER` or `review:` in loki.yaml count, and adds the receipt line "judge shares builder vendor or none configured" whenever the review did not run on another vendor; with Claude as the only provider that is every run. |
| `LOKI_DOCS_MODEL` | `sonnet` | Model `loki docs generate` uses for each of its documentation calls. |
| `LOKI_VERIFY_LLM_MODEL` | `sonnet` | Model of the advisory diff review in the bash `loki verify` (`--no-llm` skips it). |
| `LOKI_VERIFY_LLM_DIFF_BYTES` | `200000` | Largest diff in bytes that review reads; a longer one is cut and the cut is recorded. |
| `LOKI_SDK_GRILL_MODEL` | `sonnet` | Model `loki grill` uses with `LOKI_SDK_GRILL=1`. |
| `LOKI_E10_IMPLEMENT_EFFORT` | provider default | Reasoning effort of implement sessions, for example `medium` or `high`. |
| `LOKI_LEAN` | off | `1` starts small and normal implement units on Sonnet and moves up one model after the first failed verify; needs `LOKI_ROUTER=1` or `auto`. |
| `LOKI_INFERENCE_GEO` | unset | `us` asks for US-only inference (priced 1.1x in cost reports), `global` for global; Agent SDK route only. |
| `LOKI_PRICE_TABLE` | built-in table | Path to a JSON file of model prices that adds to or overrides the built-in table for cost estimates. |
| `LOKI_DYNAMIC_PROMPT_SECTIONS` | `auto` | `keep` stops Loki passing `--exclude-dynamic-system-prompt-sections` to claude, so per-machine sections stay in the system prompt. |
| `LOKI_HOOK_EVENTS` | on | `off` stops passing `--include-hook-events` to the claude CLI (passed only when the installed CLI lists the flag) and stops writing the hook events an Agent SDK session reports to `events.jsonl` in `LOKI_DIR` (default `.loki/`) as `claude_hook_<name>` records. |
| `LOKI_EDIT_MODEL` | unset | Model for `loki edit`. |
| `LOKI_ROLE_PLAN`, `LOKI_ROLE_DEV`, `LOKI_ROLE_TEST`, `LOKI_ROLE_REVIEW`, `LOKI_ROLE_ADVISOR`, `LOKI_ROLE_HELPER`, `LOKI_ROLE_ESCALATE` | unset | The model for one role of a Loki 10 run (`--plan-model`, `--dev-model`, ... on `loki start`). See "A model per role" below. |
| `LOKI_MODELS` | unset | All roles on one line, `plan=opus,dev=haiku,test=haiku,review=sonnet,advisor=opus` (`--models`). A `LOKI_ROLE_<ROLE>` variable wins over its entry here. |
| `LOKI_ENGINE` | unset | `legacy` is refused with one line: the previous loop was removed. |
| `LOKI_TIER` | `oss` | **Not a model setting.** The open-core licensing seam. Leave it unset. |
| `LOKI_E10_STABLE_PREFIX` | on | Applies only when `LOKI_E10_PREFIX` is not `lean` (lean is the default for claude sessions and replaces the preset outright): engine10 sessions then send the `claude_code` preset with `excludeDynamicSections: true`, so the system prompt is byte-identical across stages and runs and hits the prompt cache. `0` restores the previous preset. |
| `LOKI_E10_INSTALL` | on | Up-front dependency install at intake. `0` disables it (same as `verify.install_deps: false` in loki.yaml); the run then reports the missing dependencies as NOT PROVEN. When on, each package whose dependencies are absent is installed once per run before the baseline, using the lockfile-frozen form when the package has a lockfile: `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable` (Yarn Berry) or `--frozen-lockfile`, `bun install --frozen-lockfile`, `uv sync --locked`, `poetry install` (already lock-honoring, kept as written), `pipenv install --deploy`, `cargo fetch --locked`, `BUNDLE_FROZEN=true bundle install`, `composer install`. These never rewrite the lockfile. A lockfile governs a package only when it sits in the package directory, or in an ancestor that declares a workspace containing it (package.json `workspaces`, pnpm-workspace.yaml, Cargo `[workspace]`, uv `tool.uv.workspace`); a standalone sub-project beside a root lockfile keeps its own install command. The install command is rewritten only if it is simple enough to reason about without a shell parser; otherwise it is left as written and recorded `locked: false`: a `||` anywhere (lock_note "fallback masks install failure"); any character outside letters, digits, space, tab and `_./=:@+,%~-` besides the separators `&&`, `;` and newline, or anything before the first install other than `cd <path>`, `export VAR=value` or plain VAR=value assignments, or any assignment to PATH, NODE_OPTIONS, BASH_ENV or ENV (lock_note "unparsed shell construct"); and an install followed by a `;` or newline command, which would mask its failure (lock_note "later command masks install failure"), so after the install only `&&` is allowed. If the locked install fails (for example the lockfile is out of sync with the manifest), the run reports NOT PROVEN with the real error and does not retry with a mutating install. With no lockfile, or no matching rule, the project's own install command runs and the receipt records `locked: false`. The project's own install scripts (for example npm postinstall) run just as they do for a developer, so disable the install for a repo you do not trust. |
| `verify.test_command` (loki.yaml, not an env var) | unset | The repo's committed test command for a Maven, Gradle, .NET or plain-javac repo, e.g. `verify:` then `  test_command: ./mvnw -B -pl app test`. Verify runs it instead of the detected `mvn`, `gradle` or `dotnet` invocation; its output must still carry the build tool's own test summary or the check is NOT PROVEN, never a pass. Changing loki.yaml in a run caps the verdict. Without it, Loki detects pom.xml, build.gradle(.kts), gradlew, mvnw, *.sln and *.csproj and uses the repo wrapper when present. |
| `receipts.pr_comment` (loki.yaml, not an env var) | `true` | One comment per run on its pull request with the signed receipt. The summary in it shows cost only on a private repository, but on a VERIFIED run the signed envelope in the comment is the whole receipt and includes the cost figures (the comment says so on a public repository). `false` posts no receipt comment, which keeps those figures private. Read at the run's base commit (its merge base with the default branch when `origin/HEAD` exists), so it counts only once committed on the default branch; the run's own edits do not count. |
| `pr.draft_early` (loki.yaml, not an env var) | `true` | When the run's branch already has an open pull request, the end of the run rewrites that same pull request (body and title) instead of opening a second one. `false` leaves the existing pull request's body as it was. Read at the run's base commit the same way as `receipts.pr_comment`. |
| `LOKI_REPO_BASELINE` | unset | `0` skips the intake repo profile and baseline test run. |
| `LOKI_ALLOW_CLAUDE_SIDECALLS` | unset | `1` (exactly) lets PRD enrichment, done recognition, the council voters, the USAGE.md refresh and the quickstart intent check prompt the `claude` CLI under a non-claude provider; `loki doctor --airgap` then reports that as required egress to Anthropic. |

### A model per role

A Loki 10 run (`loki start`, `loki "<task>"`) can run each kind of work on its own model:

```bash
loki start ./prd.md --plan-model opus --dev-model haiku --test-model haiku --review-model sonnet
loki start ./prd.md --models plan=opus,dev=haiku,test=haiku,review=sonnet,advisor=opus,escalate=sonnet
```

| Role | Flag | What runs on it |
|---|---|---|
| `plan` | `--plan-model` | the plan session |
| `dev` | `--dev-model` | implement, its retries and extra attempts, fix rounds, the patch protocol, the tournament candidates |
| `test` | `--test-model` | the Wall test author and re-author, the executable spec, the prove sessions |
| `review` | `--review-model` | the cross-review, the issue acceptance check, the pick between attempts, the conflict referee, the tournament judge |
| `advisor` | `--advisor-model` | the consult and the router advisor tool. It picks the model only and does not turn the advisor on: the consult is on with `LOKI_E10_OPUS_CONSULT=1`, the advisor tool with `LOKI_ADVISOR=1` (alone) or `LOKI_ROUTER=1` / `LOKI_ROUTER=auto` (with the router) |
| `helper` | `--helper-model` | intake checks: the already-done confirmation, project-model discovery, the open-choice vote, the ranked-remedy check |
| `escalate` | `--escalate-model` | a fix round after the same test failure repeats |

A value is `haiku`, `sonnet`, `opus`, `fable` or a model id (on `--provider opencode`, an opencode id). A role you set is exact: it is never
capped to `--model`, never downgraded, never climbed by the router, and the Wall keeps it instead of re-authoring on another model. With `--dev-model`
set, a repeated failure escalates only when `--escalate-model` names the model. A role you do not set keeps Loki's own choice, so a run with no role
behaves exactly as before. Precedence for each call: an older per-call variable (`LOKI_E10_WALL_TIER`, `LOKI_E10_ATTEMPT_MODELS`, `LOKI_E10_CONSULT_MODEL`,
`LOKI_E10_SELECT_REVIEW_MODEL`, `LOKI_E10_ISSUE_ACCEPTANCE_MODEL`, `LOKI_E10_EXEC_SPEC_MODEL`, `LOKI_E10_TOURNAMENT_MODEL`, `LOKI_E10_PRECEDENT_MODEL`,
`LOKI_E10_RANKED_REMEDY_MODEL`), then the role, then `--model` / `--session-model`, then Loki's default. When a role is set the start line names the
model per role (`models: plan opus, dev haiku, ...`; `auto` means Loki picks per call) and the receipt records the models each role started under
`models_by_role`. On the claude provider a value is `haiku`, `sonnet`, `opus`, `fable` or a model id from the catalog (`providers/model_catalog.json`, or
`LOKI_MODEL_CATALOG`), passed to the provider exactly as written; any other value (a typo such as `sonet`, another vendor's id) exits 2 with the
nearest known id. On opencode a value is passed through and opencode checks it. A bad value, a route id (`openrouter/...`: choose a route for the
whole run with `--model`), a role above `LOKI_MAX_TIER`, or any Claude role while `LOKI_MODEL_ROUTE` is set (the route serves every call; unset the
role or the route) exits 2 before any session, naming the role. On opencode, a call that only runs on the Anthropic API
(the consult, the votes, the acceptance check, the attempt pick, the tournament, the executable spec) is skipped when its role names a
non-Claude model, and the receipt's `tool_calls_skipped` names each skipped call with the reason (as it does for `LOKI_E10_PATCH`, which runs on
claude only).

`loki start ... --dry-run` runs the same checks for every input form (a task, a spec file, an issue reference) and exits 2 on a bad value; for an
issue reference nothing is printed on stdout (the check runs before the route), a task or spec preview has already printed its preflight lines. A valid call prints the `models:` line (when a role is set) and one line per role: `review: haiku (claude-haiku-5-5)` for a role
you set (with the id it resolves to), `plan: auto (Loki picks per call)` for a role you did not set, since the calls under one role can run on
different models. `loki route` and `--explain-route` print the route only and do not check the roles.

Fable (`fable`, `claude-fable-5-2`) runs as Fable on `loki start`, through `--model fable`, `--session-model fable` or a role; earlier releases ran
Opus for a `fable` pin, and the legacy bash engine still does. Fable answers on the Claude CLI and the Agent SDK sessions. With `ANTHROPIC_API_KEY` set,
the tool-less calls go to `/v1/messages`, where Fable is not yet verified: the start line and the receipt (`fable_raw_api`) say so, and a refused or
failed Fable call prints the API's reason and is never re-run on another model. `claude-fable-5-2` is priced by the fable row of the pricing table
(the Fable 5.1 rate); its own rate is not verified.

### Picking a model without naming one

You do not need to know any vendor's model names. Ask for a capability class
and each provider supplies its own latest model in that class:

| Tier | Means | Claude | opencode |
|---|---|---|---|
| `small` | cheap and fast | `claude-haiku-4-5` | `deepseek-chat` |
| `medium` | the workhorse (**default**) | `claude-sonnet-5` | `deepseek-v3.2` |
| `high` | the most capable | `claude-opus-4-8` | `deepseek-v3.2` |

```bash
LOKI_SESSION_MODEL=small loki start ./prd.md    # or: loki start --session-model small ./prd.md
```

`medium` is the default and resolves to the same model today's builds already
use, so setting it explicitly changes nothing. The older spellings
(`fast`/`development`/`planning`, and the Claude aliases `haiku`/`sonnet`/
`opus`) still work and are unchanged.

**To see what a tier actually resolves to on your machine, run `loki provider
models`.** It prints the dispatched model per tier per provider along with
which environment variable set it, so you can verify what you will really get
rather than trusting the table above.

Override a single tier for one provider with `LOKI_<PROVIDER>_MODEL_<TIER>`
(for example `LOKI_CLAUDE_MODEL_FAST=claude-haiku-4-5`), or every tier at once
with `LOKI_<PROVIDER>_MODEL`.

`LOKI_MAX_TIER` is the cost control worth knowing: it bounds escalation, while
`LOKI_BUDGET_LIMIT` bounds total spend. They answer different questions and are
usefully set together. Note that `LOKI_MAX_TIER` is a **ceiling** and
`LOKI_SESSION_MODEL` is a **choice** -- the ceiling still clamps the choice.

`LOKI_CLAUDE_TASK_BUDGET=<tokens>` sends the Agent SDK `taskBudget {total}` so the
model sees a countdown across the whole loop and wraps up instead of running out.
It is advisory only; `LOKI_BUDGET_LIMIT` is the enforcing cap. Unset, zero or a
non-integer sends nothing.

### Build session (`LOKI_SESSION`, `loki start --session`)

`full` (the default) runs the build session as Claude Code ships: its own system
prompt and every tool. `bare` runs it with one tool (Bash), a short fixed system
prompt that describes the loop and what happens after the session, and a shorter
brief: the task, the issue preflight facts, the lines the change is judged on and
how they are judged, the boundaries that apply on the machine and the finish line,
without Loki's coaching, repository map, retrieved project passages or plan.
Loki's checks after the build session (tests, the proof, the review, the label and
the receipt) run the same code in both modes; what they are given can differ, as the
plan bullet below says. `auto` picks `bare` when the implement model is
in the top class of `providers/model_catalog.json` for the claude provider (the
tier of `latest_planning` or a tier ranked above it) and `full` for any other model,
including one the catalog does not list. A new model needs a catalog line, not a
code change.

The setting is off (`full`) by default and has not been measured on a real set.

- Scope: the claude provider on the Agent SDK route, the build session of an
  issue run (a GitHub issue, or a text task on the work road) and its follow-up
  turns on the same session, including the prove stage's repair round. Every other
  stage and provider is unchanged. `LOKI_E10_INVOKER=cli`, `LOKI_LEGACY_BASH`,
  another provider, `--seal-existing` or a run that is not on the issue road runs
  `full`, and the start line says why.
- Refused together: `bare` exits 2, naming both, before any session starts when one
  of these is also set (a switch that depends on the implement model, such as
  `LOKI_E10_ATTEMPTS_EARLY` on Haiku, is checked after the issue is read); `auto`
  then runs `full`. `LOKI_E10_PLAN=always`,
  `LOKI_ROUTER` on or `auto` (also `--haiku`), `LOKI_E10_FIX_RESUME=1`, extra
  attempts (`LOKI_E10_ATTEMPTS`, `LOKI_E10_ATTEMPTS_EARLY` on Haiku,
  `LOKI_E10_CASCADE_V0`), `LOKI_E10_CASCADE`, `LOKI_E10_REPRO=1`,
  `LOKI_E10_VERIFIED_FINISH`, `LOKI_E10_WALL`, a compiled permission policy and
  `LOKI_CONFIRM=1`. Under `auto`, a set `LOKI_MAX_TIER` or `LOKI_TIER_ROUTING`
  also gives `full`.
- No plan session runs. An issue in prose is then judged on its title line, its
  tests and the review, because no plan session writes acceptance lines.
- Bash timeouts: 120 s by default, each command may set its own. The maximum is the
  build session's time left minus 10 s when you set a time limit, and the silence
  threshold minus 60 s (1,740,000 ms by default) when you do not. There is no derived
  turn cap; an explicit `LOKI_E10_MAX_TURNS` and smaller `BASH_DEFAULT_TIMEOUT_MS`
  or `BASH_MAX_TIMEOUT_MS` values are kept.
- After a command the session may see one line with the turn number of the session,
  the elapsed time and the context size; `LOKI_SESSION_METER=0` turns it off. Tool
  output is not trimmed in a bare session, since Bash is its only way to read a file.
- Every file a bare session writes goes through Loki's command guard, which reads
  the body of a heredoc: a command whose text holds a port assignment with a number
  (`PORT=3000`), a `--port` option with a number or a pipe into a shell is refused,
  so a file that needs such a line has to be written another way. A change to test,
  build, lint or type config, or to a lockfile alone, that the task does not ask for
  is put back after the session. A write outside the repository and the session's
  scratch directory is neither stopped nor put back, as with Bash in a full session.
- The start line says "Build session: bare (one tool, short prompt; Loki still
  proves the result)." and the `run.started` event carries `session_mode`. The
  receipt does not record the mode yet.
- This is not Claude Code's own `--bare` flag; Loki never passes that flag.

The idea comes from arXiv 2612.02442, which reports that decisions fixed before a
task help weaker models and cost frontier models accuracy and money.

### Web access is now off by default

Claude workers can no longer search or fetch from the web, and cannot read secret
files, unless you opt in. This is intended, not a bug. A worker that follows a
prompt-injected instruction in a web page or a file could otherwise send your
credentials to an outside site, so the default denies the tools that make that
possible:

- `WebFetch` and `WebSearch` are denied.
- `Read` of anything matching `.env*` (so `.env`, `.env.local`, `.envrc`, `.env.prod`, `.env.keys`, and the templates `.env.example`, `.env.sample`, `.env.template`), `*.pem`, and anything under `.aws/` or `.ssh/` is denied, anywhere on disk. The templates are blocked too: a deny beats any allow, so they cannot be carved out of the glob without missing secret names.

This applies to every Claude route (shell, TypeScript and Python launch sites),
whether `LOKI_PERMISSION_POLICY` is `compiled` or `legacy`. If the policy cannot
be compiled (invalid `LOKI_WEB_ALLOW_DOMAINS`, or Node missing), Loki prints a
warning and runs in `plan` mode instead of skipping the rules. Punycode (`xn--`)
domains are rejected the same way.

This is not complete secret-file protection: `Read` denies do not stop
`Bash(cat .env)` under `--dangerously-skip-permissions`.

To turn web access back on:

| Setting | Effect |
|---|---|
| `LOKI_WEB_ALLOW_DOMAINS=docs.python.org,*.example.com` | Allows `WebFetch` for those hostnames only (comma list, ASCII hostnames). `WebSearch` stays denied. Enforced with `LOKI_PERMISSION_POLICY=compiled`; the legacy route keeps both web tools denied and warns. |
| `allow` entry for `WebFetch` or `WebSearch` in your `claude_permissions` policy | Keeps that tool enabled. |
| `LOKI_WEB_POLICY=off` | Disables this policy entirely: no web or credential deny rules, the previous behavior. |

### Secret-looking variables are not passed to agent sessions

An agent session does not get environment variables that look like secrets:
names with a part such as `KEY`, `TOKEN` or `PASS`, names containing
`PASSWORD`, `SECRET` or `CREDENTIAL`, every `AWS_*` and `AZURE_*` name, and URLs
that carry `user:password@`. The model provider's own login and the package
registry credentials a build needs (`NPM_TOKEN` and the like) are kept. The
`session.started` event records how many were withheld (`secrets_withheld`).

If your tests need one of them inside the session (a database password, a
cloud key), list it in your own Loki settings file:

```bash
loki config set --global session.keep_env 'PGPASSWORD,MYCLOUD_*'
```

That writes `~/.config/loki-mode/settings.json`
(`{ "session": { "keep_env": "PGPASSWORD,MYCLOUD_*" } }`; a JSON list works too).
Without `--global` the command refuses: the list is yours, never the project's.

Each entry is an exact name or a prefix ending in `*`; a comma-separated string
works too. Listed names are kept in every session of the run, even when they
look like secrets, container sessions included, and database connection
settings too (a session given the run's own scratch folder otherwise gets none
of them). Each `session.started` event records `secrets_kept_by_user` and the
names in `secrets_kept_by_user_names` (never a value), so a reviewer can see
what the agent could read. When something is withheld and your list is empty,
the run prints one line on stderr saying how to keep a name (not with `--json`
or `--quiet`; it is also on the first `session.started` as `secrets_hint`).
The file is read once per run, and a session can neither read nor write it
(it is on the same deny list as `~/.ssh` and `~/.aws`). A listed name that is not set is
ignored. A malformed entry prints one line and is skipped; it never stops a
run. The list is read only from that file in your home folder: a repository's
`loki.yaml`, `.loki/config.yaml`, `.loki/config/settings.json` or `.env`
cannot add to it, so a repository cannot ask for your cloud keys. The GitHub
token names (`GH_TOKEN`, `GITHUB_TOKEN` and the enterprise pair) are governed by
`LOKI_ALLOW_AGENT_GITHUB_TOKEN`, not by this list.
Model calls that are not agent sessions (one-turn judges, the patch
protocol, the review agent) keep only the model provider's login and the
package registry credentials: your list
does not reach them.

## Steering the loop

These control how the engine decides what to do next.

| Variable | Default | Effect |
|---|---|---|
| `LOKI_RISK_TIER` | computed | Raises the verification tier (`low`, `medium`, `high`) above the one computed from the diff. Lowering is ignored unless `LOKI_RISK_OVERRIDE_REASON` is also set. |
| `LOKI_RISK_OVERRIDE_REASON` | unset | Recorded reason that lets `LOKI_RISK_TIER` lower the computed tier. Stored in the risk record and shown in the run summary. |
| `LOKI_E10_PUBLIC_GAP` | off | `1` caps a run at PARTIAL when an added public function is called by no agent-independent passing test (experimental: line numbers can shift in files with multi-line docstrings or template literals). |
| `LOKI_E10_ALREADY_DONE_CHALLENGE` | on | `0` believes an implement session's first LOKI_ALREADY_DONE without the one challenge resume. |
| `LOKI_EARNED_MERGE` | `0` | `1` lets `loki merge pr` merge on its own when every changed path has earned it (`loki trust --check`): at least `LOKI_EARNED_MERGE_MIN_VERIFIED` VERIFIED receipts whose run changed that path and whose pull request is recorded as merged (`loki runs --outcomes`), zero reverts in git history, and no protected path. Anything else leaves the pull request open. |
| `LOKI_EARNED_MERGE_MIN_VERIFIED` | `20` | VERIFIED receipts each changed path needs for an earned merge (at least 1). A receipt counts only when its run's pull request is recorded as merged in the repository record; an open, closed, unread or missing pull request does not count, and the refusal says how many receipts were left out. |
| `LOKI_EARNED_MERGE_PROTECTED` | unset | Extra space-separated path globs that never merge on their own, on top of `.github/`, `.loki/`, `.env*`, `.envrc` and `CODEOWNERS`. |
| `LOKI_E10_INTAKE_ASK` | asks only on a terminal | When stdin and stdout are a terminal, the questions the understand call leaves open are asked once, as numbered choices (Enter takes the default, no time limit; the wait counts against no time cap). `0` never asks: each default is taken and recorded with its evidence, and a question with no defensible default stops the run for `loki answer`. `1` also keeps the stop at a spec conflict when the Opus consult is on (`LOKI_E10_OPUS_CONSULT=1`), instead of building on an inferred intent. |
| `LOKI_E10_ASSUME` | off | `1` never asks and also takes the default of a blocking question that has one (a blocking question with no default still stops the run); each choice is recorded, and one that no confirmed evidence decides keeps the label below VERIFIED. |
| `LOKI_E10_PROOF_LOOP_MAX` | no limit (`3` with `LOKI_E10_DEFAULT_BUDGETS=1`) | How many times a failing re-run of the proof script goes back to the session before the run is sealed; `0` only reports. |
| `LOKI_E10_REVIEW_FOLLOW_MAX` | no limit (`1` with `LOKI_E10_DEFAULT_BUDGETS=1`) | How many times review findings go back to the session; `0` never. |
| `LOKI_E10_REVIEW_EXTRA_ROUNDS` | no limit (`1` when a hand-back limit is set) | How many extra builder turns the closing review may start; `0` gives the one-turn route. |
| `LOKI_JUDGE_MAX` | no limit (`6` with `LOKI_E10_DEFAULT_BUDGETS=1`) | Most judge calls one run may make; a reused answer does not count. |
| `LOKI_E10_SESSION_TURNS` | unset | A turn limit for Haiku implement and fix sessions; setting it turns those session stop rules on. |
| `LOKI_E10_SESSION_TOKENS` | unset | A new-token limit for Haiku implement and fix sessions; setting it turns those session stop rules on. |
| `LOKI_CONFIG_FENCE` | on | `0` lets implement and fix sessions edit test, build, lint or type config and lockfiles that the task does not ask about. |
| `LOKI_WALL_HOLDOUT_RATIO` | `0.2` | Share of the Wall's checks held back from the implement session and run only at verify, up to `0.9`; `0` turns the holdout off. |
| `LOKI_RUN_LESSONS` | on | `0` stops runs from recording lessons from their stop checks and outcomes. |
| `LOKI_LESSONS_REJECTED` | off | `1` also learns lessons from pull requests that were closed without being merged. |
| `LOKI_SECURE_SCAN_BASE` | merge-base with `origin/HEAD` | Git ref the pre-PR scan of added lines for provider keys compares against. |
| `LOKI_E10_COMPACT_CARD` | off | `1` sends the task card and progress again after a session compacts its context (Agent SDK route only). |
| `LOKI_FAILOVER` | on | `0` turns off moving a stage to the next provider when the current one is down. |
| `LOKI_FAILOVER_PROVIDERS` | every installed provider | Comma list of providers to fail over to, in order. |

### Opt-in extras

These add a model session or prompt text and are off by default, because the
head-to-head benchmark (`benchmarks/h2h/RESULTS.md`) showed them adding cost
with no gain in pass rate. Set each to `1` to turn it on.

| Variable | Default | Effect |
|---|---|---|
| `LOKI_REVIEW_DEFAULT` | off | With no reviewer configured, a medium risk run asks its own CLI for one code review before seal. Off, the receipt lists "one reviewer" as not proven. A high risk run gets that review by default either way, and a configured reviewer (`review:` in loki.yaml, `LOKI_REVIEW_PROVIDER`, a reviewer agent) always runs. |
| `LOKI_ORG_GRAPH` | off | Adds a short "Org knowledge" block to the implement brief on `loki start`: the services this repo defines, who owns the paths the task touches (CODEOWNERS), services in other ingested repos that depend on this one, and ADRs or decision docs that match the task, each line citing repo, path and line. At most 1500 bytes. This repo is re-ingested on every run; other repos are as fresh as their last `loki memory graph ingest`. The size and line count are recorded in `.loki/runs/<id>/lessons-injected.json`. The graph is per machine (not shared across a team) and does not yet read trackers or chat. Repos without an origin remote are keyed by directory name, so two such directories with the same name share facts. With the switch off nothing is spawned or written. |
| `LOKI_KNOWLEDGE_DIR` | `~/.loki/knowledge` | Directory of the org knowledge store (`graph.json`, `patterns.jsonl`). |
| `LOKI_PR_PASSPORT` | on | Set to `0` to leave the proof passport (signed DSSE receipt and public key) out of the PR receipt comment. Only VERIFIED runs get one, and never when the receipt holds local paths or is over 60000 characters. See `docs/PROOF-PASSPORT.md`. |
| `LOKI_ATTEST` | off | Set to `1` to write `attestation.dsse.json` beside each sealed run's receipt: one in-toto Statement v1 (Loki's own predicate type `https://autonomi.dev/loki/attestation/v1`, no SLSA claim) in a DSSE envelope signed with the receipt key. It references by sha256 the receipt, the event log prefix the signed receipt binds (named `events.jsonl#lines=1-N`: the digest covers those lines, not the whole file) and the AI-BOM, and lists the checks, the review, the policy decisions and approvals inside that signed prefix, the change id, and the control rows from `loki-ts/data/control-mapping.json` whose evidence is present (NIST SP 800-218 SSDF tasks only, with NIST's own cross-references from that document marked as not verified by Loki; the AICPA Trust Services Criteria and ISO/IEC 27001:2022 Annex A are listed with status "source not read": they contribute no row and no coverage is implied, and `loki verify` says so). Every copied name and id passes through the secret patterns of `loki-ts/src/util/redact.ts` and a home-path mask; a changed value is kept in its redacted form and counted in `redacted`. Approver identities (a login or an email) are copied as recorded. It is not a compliance claim. `loki verify` checks it whenever it sits beside the receipt, or given as the file; `loki proof bundle <run-id> --attest` (or `--audit <from>..<to> --attest`) builds one after the fact over the signed log. With `--audit ... --attest` the archive's `verify.sh` requires an attestation and an AI-BOM for every run it lists. Nothing signed at seal records that an AI-BOM was written, so outside such an archive a bundle with no AI-BOM cannot be told apart from one whose AI-BOM was removed after sealing and re-signed by the key holder; `loki verify` says so on its line. Outside such an archive a deleted `attestation.dsse.json` is not detectable in this release: `loki verify` then checks the receipt as before (recording the attestation in the signed receipt needs a seal change and is not built). `loki verify` derives the event log binding from the files and the number of log lines the bundle saw, never from the bundle's own words, and its line counts from the log on disk the change events after the bundle's prefix (those the bundle listed and those appended since it was written) and it counts policy decisions and approvals from the log on disk under the strongest signed prefix it validates itself (the first end seal when one exists, else the prefix the receipt binds), saying how many entered the signed log after the bundle was written, so its line never shows fewer signed decisions than the log holds. The bundle's `generator.version` must be a plain version string; for a bundle bound at seal it must equal the `loki_version` the signed receipt records, and for one made after the fact `loki verify` prints which Loki made it. Its lines in `loki verify` output start with `evidence bundle:`. A failure to write it is one stderr line (`evidence bundle skipped: ...`) and never changes the run. |
| `LOKI_PR_LESSONS` | off | Adds lessons from earlier runs and merged PRs to the implement brief: only a failing check, a restored test edit or a spec conflict on a file this run will touch, one line each, at most 400 bytes. Each run's injected lessons are recorded in `.loki/runs/<id>/lessons-injected.json`. Lessons are recorded either way, including checks that blocked a session stop. Separately, once a person starts the improvement loop in a repository (`loki improve loop`), a run lesson that loop has on trial or kept reaches the brief with this unset; `LOKI_NO_PR_LESSONS=1`, `loki improve loop off` or `LOKI_IMPROVE_LOOP=off` stops that. |
| `LOKI_PR_LESSONS_APPROVAL` | on | A lesson learned from a merged PR is proposed and runs do not read it until it is approved: `loki lessons approve <id>`, or the base commit's AGENTS.md (or another guide) carrying its `loki-lesson:<id>` marker or `.loki-checklist.json` carrying its id. `loki lessons apply <id>` writes the proposed edit for you to commit; Loki never commits or posts it. Lessons stored before are read as before. `0` turns approval off. |
| `LOKI_OUTCOMES` | on | On an issue run, reads what happened to this repository's earlier Loki pull requests (merged as delivered or edited, with files and line counts; closed; reverted; check runs) through `gh api` GET calls to the repository's own host, only when gh is signed in there, keeps them in the repository record (`outcomes.jsonl`), and adds a short block to the implement brief when a model judges them relevant to the task. Advice only: it changes no label. Set to `off` to skip the reads and the block. `loki runs --outcomes` prints the table. |
| `LOKI_COMPARE_ID` | unset | A short id (letters, digits, `.`, `_`, `-`) that two runs of the same issue share so `loki runs --compare` reads them as a pair. Run the issue once as usual and once with the input switched off, both with the same id: `LOKI_COMPARE_ID=k1 loki start owner/repo#N --no-pr`, then `LOKI_COMPARE_ID=k1 LOKI_KNOWLEDGE=off loki start owner/repo#N --no-pr --fresh` (or `LOKI_OUTCOMES=off` for the earlier-outcomes block). Each run records what it read (`knowledge-read.json`, `outcomes-brief.json`). `loki runs --compare knowledge` (or `outcomes`) prints finish rate, cost, time and fix rounds for each arm and says plainly when there are fewer than 5 runs per arm or 5 pairs. It never says an input helps. `LOKI_KNOWLEDGE=off` withholds both the `.loki-knowledge/` facts and the project-docs passages from the brief (each is recorded); it does not hide a `KNOWLEDGE.md` already merged or the pointer line in `AGENTS.md` and `CLAUDE.md`, so the off run can still open the page itself. Only a pair holds the issue fixed. |
| `LOKI_WORKED_EXAMPLE` | off | Adds an earlier VERIFIED run as a short worked example to the implement brief, only when the new task is a near-duplicate of it. |
| `LOKI_E10_ALREADY_DONE_CHECK` | off | Runs the separate already-done confirmation on a direct task too. Issue tasks always get it; on a direct task the implement session reports already-done itself. |
| `LOKI_MUTATION_PROOF_JOBS` | `1` (serial) | How many test files the fail-then-pass proof runs at once on the base commit (1 to 8). Above 1 the files run together and every file that failed there is run again alone, so the list of files that prove the change is the same as in a serial run; the cost is one extra run per failing file. |

### Why runs fail (loki improve)

`loki improve` reads the run records Loki already keeps and says who or what
held each run below VERIFIED. It makes no model or network call and never
changes a label, a check or a verdict. These settings shape what it reads and
how the improvement loop moves.

| Variable | Default | Effect |
|---|---|---|
| `LOKI_IMPROVE_LOOP` | observe | `off`, `observe` or `enforce`. Wins over the switch file `loki improve loop off/observe/enforce` writes (`~/.loki/improve/switch.json`). In observe a candidate is counted and only a person promotes it; in enforce the loop tries the oldest ready lesson by itself, one at a time, and takes it back when it does not help. |
| `LOKI_IMPROVE_WINDOW` | 30 | Newest run folders read per repository. |
| `LOKI_IMPROVE_MIN_OBSERVE` | 3 | Later runs a candidate must reach before it can be tried. |
| `LOKI_IMPROVE_MIN_TRIAL` | 5 | Runs with the lesson applied before it is kept or taken back. |
| `LOKI_IMPROVE_MAX_OPEN` | 5 | Candidates watched or ready at one time, per repository. |
| `LOKI_IMPROVE_MIN_LABELS` | 10 | Marks needed before `loki improve agreement` prints a rate. |
| `LOKI_RUN_KIND` | user | `eval` or `bench` (both stamped `eval`) or `test` marks a run that `loki improve export --training` never exports. Set it for evaluations and benchmarks in a checkout where export is allowed. |

### Verification depth (risk tier)

The v10 verify stage classifies risk on the diff (the artifact), never on the
prompt, and records the result in `.loki/state/risk-tier.json`. The run
summary prints its one-line `summary` (also `summary.risk` under `--json`; in
default output only while the 8-line cap still holds). A record older than the
run start is ignored, and a classification failure never fails verify.
`loki review --risk` (`autonomy/lib/review_risk.py`) is a separate 0-100
advisory score and is unchanged.

- high: a sensitive path (auth, crypto, payments, migrations or `.sql`, CI config, lockfiles, infra, `.env`), a deleted test file, public API surface (openapi/swagger, `.proto`, `.d.ts`, `api/`, `routes/`, `public/`, index files), 15+ files, or 500+ changed lines.
- medium: an existing test or test config modified, 4+ files, or 100+ changed lines.
- low: everything else. Test files are never counted as sensitive.

| Tier | Selected checks | Recorded as not run |
|---|---|---|
| low | targeted tests, lint of changed files | full test command, reviewer, council, security scan (skipped by design) |
| medium | low plus full test command, one reviewer | one reviewer (and the full test command when no runner was detected) |
| high | medium plus full suite, council, security scan | council, security scan (and the full test command and full suite when no runner was detected) |

Targeted tests and lint always run. At medium and high, verify also runs the
detected full test command (the `deep.ts` per-runner table); a full-test
failure counts like any failing check, and a `not_run` result is added to
`not_proven`. Reviewer, council and security scan are not run by fast verify at
any tier, so they stay recorded as not run; nothing marks a skipped check as
passing. Whatever the tier, a push Loki makes of a run's work first checks for
secrets (the secret part of the security scan, `stages/pr.ts` `scanBeforePush`):
the lines the change adds against its base, and the lines each commit being sent
added and a later one removed, because the history is pushed too. A match is not
pushed: the branch stays on this machine and one line names the file, the line
and, for an earlier commit, the commit. A new file that only has a secret-like
name (`.npmrc`, `*.pem`) is pushed, the pull request is a draft where Loki can
open one as a draft, and one line names the file; at the high tier verify itself
still refuses such a name. When the check cannot finish, the push goes on in the
same way and one line says so. Not covered: what a merge commit adds and a later
commit removes, commits already on origin, the run folder a Hub worker pushes as
its evidence commit (`.loki/runs/<id>`), `loki github publish`, and the GitHub
Actions publish job. Record shape: `{version, tier, computed, reasons[], stats{files, lines,
sensitive[], tests_modified[], tests_deleted[], api[]}, checks_selected[],
checks_deferred[], override?, override_ignored?, summary}`.

Known gaps: the outcome record does not yet use this tier; public API detection is path-based, not a semantic diff of
exports; a full-test failure that also fails on the base is not subtracted.

## Timeouts

| Variable | Default | Effect |
|---|---|---|
| `LOKI_PROVIDER_CALL_TIMEOUT` | `7200` (seconds); unset for an engine session unless `LOKI_E10_DEFAULT_BUDGETS` is on | Hard ceiling on a single claude CLI call, as a backstop against a process that streams forever without converging. An engine session with no time limit has no call ceiling by default; the session runner's silence and loop kills still end a hung one. `0` means no ceiling. |
| `LOKI_GATE_TIMEOUT` | `300` | Seconds the bash `loki verify` (`autonomy/verify.sh`; see `LOKI_APP_COMMAND` for when it runs) gives its build gate (`npm run build`, `go build ./...` or `cargo build`) and its test gate. The test gate runs without a limit when neither `timeout` nor `gtimeout` is installed. |
| `LOKI_POLICY_TIMEOUT_S` | `30` | Seconds the policy check may run during `loki merge pr`; past it the merge is refused. |
| `LOKI_PLAN_FAST_TIMEOUT` | `120` | Seconds each of the two model calls of `loki plan --fast` may run. |
| `LOKI_NEXT_ESTIMATE_TIMEOUT` | `20` | Seconds `loki next --suggest` waits for its cost estimate before it says the estimate is unavailable. |
| `LOKI_USAGE_LIVE_TIMEOUT` | `20` | Seconds the usage governor (`loki queue`) waits for the live Claude usage reading. |
| `LOKI_USAGE_MEASURE_TIMEOUT` | `40` | Seconds the usage governor waits for its measuring call to Claude. |
| `LOKI_VERIFY_LLM_TIMEOUT_S` | `120` | Seconds the advisory diff review of the bash `loki verify` may take. |
| `LOKI_RUNTIME_BOOT_TIMEOUT` | `45` | Seconds the bash `loki verify` waits for the app to boot and answer. |
| `LOKI_APP_PORT_RECONCILE_SECS` | `12` | Seconds Loki watches a booted app's log for the port it really listens on. |
| `LOKI_PREP_LOCK_TIMEOUT` | `120` | Seconds a run waits for another run's worktree preparation lock. |
| `LOKI_PUSH_RETRY_S` | `5` | Seconds before a failed push or fetch of the run branch is tried once more (0 to 60). |
| `LOKI_ISSUES_GH_TIMEOUT_MS` | `120000` | Milliseconds each `gh` call of `loki issues run` may take. |
| `LOKI_QUEUE_ITEM_TIMEOUT_MIN` | unset (no limit) | `loki queue work`: a time limit, in minutes, on each queue item it runs; an invalid value is ignored with a note. |
| `LOKI_BACKLOG_STOP_GRACE_S` | `30` | Seconds `loki backlog` waits for its runs to stop after Ctrl-C or a time limit before killing them. |
| `LOKI_CHAT_START_WAIT` | `15` | Seconds `loki chat` waits for a run started with `/run` to show up. |
| `LOKI_WORKSPACE_PLAN_TIMEOUT` | `600` | Seconds the planning call of a multi-repository workspace run may take. |
| `LOKI_QUICKSTART_CLASSIFY_TIMEOUT` | `15` | Seconds quickstart waits for the model to classify a request before it scores keywords instead. |
| `LOKI_PROVIDER_PROBE_TIMEOUT_MS` | `3000` | Milliseconds the Hub waits for each provider CLI's version probe on its providers page. |
| `LOKI_SEAL_DIFF_TIMEOUT_S` | `1800` | Seconds the MCP tool `loki_seal_diff` waits for the seal before it gives up. |
| `LOKI_E10_WALL_LIMIT_S` | `90` small tasks, `180` otherwise | Seconds one Wall session may run. |
| `LOKI_E10_REVIEW_BOX_S` | no limit (`300` with `LOKI_E10_DEFAULT_BUDGETS=1`) | Seconds one independent review may run. |
| `LOKI_E10_HYGIENE_BOX_MS` | `20000` | Milliseconds the review's scan for ignored or build files a run added may take; past it the review says the scan could not finish. |
| `LOKI_FETCH_ISSUE_TIMEOUT_MS` | `60000` | Milliseconds Loki waits to fetch the issue at the start of an issue run. |
| `LOKI_DOCTOR_HELPER_TIMEOUT_MS` | `15000` | Milliseconds each `loki doctor` helper may take before it is reported as skipped. |
| `LOKI_STATUS_PROBE_TIMEOUT_MS` | `10000` | Milliseconds `loki status --probe` waits for the last deploy's health URL. |
| `LOKI_VPR_GH_TIMEOUT_MS` | `60000` | Milliseconds each `gh` call of `loki verify-pr` may take. |
| `LOKI_E10_STALL_S` | `900` | Seconds of silence from a worker before the stall watchdog acts. |
| `LOKI_HOOK_TIMEOUT` | `30` | Seconds the command guard hook may take per command (1 to 99999). |
| `LOKI_PUSH_PR_TIMEOUT_MS` | `300000` | Milliseconds the push and pull request creation may take before they are cut off. |
| `LOKI_E10_NOTIFY_TIMEOUT_MS` | `5000` | Milliseconds Loki waits for a Slack or signed webhook notification before moving on. |
| `LOKI_MIRROR_LOCK_WAIT_MS` | `900000` | Milliseconds a run waits for another run's lock on the shared repository record. |
| `LOKI_SAFE_GIT_CONFIG_TIMEOUT_MS` | `30000` | Milliseconds allowed for reading git config before the safe-git check gives up. |
| `LOKI_E10_ISSUE_CAP_FACTOR` | `1.5` | With `LOKI_E10_DEFAULT_BUDGETS=1`: multiplier on the time a whole-issue run gets over what its plan sizes; `1` adds nothing. |
| `LOKI_E10_ISSUE_MIN_CAP_S` | `2400` | With `LOKI_E10_DEFAULT_BUDGETS=1`: the shortest time limit a whole-issue run is given; `0` removes the floor. |

Setting it to `0` disables that guard entirely, which is the pre-v8.12
behaviour: a hung provider then has nothing to stop it. The timeout does not
retry. Re-running a coding agent that may already have edited files is not
protective, so a timed-out call fails to the normal failure path instead.

## Output volume

| Variable | Default | Effect |
|---|---|---|
| `LOKI_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `LOKI_QUIET` | `0` | `1` is shorthand for `warn`. |
| `LOKI_LANDING` | `0` | `1` makes a bare `loki` print the text landing screen instead of starting the local dashboard. |
| `LOKI_MCP_MAX_RESULT_BYTES` | `24000` | Largest MCP tool result Loki returns before cutting it and marking it truncated; values under 1000 are ignored. |
| `LOKI_SIGNIN_WARN` | on | `0` turns off the warning that a claude.ai sign-in is about to expire. |
| `LOKI_FORECAST` | on | `0` turns off the usage forecast `loki queue` prints. |
| `LOKI_MCP_TOOL_TOKEN_WARN` | `10000` | Estimated tokens of attached MCP tool definitions above which Loki prints a warning. |

**Errors are never suppressed.** `error` is the floor, so even the quietest
setting still prints failures -- a verbosity control that could hide why a
build failed would be a footgun. An unrecognized value falls back to `info`
rather than silencing the run, so a typo in a pipeline config cannot blind you.

Available as flags too: `loki start --quiet`, `loki start --log-level LEVEL`.

Decorative output (the HUD, the completion card, the start headline) already
suppresses itself when stdout is not a TTY, so CI logs were never the wall of
banners you might expect. These variables control the remaining `[INFO]` and
`[STEP]` lines.

## Platform integration

| Variable | Default | Effect |
|---|---|---|
| `LOKI_DURABLE_STATE` | `0` | `1` enables durable state **and** the richer process-exit contract that lets Kubernetes distinguish a deterministic failure from a crash. See [exit codes](./exit-codes.md). |
| `LOKI_SDK_LOOP` | unset | No longer selects a loop: `loki start` routes through `autonomy/route.sh` to the default engine (Loki 10), whose Claude sessions use the Agent SDK unless `LOKI_E10_INVOKER=cli`. Setting it prints a one-line notice. |
| `LOKI_ALLOW_AGENT_GITHUB_TOKEN` | unset | By default `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN` are withheld from the agent's environment (the agent runs as the user, so OS keychain and credential files are not yet isolated; P9-ISOLATION is in design). On the Loki 10 engine (`loki-ts/src/runner/github_token.ts`'s `withholdGithubTokens()`) the tokens are dropped from the process outright; only Loki's own push child (`autonomy/lib/engine10-push.sh`) gets them back. Exactly `1` lets the agent inherit the tokens as before; that is a Rule of Two exposure, and a one-line stderr warning is printed. |
| `LOKI_ADDRESS_RULE_FILES` | `1` (on) | A `loki address` fix (and so `loki address --watch` and the follow-up pass of `loki issues watch`) is held, not pushed, when it changes a rule file or a secret-named file on its own: `.github/`, `.claude/`, `CODEOWNERS`, `REVIEW.md`, `AGENTS.md`, `CLAUDE.md` and the other agent guides, or a path named in `autonomy/lib/secret-paths.json` (`.env*`, `*.pem`, `.aws/`, `.ssh/`). A fix for a failing check never changes a rule file; a conflict merge may take the base branch's version of one; a review thread on the file, or a comment naming it, may change a rule file. `0` turns the hold off. |
| `LOKI_CONTROL_AUTOSTART` | on | `0`: `loki start` neither starts nor revives the dashboard (the Control Plane); `loki dashboard` still starts it. `LOKI_CONTROL=0` turns the Control Plane off everywhere. |
| `LOKI_CONTROL_PLANE_URL` | unset | Base URL of a Control Plane. The live status line of a run without `--verbose` or `--json` shows it, and an issue run's status comment links the run there (`<url>/#/runs/<source>/<run id>`, http or https only; the comment falls back to `LOKI_CONTROL_URL` when this is unset). Loki only prints and links it; nothing is sent to it. |
| `LOKI_RUNNER_NAME` | unset (`user@host`, a pod's name, or `runner-<id>` for a remote Hub) | The name this machine's runs show under in the Hub's Runners view. |
| `LOKI_RUNNER_ID` | unset (a stored random id) | A fixed runner id for this machine, for example a StatefulSet pod name; a value that is not an `rn_` id is hashed into one, the same every time. |
| `LOKI_RUNNER_POOL` | unset (in CI: the repository and `:ci`) | A pool label shown on this runner in the Hub. |
| `LOKI_RUNNER_WHERE` | detected | Where the runner runs, shown in the Hub: `machine`, `container`, `pod` or `ci`. |
| `LOKI_USAGE_ROOT` | `~/.claude/projects` | Folder of Claude session transcripts the usage governor scans. |
| `LOKI_MEMORY_HOOK_DISABLED` | unset | `true` makes `loki memory enable-hook` leave `~/.claude/settings.json` untouched. |
| `LOKI_LOG_FILE` | `.loki/wrapper.log` | Where `scripts/loki-wrapper.sh` writes its log. |
| `LOKI_STATE_FILE` | `.loki/wrapper-state.json` | Where `scripts/loki-wrapper.sh` keeps its retry state between restarts. |
| `LOKI_E10_KEEP_USER_SHELL` | unset | `1` keeps your own `SHELL` for Claude sessions instead of `/bin/bash` (a shell alias such as `ls=eza` can hang agent commands). |
| `LOKI_NO_SKILL_LINK_HEAL` | unset | `1` stops Loki repairing a provider skill link that points at a removed or different install. |
| `LOKI_FAST_VERIFY_CACHE_DIR` | `~/.loki/cache/fast-verify` | Where `loki verify --fast` keeps its per-repository cache. |
| `LOKI_DOCKER_IMAGE` | `asklokesh/loki-mode:latest` | Image `loki docker` runs; `--image` sets it for one call. |
| `LOKI_DOCKER_TTY` | `auto` | `1` always gives `loki docker` a terminal, `0` never. |
| `LOKI_DOCKER_MOUNTS` | unset | `loki sandbox start`: a JSON list of mount preset names that replaces `dockerMounts` in .loki/config/settings.json. |
| `LOKI_NO_DOCKER_MOUNTS` | unset | `true`: `loki sandbox start` mounts no presets (same as `--no-mounts`). |
| `LOKI_WORKTREE_BASE` | `$TMPDIR` (else /tmp) | Folder under which `loki sandbox` creates its git worktrees. |
| `LOKI_SANDBOX_CLEANUP` | `true` | `false` keeps the sandbox worktree when `loki sandbox stop` runs. |
| `LOKI_SANDBOX_DEPRECATION_QUIET` | unset | `1` hides the Docker Desktop microVM deprecation notice of `loki sandbox`. |
| `LOKI_GROUP_TEST_CMD` | the repository profile's test command | The test command (whitespace-split) a parallel group runs after it integrates the units. |
| `LOKI_TERMINAL_EXIT` | `20` | Exit code of `loki start` that the queue consumer treats as final and does not retry. |
| `LOKI_PAGERDUTY_WEBHOOK_SECRET` | unset | Turns on `POST /pagerduty` on the trigger server and checks PagerDuty v3 signatures with it. |
| `LOKI_PAGERDUTY_SERVICE_MAP` | unset | JSON file mapping a PagerDuty service id to a repository checkout; without it an incident starts no run. |
| `LOKI_INCIDENT_MAX_COST` | `10` | Dollar limit passed as `--max-cost` to each PagerDuty incident run of the trigger server. These runs start unattended, so they are the one place Loki sets a limit of its own. Any value you set replaces it (up to 99999.99); `0` means no limit. A value that is not a number starts no run and says why. |
| `LOKI_INCIDENT_MAX_TIME` | `30m` | Time limit passed as `--max-time` to each incident run, for the same reason. Seconds, `Nm` or `Nh`; any value you set replaces it; `0` means no limit. |
| `LOKI_ASK_BIN` | `claude` on PATH | With the Hub's Ask on (`LOKI_CP_ASK=1`): the program it runs to answer a question. |
| `LOKI_ASK_MAX_JOBS` | `2` | With Ask on: questions the Hub answers at once; more get a 429. |
| `LOKI_ASK_MAX_USD` | `1` | With Ask on: the dollar budget of one answer. |
| `LOKI_ASK_TIMEOUT_S` | `600` | With Ask on: seconds one answer may run. |
| `LOKI_CONTROL_STREAM_HEARTBEAT_MS` | `15000` | Milliseconds between keep-alive lines on the Hub's live run and Ask streams; lower it behind a proxy that closes idle connections. |
| `LOKI_CONTROL_STREAM_MAX` | `32` | Most live run and Ask streams the Hub keeps open at once; more are refused. |
| `LOKI_CP_ACCURACY_MIN_AGE_DAYS` | `7` | With the Hub's accuracy ledger on (`LOKI_CP_ACCURACY=1`): days a merged change must age before "no revert found" counts it as kept. |
| `LOKI_WORKSPACE_FILE` | `~/.loki/control/workspace.json` | Where the Hub saves its orgs, projects and their repositories. |
| `LOKI_CHROMA_HOST` | `localhost` | ChromaDB host for the MCP code search tool and the code indexer; the MCP read-only mode allows only a local host. |
| `LOKI_CHROMA_PORT` | `8100` | ChromaDB port for MCP code search and the code indexer. |
| `LOKI_CHROMA_COLLECTION` | `loki-codebase` | ChromaDB collection for MCP code search and the code indexer. |
| `LOKI_MANAGED_SETTINGS` | the Claude Code managed-settings paths | With the compiled permission policy: the managed-settings.json whose permission cap and deny rules Loki applies. |
| `LOKI_PARENT_SPAN_ID` | unset | A 16 character hex span id; the OTEL bridge makes each exported run a child of it. |
| `LOKI_COMPLIANCE_SNAPSHOT_INTERVAL_HOURS` | unset (off) | Minimum hours between compliance evidence snapshots taken by `loki compliance snapshot`. |
| `LOKI_PR_BOT_TOKEN` | unset | GitHub token used only for the push and pull request when `LOKI_PR_AUTHOR=bot` or `pr.author: bot`; unset, Loki says so and opens the pull request as you. |
| `LOKI_WATCH_LABEL` | `loki` | The issue label `loki issues watch` follows; `--label` wins. |
| `LOKI_SLACK_ALLOWED_USERS_FILE` | unset | File of allowed Slack user ids for `loki slack` (commas or whitespace), read again on every event; an unreadable file rejects everyone. |
| `LOKI_LINEAR_ACCOUNT` | unset | A name for the Linear account, so queued Linear updates survive a token renewal. |
| `LOKI_SERVICENOW_ACCOUNT` | unset | A name for the ServiceNow account (token without a user), so queued updates survive a token renewal. |
| `LOKI_SERVICENOW_CHANGE` | unset | `1` creates one ServiceNow change request, keyed on the pull request, when a run finishes with a pull request. |
| `LOKI_SERVICENOW_CHANGE_TYPE` | `normal` | Type of the change request `LOKI_SERVICENOW_CHANGE=1` creates. |
| `LOKI_E10_DASHBOARD_PORT` | `57375` | Port of the run dashboard (1 to 65535). |
| `LOKI_VERIFY_TASK_FILE` | unset | For a run started from text: the current task file `loki verify` compares with the sealed task, to say whether it drifted. |
| `LOKI_AUDIT_VERIFIER` | the installed `loki` | Command the `verify.sh` inside a `loki receipt bundle --audit` archive runs to verify each receipt. |
| `LOKI_AUDIT_EXPECT_KID` | unset | Key id the `verify.sh` inside a `loki receipt bundle --audit` archive requires; same as its `--expect-kid`. |
| `LOKI_CONTROL_RESTART_MAX` | `5` | Crashes allowed in 10 minutes before `loki control serve` stops restarting its server and records why (`loki control status` prints it). `0` never restarts. 20 in 24 hours is the other limit. |
| `LOKI_CONTROL_RESTART_BACKOFF_MS` | `1000` | Delay before the first restart; it doubles each time up to 30 seconds. |
| `LOKI_QUEUE` | unset (off) | `control` turns on the Control Plane work queue (new, off by default, exercised against stubs only; see [the work queue section of the enterprise page](../wiki/Enterprise.md#work-queue-loki_queuecontrol)). On a `loki control serve` server it mounts `/v1/queue`; for `loki queue`, the trigger server and `autonomy/queue-consumer.sh` (`LOKI_QUEUE_BACKEND=control`) it uses that queue. Unset, every one of them behaves exactly as before. |
| `LOKI_QUEUE_MAX_ACTIVE` | `4` | Server side, with `LOKI_QUEUE=control`: items leased at once from the store, across every worker. |
| `LOKI_QUEUE_MAX_ACTIVE_PER_REPO` | `1` | Server side: items of one repository leased at once. Raise it only when each worker of that repository runs in its own checkout. |
| `LOKI_QUEUE_MAX_OPEN` | `10000` | Server side: queued plus leased items; an enqueue past it is refused (429). |
| `LOKI_QUEUE_RETENTION_DAYS` | `30` | Server side: finished items and the queue's actions rows are removed after this many days (also the window in which a replayed enqueue is recognised). |
| `LOKI_QUEUE_MAX_RELEASES` | `20` | Server side: how many times one item may be handed back because another loki run was active in its worker's checkout; after that it fails with that reason. |
| `LOKI_QUEUE_KILL_GRACE_SEC` | `10` | `loki queue work`: seconds between SIGTERM and SIGKILL when a run's process group is stopped (an abort, a lost lease, the item time limit). A process the run started in its own session (setsid) is outside the group and is not stopped. |
| `LOKI_QUEUE_LEASE_SEC` | `300` (`loki queue work`), `120` (trigger server) | A worker's lease, renewed by a heartbeat every third of it. 10 to 3600. |
| `LOKI_QUEUE_POLL_SEC` | `5` (`loki queue work`), `2` (trigger server) | How often an idle worker asks the store for work. |
| `LOKI_AI_MARKING` | unset (off) | `1` (exactly) adds machine-readable trailers to the Loki commit (`AI-Generated: true`, `AI-Provider`, `AI-Model`, `Loki-Receipt`, after `Loki-Run`) and one `AI-Generated: true (...)` marker line under the verdict in the PR body. Values are single-line and bounded. Off, the commit and PR body are byte-identical to before. |
| `LOKI_ACTOR` | unset (git `user.name`) | Who asked for a run (`actor` in the intent record on `run.started`), and who approves with `loki policy approve` when `--by` is not given. |
| `LOKI_SERVICENOW_URL` | unset | ServiceNow instance base URL (for example `https://acme.service-now.com`) for run write-back. ServiceNow write-back is off unless this is https (http only to a loopback host), a credential is set (`LOKI_SERVICENOW_TOKEN`, or `LOKI_SERVICENOW_USER` and `LOKI_SERVICENOW_PASSWORD`) and `LOKI_WRITEBACK_ISSUE` holds an incident or change request number (`INC...`, `CHG...`); an http URL to another host is skipped with one stderr line. `loki doctor --airgap` names the host. The other ServiceNow settings are listed at the top of `loki-ts/src/integrations/servicenow.ts`; [the enterprise page](../wiki/Enterprise.md) covers the outbox that retries the write-back. |
| `LOKI_VPR_IMAGE` | unset (picked from the repository) | The container image `loki verify-pr` runs the pull request's checks and installs its dependencies in (`scripts/verify-pr-sandbox.sh`). Unset, Loki picks a pinned image from the repository (`node:22-bookworm-slim`, `python:3.12-slim-bookworm` or `golang:1.23-bookworm`, by digest) and pulls it once. Set, the image must already be present locally; Loki never pulls it, and a missing one is BLOCKED (exit 2). See `docs/verify-pr.md`. |
| `LOKI_VPR_MEMORY` | `2g` | Memory limit of each `loki verify-pr` container (tmpfs use counts against it). Docker size such as `1536m` or `4g`. |
| `LOKI_VPR_CPUS` | `2` | CPUs of each `loki verify-pr` container (a number such as `1` or `1.5`). |
| `LOKI_VPR_DISK` | `1g` | Size of the in-memory work folder each `loki verify-pr` check run copies the source into (`/work`; `/tmp` is 512m). |
| `LOKI_VPR_TIMEOUT` | `900` | Seconds each `loki verify-pr` container run may take (an install, a check, or a package suite), 1 to 3600. |
| `LOKI_VPR_DOCKER` | `docker` | The docker binary `loki verify-pr` calls (tests point it at a stub). |
| `LOKI_DOCKER_PRUNE` | `1` | `loki docker start` first pulls the Loki image (default `asklokesh/loki-mode:latest`) and removes older `asklokesh/loki-mode` images, never the one just pulled or one a running container uses. `0` skips both the pull and the removal. |
| `LOKI_EXTRA_PORTS` | unset | `loki sandbox start` (container sandbox): extra port mappings, comma separated (`3000:3000,8080:8080`), each passed to `docker run --publish` as written. The dashboard port is published on 127.0.0.1 only; a mapping here without a host address follows Docker's default, every interface. |

`LOKI_DURABLE_STATE=1` is the one to set in a Job or task definition. Without
it every failure collapses to exit 1 and the platform cannot tell "re-running
this is pointless" from "this crashed and should resume".

## Precedence

Command-line flags beat environment variables, which beat `.loki/config.yaml`,
which beats `~/.config/loki-mode/config.yaml`.

To see what actually resolved, without starting a run:

```sh
LOKI_CONFIG_DUMP=1 loki start ./prd.md
```

## Setting these persistently

`loki config set` writes to the config file for the keys it supports:

```sh
loki config set budget 25
loki config set provider claude
loki config set maxTier sonnet
```

`loki config schema` lists every key the config file understands, and
`loki config show` prints the current effective values.
