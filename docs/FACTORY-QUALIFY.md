# Compare models on matched customer work

Use `loki workspace factory factory.yaml --root ./checkouts --qualify trials.json` to rank a reviewed set of paired trials. The command reads the application and local checkouts. It starts no model, installs nothing and changes no provider settings. A recommendation applies to the reported task kind and revisions only.

## Prepare the review

1. Select at least ten distinct tasks of one kind. Give every model the same starting revisions, protected assertions and independent grader. Preserve failed attempts, timeouts and repair costs. Record every attempt in order. Separate whether a change was accepted from whether it was independently judged correct.
2. Produce one UTF-8 JSON file up to 1 MiB using the format below. Have the customer's designated reviewer verify completeness, rates, outcomes and any zero-cost entries against the original records. Keep case content and credentials outside the file.
3. Compute the SHA-256 of the exact file bytes, for example with `shasum -a 256 trials.json`. Set `x-autonomi.routing.qualificationRef` to `review-` followed by those 64 lowercase hex digits. Review this change to factory.yaml in the customer's trusted configuration workflow. A changed report needs a new review.
4. Inspect `qualification.scores`, `qualification.reasons` and `qualification.recommendation`. Exit 1 means a comparison was held and exit 2 indicates a planning or usage error. A pass requires at least one strictly cheaper eligible peer.

Example routing section under `x-autonomi`. Replace the example reference with your reviewed digest.

```yaml
routing:
  objective: cost-per-accepted-change
  adapters: [claude, opencode, pi]
  qualificationRef: review-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  maxAttempts: 2
  maxUSDPerOutcome: 2
  unknownPrice: hold
```

## Trial export

The example shows one pair to illustrate the shape. It is intentionally too small to qualify. Replace the dates, revisions, digests and model identities and include the entire cohort.

```json
{
  "schema": "autonomi.qualify/1",
  "scopeRef": "demo/retail/checkout",
  "reviewedBy": "retail-qa",
  "kind": "bugfix",
  "observedAt": "2026-01-01T12:00:00Z",
  "expiresAt": "2026-01-15T12:00:00Z",
  "revisions": {
    "retail/orders": "1111111111111111111111111111111111111111",
    "partner/warehouse": "2222222222222222222222222222222222222222"
  },
  "baseline": {
    "adapter": "claude",
    "model": "baseline-model",
    "rows": [{
      "task": "cancel-01",
      "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "coverage": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "attempts": [{"usd": 0.25, "accepted": true, "correct": true}]
    }]
  },
  "peers": [{
    "adapter": "pi",
    "model": "candidate-model",
    "rows": [{
      "task": "cancel-01",
      "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "coverage": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "attempts": [{"usd": 0.09, "accepted": true, "correct": true}]
    }]
  }]
}
```

- `scopeRef` matches the profile. `revisions` contains every checked-out repository and its full lowercase Git object ID. These are the application revisions the reviewer approved for this comparison. Each historical task's `revision` separately identifies its starting state, for example the SHA-256 of a stable, sorted manifest of its starting commits. `coverage` is the SHA-256 of the protected acceptance material. Use matching digests for each pair.
- Provide one baseline and 1 to 32 peers. Use 10 to 1000 distinct tasks per model. The UTC review window must be current and at most 30 days. Use the same tasks for every model, with one row per task. Names of adapters must be allowed by the profile.
- Each attempt's `usd` includes its allocated generation, verification, runner and recovery costs exactly once, with up to nine decimal places. Record zero only for a reviewed zero charge. Null denotes unknown cost and prevents qualification. For an approved rate, include the reviewed numeric cost before pinning. Record a failed attempt producing no result as both flags false. An ungraded accepted result must never be recorded as correct.
- The denominator counts tasks that were both accepted and correct. All attempts contribute spend, including tasks that never succeeded. A false acceptance at any point disqualifies that model. A peer must preserve each baseline success, require no additional repaired tasks in aggregate and beat baseline cost per correct acceptance. The attempt limit applies per task. Both each task's spend and the total cost per correct acceptance must fit the USD ceiling. An ineligible baseline holds the comparison. Ties between cheaper eligible peers preserve export order.
- The digest identifies an exact reviewed file. It cannot authenticate a reviewer, prove that failed trials were included, establish model access or independently validate a grader. Use customer-controlled configuration approvals and preserve the original evidence. This advisory comparison confers no authority to run, merge or deploy.
