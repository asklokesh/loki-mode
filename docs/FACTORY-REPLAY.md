# Compare a historical incident with a candidate

Use a known incident to check a proposed application plan before granting write access. Supply the results of independently running the same protected checks on two exact sets of repositories. Autonomi compares the supplied evidence locally. With --replay, it reads evidence without executing scripts. The separate --probe option below runs an operator-selected local check.

## First use

1. In the application's factory.yaml, list every affected repository. Declare the checks under `x-autonomi.verification`. Include at least one outcome assertion that reproduces the customer-visible problem.
2. In your existing CI system, run the same checks against the pre-fix commits and the candidate commits. Pin the check sources and dependencies outside the candidate's control. Save the results separately.
3. Check out the candidate repositories under one directory, with their original remotes. Use either `owner/name` or a unique repository basename under that directory. Include all repositories, including unchanged consumers.
4. Export the comparison below as UTF-8 JSON. Use the SHA-256 of the entire exact factory.yaml file, including comments and line endings. Check the current plan and the comparison together.

```sh
loki workspace factory factory.yaml --root ./checkouts --replay ./incident.json
```

When you include `--changed owner/name` with `--replay` or `--before` and `--probe`, that repository must have different baseline and candidate revisions. A matching change in another repository alone holds the comparison with exit 1. Inspect `replay.changed` for the complete list. Omit `--changed` to compare the whole application without naming a starting repository. Without a comparison, `--changed` seeds an advisory impact preview only.

A minimal check declaration inside `x-autonomi` looks like this.

```yaml
verification:
  checkSource: protected-base
  checks:
    cancel-once:
      kind: outcome
      repo: retail/orders
      script: checks/cancel.sh
      assertion: A retried cancellation refunds once and never ships.
```

An illustrative comparison for two repositories follows. Replace the example hashes with real values from CI. For each check use a stable SHA-256 of its protected source bundle, including any test helpers and fixtures.

```json
{
  "schema": "autonomi.replay/1",
  "configSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "before": {
    "revisions": {
      "retail/orders": "1111111111111111111111111111111111111111",
      "logistics/warehouse": "2222222222222222222222222222222222222222"
    },
    "checks": [
      {
        "id": "cancel-once",
        "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "status": "fail"
      }
    ]
  },
  "after": {
    "revisions": {
      "retail/orders": "3333333333333333333333333333333333333333",
      "logistics/warehouse": "2222222222222222222222222222222222222222"
    },
    "checks": [
      {
        "id": "cancel-once",
        "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "status": "pass"
      }
    ]
  }
}
```

## Rules and limits

- Report `fail` only when the intended assertion actually failed. A timeout, setup failure, unrelated crash or skipped test should carry a distinct status such as `error` or `skipped`. These hold the comparison. Never translate a process exit code alone into an assertion failure.
- Include every declared check exactly once on both sides. A baseline failure on a regression check alone cannot establish reproduction. At least one outcome assertion must fail before the change. Every candidate check must pass. Missing or changed check digests hold the comparison.
- Provide the exact set of repositories and full lowercase Git object IDs. At least one revision must change. The candidate must match the clean checkouts inspected by the planner. Use one regular, non-symlink file up to 1 MiB. Duplicate JSON keys and unrecognized fields are rejected.
- Inspect `replay.passed`, `replay.reasons`, `replay.changed` and `replay.reproduced`. The application plan digest covers the plan. Record `replay.evidenceSha256` separately to identify the supplied JSON. A held comparison returns exit 1. Invalid workspace inputs can stop planning earlier with exit 2.
- This is operator-supplied evidence. The comparison cannot establish that tests ran, CI was trusted, the baseline existed, artifacts were deployed, or all consumers were discovered. It supplies no merge permission, signed verification or safety guarantee. Continue to use independent workspace checks and your protected delivery process.

## Run the same local check on both versions

When you have trusted local checkouts and a team-owned check script, Loki can collect the results. Pass a baseline checkout directory, the candidate checkout directory and an absolute path to a shell script you control.

```bash
loki workspace factory factory.yaml --root ./current --before ./previous --probe "$HOME/approved/check-order.sh"
```

Keep the script outside all checkouts. Use one directory per version with the same repository layout. Every tracked file must be clean and non-ignored untracked files are refused. The raw script must be valid UTF-8 and no larger than 60,000 bytes. Read and approve it yourself. The local check can read or change files with your account permissions. Only run trusted code with isolated test data. The reduced child environment does not isolate filesystem or network access.

Loki executes the same script content using /bin/sh, first against the old checkouts, then against the new ones. Two copies of the same integration test might share a database or port. The working directory is the script's own directory. The check gets PATH set to /usr/bin:/bin and LOKI_WORKSPACE_DIRS containing a JSON map of owner/name to absolute checkout path. Use absolute tooling paths for other runtimes. Ignore variables and script names from repository content.

A completed check exits zero and prints one JSON object. Use exactly the keys from verification.checks. For example, if the sole check is named refund, print `{"refund":"fail"}` when the refund assertion fails and `{"refund":"pass"}` when it succeeds. On a setup error, exit nonzero. Do not translate crashes or missing prerequisites into a failed assertion. A nonzero exit, unknown status or invalid output stops the comparison. The same script digest is recorded for every check. Inspect replay.record to retain the original comparison. External runtime and dependency identities require separate evidence.

Use either --replay or the pair --before and --probe. Both modes can be combined with [model comparison](FACTORY-QUALIFY.md) and [delivery evidence](FACTORY-DELIVERY.md). Any requested comparison that does not pass holds the command. The plan digest covers planning inputs only. Evidence files have separate identities. No comparison grants permission to write to a repository, open a pull request or deploy.
