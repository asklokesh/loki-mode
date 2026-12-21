---
name: Reported false VERIFIED
about: Loki labelled a change VERIFIED and the change is wrong
title: "[False VERIFIED] "
labels: false-verified
assignees: ''
---

From the hour a maintainer reads a report like this, we answer within 4 hours and publish the cause within 48. The steps and the clock are in [docs/INCIDENT-RUNBOOK.md](../../docs/INCIDENT-RUNBOOK.md).

## Which change

The run id, the pull request link, or the `loki verify-pr` result. Paste the receipt (`.loki/runs/<run id>/receipt.json`) if you can.

## What the task asked

The issue or task text, as Loki was given it.

## What is wrong

What the change does that it should not, or does not do that it should, and how you saw it. A command and its output is best.

## Anything we should not see

Say so here if some of this is private. We will work from the receipt and the behaviour.
