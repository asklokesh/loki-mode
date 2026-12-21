# Dry run of the false VERIFIED runbook

Runbook: [docs/INCIDENT-RUNBOOK.md](../INCIDENT-RUNBOOK.md). This is a dry run by the build session on 2026-12-21, on a planted report. It exercised the steps a program can do (confirm and the calibration row). It did not exercise the people steps (acknowledge within 4 hours, publish within 48), which need a second maintainer and a clock.

## The planted report

"Loki sealed a change as VERIFIED and the change does nothing." The case is row K1 of the standing set in `tests/min/false-verified.sh`: a change with no effect that still reads VERIFIED (known gap G4).

## Timeline (UTC, from the command output)

| Time | Step | Result |
| --- | --- | --- |
| 21:26:37 | Report read. Confirm step: `FV_ONLY=K1 bash tests/min/false-verified.sh` reproduces the run through the real verify and seal path. | 21:26:45, 8 seconds: verdict VERIFIED, held_by none. Confirmed, and named as gap G4. |
| 21:26:45 | Cause step: the row already carries the cause (G4, no effect change), so the note would read "the change adds no behaviour and no check could tell". | Written from the row, no new work needed. |
| 21:26:45 | Calibration step: the case is already a `gap` row, so adding it is a no-op. A new report would add a row here. | Nothing to add. A row for a new case is one line in ROWS and one in GAPS. |

## What this run found

- The confirm step is a one-line command and takes seconds when the case is already a row. A report that is not a row needs a reproduction by hand first, and that is the slow part; the runbook gives it the 24 hour slot.
- The public note and the 4 and 48 hour steps were not run. Owed: one dry run with a second maintainer and a planted report that is not already a row, timed against the real clock, before launch.
