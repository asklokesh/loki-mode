**What this skill does.** It hands the user's task to the Loki 10 engine, follows the run until it ends, and tells the user the outcome, the pull request (if any) and the signed receipt in plain words. The engine does the work: it derives a delivery contract from the task, writes checks from the task alone before touching code, implements, verifies, and seals a signed receipt at `.loki/runs/<run-id>/receipt.json`. This session does not plan, write code for the task, or run its own build loop; the engine owns the run. Guide: `docs/v10/GUIDE.md` in the installed package.

**Prerequisite:** run `loki doctor` once; it checks the provider CLI, auth, git and runtime, and prints the fix for each failure. The engine runs inside a git repository: in a folder with files that is not one, `loki start` exits 2 before any spend.

---

## Step 1: Work out the input

`loki start` takes one input and detects its kind:

| Input | Example |
|-------|---------|
| Task text (quoted, with spaces) | `loki start --detach "add a /health endpoint that returns 200"` |
| GitHub issue | `loki start --detach owner/repo#123` or the issue URL (`https://github.com/o/r/issues/42`) |
| Jira issue | `loki start --detach jira:PROJ-456` or the Jira `/browse/` URL |
| PRD or spec file | `loki start --detach ./prd.md` (.md, .json, .txt, .yaml) |

A bare number (`123`, `#123`) or a bare key (`PROJ-456`) is read as task text, not as an issue, so always pass the full issue form. Take the task from what the user asked for in this conversation. If there is no task at all, ask the user for one line describing it; that is the only question to ask before starting.

Check the route without spending anything: `loki route start <input> [flags]` prints the engine, provider, model and input kind, and exits 2 with a one-line reason on a flag the engine does not support.

## Step 2: Start the run in the background

A run can take longer than one shell call is allowed to block, so start it detached:

```bash
loki start --detach "<task>"          # or an issue ref or PRD path
```

`--detach` re-launches the run in its own session and prints the log path, the follow command (`loki status --follow`) and the cancel command (`loki cancel`). Closing the terminal does not stop it.

Flags the engine accepts on this path:

| Flag | Effect |
|------|--------|
| `--no-pr` | Build and verify without opening a pull request |
| `--max-cost N` | Cost cap in USD (default: none; the run stops when done or making no progress) |
| `--max-time DUR` | Outer time limit, seconds or `90m` / `2h` |
| `--provider opencode` | Run the opencode CLI in a container |
| `--provider pi` | Run Loki's loop in a container with Pi calling the model |

For opencode or Pi, pass `--model` to `loki start` with the provider. The launcher sets the corresponding model variable. The engine itself refuses a raw `--model` or `--parallel` with exit 2 (by default a run works in its own git worktree, leaving the user's checkout untouched, with Claude Code's sessions on this machine; `--isolation checkout` works in the checkout, `--isolation container` runs the sessions and checks in containers). Use only the flags above unless the user names another one; check it with `loki route start` first.

**MCP alternative.** When the loki-mode MCP server is connected, `loki_v10_run(ref, repo_path)` starts the same engine in the background (it runs `loki <ref>` in `repo_path`, which must be inside the server's project root) and returns `run_id`, `pid` and `log_path` without blocking. `ref` is task text or an issue ref (`owner/repo#N` or an issue URL); a PRD file is not accepted there, so start a PRD with `loki start --detach ./prd.md`.

## Step 3: Follow the run

Poll until the run ends:

```bash
loki status            # one line: run id, state, outcome; then cost, PR and receipt path
loki status --json     # fields: run_id, state, stage, outcome, pr_url, receipt_path, cost_usd, blockers
```

`loki status --follow` prints one line per event until the run ends; Ctrl-C detaches and never stops the run. Run it in a background shell if you use it, so it does not hold the session past the shell time limit. Over MCP, `loki_v10_status(repo_path, run_id)` returns `phase`, `done`, `verdict` (once done), `cost_usd`, and `blocked_question` for a BLOCKED run.

While it runs:

- Do not edit the repository or anything under `.loki/` yourself. The engine seals the diff it made; a later change to a sealed file makes `loki verify` read UNCHECKED (head drift).
- **BLOCKED run:** the engine stops and asks one question when the task cannot be met as written. The question is in `blockers` (`loki status` prints it on its `Blockers:` line; MCP returns it as `blocked_question`). Show it to the user in plain words, then pass their answer with `loki answer [run-id] "<text>"` (or `--choice <n>`). `--decide` lets Loki decide from the issue and the project; the run is then labelled NOT PROVEN until a person confirms. The run continues under the same run id.
- **Stop:** `loki cancel` writes a cancel request the engine reads at the next stage boundary.

## Step 4: Report the outcome and the receipt

When `outcome` is set, tell the user in plain sentences: what the outcome means, the pull request link or local branch, the receipt path, and the cost. Then check the receipt:

```bash
loki verify <run-id>   # or bare: loki verify (newest run)
```

`loki verify` re-hashes the receipt, checks its signature and checks it against the run's event log. Only exit 0 (`verdict: VERIFIED`) means verified. Report UNCHECKED (exit 2) or any other verdict as it is, never as verified, with the reason line it prints. A run that opened a PR returns the checkout to the starting branch, so `loki verify` there reads UNCHECKED (head drift); verifying it needs the run's branch (`git fetch origin loki/<run-id> && git checkout --detach FETCH_HEAD`). That changes the user's checkout, so offer it instead of doing it. Over MCP, `loki_v10_verify(receipt_path, repo_path)` runs the same check.

| Outcome | Exit | Say to the user |
|---------|------|-----------------|
| VERIFIED | 0 | Done, and the checks prove it. |
| ALREADY_SATISFIED | 0 | The code already does what was asked; nothing changed. |
| NOT PROVEN | 6 | The work is done but not fully proven; name what is not proven. |
| FAILED | 1 | The run failed; name the checks still failing. |
| BUDGET_STOP | 3 | A cost or time cap ended the run. |
| BLOCKED | 4 | The task cannot be met as written; relay the question and answer it to continue. |
| STALLED | 5 | A fix round left the same failures, so fixing stopped. |
| CANCELLED | 130 | Someone stopped the run. |

Give the pull request link from `pr_url`; when it is empty, say the branch stayed local. A VERIFIED run opens a ready PR, a NOT PROVEN run a draft titled `[NOT PROVEN]`, and a FAILED run with committed work a draft titled `[FAILED: <check>]`, unless `--no-pr` was set.

Run outcomes and receipt verdicts are two vocabularies: the receipt seals one of VERIFIED, NOT PROVEN, ALREADY_SATISFIED, SPEC_CONFLICT or FAILED. For anything short of VERIFIED, read the receipt's `not_proven` and `checks` fields and name what was not proven; do not soften it. Full table: `docs/exit-codes.md`. Receipts and keys: `docs/SIGNED-RECEIPTS.md`.

---

## Providers

Claude Code (`--provider claude`) is the default. With only `ANTHROPIC_API_KEY` set and no CLI login, the same option runs the bundled Anthropic Agent SDK. To use Claude Code on another endpoint, set `LOKI_MODEL_ROUTE=<kind>/<id>`.

Use `--provider opencode` for the opencode CLI or `--provider pi` for Loki's loop with Pi making model calls. Both use a container. Build the sandbox image with `loki sandbox build`. For OpenRouter, set `OPENROUTER_API_KEY` and use `--model openrouter/<vendor>/<model>`. To persist the model choice in your environment, set `LOKI_OPENCODE_MODEL` or `LOKI_PI_MODEL`, respectively. The retired provider names `cline`, `aider`, `codex`, `gemini` and `loki` exit 2 with migration instructions. See `skills/providers.md`.

The previous bash loop was removed: `--engine legacy` and `LOKI_ENGINE=legacy` are refused with one line, and every input runs on Loki 10.

---

## Command list

<!-- generated:commands -->
Commands (generated from `loki-ts/src/cli/registry.ts`; full reference in `docs/CLI-REFERENCE.md`):

`start`, `chat`, `status`, `verify`, `receipt`, `stop`, `undo`, `deploy`, `doctor`, `config`, `control`, `practice`
<!-- /generated -->
