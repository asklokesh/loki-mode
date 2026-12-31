# First hour

Install, go to a project, say what you want.

```bash
npm install -g loki-mode                  # 1. install
cd your-repo                              # 2. go to a project
loki "add rate limiting to /api/login"    # 3. say what you want
```

At a terminal, Loki asks before it installs the model program (Claude Code) or signs in, and the default answer is no. With an API key and no current Claude Code CLI, the first run downloads the agent program (about 400 MB, once) without asking. There is no default spend cap, with an API key or on a subscription login: a run stops when it is done or makes no progress. Set one with `--max-cost <usd>`.

Loki runs on Bun, and the npm package brings it. You also need Node.js 20+, git and curl, and for issue refs and pull requests the GitHub CLI (`gh`, logged in with `gh auth login`). Python 3.8+ and jq are optional. Claude Code (`claude`) is the default provider, and you can set it up yourself:

```bash
npm install -g @anthropic-ai/claude-code
claude auth login
```

Homebrew, Docker, the slim install and the other channels are in [INSTALLATION.md](INSTALLATION.md).

Also accepted: `loki start prd.md` and `loki start owner/repo#123`. Add `--no-pr` to skip the pull request. The pull request uses your `gh auth login` credentials; on a repo you cannot push to, Loki pushes the branch to your fork and opens the pull request from it (`LOKI_PR_FORK=0` turns that off). Preview the route first with `loki route start prd.md`. Not in a repo? `loki start` with no task shows a sample receipt and spends nothing.

Before a first task, if you want to:

- `loki onboard` reads this folder's stack markers, test commands and tools without running project code or contacting a provider (scans one folder; `--json` for detail, `--preflight` before [pinned CLI verification](verify-pr.md#verify-an-exact-pair-of-commits)).
- `loki tour` checks a bundled sample receipt and shows what happens when it changes; `loki tour --live` makes a tiny real fix in a temporary repository and asks before using a model.
- `loki tour --delivery` rehearses delivery of a local shop with a scripted worker and no model account ([offline example](DEPLOYMENT.md#try-the-whole-flow-locally)).
- `loki doctor --fix` checks Bun, git, your provider and your login, creates the state folders and a default config, prints the command for anything missing and never runs sudo (run it in the project folder for local defaults; from your home directory it skips project settings; a blocked repair exits 1).

Our target is your first label in 15 minutes. Allow for provider charges. A finished run or `loki tour --live` can produce a first label such as VERIFIED, TESTED, NOT PROVEN or FAILED. The local clock starts at the inferred install time when available, or at the first timed `loki doctor` or engine start. The first label prints the total, for example `First label: TESTED, 9 min 12 s after the install.` Exact times stay on your machine in `~/.loki/first-label.json`. The clock can include a failed result and does not cover Hub profile setup or a first useful result for an approved pilot.

If a step stops you, `loki doctor` names the fix.

### Measure a first-use pilot

Before inviting participants, record the candidate revision, authorized repositories, consent, task, minimum enrollment, observation window and criteria for a useful result. Use the same clock start and stop criteria for everyone. At enrollment mark the prerequisites ready or blocked. Keep that cohort even if the participant resolves a blocker. Count every participant, including those who stop before producing a useful result. Keep participant identities, repositories and raw local clocks in the approved pilot records.

Run `loki onboard pilot-summary FILE` on the anonymized observations. Set `source` to `rehearsal` for synthetic rows and `consented_pilot` for approved observations. Each row needs an opaque unique ID, initial cohort, elapsed seconds and one outcome. Use `useful` only when the predeclared criteria are met. The other outcomes record `prerequisite`, `stopped`, `time_limit` or `no_useful_result`.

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

Run `loki onboard pilot-summary --this-machine` to summarize the connect and first question attempts recorded on this machine, failed and abandoned ones included. It assigns no cohort.

The report includes each cohort's enrollment, unfinished reasons, median among completed useful attempts and count of useful results strictly under 600 seconds. For the ready cohort, a majority of **all** enrolled participants must reach a useful result under 600 seconds to establish the ten-minute median target conservatively. Report cohort sizes and unfinished reasons with any approved pilot outcome.

The summary runs locally on the supplied file. Setup completion, a bundled sample and a passed prerequisite check are intermediate milestones. Aggregate usage reporting groups activation by coarse time buckets and does not provide the enrollment or elapsed times for this pilot.

When nobody was enrolled with prerequisites ready, `ready_ten_minute_result` is `no_ready_observations`. The report labels its basis as supplied observations. Enrollment, consent and qualification require the approved pilot records.

One page: install, say what you want, read the result, verify it. Everything else is in the [user guide](v10/GUIDE.md), and every command is in the [CLI reference](CLI-REFERENCE.md).

## Two ways in

Two ways in:

- An issue to a pull request: loki start owner/repo#123
- An idea to a running app proved line by line: loki start "<idea>", then loki app-proof run (a live preview link: loki deploy --help; not yet tried on a real account)

Free doors, no model call: loki verify-pr owner/repo#123 checks any pull request in a container (needs Docker), and the loki-seal plugin refuses "done" while tests are red (Claude Code only).

Windows: not tested; use WSL.

## Read the result

Every run ends with one block:

<!-- generated:summary -->
```
Outcome:    VERIFIED
Done:       all 3 things asked for passed their checks
Left:       nothing
Who:        you
Next:       Review and merge the pull request
Checked:    not reviewed; proved by a test the change did not touch, which fails on the base commit and passes on the change: t
PR:         https://github.com/you/repo/pull/12
Cost:       $0.42
Details:    .loki/review/HANDOFF.md
```
<!-- /generated -->

`Left` names what is still open and why, `Who` says whose turn it is, and `Next` is the one thing to do now. `Cost` reads `not measured` when the provider reported none.

## Verify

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
