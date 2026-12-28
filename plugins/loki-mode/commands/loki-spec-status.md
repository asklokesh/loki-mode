---
description: Check whether the spec has drifted from its lock using Loki's living-spec drift detection, and summarize the report.
argument-hint: "[spec-path] (defaults to the source recorded in the lock)"
allowed-tools: Bash(loki spec:*), Read
---

Compare the requirements file with its reviewed lock. Check product behavior separately.

Steps:

1. If there is no lock yet, the status command will say so. In that case, offer
   to create one:

   ```
   loki spec lock $ARGUMENTS
   ```

   The lock (`.loki/spec/spec.lock`) is a deterministic map of spec
   requirements (checklist items and headings) to content hashes, plus repo
   HEAD at lock time. New locks also cover the entire source file.

2. Run the drift check:

   ```
   loki spec status $ARGUMENTS
   ```

   Exit 0 means in sync. Exit 1 means drift detected. On another exit, report
   why the check did not complete. Do not rely on an older report.

3. Summarize the current report from `.loki/spec/drift-report.json`.
   Include the source path, verdict, added, removed and changed requirements,
   and changes to code since the lock. If `source_changed` is true the source
   file changed even if the named requirements matched. If it is null the old
   lock only covered named requirements.

4. If drifted, explain the choice clearly:
   - If the code is the source of truth and the spec should follow, the human
     updates the spec, then runs `loki spec sync $ARGUMENTS` to re-lock.
   - If the spec is correct and the code lags, the change set is incomplete.

   This MVP never auto-rewrites the spec. Re-locking via `loki spec sync` is an
   explicit human action after review. Do not run `sync` automatically; ask
   first.

Report only what the drift report shows. Do not infer requirements that are not
in the spec.
