# Dry run of a support request

Page: [docs/SUPPORT.md](../SUPPORT.md). This is a dry run by the build session on 2026-12-22, on a planted request. It exercised what a program can do: read the request, reproduce it, find the answer and write it. It did not exercise what needs people: a mail that arrives, a person who reads it within the stated days, and a second person when the first is away.

## The planted request

"We set up the list of model endpoints for our organisation. Now our runs stop at once with `run not started: api.anthropic.com is not an endpoint acme sends code to; an admin listed: llm.acme.internal`. We want both our own model and Claude. Adding `https://api.anthropic.com/` is refused too."

## Timeline (UTC, from the command output)

| Time | Step | Result |
| --- | --- | --- |
| 00:17:44 | Read. Security problem: no. Wrong VERIFIED: no. So it stays on this path. | |
| 00:17:44 | Reproduce in a throwaway home folder: `loki enterprise org create acme`, then `loki enterprise endpoint acme --add llm.acme.internal`. | 00:17:45: the list holds one host, so a run to any other one is refused. As designed. |
| 00:17:45 | The second half: `loki enterprise endpoint acme --add https://api.anthropic.com/`. | Exit 1: "host must be a host name such as llm.example.com, with a port when only that port is meant: no scheme, user or path". |
| 00:17:45 | The answer: `loki enterprise endpoint acme --add api.anthropic.com`. | Exit 0: both hosts are listed. |

## The answer that would be sent

"Your list holds only your own model, and a run may go to listed hosts only. Add the other one as a plain host name, with no https:// and no slash: `loki enterprise endpoint acme --add api.anthropic.com`. The next run reads the new list; nothing needs a restart. If you use Claude through a cloud provider, list that provider's host instead: the receipt of an earlier run names it after 'sent to'."

## What this run found

- The request had no `loki version` and no `loki doctor --json`. The page now asks for both, and for the exact message.
- The two exits (a security problem, a wrong VERIFIED) have to be read first, so they stand above "What to send".
- Owed: one dry run with a real mail and a second person, timed against the stated days.
