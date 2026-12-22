# Loki in VS Code and JetBrains via ACP

`loki acp` runs Loki as an agent inside an editor. It speaks the Agent Client
Protocol, version 1, on stdin and stdout, through the published protocol
library. It answers `initialize`, `session/new`, `session/prompt` and
`session/cancel`, and reads text, linked files and attached files in a prompt.
It keeps no sessions for later (`session/load` is not offered).

Each prompt runs `loki quick "<prompt>"` in the session's folder and sends the
output back as it comes. The run works in a git worktree of its own, on its own
branch, and the output says where; set `LOKI_ISOLATION=checkout` to have it work
in the folder that is open. The reply ends with one label:

| Label | What it means here |
|---|---|
| VERIFIED | Every line you asked for was proved. |
| TESTED | Every line you asked for has a check that passed. A few items wait for you. |
| NOT PROVEN | Something is left: an open item, a question for you, a limit that was reached, work that was already there, or a run that could not start. |
| FAILED | The run did not finish the work. |

The label comes from the run's exit code (`docs/exit-codes.md`), so nothing the
output says can raise it. A client also finds it as data, in `_meta.loki.label`
of the prompt's answer. Cancelling a prompt stops the run. Loki asks the editor
for no login and opens no network port.

This was tested with a stand-in editor. No real editor has driven a real run
yet.

## JetBrains (AI Assistant with ACP support)

Edit `~/.jetbrains/acp.json`:

    {"agent_servers": {"Loki": {"command": "loki", "args": ["acp"]}}}

## Zed

In settings.json:

    {"agent_servers": {"Loki": {"command": "loki", "args": ["acp"]}}}

## VS Code

Use any ACP client extension and register a custom agent with command `loki`
and args `acp`.

## Smoke test

    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' | loki acp
