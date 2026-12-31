# Security controls and their evidence

**Nothing here is certified.** No outside auditor has examined Loki, and no audit report exists. This page is for a security reviewer who wants to start: which controls are in place, where each can be checked, and what is missing. It will say so when a report exists.

The groups follow the order an auditor of a service organisation asks in. "Evidence" is something you can open or run yourself. "Test" names the file that fails when the control breaks. The tests are the project's own and prove no more than they check.

## Who can do what

| Control | Where it is | Evidence |
| --- | --- | --- |
| Every record of the Hub belongs to one organisation, and a person of one never reads another's | `packages/control-plane/src/db/tenancy.ts`, `packages/control-plane/src/server/auth.ts` | Test: `tests/min/fixtures/control-tenancy.ts`, `tests/min/fixtures/control-scale.ts` |
| A route is closed to every token until someone says who may use it | `ROUTE_SCOPES` in `packages/control-plane/src/server/auth.ts` | [authorization.md](authorization.md) |
| People sign in through the company's identity provider; access ends when the provider ends it | `packages/control-plane/src/db/people.ts`, `packages/control-plane/src/server/routes/scim.ts` | Test: `tests/min/fixtures/control-people.ts`. Not yet tried with a real provider |
| A token is stored only as a hash, expires, and can be revoked at once | `packages/control-plane/src/db/tenancy.ts` | [authentication.md](authentication.md) |
| A Hub that other machines reach does not start without a token | `bindRefusal` in `packages/control-plane/src/server/auth.ts` | Test: `tests/min/control-ui.sh` |

## What the agent can reach

| Control | Where it is | Evidence |
| --- | --- | --- |
| The session that writes code does not get the person's GitHub token | `loki-ts/src/runner/github_token.ts`, `loki-ts/src/util/credential_env.ts` | Test: `tests/min/run-safety.sh`. The file lists what this does not stop |
| Every agent but Claude Code runs only in a container that reaches its own model and the package registries, nothing else | `loki-ts/src/engine10/session.ts`, `loki-ts/src/runner/container_network.ts` | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Where an admin has listed model endpoints, a run, `loki address` and `loki issues run` send code only to those; with no list, any endpoint is allowed | `loki-ts/src/util/company_endpoints.ts` | [network-security.md](network-security.md); test: `tests/min/fixtures/control-scale.ts` |
| Text for a model passes one place that masks secrets | `maskForModel` in `loki-ts/src/util/redact.ts` | Test: `tests/min/fixtures/model-gates.ts`, `tests/min/redaction.sh` |

## What is recorded

| Control | Where it is | Evidence |
| --- | --- | --- |
| Hub actions are recorded with a name, a time and a result; a row is missing if its write fails | `packages/control-plane/src/server/audit.ts` | `loki audit export`; [audit-logging.md](audit-logging.md) |
| The records can be sent to the company's own system as they come | `packages/control-plane/src/server/audit_stream.ts` | [siem-integration.md](siem-integration.md); test: `tests/min/fixtures/control-audit.ts` |
| Each run ends in a signed statement that anybody with the public key can check | `loki-ts/src/util/receipt_signer.ts` | [SIGNED-RECEIPTS.md](SIGNED-RECEIPTS.md), [STATEMENT-SPEC.md](STATEMENT-SPEC.md) |
| An organisation decides how long each kind of record is kept | `packages/control-plane/src/db/prune.ts` | [authentication.md](authentication.md) |

## How Loki itself changes

| Control | Where it is | Evidence |
| --- | --- | --- |
| Releases are built by a workflow, with provenance and a list of what is inside | `.github/workflows/release.yml` | [image-provenance.md](image-provenance.md) |
| Third-party build steps are pinned to a commit | `.github/workflows/release.yml` | The posture check below |
| A push with something that looks like a secret is stopped | `scripts/install-gitleaks.sh`, `.githooks/pre-push` | `.githooks/pre-push` |
| Security problems have a private path with stated times | `SECURITY.md` | The file |
| A wrong VERIFIED is answered in public, step by step | [INCIDENT-RUNBOOK.md](INCIDENT-RUNBOOK.md) | [dev/incident-dry-run.md](dev/incident-dry-run.md) |
| Companies have a stated way to get help | [SUPPORT.md](SUPPORT.md) | [dev/support-dry-run.md](dev/support-dry-run.md) |

## How evidence is collected

`.github/workflows/controls-evidence.yml` runs once a week. It uses [OpenSSF Scorecard](https://github.com/ossf/scorecard), an open tool that reads the repository's own settings and history: branch rules, pinned dependencies, token permissions, review, signed releases and known vulnerabilities. The result is kept as a file of that workflow run for 90 days. For each check under 7 of 10 the workflow opens one issue headed "Control gap", and does not open a second while the first is open. It also runs the forged statement set on a pull request that changes the verify workflow, the signer or the verifier.

It has not run yet: it runs once it is on the default branch.

## What is missing

| Gap | What it needs |
| --- | --- |
| No outside look at any of this | A penetration test, and an audit after that |
| No written risk review, and no yearly date for one | An owner and a date |
| No access review: who can publish, and who can reach which account | A list, checked every quarter |
| No background or onboarding process for contributors | A decision about what is needed at this size |
| No vendor list with what each one receives | A page beside [PRIVACY.md](PRIVACY.md) |
| Backup and restore of a team's Hub is described and has not been practised | One restore, recorded |
| Changes can reach the default branch without a second person | A rule on the branch, and a second person |
| Releases may go out before their full tests, and say so in their notes | The tests first, for every release |

Each of these becomes an issue in the tracker. The list here is by hand and is read again at each release.
