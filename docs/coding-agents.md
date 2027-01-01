# The coding agents Loki can drive

Loki plans the work, checks it and signs the record. A coding agent writes the
code. Choose the coding agent with `--provider` and its model with `--model`.
For example, both opencode and Pi can use OpenRouter.

| `--provider` | Agent | Where its sessions run |
|---|---|---|
| `claude` (default) | Claude Code, or the Claude Agent SDK with an API key | This machine or a container with `--isolation container` |
| `opencode` | The opencode CLI | A container only |
| `pi` | Loki runs the tools and manages the session. Pi calls the model. | A container only |

**Upgrading an existing setup.** Replace `--provider loki` with `--provider pi`
and move the model ID from `LOKI_ACP_MODEL` to `LOKI_PI_MODEL`. Remove the old
setting. If you saved the old choice, run `loki provider set pi` in the repository.
The retired provider names `codex`, `gemini`, `loki`, `cline` and `aider` produce
a migration message. Loki does not silently choose another agent.

## Claude Code

Run `loki start owner/repo#123` with Claude Code signed in. With only
`ANTHROPIC_API_KEY` set and no CLI login, `--provider claude` uses the Claude
Agent SDK.

### Small source edits

In a clean Git repository, try one tool-free Claude Code request with

    LOKI_EDIT_MODEL=haiku loki edit --bounded "Explain the exact change here"

This opt-in mode sends eligible tracked source and test files to the selected
model endpoint through Loki's masking step. Use only on projects approved for
that endpoint. It accepts up to 64 source files and 32 KiB including their
paths. It refuses larger projects. The response must identify exact, unique
replacements in existing source files. Ambiguous or overlapping edits, changed
checkouts and edits under test directories are refused as a group.

For one new source file, name its path relative to the repository root.

    loki edit --bounded --create src/report.py "Write the report module"

The directory must already contain eligible tracked source. The target must
be absent and unignored. This option creates only the named file and leaves
it unstaged. Check it with Git status, since Git diff omits untracked files.
Run your tests before adding the file to a commit. The regular edit command
reports newly created source files and any model IDs provided by Claude.
Its optional unsigned receipt hashes the unstaged Git diff only. That hash
excludes untracked files and cannot attest to a new module.

Read the JSON result and inspect the diff. `PATCH_APPLIED_UNVERIFIED` requires
your own checks. This mode does not commit, open a pull request, retry, run
tests or produce a verification receipt. Use the regular workflow for broader
issues or OpenCode. A missing reported price stays unknown.

For an experimental local Pi edit, start your own OpenAI-compatible streaming
server on this machine. Local inference has no automatic deadline. If the server
stops responding, interrupt the command with Ctrl+C and inspect Git status.
Supply its exact model ID and port. For example, if
the server reports Qwen3-4B-Instruct-2507-4bit on port 8080, run

    OPENAI_BASE_URL=http://127.0.0.1:8080/v1 LOKI_PROVIDER=pi LOKI_EDIT_MODEL=Qwen3-4B-Instruct-2507-4bit loki edit --bounded "Explain the exact change here"

This option uses the Pi SDK without tools. It accepts only an explicit
numeric loopback address in the form shown. The endpoint must allow requests
without credentials, report the requested model in the stream and finish
normally. Proxy forwarding and redirects are disabled. Masked input, tool
requests and model mismatches stop the edit. Verify the result independently.
The regular Pi agent still runs in its container.

## opencode

Install the opencode CLI, build the sandbox image and set the API key for the
model host. For example, with `OPENROUTER_API_KEY` set, run

    loki sandbox build
    loki start --provider opencode --model openrouter/deepseek/deepseek-v3.2 owner/repo#123

Set `LOKI_OPENCODE_MODEL` to reuse a model across runs.

## Pi

Pi uses the bundled `@earendil-works/pi-ai` library (1.12.0) to call the
model. Loki manages the session, tools, checkpoints and verification. You do
not need to install a Pi CLI. Build the sandbox image once per Loki version.
With `OPENROUTER_API_KEY` set, run

    loki sandbox build
    loki start --provider pi --model openrouter/deepseek/deepseek-v3.2 owner/repo#123

For a server that supports the OpenAI chat API, use an address reachable
from the proxy. Set `OPENAI_API_KEY` if the server requires it.

    export OPENAI_BASE_URL=http://localhost:8000/v1
    export LOKI_PI_MODEL=my-coder
    loki start --provider pi "add a --json flag to the export command"

If the Pi endpoint fails, Loki does not pick an installed coding CLI unless
you name an alternative in `LOKI_FAILOVER_PROVIDERS`. Existing endpoint
approvals still apply. Use `LOKI_FAILOVER=0` for a fixed-provider comparison.

To reduce repeated context, set `LOKI_PI_COMPACT_READS=1`. This experimental
option runs every read and keeps the full result in the session. If the same
long text is still visible to the model, Pi can refer to the earlier read
by ID. Another request restores the full text. Changed results are sent
in full. The session log reports characters omitted and cached input tokens.
The option is off by default. It changes neither checks nor merge rules.

- **Model.** An id that starts with a provider's name goes to that provider with
  its key: `openrouter/`, `anthropic/`, `openai/`, `google/`, `deepseek/`, `xai/`,
  `groq/`, `mistral/`. Any other id goes, as it is, to the server that
  `OPENAI_BASE_URL` names, or `ANTHROPIC_BASE_URL` for one that speaks the
  Anthropic-style messages API. When your own server's id starts with one of
  those names, write `openai/` before it. If you omit both `--model` and
  `LOKI_PI_MODEL`, Loki looks for the Build role's model. With no override and
  `OPENROUTER_API_KEY` set, it uses the first model listed for Pi in the catalog.
- **Model key.** The proxy outside the session adds the key to model requests.
  Pi receives a stand-in value.
- **What it can do.** Run shell commands, read, write and edit files, and search.
  It starts no child sessions. An edit whose text differs from the file only in
  spaces, quotes or Unicode forms is made when it matches one place.
- **Tool servers.** The MCP servers in `.mcp.json` of the default branch that are
  started as a command run inside the container. The work branch's own copy is not
  read. A server that needs a login of yours has none there.
- **Instructions.** The default branch's `AGENTS.md` and `CLAUDE.md` lead the task.
- **Long work.** At three quarters of the model's context window the model writes
  notes and goes on from them. The window comes from the catalog, else from what the
  server's model list says, else Loki takes 128,000 tokens. A server that cuts a
  long prompt without saying so must be set to at least that. A resumed session continues from its saved state.
- **Cost.** Loki counts tokens from replies and uses the endpoint's reported
  cost when available. Otherwise it estimates cost from its price table. A
  missing price means cost is unknown.
- **Effort.** `LOKI_EFFORT` is passed on as the model's reasoning setting.
- **Checks.** Loki runs the repository's tests itself, as on every run. The separate
  session that proves a change runs with Claude Code only. A session of your model
  that checks the change, such as the test writer `LOKI_E10_WALL=1` turns on, makes
  the receipt say "checker model not calibrated" until you record a count for it
  ([network-security.md](network-security.md)).

## What was shown to work

<!-- generated:adapters -->
Agents put through the conformance suite, and only these: Claude Code: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), usage reporting, structured output, case issue-text-is-data (not run)). The Claude Agent SDK: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), case issue-text-is-data (not run)). opencode: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), structured output, case issue-text-is-data (not run)). Pi SDK: limited, on a stand-in model (missing: a run in a real container (this one ran on the suite's stand-in docker), structured output, case issue-text-is-data (not run)).
<!-- /generated -->

The suite in `loki-ts/scripts/conformance.ts` records its results under
`providers/conformance/`. A run against a stand-in model tests integration.
It cannot establish cost, speed or accuracy on a real model. Compare those
using the same task, model, checks and starting revision, including retries.
