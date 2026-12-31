# Signed Evidence Receipts (operator guide)

Status: receipts are signed by default with an Ed25519 attestation. The key
is generated on first run, or supplied through `LOKI_RECEIPT_SIGNING_KEY` /
`LOKI_RECEIPT_SIGNING_KEY_FILE`. This guide covers what that buys you and what it
does not.

## Why this matters

Every `loki start` run seals `.loki/runs/<run id>/receipt.json`, and
`loki verify <run id>` (also `loki receipt verify <run id>`) checks it: the
receipt hash, the event log it binds, any sealed file and the signature. Without
a signature the hash proves nothing against a forger, who can rewrite the
receipt and recompute it, so an unsigned receipt is refused by default (exit 3,
UNSIGNED). For inspection, `loki verify --allow-unsigned` or
`LOKI_VERIFY_ALLOW_UNSIGNED=1` can accept an intact unsigned receipt. Neither
setting authorizes a deployment.

When a repository lists public keys under `receipts.trusted_keys` in
`loki.yaml`, Loki checks the builder against that list for merge coverage
and deployment. A second machine can verify the receipt and its sealed log
with the registered public key. The builder keeps its private key.
Policy checks use the request recorded in the part of the event log covered
by the receipt. Later observations cannot replace that request.

**Signing is what closes that gap.** An Ed25519 signature over the receipt
digest lets anyone who holds your public key confirm the receipt came from a
holder of your key and has not been altered since.

## Migrating from `LOKI_PROOF_GPG_KEY`

The gpg signing layer was deleted. There is one signing family for both engines:
`LOKI_RECEIPT_SIGNING_KEY` and `LOKI_RECEIPT_SIGNING_KEY_FILE`. The old
variable is ignored; `loki doctor` warns about it and names the replacement. Old receipts that carry a
`verification.gpg_signature` belong to the removed legacy loop's proof pages, which nothing
reads now.

## What the deploy gate trusts

`loki deploy --execute` (and `loki github publish`) consider every receipt in
`.loki/runs` whose `head_sha` is the commit being deployed (or whose run's own
Wall test commit is HEAD), require its recorded `tree` to be that commit's tree
and the base-to-head change re-derived here to hash to its `diff_sha256`, and run `loki verify <run id>` on it: the signature against the local signing key
plus `LOKI_RECEIPT_RETIRED_PUBKEYS` (when `receipts.trusted_keys` is set, only keys listed there count), the event log, and the run's own outcome
VERIFIED or ALREADY_SATISFIED. When several receipts record that commit, the
newest one that passes authorizes the deploy; if none passes, the refusal gives
the newest one's reason. That proves only "a holder of this key signed it", not
an independent build. A receipt signed by a key the gate does not hold
(another machine, a rotated-away key, a key set only at generate time) reads
UNCHECKED and refuses; it is never reported as TAMPERED. Keep retired public
keys listed after a rotation so old receipts stay VERIFIED.

The signed `loki.deploy/1` record also carries the post-deploy facts:
`health_status`, `health_http_code`, and, when `--auto-rollback` ran, whether the
rolled-back service answered again (`post_rollback_health`: `healthy`,
`FAILED_HEALTH` or `unchecked`). A rollback that leaves the service down exits 5.
With `--health-match STR` the probe body must contain STR, and the record stores
`health_match` and the deployed `tree_sha`.

## Live provenance doc (loki.provenance/1)

`loki verify --sign-provenance FILE` signs a JSON file holding `head_sha`,
`tree_sha`, `receipt_sha256`, `run_id` and `built_at` in place, with the same
Ed25519 key as a deploy record. Serve the result at
`/.well-known/loki-provenance.json`. `loki verify --url https://host
[--pubkey FILE] [--receipt FILE] [--expect-sha SHA]` fetches it (5s timeout,
64KB cap, no redirects) and exits 0 VERIFIED only when the signature verifies
and any cited receipt found locally or via `--receipt` is VERIFIED. An edited
doc or a wrong `--expect-sha` is TAMPERED (1). A fetch failure, a non-200, a
non-JSON or oversize body, or an unknown kid is UNCHECKED (2), never VERIFIED.

## A pull request check signed by a workflow

A receipt is signed with a key the machine that ran Loki holds. A pull request check can instead be signed by a workflow the
pull request cannot change, with no key at all: `loki verify-pr init --attest`, described in [verify-pr.md](verify-pr.md).
Both formats, and how to check each, are in [STATEMENT-SPEC.md](STATEMENT-SPEC.md).

## The statement schema

The receipt is the statement of a run. Its format is published as a JSON schema, [schemas/statement.schema.json](../schemas/statement.schema.json), with a version field (`version`, today 3), so you can read and check a statement with your own tools: both commits, the label (`verdict`) and the version of the label definitions that decided it (`label_definition_version`), the adapter with its version and checksum (`adapter`), the model the building sessions were started with, by the name they were given, and the host the requests went to (`model_used`), the isolation tier the sessions ran in (`isolation`), the models of the checker's own roles with any override listed (`checker_roles`), each check with its source and its before and after results, and each acceptance line. A block that could not be filled says `{"unknown": "<reason>"}`; it is never left out. Receipts sealed before these blocks existed carry none of them and still verify.

A change to the schema needs a version bump and a new line in `schemas/statement.schema.sha256`; a test compares the file's hash with the version. A receipt is signed with the local key named in `verification.kid`; what an outside identity signs is the pull request check above.

## A signed workspace

A workspace stores the statement in `.loki/milestones/<id>.composite/composite.json`. Keep the whole folder, including the child receipts. Verify it with `loki verify <path-to-composite.json>`. When transporting it, follow the public key instructions below. Check the signed business outcome as well as the integrity result. For example, a correctly signed report can say `NOT_PROVEN`. A library caller that checks only `verifyReceipt(...).verdict` has checked integrity and still needs the outcome and the deployment rules.

The statement ties the goal and ordered changes to the participating commits and their individual receipts. For a configured workspace proof, it records the fixed script digest, named assertion, essential services and observations for each tested combination. Each observation includes the commit of every member and a digest of the output. Raw output and checkout locations are omitted from these observations. The proof must still match the current workspace settings before use in delivery.

The statement records what the runner observed. It cannot establish that a test represents every customer need, that the runner was trustworthy or that these versions are serving customers. Use the [workspace exercise](WORKSPACES.md) to review the examples. For promotion, also check the [deployment result](DEPLOYMENT.md), including whether it was a rehearsal.

## Honest limits

- A signature proves **provenance and integrity**, not correctness. The
  receipt's own verdict (VERIFIED, NOT PROVEN, FAILED and the rest) is computed
  from the checks it records and remains the correctness statement; `loki
  verify` exits 4 for an intact receipt of a run that did not verify.
- Signing does not retroactively protect receipts generated unsigned.
- If the signing key is compromised, receipts from that key are worth exactly
  what the key is worth. Normal key hygiene applies.
- If the signing key cannot be created or read, the receipt is sealed
  unsigned and `loki verify` reads it as UNSIGNED.

## Checking a receipt on another machine

`loki verify` on the machine that sealed the receipt checks the signature
against that machine's key. Anyone else needs your public key, which is not a
secret:

```bash
# On the machine that signs: print the public key (a JWK with its kid).
loki receipt key > loki-receipt-key.jwk

# Anywhere else, with the run directory (or a bundle from `loki receipt bundle`):
loki verify --pubkey ./loki-receipt-key.jwk <run id>
```

With `--pubkey` the signature is checked against that key only, never the
local one, and an unsigned receipt is refused.

| Verdict | Exit | Meaning |
|---|---|---|
| `VERIFIED` | 0 | The signature is valid for these exact bytes and the event log matches. |
| `TAMPERED` | 1 | The receipt, its event log or a sealed file changed after the seal, the receipt was copied under another run id, or a file holds the same name twice in one object, so two readers could see two values. |
| `UNCHECKED` | 2 | The check could not run (for example the signature's key is not the one supplied). **Not** a verdict in either direction. |
| `UNSIGNED` | 3 | The receipt carries no signature; refused unless `--allow-unsigned`. |

The signature binds `run_id` and `receipt_sha256`, and the verifier
**recomputes** that digest from the receipt body rather than trusting the
recorded field. Editing the body and rewriting the hash to match therefore still
fails. Full table: `docs/exit-codes.md`.

### Key rotation

Every signature carries a `kid`, and `loki verify` checks it against the active
key plus any retired ones (`LOKI_RECEIPT_RETIRED_PUBKEYS`, a colon-separated
list of PEM paths). This
is required rather than optional: with a single unlabeled key, the first
rotation would make every previously-issued receipt fail verification -- and a
receipt that stops verifying is indistinguishable from a tampered one.

### Export as an in-toto Statement (DSSE)

`loki verify <run-id> --export-dsse > receipt.dsse.json` prints a verified v10
receipt as an in-toto Statement v1 (`_type` `https://in-toto.io/Statement/v1`)
inside a DSSE envelope (`payloadType` `application/vnd.in-toto+json`). The
subject is the commit and tree the receipt covers (`gitCommit`, `gitTree`), the
`predicateType` is `https://autonomi.dev/loki/receipt/v10`, and the predicate is
the receipt body unchanged. It is signed with the same Ed25519 receipt key (the
`keyid` is the receipt `kid`) over the DSSE PAE bytes, so any DSSE verifier given
the public key (`loki keys export`) can check it. `loki verify receipt.dsse.json`
accepts the envelope too (add `--pubkey FILE` on another machine).

Export rules:

- Only a receipt that verifies AND whose run outcome is `VERIFIED` or
  `ALREADY_SATISFIED` is exported. A tampered, unsigned, unchecked or
  failed-run receipt is refused: non-zero exit, empty stdout, reason on stderr.
  Exit codes: 1 tampered, 2 unsigned or unchecked (also an unreadable or non-JSON
  receipt), 4 verified receipt of a run whose outcome is not `VERIFIED` or
  `ALREADY_SATISFIED`, 66 no signing key found.
- The input must be a receipt, not an envelope: `--export-dsse` on a DSSE envelope
  exits 1 ("the input is already a DSSE envelope"). When the receipt is found by
  run id, an envelope under that id whose `predicate.run_id` differs is refused
  with exit 1 before export.
- Group (multi-repo) receipts export too: the single-read override applies only
  to the top-level receipt path, so each sub-receipt is read from its own file.
- The receipt file is read once; the bytes that were verified are the bytes signed.
- After a key rotation the envelope is signed by the current key and its `keyid`
  is that key (the retired private key is not available); the predicate keeps the
  receipt's own `verification.kid`, and `loki verify` checks it against the active
  plus `LOKI_RECEIPT_RETIRED_PUBKEYS` keys. The export prints a note when the two differ.
- Verification uses a threshold of one: a single good signature whose keyid is
  known verifies the envelope. If no signature has a known keyid the result is
  UNCHECKED (exit 2), however many signatures there are; a known key with a bad
  signature is TAMPERED (exit 1).
- An envelope found by run id (`.loki/runs/<run-id>/receipt.json`) must carry
  `predicate.run_id` equal to that run id, otherwise exit 1. Verifying an explicit
  file path does not apply this check.

### In a Kubernetes cluster

The chart (`deploy/helm/autonomi`) does not wire a receipt signing key today.
The older `helm/loki-mode` chart mounted one into its receiver only; that chart
was removed, and in the current shape the worker pods seal the receipts, so a
key given to them would sit next to model-directed code. With no key set, each
worker pod signs with a machine-local key it generates on first use
(`~/.loki/keys/receipt-ed25519.pem` in the pod), which is gone with the pod, so
those signatures cannot be checked against a key you hold. A cluster-wide
signer that is not the worker is not offered yet.

### With docker-compose

The Compose runner (`deploy/hub/compose.yaml`, profile `runner`) seals the
receipts of the runs it executes. To sign them with your own key instead of the
key kept in its `runner-home` volume, set `LOKI_RECEIPT_SIGNING_KEY_FILE` on the `runner` service
and mount the key file read-only; the compose file does not do this for you.

### Configuration

| Variable | Effect |
|---|---|
| `LOKI_RECEIPT_SIGNING_KEY_FILE` | PEM path to the Ed25519 private key (normal Kubernetes mounted-secret path). Default for local runs only: `~/.loki/keys/receipt-ed25519.pem`, a machine-local key generated on first use (a signature proves this machine signed the receipt) (PKCS8, mode 0600, created atomically so concurrent first runs share one key). The private key is never printed, logged, or written to a receipt. Never commit it. |
| `LOKI_RECEIPT_SIGNING_KEY` | The PEM inline, for non-Kubernetes deployments. |
| `LOKI_RECEIPT_RETIRED_PUBKEYS` | Colon-separated PEM paths for retired public keys. |

With neither variable set, the default key file above is used (and created if
missing). If the key cannot be created or read, no attestation is attached and
the receipt keeps its existing verdict.

The same two variables also work for a **local** build. Set
`LOKI_RECEIPT_SIGNING_KEY_FILE` before `loki start` and the seal stage signs
the receipt with that key, so a laptop or CI receipt is checkable with
`loki verify --pubkey`. Give consumers the public key (`loki receipt key`)
alongside the receipt.

**In a cluster, the worker that ran the build seals and signs its receipt**
(see "In a Kubernetes cluster" above). A worker runs model-directed code and
holds provider credentials, so a key there lets a build sign its own receipt;
a signer separate from the worker is not offered yet. The local case is
different in kind, not an exception to this: there is no separation between
submitter and builder on your own machine, and the attestation says "this
receipt came from a holder of this key" rather than "an independent party
witnessed this build."

## Source

- Signing: the Loki 10 seal stage (`loki-ts/src/engine10/stages/seal.ts`) and
  `loki-ts/src/util/receipt_signer.ts` (`loadSigningKey`, `signReceipt`)
- Verification: `loki-ts/src/engine10/verify_cmd.ts` (`loki verify`); the
  receipt subcommands are `loki-ts/src/commands/proof.ts`.
  `tests/min/receipt-roundtrip.sh` covers sign, verify and tamper.
