# First hour

One page: install, check, run, read the result, verify it. Everything else is in the [user guide](v10/GUIDE.md), and every command is in the [CLI reference](CLI-REFERENCE.md).

Two ways in:

- An issue to a pull request: loki start owner/repo#123
- An idea to a running app proved line by line: loki start "<idea>", then loki app-proof run (a live preview link: loki deploy --help; not yet tried on a real account)

Free doors, no model call: loki verify-pr owner/repo#123 checks any pull request in a container (needs Docker), and the loki-seal plugin refuses "done" while tests are red (Claude Code only).

Windows: not tested; use WSL.

**Run a first task with a model.** Our target is your first label in 15 minutes. Allow for provider charges.

```bash
npm install -g loki-mode        # 1. install
loki doctor --fix               # 2. what is missing, with the command for each thing
loki tour --live                # 3. a tiny real fix in a temporary repository; asks before using a model
loki start owner/repo#123       # 4. or: an issue of your own
```

Step 3 or 4 can end in a label such as VERIFIED, TESTED, NOT PROVEN or FAILED. The first one prints the time since the install, or since the first timed `loki doctor` or run, for example `First label: TESTED, 9 min 12 s after the install.` Exact times stay on your machine in `~/.loki/first-label.json`.

## 1. Install

Loki runs on Bun, and the npm package brings it. You also need Node.js 20+, git and curl, and for issue refs and pull requests the GitHub CLI (`gh`, logged in with `gh auth login`). Python 3.8+ and jq are optional. Claude Code (`claude`) is the default provider:

```bash
npm install -g @anthropic-ai/claude-code
claude auth login
```

Homebrew, Docker, the slim install and the other channels are in [INSTALLATION.md](INSTALLATION.md).

## 2. Check

`loki doctor --fix` checks Bun, git, your provider and your login, creates the state folders and a default config, and prints the command for anything missing. It never runs sudo. Run it from the project folder for local defaults; from your home directory it skips project settings and leaves the legacy `~/.loki/config` file alone. A blocked repair exits with code 1.

Before setting up a model:

- `loki onboard` reads stack markers, test commands and tools on your path in the current folder (for a monorepo, repeat in each package). It runs no project code, installs nothing and contacts no provider, so it does not show that tests pass. `--json` adds skipped files and command sources.
- `loki tour` checks a bundled sample receipt and shows what happens when it changes.
- `loki tour --delivery` rehearses local Git merges, preview, staging and rollback in disposable projects ([offline example](DEPLOYMENT.md#try-the-whole-flow-locally)). It needs no model account.
- `loki onboard access owner/repo` says how far your GitHub sign-in reaches; with `--require` it exits 2 when it is known to reach further than that repository.
- `loki onboard --preflight` checks local Git, gh and Docker for checking an open pull request, not repository access or the runner image. For an exact result, see [pinned CLI verification](verify-pr.md#verify-an-exact-pair-of-commits) or [MCP verification](dev/mcp-capabilities.md#verify-a-pull-request-from-an-mcp-client).

## 3. Run

```bash
cd your-repo
loki start "add rate limiting to /api/login"
```

Also accepted: `loki start prd.md` and `loki start owner/repo#123`. At a terminal, plain words work too: `loki fix the login bug`, `loki check my changes`, `loki stop the run`; `loki --why <words>` shows the command and starts nothing, and `loki` alone shows what needs you (the Hub is `loki dashboard`).

Add `--no-pr` to skip the pull request. The pull request uses your `gh auth login` credentials; on a repo you cannot push to, Loki pushes the branch to your fork and opens the pull request from it (`LOKI_PR_FORK=0` turns that off). Preview the route first with `loki route start prd.md`.

There is no default spend cap, with an API key or on a subscription login: a run stops when it is done or makes no progress. Set one with `--max-cost <usd>`.

Not in a repo? `loki start` with no task shows a sample receipt and spends nothing.

## 4. Read the result

Every run ends with one block:

<!-- generated:summary -->
```
Outcome:    VERIFIED
Done:       all 3 things asked for passed their checks
Left:       nothing
Who:        you
Next:       Review and merge the pull request
PR:         https://github.com/you/repo/pull/12
Cost:       $0.42
Details:    .loki/review/HANDOFF.md
```
<!-- /generated -->

`Left` names what is still open and why, `Who` says whose turn it is, and `Next` is the one thing to do now. `Cost` reads `not measured` when the provider reported none.

## 5. Verify

```bash
loki verify
```

It re-checks the receipt's hash, signature and event log, and prints a verdict. Exit 0 is the only verified: a CI gate is `loki verify || fail`. Other codes are in [exit-codes.md](exit-codes.md). To undo a run: preview with `loki undo <run> --plan`, apply with `LOKI_UNDO=1 loki undo <run>`. To talk to a running build: `loki chat --attach`.

## Local and other models

```bash
LOKI_MODEL_ROUTE=ollama/qwen3-coder loki start prd.md
LOKI_MODEL_ROUTE=openrouter/deepseek/deepseek-v3.2 loki start prd.md   # needs OPENROUTER_API_KEY
```

Routes: `openrouter`, `ollama`, `lmstudio`, `llamacpp`, `vllm`, and `custom` (set `LOKI_MODEL_BASE_URL`). They run through the Claude harness, so cost, kill blocking and receipts still apply.

## Summarize first-use attempts

`loki onboard pilot-summary FILE` summarizes anonymized first-use attempts from a local file. It does not collect them or prove consent. Set `source` to `rehearsal` for synthetic rows or `consented_pilot` for approved ones. Each row needs a unique ID, a cohort (`ready` or `blocked`), elapsed seconds and an outcome: `useful`, `prerequisite`, `stopped`, `time_limit` or `no_useful_result`.

```json
{
  "schema": "loki.first-use-pilot/1",
  "source": "rehearsal",
  "attempts": [
    {"id":"p1","cohort":"ready","elapsed_seconds":210,"outcome":"useful"},
    {"id":"p2","cohort":"blocked","elapsed_seconds":600,"outcome":"prerequisite"}
  ]
}
```

The report gives each cohort's enrollment, unfinished reasons, median time of useful attempts and count of useful results under 600 seconds.
