# Compare a historical incident with a candidate

Use a known incident to check a proposed application plan before granting write access. Supply the results of independently running the same protected checks on two exact sets of repositories. Autonomi compares the supplied evidence locally. It never runs a script, fetches a repository or writes a change for this command.

## First use

1. In the application's factory.yaml, list every affected repository. Declare the checks under `x-autonomi.verification`. Include at least one outcome assertion that reproduces the customer-visible problem.
2. In your existing CI system, run the same checks against the pre-fix commits and the candidate commits. Pin the check sources and dependencies outside the candidate's control. Save the results separately.
3. Check out the candidate repositories under one directory, with their original remotes. Use either `owner/name` or a unique repository basename under that directory. Include all repositories, including unchanged consumers.
4. Export the comparison below as UTF-8 JSON. Use the SHA-256 of the entire exact factory.yaml file, including comments and line endings. Check the current plan and the comparison together.

```sh
loki workspace factory factory.yaml --root ./checkouts --replay ./incident.json
```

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
