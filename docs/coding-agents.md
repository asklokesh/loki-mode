# The coding agents Loki can drive

Loki plans the work, checks it and signs the record. A coding agent writes the
code. This page says which agents Loki can drive, what each one needs, what was
shown to work, and the terms Loki read before it named another company's agent.

| `--provider` | Agent | How Loki reaches it | Where its sessions run |
|---|---|---|---|
| `claude` | Claude Code, or the Claude Agent SDK with an API key | its own command line and SDK | this machine, or a container with `--isolation container` |
| `opencode` | opencode, with any model it can reach | its own command line | a container only |
| `codex` | Codex | the Agent Client Protocol | a container only |
| `gemini` | Gemini CLI | the Agent Client Protocol | a container only |

`loki start` uses `claude` unless you name another one. Loki never picks `codex`
or `gemini` by itself.

## Codex

    loki sandbox build              # the image its sessions run in, once per Loki version
    export OPENAI_API_KEY=...
    loki start --provider codex "add a --json flag to the export command"

- **Key.** An API key in the environment (`OPENAI_API_KEY`, or `CODEX_API_KEY`).
  Loki does not read or use Codex's own login. The key stays with a proxy
  outside the session, which adds it on the way to the model: the session holds
  a stand-in, and nothing else of yours.
- **Model.** `--model <id>`, passed to Codex as given. Without it, the first
  model `providers/model_catalog.json` lists for Codex.
- **Endpoint.** `OPENAI_BASE_URL` points Codex at another address that speaks
  the Responses API. A session can reach that one address and the package
  registries, nothing else.
- **Effort.** `LOKI_EFFORT` sets Codex's reasoning effort.
- **Cost.** Codex reports one token total for each turn and none for a turn that
  fails, and no dollars. Loki prices the tokens from its own table and marks the
  figure as an estimate; for a model with no price there it says so.

## Gemini CLI

    loki sandbox build
    export GEMINI_API_KEY=...
    loki start --provider gemini "add a --json flag to the export command"

- **Key.** A Gemini API key in the environment (`GEMINI_API_KEY`), of a project
  with billing on. Loki does not read or use a Google sign-in. The key is inside
  the session: Gemini CLI has not been run with its key held by the proxy.
- **Model.** `--model <id>`, passed as given. Without it, the first model the
  catalog lists for Gemini CLI.
- **Endpoint.** `GOOGLE_GEMINI_BASE_URL` points it at another address that speaks
  the Gemini API.
- **Repository settings.** Gemini CLI is started in a folder it does not trust,
  so the repository's own `.gemini` settings, tool servers and hooks do not load.
  Loki puts the default branch's `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` in the
  prompt instead.
- **Cost.** One token total for each turn and none for a turn that fails, and no
  dollars. Loki prices the tokens and marks the figure as an estimate.

## What was shown to work

Agents are held to one conformance suite (`loki-ts/scripts/conformance.ts`). The
result of every pinned version is a file in `providers/conformance/`.

| Agent | Pinned version | Listed | What is missing |
|---|---|---|---|
| Codex | codex-acp 2.16.1, driving Codex 0.178.0 | limited | No case has been run on Codex itself yet. Also: tokens reported in part, no structured output. |
| Gemini CLI | 0.74.1 | limited | No case has been run on Gemini CLI itself yet. Also: tokens reported in part, no structured output. |

The client Loki drives both with passes the suite's cases on a stub agent. That
shows the client, not the agents.

## Versions and checksums

The sandbox image installs the protocol agents from
`docker/agents/package-lock.json`. The build refuses a package whose sha512 is
not the one in that file. Install scripts do not run.

## The protocol

Loki speaks version 1 of the
[Agent Client Protocol](https://agentclientprotocol.com) through its published
library, and refuses an agent that answers in another version. Version 2 is a
preview and is not used.

The protocol is not a safety boundary, and Loki does not treat it as one:

- The container decides what a session can read and reach. Loki says yes to
  every permission the agent asks for inside it.
- The files a turn changed are read from git, never from what the agent says it
  changed.

## Terms

Read on 2026-12-21 for one question: may another program run this agent with the
person's own API key? This is what Loki read, not legal advice. Your own
agreement with the vendor decides.

**Codex**

- Codex and codex-acp are published under the Apache 2.0 licence
  ([Codex](https://github.com/openai/codex),
  [codex-acp](https://github.com/agentclientprotocol/codex-acp)).
- OpenAI documents the interface codex-acp uses for building Codex into another
  product, and asks a client to name itself. It asks makers of integrations for
  enterprise use to contact OpenAI to be listed as a known client
  ([app server](https://learn.chatgpt.com/docs/app-server)). Loki has not done
  that.
- OpenAI points programs at API keys rather than a ChatGPT login
  ([authentication](https://learn.chatgpt.com/docs/auth)). So Loki uses a key
  only.
- With a key, the
  [OpenAI Services Agreement](https://openai.com/policies/services-agreement/)
  applies (the version in effect since January 1, 2026). Among its limits: a key
  is not shared with or sold to anyone else, and the output is not used to build
  models that compete with OpenAI's.

**Gemini CLI**

- Gemini CLI is published under the Apache 2.0 licence, and running it from
  another program over the protocol is a documented mode
  ([source](https://github.com/google-gemini/gemini-cli),
  [protocol mode](https://geminicli.com/docs/cli/acp-mode)).
- Its [terms page](https://geminicli.com/docs/resources/tos-privacy) says that
  using other software to reach the service behind it directly breaks the terms,
  and gives a tool that uses its Google sign-in as the example. Loki uses no
  sign-in, takes no token from it and calls no service itself: it starts the
  unchanged program with your API key.
- With a key, the [Gemini API terms](https://aistudio.google.com/docs/terms)
  apply (the version in effect since March 23, 2026). Among their limits: the
  service is not used to build models that compete with it. Google may use what
  is sent on an unpaid key to improve its products, so use a paid one for code
  that is not public.
- Google [moved personal accounts](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)
  from Gemini CLI to its successor on June 18, 2026. Paid API keys still work
  with Gemini CLI.

**Why Gemini CLI and not its successor.** Both were read for the third place on
this list. The successor's [terms](https://antigravity.google/terms) bar using
its credentials inside other software, and the answers on Google's public forum
disagree on whether another agent may start it. Loki also found no npm package of
it to pin by checksum. Gemini CLI takes an API
key under the Gemini API terms and is a package with a checksum. The other half
of the choice, a first conformance run, is still to do.
