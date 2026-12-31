# The API the SDKs use (/v1)

The Python SDK (`sdk/python`) and the TypeScript SDK (`sdk/typescript`) read a running Hub (`loki control serve`, by default
`http://127.0.0.1:47821`) through the routes below. A program may call them directly. With a token set, send
`Authorization: Bearer <token>`.

## When a call is refused

`/health` needs no token. The other routes answer 401 to a missing, wrong, expired or revoked token (SDKs:
`AuthenticationError`). A token whose role may not read a route gets 403 (`ForbiddenError`): `/v1/audit` needs the
`org:admin` scope, which the owner's token and the `owner` and `admin` roles have. A run that is not there is 404
(`NotFoundError`). When the Hub does not answer, or the answer is not a Hub's, the SDKs raise `AutonomiError`.

## What is promised

These routes are frozen. A field listed here keeps its name, its place and its type for as long as `/v1` is served. An
answer may gain fields, so ignore the ones you do not know. A query setting listed here keeps working.

A change that cannot keep this promise gets a new path (`/v2/...`). The old path stays, answering as before, for at least one
release after the new one ships, and the release notes name both.

`sdk/api-v1.json` is the same promise for programs, and Loki's own tests hold the server and both SDKs to it before a release.
Other `/v1` routes are the Hub's own, and may change without notice.

A type ending in "or null" says the value can be missing: an amount nobody measured is null, never 0.

## `GET /v1/runs`

Runs, newest first. SDK: `list_runs`, `listRuns`. Query: `limit`, and `cursor` from the last answer's `next_cursor`.

| Field | Type |
| --- | --- |
| `runs[].source_id` | text |
| `runs[].run_id` | text |
| `runs[].origin_repo` | text or null |
| `runs[].status` | text: `running` or `completed` |
| `runs[].verdict` | text or null: what the run said of itself |
| `runs[].effective_verdict` | text or null: the same after the Hub checked its record |
| `runs[].provider` | text or null |
| `runs[].model` | text or null |
| `runs[].started_at` | text, an ISO time |
| `runs[].ended_at` | text or null |
| `runs[].title` | text or null |
| `runs[].pr_url` | text or null |
| `runs[].cost_usd` | number or null |
| `next_cursor` | text or null: null on the last page |

## `GET /v1/runs/{id}`

One run, with the fields of `runs[]` above. SDK: `get_run`, `getRun`. `id` is `source:run`, or a run id alone. 404 when there is none.

## `GET /v1/runs/{source}/{run}/events`

What happened in a run, oldest first. SDK: `get_run_timeline`, `getRunTimeline`. Query: `limit`, and `after`, the `next_after` of the last answer.

| Field | Type |
| --- | --- |
| `events[].seq` | number |
| `events[].ts` | text, an ISO time |
| `events[].type` | text |
| `events[].stage` | text or null |
| `events[].data` | an object that depends on the type; its contents are not part of the promise |
| `next_after` | number or null |
| `has_more` | true or false |

## `GET /v1/audit`

What people and programs did in the Hub, newest first. SDK: `query_audit`, `queryAudit`. Query: `limit`, and `cursor` from the last answer's `next_cursor`.

| Field | Type |
| --- | --- |
| `actions[].ts` | text, an ISO time |
| `actions[].actor` | text or null |
| `actions[].kind` | text, for example `session.stop` |
| `actions[].target` | text or null |
| `actions[].result` | text. It depends on `kind`: a word such as `ok`, `saved` or `queued` for an action that was done, another word for one that was not; a three digit HTTP status for `run.answer` and `chat.answer`; a stage, checkpoint name or digest for `queue.stage`, `queue.checkpoint` and `queue.finish_receipt`, where the entry itself records a done action. Do not compare it with `ok` alone |
| `next_cursor` | text or null |

## `GET /v1/stats` and `GET /health`

SDK: `get_status`, `getStatus`.

| Field | Type |
| --- | --- |
| `runs_running` (`/v1/stats`) | number |
| `service` (`/health`) | text: `loki-control` |
| `version` (`/health`) | text |

## Optional pull request decisions

`get_pr_decision` and `getPrDecision` make one GET to `/v1/verify-pr/proof` with `decision=1`,
`repo`, `pr`, `head`, `base` and `check`. This optional route sits outside the frozen runs API.
It is off by default. It needs a loopback Hub with tenancy enabled, its owner token, and a
GitHub.com repository in the Hub's home organisation. The Hub uses its own `gh` login to
read the current pull request and check. The SDK sends no GitHub credentials.

### Prepare the evidence

For a signed result, run `loki verify-pr init --attest` in the repository. Review the generated
workflow and install it on the default branch through your normal review process. The workflow
runs `loki verify-pr` to produce `verify-pr-result.json` and runs
`loki verify-pr attest --from "$RUNNER_TEMP/loki/verify-pr-result.json" --out "$RUNNER_TEMP/loki"`
in its signing job. Private repositories need a configured Sigstore issuer. A local check alone
cannot produce the workflow's signed statement.

Use the same workflow run for both files. Supply the run ID, repository, PR number, default
branch and home organisation ID. `loki control tenancy org list` marks the home organisation
with `yours`. Obtain the Sigstore trusted root independently from the trusted issuer or your
administrator. Keep it outside the repository and separate from downloaded artifacts.

```sh
set -eu
umask 077
export REPO=acme/shop PR=7 BRANCH=main ORG=main
export RUN_ID=123456789
export TRUSTED_ROOT="$HOME/trusted-root.json"
export LOKI_CONTROL_PR_PROOF_DIR="$(cd "$HOME" && pwd -P)/.loki/pr-proof"
dir="$LOKI_CONTROL_PR_PROOF_DIR/$PR"
mkdir -p "$dir"
chmod 700 "$LOKI_CONTROL_PR_PROOF_DIR" "$dir"
gh run download "$RUN_ID" --repo "$REPO" --name loki-verify-result --dir "$dir"
gh run download "$RUN_ID" --repo "$REPO" --name loki-statement --dir "$dir"
chmod 600 "$dir/verify-pr-result.json" "$dir/loki-statement.sigstore.json"
python3 - <<'PY'
import json, os
from pathlib import Path
root = json.loads(Path(os.environ["TRUSTED_ROOT"]).read_text())
source = dict(orgId=os.environ["ORG"], repo=os.environ["REPO"],
              branch=os.environ["BRANCH"], root=root)
path = Path(os.environ["LOKI_CONTROL_PR_PROOF_DIR"]) / "source.json"
with path.open("x") as f:
    json.dump(source, f)
PY
export PR_HEAD="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["head"])' "$dir/verify-pr-result.json")"
export PR_BASE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["base"])' "$dir/verify-pr-result.json")"
loki verify "$dir/loki-statement.sigstore.json" --repo "$REPO" --branch "$BRANCH" \
  --commit "$PR_HEAD" --trusted-root "$TRUSTED_ROOT"
LOKI_CONTROL_HOST=127.0.0.1 LOKI_TENANCY=1 loki control serve
```

Use a new, private directory for the initial setup. The Hub reads one `source.json` at startup.
Restart the Hub after changing it. The absolute directory and numeric PR subdirectories must be
owned by the Hub user, with no group or other access and no symlink components. Files must be
private, regular, single-link files of at most 4 MiB each. Keep the result bytes exactly as
downloaded. For later runs of this repository, refresh the two files under the matching PR
number. For a non-verified result, the file-backed lookup only needs the result file and a
matching current check. These outcomes are advisory and lack the signed assurance of a verified result.

### Read a decision

In a second terminal set `REPO`, `PR`, `PR_HEAD` and `PR_BASE` to the same values.
Set `CHECK_URL` to the permalink of the latest completed **Loki verify** check on that head.
Use the check's link, rather than the pull request or workflow run URL. Use the SDK's local
owner token discovery or set `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN` for this Hub.

```python
import os
from loki_mode_sdk import Client

decision = Client().get_pr_decision(
    os.environ["REPO"], int(os.environ["PR"]), os.environ["PR_HEAD"],
    os.environ["PR_BASE"], os.environ["CHECK_URL"],
)
print(decision)
```

```typescript
import { AutonomiClient } from "loki-mode-sdk";

const decision = await new AutonomiClient().getPrDecision(
  process.env.REPO!, Number(process.env.PR), process.env.PR_HEAD!,
  process.env.PR_BASE!, process.env.CHECK_URL!,
);
console.log(decision);
```

The Hub checks the open PR's current head and default branch tip, the latest completed
check's permalink and decision, and the local result. A verified answer also needs a
matching signed statement and result digest. Decisions include the pins, basis, follow-up
and evidence reference. `merge_authorized` is always false.

A missing lookup, a moved revision, an unfinished check, a mismatched signature, incomplete
GitHub data or an unsupported decision version can yield `unknown`. Authentication and
permission failures raise SDK errors. The SDKs preserve an explicit `stale` decision,
including separate requested pins when observed revisions are null. The file-backed source
requires observed revisions, so a rejected request with no observations yields `unknown`.
A successful lookup describes the instant of the read. The startup path has been exercised
with a local GitHub stand-in and test Sigstore issuer. Live GitHub operation remains unverified.
