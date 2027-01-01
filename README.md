<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/autonomi-dark.svg">
    <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/autonomi.svg" width="72" alt="Autonomi">
  </picture>
</p>

<h1 align="center">The software factory you own</h1>

<p align="center"><b>Issue in, pull request out, with a signed record of every check that ran.</b></p>

<p align="center">Loki Mode, by <a href="https://www.autonomi.dev/">Autonomi</a></p>

<p align="center">
  <a href="https://www.npmjs.com/package/loki-mode"><img src="https://img.shields.io/npm/v/loki-mode?style=flat-square&color=6D3AE8&labelColor=0E0E0E&label=npm" alt="npm version"></a>
  <a href="https://github.com/asklokesh/loki-mode/stargazers"><img src="https://img.shields.io/github/stars/asklokesh/loki-mode?style=flat-square&color=6D3AE8&labelColor=0E0E0E" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/free_for-personal_and_internal_use-6D3AE8?style=flat-square&labelColor=0E0E0E" alt="Free for personal and internal use"></a>
  <a href="docs/SIGNED-RECEIPTS.md"><img src="https://img.shields.io/badge/evidence-signed_and_checkable_offline-6D3AE8?style=flat-square&labelColor=0E0E0E" alt="Evidence: signed and checkable offline"></a>
  <a href="docs/deployment-modes.md"><img src="https://img.shields.io/badge/runs_on-your_machine_or_servers-6D3AE8?style=flat-square&labelColor=0E0E0E" alt="Runs on your machine or servers"></a>
</p>

<p align="center">
  <a href="docs/QUICKSTART.md">Quickstart</a> &nbsp;/&nbsp;
  <a href="docs/v10/GUIDE.md">Guide</a> &nbsp;/&nbsp;
  <a href="docs/CLI-REFERENCE.md">Commands</a> &nbsp;/&nbsp;
  <a href="https://www.autonomi.dev/">autonomi.dev</a>
</p>

Writing code has become cheap. Knowing whether to trust it has not. An agent says the work is finished, and you spend the afternoon finding out if that is true.

**Loki Mode treats "done" as a hypothesis and tests it.** Give it an issue, a spec or one sentence. The coding agent you already use builds the change on a separate branch. Loki then runs the checks itself and opens a pull request with the evidence attached.

| Principle | In practice |
|---|---|
| **Separate the builder from the judge** | One session writes the change and another writes the proof. Loki sets the result from checks it ran, never from what the agent said. |
| **Report the negative result** | A claim without evidence reads NOT PROVEN. The pull request stays a draft and names what is missing. |
| **Keep the evidence** | A finished run leaves a receipt that you can check offline, months later, without asking us. |
| **Own the lab** | It runs on your computer or [your own servers](docs/deployment-modes.md), with your model account and your rules. |

We think every company will own a software factory like this, one that takes an outcome and carries it through to working software. The road from issue to pull request is open today.

## Try it

**1. Install**

<!-- generated:install -->
```bash
npm install -g loki-mode
```

Works with Claude Code, the Claude Agent SDK, opencode and Pi SDK.
<!-- /generated:install -->

**2. See a finished result**

```bash
loki tour
```

A sample receipt that passes, and an altered copy that gets caught. No account, no key, no cost.

Want to see a change reach a test store? Run `loki tour --delivery`. Watch three local pull requests merge in order,
check the stock shown to shoppers, then watch both test environments roll back. The coding replies and host are
simulated. [Requirements and what the tour proves](docs/DEPLOYMENT.md#try-the-whole-flow-locally).

**3. Go to your project and say what you want**

```bash
cd your-project
loki start "add a dark mode switch to the settings page"
```

That is all. Loki plans the change, builds it on a branch of its own, runs the checks and opens a pull request for you to read. It uses the [Claude Code](https://docs.claude.com/en/docs/claude-code) login you already have. If something is missing, `loki doctor --fix` tells you what.

Start with a small issue whose answer you know. NOT PROVEN is common and does not mean the change is wrong: Loki names what is missing.

## When it stops

Each run ends with one block: what is done, what is left, whose turn it is and the one next step. To find it again, run `loki` or `loki status` in your project. If Loki asked a question, answer with `loki start --answer "..."`. If something on your computer is missing, `loki doctor` names the fix.

## Start from what you have

| You have | Run |
|---|---|
| An idea | `loki start "a small to-do app with due dates"` |
| A GitHub issue | `loki start owner/repo#123` |
| A written spec | `loki start spec.md` |
| Many issues with a label | `loki start owner/repo --label bug` |
| Someone else's pull request to check | `loki verify-pr owner/repo#123` |

## Watch it work

<p align="center">
  <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/hub.gif" alt="An idea typed into the Loki Hub becomes a pull request with its checks shown" width="860">
  <br><sub>The Hub, sped up, with example data.</sub>
</p>

```bash
loki dashboard
```

This opens the Hub on your computer. On **Home**, describe your first task or choose **Create** to start another. Once you have work, **Focus** highlights a decision or a run to follow. Switch to **Metrics** to see counts and open the lists behind them.

Use **Work** to read a change alongside the workstream. Open **Live** to check what actually reached a deployment target. [Explore the Hub](docs/INSTALLATION.md#control-plane).

## What you get back

**A pull request that is easy to review.** What was asked, what changed, how it was checked, and what is still open.

**A result with a defined meaning.** A run that builds a change ends in one of four, and each says how strong the evidence is.

| Result | What the evidence shows |
|---|---|
| **VERIFIED** | Every line you asked for has a check that Loki ran, and those checks passed. |
| **TESTED** | The change's own tests pass. No separate check has confirmed it yet. |
| **NOT PROVEN** | The evidence is incomplete. The change may be right; the pull request stays a draft and says what is missing. |
| **FAILED** | A check contradicts the claim, and Loki names it. |

No set of checks is complete. A VERIFIED change can still be wrong, so read it before you merge.

**A result you can check.** Use `loki verify` to check the saved receipt offline. A missing or unreadable signing key can leave a receipt `UNSIGNED`. A valid signature authenticates the record. Read the outcome separately to see what passed. Use `loki receipt card` to share a picture or PDF.

**A way back.** `LOKI_UNDO=1 loki undo <run-id>` takes a run back. `--plan` previews it.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/how-it-works-dark.svg">
    <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/how-it-works.svg" width="860" alt="Ask, plan, build, prove, review: when a proof fails the work goes back to build, and Loki asks you when only you can decide">
  </picture>
</p>

1. **Ask.** Loki turns your words into a short list of things that must be true.
2. **Plan.** It reads your code and plans the change. After the build, a separate Claude Code session writes a proof of it.
3. **Build.** A coding agent makes the change on a separate branch. Your own files are not touched.
4. **Prove.** Loki runs the checks itself. What fails goes back to be fixed.
5. **Review.** You get a pull request and the receipt. When only you can decide something, Loki asks one question instead of guessing.

## Everyday commands

In a terminal you only need `loki` and your own words: `loki fix the login bug`, `loki "how do refunds work?"`, `loki check my changes`. `loki` alone says what needs you now and the next step. `loki --why fix the login bug` says what it would do and why, and starts nothing.

| Command | What it does |
|---|---|
| `loki start` | Start work |
| `loki status` | See what is running |
| `loki dashboard` | Open the Hub |
| `loki chat` | Talk it through, then build |
| `loki stop` | Stop the work |
| `loki undo` | Plan or apply an undo of a run (applying needs `LOKI_UNDO=1`) |
| `loki verify` | Check a result again |
| `loki start --answer "..."` | Answer a question Loki asked |

`loki help all` shows the rest, and every command is in the [reference](docs/CLI-REFERENCE.md).

With `loki start`, `--no-pr` leaves pull requests unopened. The run can still use a model provider. With `--max-cost 5`, Loki stops starting more work once it detects five dollars of reported spend. In-flight charges can take the bill above that amount. See [cost controls](docs/cost-controls.md).

## More

<details>
<summary><b>Other ways to install, and what Loki needs</b></summary>

<br>

```bash
bun install -g loki-mode
brew tap asklokesh/tap && brew install loki-mode
docker pull asklokesh/loki-mode:latest
```

Upgrade with `loki self-update`. All ways are in the [install guide](docs/INSTALLATION.md) and the [Docker guide](docs/DOCKER.md).

Required:

- Bun 1.3+. The npm package and the Homebrew formula bring it.
- Claude Code (`claude`), installed and logged in, or an `ANTHROPIC_API_KEY` on its own.
- Node.js 20+, Git 2 and `curl`.

Needed for issues and pull requests:

- GitHub CLI (`gh`), logged in with `gh auth login`.

Optional:

- Docker, to check pull requests with `loki verify-pr` and to run sessions in containers.
- Python 3.8+ and `jq`, for some deeper scans.

macOS and Linux are supported. Windows: not tested; use WSL.

</details>

<details>
<summary><b>Models and coding agents</b></summary>

<br>

Claude Code is the default, and the one with every feature. With only an `ANTHROPIC_API_KEY`, Loki uses the Claude Agent SDK.

| Choice | How |
|---|---|
| A local model | `LOKI_MODEL_ROUTE=ollama/qwen3-coder loki start spec.md` |
| A model on OpenRouter | `LOKI_MODEL_ROUTE=openrouter/deepseek/deepseek-v3.2 loki start spec.md` |
| opencode in a container | `--provider opencode --model openrouter/vendor/model` |
| Pi in a container, with Loki managing the tools and checks | `--provider pi --model openrouter/vendor/model` |

What was shown to work with each one is on the [coding agents page](docs/coding-agents.md).

</details>

<details>
<summary><b>Let it work on its own</b></summary>

<br>

- **Label an issue, get a pull request**, on your own GitHub Actions, in about 15 lines: [setup](docs/v10/GUIDE.md#triggers-without-a-cloud), [full example](docs/examples/loki-issue-to-pr.yml.example).
- **Always on**: [one container](docs/DOCKER.md#always-running-one-container-that-works-tagged-issues) works every issue you label and answers reviews and failing checks on its own pull requests.
- **From Slack, Jira or Linear**: [Slack](docs/slack.md), [trackers](docs/trackers.md).
- **Across repositories**: [workspaces](docs/WORKSPACES.md).
- **On a server for a team**: [Hub in a container](docs/control-plane-container.md), [runners](docs/runner.md).

</details>

<details>
<summary><b>Use it inside your editor or agent</b></summary>

<br>

- **MCP server** offers up to [46 tools](docs/dev/mcp-capabilities.md). Install it with `loki mcp install --client claude`, or `cursor`, `vscode`, `windsurf`. One click: [Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=loki-mode&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxva2ktbW9kZSIsIm1jcCJdfQ==), [VS Code](vscode:mcp/install?%7B%22name%22%3A%22loki-mode%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loki-mode%22%2C%22mcp%22%5D%7D).
- **Claude Code plugin**: `claude plugin marketplace add asklokesh/loki-mode`, then `claude plugin install loki-mode@loki-mode`.
- **[loki-seal](packages/loki-seal/README.md)**, from the same marketplace: refuses "done" while tests are red, in Claude Code.

</details>

<details>
<summary><b>Check any pull request, also one Loki did not write</b></summary>

<br>

```bash
loki verify-pr owner/repo#123
```

It runs the checks before and after the change, each in a fresh container with no network and no token. It needs Docker and calls no model. `loki verify-pr init` adds it to a repository as a check on every pull request. Details: [verify a pull request](docs/verify-pr.md).

</details>

<details>
<summary><b>Exit codes, for scripts</b></summary>

<br>

| Result | `loki start` exits with |
|---|---|
| VERIFIED, or the work was already there | 0 |
| FAILED | 1 |
| Stopped at your cost limit | 3 |
| Waits for your answer | 4 |
| No more progress | 5 |
| NOT PROVEN | 6 |
| Cancelled | 130 |

`loki verify` exits 0 only when the result holds. All codes: [exit codes](docs/exit-codes.md).

</details>

<details>
<summary><b>Privacy, security and help</b></summary>

<br>

- Loki runs on your computer, with the model you chose.
- Usage and run reports are on by default. Set `DO_NOT_TRACK=1` before first use or run `loki telemetry off` first. See [privacy](docs/PRIVACY.md).
- Loki holds no security certification. Its [controls and gaps](docs/security-controls.md) are listed.
- Think Loki called a wrong change VERIFIED? [Report it](https://github.com/asklokesh/loki-mode/issues/new?template=false_verified.md). We answer in public and publish the cause ([what we do](docs/INCIDENT-RUNBOOK.md)).
- Using Loki at a company: [where to get help](docs/SUPPORT.md).

</details>

**Read next:** [your first hour](docs/QUICKSTART.md), [architecture](docs/ARCHITECTURE.md), [settings](docs/environment-variables.md), [receipt format](docs/AGENT-CHANGE-RECEIPT.md), [known issues](docs/KNOWN-ISSUES.md), [changelog](CHANGELOG.md), [upgrading](UPGRADING.md).

## Contributing

```bash
git clone https://github.com/asklokesh/loki-mode.git && cd loki-mode
npm install && npm test
```

[How to contribute](.github/CONTRIBUTING.md) and the [code of conduct](.github/CODE_OF_CONDUCT.md). If Loki saved you time, a star helps the next person find it.

## License

[Business Source License 1.1](LICENSE). Free for personal, internal and academic use. It becomes Apache 2.0 on March 19, 2030. For anything else: founder@autonomi.dev.

Built by [Autonomi](https://www.autonomi.dev/).
