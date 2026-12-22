# Help for companies

This page is for people who use Loki at work. It says where to ask and what to send.

- **A question or a problem at your company.** Mail founder@autonomi.dev with "Support" in the subject.
- **Anything that may be public.** Open an issue with the [enterprise template](https://github.com/asklokesh/loki-mode/issues/new?template=enterprise.md) instead: others find the answer there.

A person reads and answers these. We state no hours and no time to an answer. There is one level, and it costs nothing. This is what we do, not a contract; if you need one, say so in your mail.

## Two things go another way

- **A security problem.** Never by mail or in an issue. Follow [SECURITY.md](../SECURITY.md).
- **A wrong change that Loki called VERIFIED.** [Report it here](https://github.com/asklokesh/loki-mode/issues/new?template=false_verified.md). [What we do with such a report](INCIDENT-RUNBOOK.md).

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
