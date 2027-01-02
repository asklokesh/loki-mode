# Compare an application delivery rehearsal

Use a protected CI job to collect the evidence from a disposable environment, then compare its report with the same clean checkouts and customer configuration.

```sh
loki workspace factory factory.yaml --root ./checkouts --delivery ./delivery.json
```

The comparison is read-only. It reads no customer script and sends no requests to the deployment environment. It checks the supplied observations for consistency and freshness. A passing result does not authenticate the owner, verify the actual rollout, prove all consumers were found, or authorize any write. Inspect the independently trusted CI record and current deployment before acting.

## Configuration

Declare at least one service for every repository in `x-autonomi.services`. For a multi-repository rehearsal, declare the service contracts. Each contract needs a source service with `ownerRef`, a `coverageRef` and, for AsyncAPI or retained-event consumers, a `replayEvidenceRef`. List all consumers in their services' `consumes` declarations, including dormant jobs.

Configure `delivery.inventoryRef`, the environment names and `delivery.rollout` in intended service order. Configure `verification.evidenceTTLSeconds` and protected checks including at least one `outcome` and one `recovery` check. Every declared check is required at every transition. See [the complete two-repository test and report builder](../tests/min/fixtures/factory-delivery.ts) for an executable example.

## Evidence format

Supply a regular UTF-8 JSON file up to 1 MiB. Duplicate keys, extra fields and missing fields fail comparison. The top-level fields are as follows.

| Field | Required value |
| --- | --- |
| `schema` | `autonomi.delivery/1` |
| `configSha256` | Lowercase SHA-256 of the exact factory YAML bytes |
| `inventoryRef`, `environment` | The configured inventory reference and a key of the environments map |
| `observedAt`, `recheckedAt` | First and last observation of the live deployment. Use UTC ISO timestamps with seconds and optional three-digit milliseconds, such as `2027-01-01T17:08:09.450Z`. The whole rehearsal must fit inside the configured freshness window. |
| `deployed`, `candidate`, `current` | Three maps from every service ID to an object containing `revision` and `artifact`. Use full lowercase Git IDs and `sha256:` followed by 64 lowercase hex digits. Candidate revisions must match the checkouts. Current observations must equal the initial deployed observations. A shared repository can advance while one service keeps its artifact. Include that service in the inventory and every snapshot, without a rollout step for it. |
| `coverage` | One owner declaration per contract, keyed by contract ID |
| `steps` | One forward transition per changed artifact in configured order, then one reversal per change in reverse order. All unchanged services stay in every snapshot. A no-op is held. |

Each coverage entry contains these exact fields. The timestamps below illustrate the format. Use the actual owner confirmation period from your registry.

```json
{
  "ownerRef": "shop-team",
  "coverageRef": "registry",
  "confirmedAt": "2027-01-01T17:00:00Z",
  "expiresAt": "2027-01-02T17:00:00Z",
  "active": ["worker"],
  "dormant": ["archive"],
  "observed": ["worker"],
  "retained": ["archive"],
  "replayEvidenceRef": "retained"
}
```

Confirmation must predate or coincide with the initial observation and remain valid when evaluated. Active and dormant sets must partition all declared consumers. Every observed consumer must be active. List the consumers able to process retained messages in `retained`. Use an explicit empty list when there are none. Use JSON null for a replay reference only when none is configured or required. An unreported consumer invisible both to the owner and to monitoring remains outside the comparison.

Every step contains exactly these fields.

| Field | Required value |
| --- | --- |
| `direction`, `service`, `at` | `forward` or `reverse`, the single changed service ID, and its ordered timestamp between the two observations |
| `artifacts` | Complete map from service IDs to the artifact digests present after this step |
| `checks` | One object per configured check, containing `id`, `sha256` of the protected check and `status` equal to `pass`. The check digest must remain constant across all states. |
| `replays` | One object per retained pair, containing `contract`, `consumer` and `status` equal to `pass`. Supply an empty list when no retained pairs exist. |

The format compares one artifact per service per step. It cannot attest to traffic splits, concurrent artifacts in a single service, destructive migration reversibility or side effects. Treat those as separate obligations. Do not flatten an unsupported deployment into a passing report.

## Reading the result

`delivery.passed` reports whether this comparison succeeded. `delivery.reasons` identifies the first discrepancy. The report also includes the changed service order, number of contracts, steps and retained pairs checked, and the evidence file digest. Keep `delivery.evidenceSha256` alongside the plan digest. Exit 1 means a held comparison. Invalid inputs can stop planning earlier with exit 2. Refresh the observations and rerun after any change.
