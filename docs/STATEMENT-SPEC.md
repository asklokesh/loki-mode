# Loki statement specification

Specification version 1. This document says what a Loki statement is, what every field means and how to check one, so that a
tool that shares no code with Loki can do it, and another tool can write statements Loki accepts. The files under
`schemas/statement-conformance/` are the test: a correct verifier accepts every statement marked valid there and none of the
others.

Licence: this document and the conformance set are part of Loki Mode and are under the repository's licence (`LICENSE`). There
is no separate licence for the format.

## Two statements

| Statement | Says | Signed by | Predicate type |
| --- | --- | --- | --- |
| Receipt | What one Loki run did and what was proven | the Ed25519 key of the machine that ran it | `https://autonomi.dev/loki/receipt/v10` |
| Pull request check | What one check of one pull request showed | the workflow on the default branch, through Sigstore | `https://autonomi.dev/loki/pr-check/v1` |

Both are an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) in a
[DSSE envelope](https://github.com/secure-systems-lab/dsse). They differ in who vouches for them. A receipt shows that the
holder of a key wrote it and that nothing changed since: the person who ran Loki could have written anything. A pull request
check shows that a workflow the pull request could not change produced it.

The words MUST and MUST NOT below are requirements on a verifier or a writer. Everything a statement says about itself is
unproven until the signature step has passed.

## The envelope

| Field | Meaning |
| --- | --- |
| `payloadType` | MUST be `application/vnd.in-toto+json`. |
| `payload` | The statement's JSON bytes, base64. |
| `signatures[].keyid` | Receipt: the key's name, the RFC 7638 thumbprint of the Ed25519 public key in base64url. Pull request check: empty. |
| `signatures[].sig` | The signature over the DSSE pre-authentication encoding, base64. |

The signed bytes are `DSSEv1 <length of payloadType> <payloadType> <length of payload> <payload>`, lengths in bytes as decimal
numbers, one space between parts, the payload decoded. A receipt envelope MUST hold no other key, in the envelope or in a
signature: such a key would sit outside the signature.

A pull request check's envelope is the `dsseEnvelope` of a [Sigstore bundle](https://docs.sigstore.dev/about/bundle/)
(`mediaType` starts with `application/vnd.dev.sigstore.bundle`), which adds the certificate, the log entry and the time stamp.

## The statement

| Field | Meaning |
| --- | --- |
| `_type` | MUST be `https://in-toto.io/Statement/v1`. |
| `subject` | One entry. `digest.gitCommit` is the full id of the commit the statement is about; `digest.gitTree`, on a receipt, is that commit's tree. `name` is for people. |
| `predicateType` | One of the two in the table above. |
| `predicate` | The fields below. |

A field a verifier does not know is not an error. It is covered by the signature, and a verifier SHOULD say nothing about it.

## Label definitions

A label is only as good as its definition, so a statement names the version of the definition it used, in
`label_definition_version`. Version 1 is the one in [PROOF-PASSPORT.md](PROOF-PASSPORT.md), "What the labels mean":

| Word | On | Means |
| --- | --- | --- |
| `VERIFIED` | receipt | Everything the task asked for was proven by a check that ran, and nothing is left for a person. |
| `ALREADY_SATISFIED` | receipt | The work was already done before the run, with evidence. |
| `NOT_PROVEN` | receipt | The work is done and some of it is not proven. |
| `SPEC_CONFLICT` | receipt | The task contradicts itself or the code, and a person must decide. |
| `FAILED` | receipt | The run failed. |
| `VERIFIED` | pull request check | A check failed on the base commit and passed on the pull request. It stood in the issue before the change's first commit, someone who may write to the repository and wrote no part of the change put it there, and the test it runs is not one the pull request wrote or changed. The suites it touches pass or fail only where they fail on the base, and the same holds on the change merged with the branch it goes into. |
| `TESTED` | pull request check | No such check, and the pull request's own tests fail on the base commit and pass on the pull request. The same author wrote both, so it is not independent proof. |
| `NOT PROVEN` | pull request check | Neither. |

On a pull request check `label_definition_version` is 1. A verifier MUST refuse a version it does not know: the same word
could mean something else. A receipt sealed before Loki 12.1.0 has no `label_definition_version` and can hold an earlier
word for `NOT_PROVEN`. An outcome that is not in the table never passes. A change to what a word means needs a new version
of the definition, and this table then has a part for each version.

Only `VERIFIED` and, on a receipt, `ALREADY_SATISFIED` pass. A pull request check whose `limit` is not null does not pass
either, whatever its label.

## Fields of a pull request check

| Field | Meaning |
| --- | --- |
| `schema` | `loki.pr-check/1`. |
| `label` | The label, from the table above. |
| `label_definition_version` | The version of its definition. |
| `limit` | Why a VERIFIED must not count for the default branch, or null. Any other value than null is a limit. |
| `pull_request.repository` | `owner/name` of the repository the pull request is to. |
| `pull_request.number` | Its number. |
| `base` | The commit the checks ran on first. |
| `head` | The commit the checks ran on second. MUST equal the subject. |
| `source` | Where the check came from: `issue`, `pr-tests` (the pull request's own tests) or null. |
| `checks` | The commands that ran, on both commits. |
| `issues[].ref` | Each linked issue that was read. |
| `issues[].trusted` | Whether its author may write to the repository, so that its check counts. |
| `isolation.tier` | What the pull request's code ran in: `container`. |
| `isolation.network` | The network it had: `none`. |
| `isolation.credentials` | The credentials it had: `none`. |
| `isolation.image` | The container image, or null when none was picked. |
| `log` | Where the signature is recorded: `public` (Sigstore's public log), `private` (a log of the repository's own Sigstore) or `none` (a time stamp only). |
| `result_sha256` | The sha256 of the check's own result file, `verify-pr-result.json`. |
| `loki_version` | The Loki that checked and signed. |
| `provenance` | An [SLSA provenance v1](https://slsa.dev/spec/v1.0/provenance) predicate about the run. It names how the result was made. It claims no SLSA level. |
| `provenance.buildDefinition.buildType` | `https://autonomi.dev/loki/pr-check/github-actions/v1`: the workflow below, on GitHub Actions, for one pull request. |
| `provenance.buildDefinition.externalParameters.workflow` | `repository`, `path` and `ref` of the workflow file. |
| `provenance.buildDefinition.externalParameters.pull_request` | The pull request's number. |
| `provenance.buildDefinition.internalParameters.github` | `event_name`, `repository_id` and `runner_environment` of the run. |
| `provenance.buildDefinition.resolvedDependencies` | Three entries by `name`: `workflow` (the commit the workflow file was read from), `base` and `head`. |
| `provenance.runDetails.builder` | `id`, the workflow's address with its ref, and `version`. |
| `provenance.runDetails.metadata.invocationId` | The address of the run and attempt. |

It carries no test output and no reason text: read those in the check on the pull request.

## Fields of a receipt

The predicate is the run's `receipt.json` unchanged. "Optional" means the field is left out when there is nothing to say;
a receipt never holds an empty stand-in for it. In `adapter`, `model_used` and `checker_roles` a value Loki could not fill is
`{"unknown": "<reason>"}`. [statement.schema.json](../schemas/statement.schema.json) is the same format as a JSON schema, for
receipts sealed by Loki 13.0 or later.

| Field | Meaning |
| --- | --- |
| `schema` | `loki.v10.receipt/1`, or `loki.v10.group/1` for a run over several repositories. |
| `run_id` | The run. |
| `ran_under` | Optional. Who the run acted for and how that is known, the policy in force, and what confined its sessions (`isolation`, `network`, `push`). |
| `task` | `source` (`text` or `issue`) and the sha256 of the task's text. |
| `repo` | The repository, empty when the run did not know it. |
| `base_sha` | The commit the work started from. |
| `head_sha` | The commit that holds the work. MUST equal the subject. |
| `tree` | That commit's tree. |
| `diff_sha256` | The sha256 of the change from base to head. |
| `wall` | The tests written before the work: `files` with their sha256, and whether they `passed` (null: none). |
| `wall_oracle` | Optional. What writing those tests cost, in dollars and seconds. |
| `checks` | Each check: `name`, `cmd`, `result` (`pass`, `fail` or `not_run`) and, when known, its seconds, who could have shaped it (`provenance`: `exogenous`, `independent`, `agent_authored`, `llm_judge`) and how many tests ran. |
| `not_proven` | What was not proven, in words. |
| `not_applicable` | Optional. What did not apply, in words. Never part of the outcome. |
| `held_by` | Optional, below VERIFIED only. What held the label, each with its `kind`, `detail` and `cause`. |
| `judged_from` | Optional, only when the run merged its target branch in. The two commits that were merged (`ours`, `theirs`), the tree git makes of them by itself (`auto_tree`), and `own_files`, the files the run changed beyond that tree. Only those are judged as the change. |
| `verified_by` | Optional summary. `ran` lists checks that ran, even on a held change. `proved_by` names the proof credited for `VERIFIED` or the evidence for `ALREADY_SATISFIED` on an unchanged tree. Otherwise it is `"none"`. Older receipts can name a passing check even when the verdict withheld verification. Always use the verdict and validated evidence for decisions. |
| `failure_classes` | Optional. Failing tests sorted into `introduced`, `pre_existing` and `unknown`. |
| `could_not_run` | Optional. Checks that could not run on either commit and did not hold the label. |
| `prior_test` | Optional. The signed `loki.prior-test/1` record binds a separate `proof` to the receipt's `base_sha`, `head_sha` and `tree`. With `--require-prior-test`, the verifier requires an existing test whose assertion failed before the change and passed after it, with a matching executed check. This does not establish that the test covers every customer requirement. |
| `own_proof` | Optional. The proof script run again with the change taken out: how many steps failed without it. |
| `gauges` | Optional. One entry per number the task asks for: the line (`n`, `line`), what was measured (`name`, `command`, `unit`), what was asked (`asked`), for the base commit and for the change (`before`, `after`) the middle value, how far it moves by itself and how many times it ran (null: not measured), the outcome (`verdict`: `met`, `within_spread`, `not_met`, `not_measured`) and the same as one sentence (`said`). Only `met` lets the line count as met. |
| `gauges_worse` | Optional. A sentence for each number this repository was measured on before that got worse with this change. It is a note and holds no label. |
| `proof` | Optional. The record the label rests on: every check that was run both without the change and with it (`candidates`: who wrote it, how it ended on each side, the statement that failed, the names it rests on), whether one of them stands (`stands`, `by`) and `why`. A label built from other receipts lists their records under `children`. A reader judges the checks again and never takes `stands` as said. |
| `mutation_proof` | Optional. Whether a test fails without the change, in words. |
| `mutation_outcome` | Optional. The same as one word: `yes`, `no` or `inconclusive`. |
| `mutation_before` | Optional. What those tests printed without the change. |
| `fail_before` | Optional. Why each of the change's tests failed on the base commit, what it did there with stand-ins for the added names, and whether it counts. |
| `merge_check` | Optional. The change merged with the branch it goes into: both commits, the merged tree, the checks that ran on it and what voids the label. |
| `protected_files` | Optional. Files the change edits that decide how the tests run. `accepted_by` is null: only a person accepts them. |
| `prove` | Optional. The proof stage: what was asked, the command, and its result on both commits. |
| `self_review` | Optional. Each check made before delivery and how it was settled. |
| `review` | Optional. The reviewing model's provider, and whether its vendor differs from the builder's. |
| `no_regression` | Only in receipts of older runs; read as data. |
| `named_unchanged` | Optional. Places the task named that the change did not touch, with the reason. |
| `pinned_test_updates` | Optional. Existing tests changed to what the issue states, with the issue's words. |
| `exec_spec` | Only in receipts of older runs; read as data. |
| `seeded_corpus` | Optional. The set of planted defects this Loki was measured on, and the share it caught. |
| `seal_accuracy` | Optional. A measured line on how often this kind of result was wrong. |
| `evidence` | What showed that the work was already done. Empty on other outcomes. |
| `assumptions` | Optional. What the run assumed where the task was unclear. |
| `spec_conflict_reason` | Optional. Why the task was found to contradict itself. |
| `intent_revisions` | Optional. Later versions of the task: number, source, who and commit. |
| `spec` | Optional. The specification file that drove the run: path and sha256. |
| `unit_spec` | Optional. The sha256 of the part of a larger task this run did. |
| `triage` | Optional. How the task was sorted, and why. |
| `pre_existing_dirty` | Optional. Lock files that setup had changed before the work, never counted as the run's. |
| `verdict` | The outcome, from the label table. |
| `label_definition_version` | The version of the definition the outcome was decided under. Left out of a receipt sealed before Loki 12.1.0. |
| `adapter` | Optional. The agent that built the change: `name`, the agent's `version` and the `checksum` of Loki's file for it. |
| `model_used` | Optional. The models the sessions that wrote the code were started with (`id`), and the host their requests went to (`endpoint_host`). |
| `isolation` | Optional. What confined the sessions (`tier`), what was asked for (`asked`), the runtime class their boxes were started with (`wall`, null for none) and how names were resolved (`dns`, today always `not checked`). |
| `checker_roles` | Optional. The models of Loki's own checking sessions: `proof_session`, `blind_test_writer` and `line_mapping`, and each setting that changed one (`override`). `calibration` is there when one of them is a model of your own with no held-out count yet, and says which. |
| `provider` | The coding provider. |
| `model` | The model the work was given to. |
| `model_source` | Optional. Who chose it: `explicit`, `default` or `provider`. |
| `models_by_role` | Optional. The models each role used, in call order. |
| `tool_calls_skipped` | Optional. Tool calls that were not made, and why. |
| `fable_raw_api` | Optional. How one model family was reached, when not through its usual client. |
| `implement` | Optional. Present when no Loki session wrote the code: the sha256 of the patch that was checked. |
| `implement_limit` | Optional. The time or turn limit that stopped the work. |
| `session_caps` | Optional. Sessions that were stopped at a limit. |
| `model_policy` | Optional. The one model policy of the run: the models the build was to use in order and why (`build`, `basis`), the checker model, what decided after a failed check (`what_next`), and each move to a stronger model with its cost (`escalations`). |
| `cascade` | Optional. Whether the work moved to a stronger model, from which to which. |
| `failover` | Optional. Each move to another provider: stage, from, to, reason and the line that showed it. |
| `tournament` | Only in receipts of older runs; read as data. |
| `attempts` | Optional. Extra attempts and why one was chosen. |
| `verified_mode` | Optional. The limits and rounds of a run told to continue until VERIFIED. |
| `patch` | Only in receipts of older runs; read as data. |
| `context` | Optional. How much of the changed code the brief had named. |
| `env_card` | Optional. The services the repository needs and where they were. |
| `supply` | Optional. New dependencies and what was known about each. |
| `push_refused` | Optional. Why the work was not pushed: the check, where it matched (never the matched text) and the command to push after a review. |
| `changelog_refs_removed` | Optional. Issue numbers taken out of a release note because the task never gave them. |
| `release_note_skipped` | Optional. Why no release note was written where the repository has them. |
| `conventions` | Optional. Repository habits the run followed. |
| `seal_steps` | Optional. The seconds each closing step took. |
| `cost` | Dollars and tokens. `usd` is null when a session's cost was not known; `measured_sessions` of `total_sessions` were, and `partial_usd` is their sum. |
| `cost_preview` | Optional. The estimate made before the work. |
| `time` | `wall_s`, and `stages`: seconds per stage. |
| `resumed` | Whether the run continued an earlier one. |
| `toolchain` | Optional. The versions of the tools that ran the checks. |
| `loki_version` | Optional. The Loki that sealed the receipt. |
| `events_sha256` | The sha256 of the event log up to the seal. |
| `log_seal` | Optional. True when the log carries a signed closing line. |
| `group` | Optional. The parts of a run over several repositories, each with its receipt's sha256. |
| `receipt_sha256` | The receipt's own hash (below). |
| `verification` | `jwt`, the receipt's own signature, and `kid`, its key's name. |

**The receipt hash.** Take the receipt without `receipt_sha256` and `verification`. Write it as JSON with the keys of every
object sorted by UTF-16 code unit, no spaces, and every character from U+0080 up as `\uXXXX` (lower case, two for a character
above U+FFFF). Strings and numbers are otherwise written as ECMAScript's `JSON.stringify` writes them: `3`, `0.093`, `1e-7`.
The hash is the sha256 of those bytes, in hex.

**The receipt's own signature.** `verification.jwt` is a JWT with `alg` `EdDSA` and `kid`, over `run_id` and `receipt_sha256`.
The envelope is made later than the receipt, so both are checked.

## Checking a receipt statement

The verifier starts with a public key it got from the signer by another road, never from the statement.

1. The file is an envelope with the fields above and nothing else, and `payloadType` is the in-toto one.
2. A signature whose `keyid` is the key's name verifies over the signed bytes. No signature by a known name: not checked. A
   known name whose signature does not verify, or no signature at all: refused.
3. The payload is an in-toto Statement v1 and its `predicateType` is the receipt's.
4. The subject's `gitCommit` is `head_sha`, and its `gitTree`, when present, is `tree`.
5. The receipt hash, computed again, is `receipt_sha256`.
6. `verification.jwt` verifies under the same key and names this `receipt_sha256`, which covers `run_id`.
7. `verdict` is `VERIFIED` or `ALREADY_SATISFIED`. Any other outcome: genuine, and not verified. A `VERIFIED` is not verified
   either when its receipt holds no record of a check that fails without the change.

`loki verify --pubkey KEY FILE` does this. With a run id, or the `receipt.json` in the run's folder, instead of an envelope it also checks the event log.

## Checking a pull request check

The verifier starts with three things it knows and never reads from the statement: the repository, its default branch and the
commit it is about to trust. It also has a Sigstore trusted root: the public one, or the repository's own.

1. The file is a Sigstore bundle that holds one in-toto envelope with one signature and a certificate, not a bare key.
2. The certificate chains to the trusted root, the signature verifies under it, and a log entry or a time stamp from the
   trusted root shows that it was made while the certificate was valid. When the trusted root names a certificate log, the
   certificate is in it.
3. The certificate names the expected signer. Each of these MUST match exactly (`R` is `https://github.com/owner/name`, `B`
   the default branch, `W` is `R/.github/workflows/loki-verify.yml@refs/heads/B`):

   | In the certificate | MUST be |
   | --- | --- |
   | Subject alternative name | `W` |
   | 1.3.6.1.4.1.57264.1.8, token issuer | `https://token.actions.githubusercontent.com` |
   | 1.3.6.1.4.1.57264.1.11, runner | `github-hosted` |
   | 1.3.6.1.4.1.57264.1.12, repository | `R` |
   | 1.3.6.1.4.1.57264.1.14, ref | `refs/heads/B` |
   | 1.3.6.1.4.1.57264.1.18, workflow that started the run | `W` |
   | 1.3.6.1.4.1.57264.1.20, event | `pull_request_target` |

   This is the step that stops a forged statement. A pull request can edit the workflow file on its own branch and get a real
   certificate for it, and that certificate names the pull request's ref and event.
4. The payload is an in-toto Statement v1 with the pull request check's `predicateType` and `schema`, one subject, whose
   `gitCommit` is `head` and is the commit the verifier named; `pull_request.repository` is the repository it named.
5. `provenance.runDetails.builder.id` is `W`, `provenance.runDetails.metadata.invocationId` is extension
   1.3.6.1.4.1.57264.1.21, and the `workflow` entry of `resolvedDependencies` is extension 1.3.6.1.4.1.57264.1.19.
6. `log` is stated, and the bundle holds a log entry unless it is `none`, and none when it is.
7. `label_definition_version` is one the verifier knows. The label is `VERIFIED` and `limit` is null. Otherwise: genuine, and not verified.

`loki verify FILE --repo owner/name --branch B --commit SHA [--trusted-root ROOT]` does this.

## Results

A verifier has four answers, and MUST NOT fold one into another. `loki verify` gives them as exit codes.

| Exit | Answer |
| --- | --- |
| 0 | The statement holds, and its label passes. |
| 1 | It does not hold. |
| 2 | It was not checked: something needed was missing. This is not a verdict. |
| 4 | It holds, and its label does not pass. |

## Conformance

`schemas/statement-conformance/manifest.json` lists the statements. Each case has:

| Key | Meaning |
| --- | --- |
| `file` | The statement, next to the manifest. |
| `statement` | `receipt` or `pull-request`. |
| `valid` | Whether a verifier accepts it. |
| `exit` | The answer from the table above. |
| `shows` | What the case is about. |
| `verify` | What the verifier is given: `public_key` for a receipt; `repo`, `branch`, `commit` and `trusted_root` for a pull request check. |

A verifier conforms to version 1 when it accepts every case with `valid: true` and no other. It SHOULD also give the listed
answer. The keys and the certificate authority in the set were made for it and thrown away. The names in it are made up.

A writer conforms when a conforming verifier accepts what it writes.

The set was made with a stand-in certificate authority, log and GitHub. No statement in it was signed by GitHub or by the
public Sigstore.

## Versions

A change that makes a valid statement invalid, an invalid one valid, or a field mean something else raises the specification
version and the version in the predicate type or `schema`. A new optional field does not.
