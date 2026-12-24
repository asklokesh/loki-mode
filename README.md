<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/autonomi-dark.svg">
    <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/autonomi.svg" width="72" alt="Autonomi">
  </picture>
</p>

<h1 align="center">Loki Mode</h1>

<p align="center">by <a href="https://www.autonomi.dev/">Autonomi</a></p>

<p align="center"><b>Give it an issue. Get back a pull request, with proof that it works.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/loki-mode"><img src="https://img.shields.io/npm/v/loki-mode?style=flat-square&color=6D3AE8&labelColor=0E0E0E&label=npm" alt="npm version"></a>
  <a href="https://github.com/asklokesh/loki-mode/stargazers"><img src="https://img.shields.io/github/stars/asklokesh/loki-mode?style=flat-square&color=6D3AE8&labelColor=0E0E0E" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/free_for-personal_and_internal_use-6D3AE8?style=flat-square&labelColor=0E0E0E" alt="Free for personal and internal use"></a>
</p>

<p align="center">
  <a href="docs/QUICKSTART.md">Quickstart</a> &nbsp;/&nbsp;
  <a href="docs/v10/GUIDE.md">Guide</a> &nbsp;/&nbsp;
  <a href="docs/CLI-REFERENCE.md">Commands</a> &nbsp;/&nbsp;
  <a href="https://www.autonomi.dev/">autonomi.dev</a>
</p>

## From an idea to a live preview

```bash
loki start "a booking page for a dog groomer"
loki deploy --execute --destination preview
```

This is a preview, not production. Loki builds the app and puts it at a live link with its own empty database.

<!-- generated:install -->
```bash
npm install -g loki-mode
```

Works with Claude Code, the Claude Agent SDK and opencode.
<!-- /generated:install -->

Loki uses the [Claude Code](https://docs.claude.com/en/docs/claude-code) login you already have. If something is missing, `loki doctor --fix` tells you what. **Only looking?** `npx loki-mode tour` shows a finished result in your terminal. No account, no key, no cost.

## Two ways in

Start with an idea (`loki start "add a dark mode switch to the settings page"`) or with an issue (`loki start owner/repo#123`). Loki plans the change, builds it on a branch of its own, runs the checks and opens a pull request for you to read.

| You have | Run |
|---|---|
| A written spec | `loki start spec.md` |
| Many issues with a label | `loki start owner/repo --label bug` |

## What is shown, and how

"real run" means seen working on a real repository, "test suite" means a passing test shows it, and "code only" means the code exists and nothing has shown it working yet.

| Claim | Command | Evidence |
|---|---|---|
| An issue becomes a pull request with a signed receipt | `loki start owner/repo#123` | real run |
| A pull request is checked before and after the change (only a TESTED result is recorded) | `loki verify-pr owner/repo#123` | real run |
| A result can be checked again | `loki verify` | test suite |
| You can see what is running | `loki status` | test suite |
| Your setup is checked | `loki doctor` | test suite |
| A run stops at the next stage boundary (shown for `--graceful` only) | `loki stop --graceful` | test suite |
| An idea becomes a live preview | `loki deploy --execute --destination preview` | code only: not yet shown on a real run |
| The Hub opens in your browser | `loki dashboard` | code only: not yet shown on a real run |
| A run can be taken back | `loki undo` | code only: not yet shown on a real run |
| A receipt can be shared as a picture or a PDF | `loki receipt card` | code only: not yet shown on a real run |

The pull request check needs Docker and calls no model; `loki verify-pr init` adds it to a repository: [verify a pull request](docs/verify-pr.md).

## Watch it work

<p align="center">
  <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/hub.gif" alt="An idea typed into the Loki Hub becomes a checked pull request, ready to merge" width="860">
  <br><sub>The Hub, sped up, with example data.</sub>
</p>

```bash
loki dashboard
```

This opens the Hub in your browser. Start work, answer a question, read a change and merge it, from your desk or your phone. It runs on your own computer.

## What you get back

**A pull request that is easy to review.** What was asked, what changed, how it was checked, and what is still open.

**An honest answer.** Loki never says "done" and leaves you to find out.

| Loki says | It means |
|---|---|
| **VERIFIED** | What you asked for is proven by checks that Loki ran itself. |
| **TESTED** | The change's own tests pass. Nothing independent proves it yet. |
| **NOT PROVEN** | Something is still open. The pull request stays a draft and says what. |
| **FAILED** | A check fails, and Loki names it. |

**A signed receipt.** Every result comes with a record that anyone can check again, offline, with `loki verify`. Share it as a picture or a PDF with `loki receipt card`.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/how-it-works-dark.svg">
    <img src="https://raw.githubusercontent.com/asklokesh/loki-mode/main/docs/images/how-it-works.svg" width="860" alt="Ask, plan, build, prove, review: when a proof fails the work goes back to build, and Loki asks you when only you can decide">
  </picture>
</p>

1. **Ask.** Loki turns your words into a short list of things that must be true.
2. **Plan.** It reads your code and writes the checks before the change.
3. **Build.** A coding agent makes the change on a separate branch. Your own files are not touched.
4. **Prove.** Loki runs the checks itself. What fails goes back to be fixed.
5. **Review.** You get a pull request and the receipt. When only you can decide something, Loki asks one question instead of guessing.

## Everyday commands

| Command | What it does |
|---|---|
| `loki status` | See what is running |
| `loki dashboard` | Open the Hub |
| `loki chat` | Talk it through, then build |
| `loki stop` | Stop the work |
| `loki undo` | Take a run back |
| `loki start --answer "..."` | Answer a question Loki asked |

`loki help` shows the rest, and every command is in the [reference](docs/CLI-REFERENCE.md).

Useful with `loki start`: `--no-pr` keeps the result on your computer, and `--max-cost 5` stops at five dollars. Without a limit of yours, a run stops when it is done or makes no more progress.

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
| opencode, Codex or Gemini CLI | `--provider opencode`, `codex` or `gemini` (early, in a container) |
| Loki's own loop, no agent program | `--provider loki` (early, in a container) |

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

- **MCP server** with 40 tools: `loki mcp install --client claude`, or `cursor`, `vscode`, `windsurf`. One click: [Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=loki-mode&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxva2ktbW9kZSIsIm1jcCJdfQ==), [VS Code](vscode:mcp/install?%7B%22name%22%3A%22loki-mode%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22loki-mode%22%2C%22mcp%22%5D%7D).
- **Claude Code plugin**: `claude plugin marketplace add asklokesh/loki-mode`, then `claude plugin install loki-mode@loki-mode`.
- **[loki-seal](packages/loki-seal/README.md)**, from the same marketplace: refuses "done" while tests are red, in Claude Code.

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
- Loki sends no usage reports unless you turn them on with `loki telemetry on`. More: [privacy](docs/PRIVACY.md).
- Loki holds no security certification. Its [controls and gaps](docs/security-controls.md) are listed.
- Think Loki called a wrong change VERIFIED? [Report it](https://github.com/asklokesh/loki-mode/issues/new?template=false_verified.md). A maintainer answers a report of a false VERIFIED within 48 hours of the report, in the report thread. We publish the cause ([what we do](docs/INCIDENT-RUNBOOK.md)).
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
