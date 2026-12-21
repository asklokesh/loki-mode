# Reported false VERIFIED: what we do and by when

Someone tells us that Loki labelled a wrong change VERIFIED. This page is the response we owe them, with a clock. The record is corrected in public, in the same place the report was made, and the case becomes a permanent test.

A false VERIFIED means: a change Loki sealed as VERIFIED (a receipt, a pull request label or a `loki verify-pr` result) that a person shows does not do what the task asked, or breaks something. A report that a change is PARTIAL, TESTED or NOT PROVEN is not this runbook; those labels already say "not proven".

## How to report

Open an issue with the template "Reported false VERIFIED" (`.github/ISSUE_TEMPLATE/false_verified.md`), or mail founder@autonomi.dev with the same facts. We need the run id or pull request link, the receipt if you have it, and what is wrong with the change. A reporter never needs to share code we cannot see: the receipt, the task text and the failing behaviour are enough to start.

## The clock

Hour 0 is the moment the report is read by a maintainer. Every step is dated in the report thread.

| By | Step | Who | Where it is written |
| --- | --- | --- | --- |
| Hour 4 | Acknowledge: say the report is read, name the person who owns it, say the label is under review. | On-call maintainer | The report thread |
| Hour 24 | Confirm or reject. Re-run `loki verify <run id>` on the reporter's receipt, then reproduce the wrong behaviour on the sealed commit. Say plainly: confirmed, not reproduced (and what was tried), or not a false VERIFIED (and which label it is). | On-call maintainer | The report thread |
| Hour 24 | If confirmed, stop calling that kind of change VERIFIED: add a hold for the cause, or note it as a known gap in the false VERIFIED set until the hold ships. | Owner of the label rules | The report thread and `tests/min/false-verified.sh` GAPS |
| Hour 48 | Publish the cause: what the checks ran, which line of proof was missing or too weak, why the label said VERIFIED, and what changes. | Owner of the label rules | The public note (below) |
| Hour 48 | Add the case to the calibration sets: a new row in `tests/min/false-verified.sh` (as `held:<kind>` once a hold catches it, as `gap` while it does not), and a case in the label calibration set that the calibration file for each release in `benchmarks/h2h/results/` is replayed from. A case is not added with the reporter's code or any secret. | Owner of the label rules | The commit that adds the row names the report number |
| Next release | The fix ships; the row moves from `gap` to `held:<kind>`; the release notes name the report. | Release owner | `CHANGELOG.md` |

If a step cannot be met in time, say so in the thread with the new time. Silence is the only wrong answer.

## Who does each step

- On-call maintainer: acknowledges, confirms or rejects. The first maintainer who reads the report takes this role and writes their name in the thread.
- Owner of the label rules: the maintainer who owns `loki-ts/src/engine10/hold_labels.ts` and `tests/min/false-verified.sh`. Writes the cause, adds the hold and the calibration row.
- Release owner: the person who cuts the next release. Puts the report in the release notes and checks the row moved from `gap` to `held:<kind>`.

One person may hold all three roles; the steps and the times do not change.

## Where the public note goes

The note is a comment on the report issue (or, for a mailed report, a new issue that links the reporter's thread with their leave), headed "False VERIFIED: cause and fix". It says what ran, what was missing, which receipt it concerns, and which release fixes it. It is also named in the release notes of the fixing release. The receipt of the original run is not edited or deleted; the note sits beside it.

## Dry run

The first dry run is recorded in `docs/dev/incident-dry-run.md`: a planted report, the time of each step, and what slowed us down. A new dry run is done before any change to this page and at least once a year.
