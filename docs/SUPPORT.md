# Help for companies

This page is for people who use Loki at work. It says where to ask, when somebody reads it, and by when you hear back.

| | |
| --- | --- |
| Where | Mail founder@autonomi.dev with "Support" in the subject. For anything that may be public, open an issue with the [enterprise template](https://github.com/asklokesh/loki-mode/issues/new?template=enterprise.md) instead: others find the answer there. |
| When it is read | Monday to Friday, 14:00 to 22:00 UTC. Not on weekends, and not at night. |
| First answer | Within 2 of those days. It comes from a person, says who has your question, and either answers it or says what happens next and by when. |
| Later answers | At least every 5 of those days until it is closed. |

There is one level, and it costs nothing. Nobody is on call around the clock. This is what we do, not a contract; if you need one, say so in your mail.

## Two things go another way

- **A security problem.** Never by mail or in an issue. Follow [SECURITY.md](../SECURITY.md); that path has its own times.
- **A wrong change that Loki called VERIFIED.** [Report it here](https://github.com/asklokesh/loki-mode/issues/new?template=false_verified.md). That has a faster clock: [what we do and by when](INCIDENT-RUNBOOK.md).

## What to send

- What you ran, what you expected, and what happened, with the exact message.
- `loki version` and `loki doctor --json`.
- For a run: its run id and its label. `loki proof show <run id>` prints what the receipt holds.
- For the Hub: how it is started, and whether it is on one machine or serves others.

Never send a token, a key or a password. Send code only when you may; most questions can be answered without it.

## What helps while you wait

- `loki doctor` names what is missing on a machine and the command that fixes it.
- [KNOWN-ISSUES.md](KNOWN-ISSUES.md) lists what we know is wrong.
- To go back a version, install it by number: `npm install -g loki-mode@<version>`.

Loki holds no security certification. What is in place, and what is missing, is on [the controls page](security-controls.md).

A dry run of this page is recorded in [dev/support-dry-run.md](dev/support-dry-run.md).
