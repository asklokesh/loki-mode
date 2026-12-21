# The coding agents Loki can drive

Loki plans the work, checks it and signs the record. A coding agent writes the
code. This page says which agents Loki can drive, what each one needs, what was
shown to work, and the terms Loki read before it named another company's agent.

| `--provider` | Agent | How Loki reaches it | Where its sessions run |
|---|---|---|---|
| `claude` | Claude Code, or the Claude Agent SDK with an API key | its own command line and SDK | this machine, or a container with `--isolation container` |
| `opencode` | opencode, with any model it can reach | its own command line | a container only |
| `codex` | Codex | the Agent Client Protocol | a container only |

`loki start` uses `claude` unless you name another one. Loki never picks `codex`
by itself.

## Codex

    loki sandbox build              # the image its sessions run in, once per Loki version
    export OPENAI_API_KEY=...
    loki start --provider codex "add a --json flag to the export command"

- **Key.** An API key in the environment (`OPENAI_API_KEY`, or `CODEX_API_KEY`).
  Loki does not read or use Codex's own login. The key reaches the session and
  nothing else of yours does.
- **Model.** `--model <id>`, passed to Codex as given. Without it, the first
  model `providers/model_catalog.json` lists for Codex.
- **Endpoint.** `OPENAI_BASE_URL` points Codex at another address that speaks
  the Responses API. A session can reach that one address and the package
  registries, nothing else.
- **Effort.** `LOKI_EFFORT` sets Codex's reasoning effort.
- **Cost.** Codex reports one token total for each turn and none for a turn that
  fails, and no dollars. Loki prices the tokens from its own table and marks the
  figure as an estimate; for a model with no price there it says so.

## What was shown to work

Agents are held to one conformance suite (`loki-ts/scripts/conformance.ts`). The
result of every pinned version is a file in `providers/conformance/`.

| Agent | Pinned version | Listed | What is missing |
|---|---|---|---|
| Codex | codex-acp 2.16.1, driving Codex 0.178.0 | limited | No case has been run on Codex itself yet. Also: tokens reported in part, no structured output. |

The client Loki drives it with passes the suite's cases on a stub agent. That
shows the client, not the agent.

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
