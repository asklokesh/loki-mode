# Workspaces

A workspace lets one goal change several repositories. For example, the price service supplies a total, the shop displays it and a customer expects both to agree. A separate passing test in each project can miss an error between them. Give Loki the example that must work across the projects.

For bulk onboarding and local dependency inspection see [Connect an application](#connect-an-application-from-the-hub).

## Try the cancellation example

From the Loki Mode source checkout, with Git and Bun already set up, run the local test.

```bash
bash tests/min/workspace.sh --cancellation
```

Three repositories represent orders, the store and a worker. All their individual tests can pass while a delayed retry ships a cancelled order. Watch the joint check stop that version, accept the fix and fail again when each essential change is removed. The example also exercises an older worker during migration and rejects contradictory signed records. It uses disposable repositories, a temporary signing key and example jobs. It makes no provider call, opens no pull request and deploys nothing.

With Redis 7 or newer installed locally, run the same example with a private Redis Streams broker.

```bash
bash tests/min/workspace.sh --cancellation --broker
```

The worker commits a refund to SQLite and exits before acknowledging the cancellation. The fixture checks the pending message, kills its own Redis process and starts a new one from the same append-only log. It uses a temporary Unix socket with TCP disabled. The next worker must reclaim the original message without republishing it. The check requires one refund, no shipment for the cancelled order, one shipment for the ordinary order and an empty pending list.

With Docker, run the rehearsal of checkout, billing and shipping against a real Postgres and a Redis Streams broker.

```bash
bash tests/min/workspace.sh --cancellation --containers
```

It starts its own two containers, bound to this machine only, and removes them when it ends. The three services are small stand-ins written by the example, not a real shop. Messages are duplicated, delayed and delivered out of order, workers are killed and restarted, and two requests are made to contend for one order. It ends with a table: refunds and shipments per order with all changes present, with none, with each required change left out, and with the cancel or the claim written as a read followed by a write. `REHEARSAL_RUNS` sets the runs per row (10). The orders are synthetic and no outside system is written to.

For a rehearsal that includes merging two pull requests, staging and recovery, use the [local cart exercise](DEPLOYMENT.md#try-the-whole-flow-locally). It uses real Git repositories with a scripted coding session and a simulated host. This tests the handoff between services. It does not turn on multi-repository delivery for a real host.

## Choose the projects

Workspaces are enabled by default. `LOKI_WORKSPACES=0` disables the workspace command and `loki start --workspace`. Put the following in one file, `loki.yaml` or `loki.yml`, at the Git root of the member where you start. Adjust the paths to your existing checkouts. Run this example from the store.

```yaml
workspaces:
  shop:
    repos:
      - {repo: acme/pricing, path: ~/src/pricing}
      - {repo: acme/store, path: ~/src/store, after: [acme/pricing]}
    integration:
      proof:
        script: checks/total.sh
        assertion: checkout shows 108
        essential: [acme/pricing, acme/store]
```

A workspace command reads the Git root even when started in a subdirectory. If there is no project file, an explicit workspace command also checks `~/.loki`. Two filenames at the chosen level are ambiguous and stop the run. The home checkout must declare the same workspace. Unknown keys and invalid values stop the request with exit 2. The current member is home when it belongs to the workspace. Otherwise Loki looks for the first checkout in dependency order.

Use separate checkouts within the parent of the home repository or in `~/.loki/repos`. A missing explicit path stops the run. An entry without a path can cause a clone into `~/.loki/repos/<owner>__<name>` using your Git credentials. Repeated directory names are allowed under different owners. Use the full `owner/repo` in the workspace. Two names that collapse to the same environment variable are rejected.

## Describe the outcome

Commit `checks/total.sh` in the store before starting. In this example the pricing service has an executable `quote-total` that quotes a fixed cart containing $100 of goods and $8 of tax. The store has an executable `checkout-total` that takes the quote as its first argument and prints the amount the customer sees. Use the actual interfaces for your project.

```sh
#!/bin/sh
quote=$(cd "$LOKI_WS_DIR_ACME_PRICING" && ./quote-total) || exit 2
case "$quote" in ''|*[!0-9]*) exit 2 ;; esac
shown=$(./checkout-total "$quote") || exit 2
case "$shown" in ''|*[!0-9]*) exit 2 ;; esac
if [ "$quote" = 108 ] && [ "$shown" = 108 ]; then
  echo 'PASS checkout shows 108'
  exit 0
fi
echo 'FAIL checkout shows 108'
exit 1
```

Loki runs the same tracked, regular shell script with `sh` in a detached copy of the home repository. `LOKI_WORKSPACE_DIRS` holds a JSON object keyed by the full repository names. Each `LOKI_WS_DIR_<OWNER>_<NAME>` points to that member's copy. Use these paths so the test exercises the recorded commits. A detached checkout does not isolate network access or untrusted code. Review the script and use a disposable environment with test data.

| Copies under test | Required result |
| --- | --- |
| Original commits | Exit 1 with exactly `FAIL checkout shows 108` on stdout |
| Expanded interfaces before retirement, when applicable | Exit 0 with `PASS checkout shows 108` |
| All final commits | Exit 0 with the same pass line |
| One essential service restored to its original commit, all others final | The same named failure, once per essential service |

Keep stderr empty. Route setup failures to a different code. A timeout, extra output, a changed script or an unexpected success on the original version cannot establish this proof. A false positive is useful to investigate. For example, if the old storefront still works, either it was unnecessary to change that service or the test does not observe it.

Leave `essential` out to check every changed member. An explicit list must be nonempty. Each changed service left out still needs its own passing check with another member. An optional `integration.command` runs once on the final versions and can block the result. A successful command alone cannot prove the customer journey. A workspace with no `integration.proof` needs passing cross-service checks recorded against the goal. When a workspace adds a new interface and then retires the old one in a later step, it needs a second check.

### Check examples across services

For an explicit workspace program, end the goal with a separate section like this.

```text
Customer examples:
- normal order => accepted
- returned order => refunded
```

Use distinct scenarios and at least two different expected results. In the home repository, track an operator-reviewed `examples.sh` on the base branch. Set the workspace's `integration.command` to `sh examples.sh`. The script must exercise the actual programs from the detached workspace trees. For example, an orders check can call the returns checkout through `LOKI_WS_DIR_SHOP_RETURNS`. Print only compact JSON rows in the requested order, with no diagnostics on stderr.

```json
[["normal order","accepted"],["returned order","refunded"]]
```

A zero exit with a wrong answer holds the program. An operator must review the script and the expected results separately from the work plan. Approve the displayed digest in the terminal. Alternatively, a trusted supervisor can supply that reviewed digest as `LOKI_APPROVED_EXAMPLES_SHA256` on a restart of the same program. Keep it in protected job configuration, outside the repository. Never copy an unreviewed value automatically from a job log. Each invocation checks the exact approval again. Changes to the goal, frozen revision, workspace binding, base branch, script or ordered examples invalidate it. An approval permits the check to run. It supplies no merge or deployment permission.

## Connect an application from the Hub

In **Repositories > Applications**, enter an organization URL, a parent folder of local checkouts or a file of repository addresses on a local Hub. Review which repositories are eligible and which were skipped. Use **Connect application** once to index the selection and save its shared configuration. A signed-in organization requires an administrator with access to the whole organization. The host connection must already be authorized. The import covers the reviewed list only. It does not install a GitHub App, edit source files or enroll future repositories.

Open **Saved applications** to return to a selection. In **Configuration and source** edit or download the shared `factory.yaml`. Review and save the revision. Keep the Hub-generated scope and repository set intact. A stale edit needs a fresh review. Use a new selection to change membership. The Hub stores one revision history per import. Existing `loki.yaml` files stay independent.

### Review a saved application

Open **Saved applications** and choose a repository to inspect. The overview orders declared consumers, shows which indexed commits have moved and links to work that needs attention. Unavailable costs and unknown freshness stay unknown. The index can lag behind the source host. A declared dependency list cannot prove every real consumer is covered.

Select **Review for a ticket or PR** to preview a question about the current scope and a list of affected revisions. R1 corresponds to the first affected row. Share the mapping privately if needed. **Copy review** rechecks access and the index snapshot. The preview omits names and YAML, but commit IDs may still be sensitive. It never posts to a tracker, runs a check or approves work. A push that has not reached the index is invisible to this review.

The first completed import records its baseline in migration 0071. If a commit is missing, refresh the index first. To update a baseline or establish one for a prior import, an administrator can select **Review comparison baseline**, inspect every saved and indexed commit, then **Confirm comparison baseline**. This records a new audited revision and retains the YAML. If the index changes during review, review it again. Editing the YAML preserves the baseline. For an eligible, unambiguous local checkout, **New work** rechecks the application and permissions before opening the existing work form. This starts no job until the operator submits the form. Work links may include same-named repositories from another host.

For competing branch sets, [compare the same customer outcome](FACTORY-REPLAY.md#compare-two-to-six-candidate-fixes) and use the single-repository reversal checks before deciding what to keep.

### Inspect a local change

Download the configuration and supply a directory containing checkouts at `owner/name` or `name`. Each checkout needs one original remote named origin and clean tracked files. The name must match the profile on the configured host. Run without a directory to inspect declarations only.

```bash
loki workspace factory factory.yaml --root ./checkouts --changed acme/pricing
```

The JSON includes declared ordering and dependencies, a separate advisory scan of the checkouts, service branch and version declarations, unresolved evidence references and a digest. Repeat with the same arguments and `--expect DIGEST` to detect a changed plan. Read [historical comparison](FACTORY-REPLAY.md) to compare CI results or run a trusted local probe before and after a fix. Compare [model trials](FACTORY-QUALIFY.md) and [deployment evidence](FACTORY-DELIVERY.md) against the same checkout set. Never treat a matching digest as a permission grant, an attestation of all files or evidence of a deployment.

### Customize dependency declarations

The following is an example root for local review. In the Hub keep the generated scopeRef and replace the example repositories with your own. The [editor schema](../schemas/factory.schema.json) describes the supported subset of the Open Factory Spec 0.2.0 root with the Autonomi profile. Runtime checks also enforce references, scope, branch validity and acyclic repository ordering.

```yaml
schemaVersion: "0.2.0"
name: shop
repositories:
  - {owner: acme, name: pricing}
  - {owner: acme, name: store}
networkPolicy: {}
workerDefaults: {model: unbound}
x-autonomi:
  profile: 1
  scopeRef: acme/commerce/shop
  autonomy: {requestedMode: observe}
  services:
    prices: {repo: acme/pricing, provides: [price-api]}
    storefront: {repo: acme/store, consumes: [price-api]}
  contracts:
    price-api: {source: prices, kind: openapi, path: api.yaml, compatibility: backward}
```

The root reader is for inventory and planning. It does not load worker files, run scripts, verify live consumers, qualify models, or authorize starting work, publishing or deploying. Unbound is a placeholder. Keep credentials out of the file. Validate the proposed topology and supply trusted local settings and checks separately before using the workspace workflow below.

## Keep earlier releases working during a migration

Use `integration.proof` for the new outcome. Use `integration.compatibility` for behavior existing customers still need while services move at different times. Commit two separate shell scripts in the home repository before starting. For example, one script can check that a cancelled order keeps the original actor. The other can confirm an ordinary order ships once and a cancelled one never ships.

```yaml
integration:
  proof:
    script: checks/cancel.sh
    assertion: cancellation keeps the original actor
  compatibility:
    script: checks/ship.sh
    assertion: ordinary orders ship once and cancelled orders stay cancelled
```

Nest this block under the workspace name. In the example the compatibility script must return zero and print only `PASS ordinary orders ship once and cancelled orders stay cancelled` to stdout, with empty stderr. Have it exercise the actual callers using the same workspace directories as the outcome script. Keep both scripts unchanged throughout the migration. A missing check, changed file, different result or timeout holds the change.

When you configure a compatibility check, Loki runs it even if each service changes just once. For two changed services, it checks five states in order. It starts with both original versions, updates the first service, updates the second, restores the second and finally restores the first. Unchanged services stay at their recorded commits. A passing final test alone can miss an incompatible combination during delivery or rollback.

The local pull request rehearsal requires both scripts and treats every changed service as essential. It checks the same delivery order again using the merge commits. This rehearsal uses local Git repositories only.

For a migration that expands a library, updates two callers and retires the old interface, Loki makes fresh detached checkouts at each of these nine points.

| Check | Library | First caller | Second caller |
| --- | --- | --- | --- |
| Starting point and last undo | Old | Old | Old |
| Add the interface and later undo the first migration | Both | Old | Old |
| Move the first caller and later undo the second migration | Both | New | Old |
| Move the second caller and later undo retirement | Both | New | New |
| Retire the old interface | New | New | New |

The signed record ties each observation to the exact commits and order. Older records that lack these checks can still show an intact signature. A new run is required before using such a phased result for delivery. Single-phase workspaces keep their existing checks. This rehearsal tests the service versions together. Restoring live data and handling queued messages require their own checks.

Try `bash tests/min/workspace.sh --cancellation` to see a broken expansion pass with the new callers and fail with an older worker.

## Start and resume

```bash
loki workspace list
loki workspace show shop
loki workspace infer shop
loki workspace impact shop acme/pricing --json
loki start --workspace shop --no-pr --parallel 2 --max-cost 25 --brief "Show the cart total including tax"
loki status
```

`loki workspace run shop` accepts the same build options and brief. Use either entry point for a given run. When the change should stay in local branches, specify `--no-pr`. Without it, a run with an eligible origin can push work and open pull requests. `--no-pr` does not prevent model calls, cloning or fetching an issue. An unquoted or quoted argument of the form `acme/store#12` uses `gh` to read the issue. `--brief "acme/store#12"` treats the text literally. After `--`, all following words are literal task text.

- Choose `--provider` and one of `--session-model` or `--model`. The former pins a Claude session tier. Use `--model` for a provider model. Conflicts and unsupported options stop the request.
- `--parallel` takes a positive integer. `--max-cost`, `--budget` and `--budget-limit` are alternate spellings of a single dollar limit. See [cost controls](cost-controls.md) for shared spending and missing prices.
- Independent orders can run together when separate services use the same paths. A declared dependency still waits. A worker stops at the next budget check if its provider leaves a charge unpriced, even when it is working alone. A capped program uses the written requirements or the original wording instead of a separate unmetered call to interpret them. Give each expected result its own acceptance line.
- Restart with the same goal and settings to continue. A disagreement with saved repository identity, request constraints or the spending record stops work. A completed workspace can retry a previously authorized missing pull request using its signed result. A changed branch requires a new review.
- In a local `--no-pr` workspace the home worker may start on a newer commit when the plan has a single home order and it has never started. This requires a direct successor adding non-executable Markdown or reStructuredText notes in the root or `docs/`, outside the planned files. Known guide and review files are excluded. A document can still affect a project. Loki checks the updated branch again when integrating the worker. The worker must verify the new tree. Earlier receipts never transfer. Other edits go through the usual closing merge and checks. If that changes the verified tree, phased delivery needs fresh evidence for the exact build.
- A worker can stop before its final price arrives. If that happens on a capped workspace, reconcile prior usage before starting another budget. An incomplete price cannot be counted as zero.
- Stopping a program cancels its parts on the Hub. A worker on another machine goes on until its next heartbeat or the end of its lease. A restart first
  ends what the stop left running. When a part may still be running, the program says which and is not restarted; run it again once that part has ended.
- `--fresh` sets the earlier program aside, including its spending and proof records. It starts a new budget period. If interrupted while setting work aside, rerun with `--fresh` to recover. Inspect the prior branches before discarding any work.
- `after` orders dependent repositories. Separate pull requests can merge at different times. Check the stated order, compatibility during the transition and recovery in reverse order.
- `loki workspace infer <name>` suggests `after:` entries from root package.json, go.mod and pyproject.toml dependencies and client generator configurations. Suggestions cite a manifest dependency or a file and line. The command checks for cycles and leaves loki.yaml unchanged.

### Which checks repeat after a restart?

A saved workspace can reuse a completed check when its goal, work order, inputs, examples, command and reachable dependency revisions still match. If a service is rebuilt, Loki reopens work that depended on its previous result. Missing records require fresh checks. The final workspace check and proof still apply. Keep the original workspace and its local records when resuming.

### Preview downstream work

Run `loki workspace impact shop acme/pricing` before changing a service. Each numbered step lists repositories to check together, repository-wide CODEOWNERS hints and the reason for each dependency. Later steps include indirect consumers. Add `--json` to read the proposed steps, revision hints, unconfirmed checkouts and review leads in another tool. A configured order can express a precaution even when no runtime call exists.

This preview reads local checkouts only. It never clones a repository, starts a model, edits the workspace or authorizes a merge. Check any missing or changed checkout, review uncertain imports and confirm callers outside this workspace separately. A clean tracked revision does not cover untracked files. Cycles stop the preview.

### Review impact in the Hub

While a goal is waiting for a plan decision, the local owner can open **Review workspace impact** and choose **Find local workspaces**. Select a configured workspace and the repository where the change starts. **Preview impact** shows affected repositories, known owners, dependency clues and missing checkouts. **Recheck revisions** compares the configuration and all member revisions with the preview. Preview again if a revision moves.

This read-only view supports up to 20 local members and has a 30-second limit. It neither fetches repositories nor queues work. Inspect links the scan cannot confirm and test the customer outcome across services before delivery.

### Approve a local owner workspace goal

A direct local goal prepared by the machine owner can use a configured workspace when the Hub can confirm its roster. Review the plan in the local Hub. Each member must resolve to a distinct local checkout with the declared repository identity on the configured code host. The review shows the roster revision and, per member, the repository, base ref, base commit and starting commit. For a contract step, also review its member, branch relationship and retained starting revision when present. Approve the displayed plan revision and its success agreement with **Go**.

Hub checks the saved roster, exact refs and current base commits before using consent. It also checks the recorded history of program branch advances as work proceeds. A moved base requires renewed review of the updated workspace revisions. A changed roster, origin, checkout or unconfirmed transition holds work until the original scope can be reconciled. A newly introduced order can require another plan decision before dispatch. Preserve the original program records and local refs when inspecting a hold.

A [private local worker assignment](DEPLOYMENT.md#run-a-private-local-goal-assignment) keeps its original grant. A read-only dependency cannot become a writer on resume. For changes to more than one repository, open a [declared writer workspace](DEPLOYMENT.md#opt-into-a-declared-writer-workspace) and review the complete ordered set of writable repositories and base commits before approval. A partial or changed set requires a new decision.

After the work finishes, compare the worker result with the approved list. Review the protected heads and archives again before preview and staging. A signed build, a delivery receipt and [an observed outcome](DEPLOYMENT.md#import-a-signed-report-and-read-back-a-repair) answer different questions. A missed outcome stays unresolved until an independent observation confirms recovery.

### Check callers before retiring an interface

A Go checkout can import a pricing package through go.work without listing it in its own go.mod. If a committed source file imports `shop.example/pricing/quote` and one clean workspace member publishes the module `shop.example/pricing`, Loki can suggest migrating checkout after pricing adds its replacement interface. The service map and change planner use the same import. A removal must wait for checkout to migrate.

Check the **Source imports to review** section before accepting an order. Python import names can differ from distribution names. For example, `from acme.rates import total` may refer to the distribution `acme-rates`. Loki flags a possible caller without adding an automatic dependency. Check the provider and include the caller's migration if needed. A matching confirmed call takes precedence. Resolve duplicate providers or uncommitted changes and run inference again.

The signed program result checks the migration again. For each retiring service, the caller needs a verified migration before removal and a passing interface check that names both services. A possible Python or HTTP caller also needs the workspace compatibility checks across the rollout and reversal. An older receipt can still have a valid signature while its outcome reads `NOT_PROVEN` because the migration was never demonstrated.

The source scan reads committed runtime files. It skips test files, comments, examples and untracked files. Each repository has separate limits for JavaScript and TypeScript together, Go, and Python. Each group allows 400 files, 256 KiB per file and 8 MiB total. A truncated scan is a reason to review affected interfaces. For example, incomplete Go imports can hold removal of a Go package. An incomplete list of HTTP operations holds removal at the provider itself. Inference cannot discover a repository missing from the workspace or prove a dynamic call never happens.

## Find a caller missing from the brief

Run `loki workspace infer shop` before implementation. A pickup kiosk may still use the inventory service after its client generator was removed. Under **Earlier client settings**, Loki shows a previous file and the matching service description with their commit IDs. Check the current caller or a recent request to confirm it still uses that service. This clue never adds an ordering rule, edits the plan or counts toward verification.

The lookup covers one JSON generator file, such as `openapi-generator.stock.json`, removed from the project root by the latest single-parent commit. Its `inputSpec` must name a tracked OpenAPI 3 JSON file inside a listed sibling checkout, such as `../inventory/openapi.json`. The lookup uses local Git history and clean tracked files only. It skips links, ambiguous JSON and files larger than 256 KiB. A missing clue leaves the question open.

Choose a test the change cannot supply. Suppose the kiosk expects five units left when eight were stocked and three were promised. Include cases with no reservations and a fully reserved item. For a workspace, commit the joint check in the home project before starting. For a pull request, an independent maintainer can name an existing consumer test in a trusted linked issue in the same repository before the first commit of the change.

```text
Check: `python3 -m pytest -q contracts/test_pickup.py`
```

This example assumes that file already exists on the base branch. `loki verify-pr` checks authorship and timing. The test must fail on the original behavior and pass on the repair with the original test inputs. The rest of the verification rules still apply. A test supplied by the repair alone cannot establish independent verification.

## Check the signed result

The home repository keeps the program and its account in `.loki/milestones`. Keep the complete `<id>.composite` folder when sharing a result. With the program identifier from that account, run `loki verify .loki/milestones/<id>.composite/composite.json`. On another machine supply the reviewer's trusted public key as described in [signed receipts](SIGNED-RECEIPTS.md).

Check the business outcome as well as integrity. A signed statement can describe a failed or incomplete run. A positive workspace decision needs the whole goal, the individual proofs and the checks between services. The selected target and the version running there need separate evidence.

The older configuration keys `concurrency`, `plan`, `affected`, `setup`, `integration_files`, `integration.timeout_s` and `integration.per_stage` have no effect. The older `LOKI_WORKSPACE_` settings `CONCURRENCY`, `AFFECTED`, `PLAN`, `COMMENT`, `LAUNCHER` and `VERIFY` are also retired.

## Delegate a declared workspace in the Hub

Use the workspace declaration in the primary Hub checkout. Each named writer needs its own clean local Git checkout, canonical origin, branch and starting commit. The Hub holds the full roster in one tenant, project and worker region. The original operator needs permission and available budget for every writer. A missing, differently scoped or replaced checkout blocks the workspace. Keep a tracked `integration.proof` that tests the work together at the base and final commits and fails again when an essential member is removed. This Hub path supports one approved write scope per member and no expand or contract steps inside a delegated writer plan.

An authorized Hub must have both `LOKI_HUB_GOALS=1` and `LOKI_HUB_GOAL_WRITERS=1` for the operator to opt into the declared workspace in **New work**. A request without that choice stays in the selected repository. The machine owner reviews exact repositories, base branches, starting commits and the outcome agreement before Go. Only that owner can accept and continue the plan on the loopback Hub. The worker reconnects to the exact queue item and checkout. Its terminal output binds the ordered writer heads and the signed composite. It cannot approve its own plan or move.

In the original goal, open **Local delivery rehearsal**. Check the base and final head of every writer and the archive for each service. **Merge locally and preview** advances all approved refs together in a private copy. **Review staging** reopens the same preview and requires a separate approval. If the move finished but its receipt is missing, **Record existing move** can save the exact signed result without repeating the action. Local rehearsal does not open or merge pull requests and cannot promote to production. To measure an outcome, configure the [independent public observer policy](DEPLOYMENT.md#configure-independent-observation-for-a-writer-workspace) before intake. After the configured rehearsal, import the signed window in Goals. A recorded repair reference is followed by a new independent report on the current installation. See [private assignment and rehearsal steps](DEPLOYMENT.md#run-a-private-local-goal-assignment).

## Deploy the change

Review the signed sequence locally before changing an environment.

```bash
loki deploy program "$ID" --plan --target web --environment preview --sha256 "$COMPOSITE_SHA256" --json
```

The [offline review](DEPLOYMENT.md#deploy-and-recover-a-signed-workspace) never grants permission. A hold can mean the service
needs live confirmation. The following commands move builds and require authorization for the targets.

```bash
loki deploy program "$ID" --target web --environment preview --by Dana --sha256 "$COMPOSITE_SHA256"
loki deploy program "$ID" --target web --environment staging --by Dana --sha256 "$COMPOSITE_SHA256"
```

These commands move software. Use them only with authorized test targets. Set `ID` to the reviewed program identifier and `COMPOSITE_SHA256` to the `composite_sha256` field of its verified `composite.json`. Replace Dana with the actual operator. The command-line pin identifies the complete ordered change. It is required for phased moves. Approval of a particular deployment also checks its own destination. Keep the local program branches available.

For local rehearsals with `integration.compatibility`, prepare the signed base version of **every** service, including unchanged receivers, in each environment you will use. Give each its own [local health address](DEPLOYMENT.md#rehearse-a-phased-workspace). Even when each service changes only once, Loki checks the versions running together against the signed order, probes the whole group after rollout and verifies the previous environment before promotion. A healthy service running an untested revision can stop the move. Restore the checked revision or rerun the joint checks against the intended versions.

After a local rehearsal in preview or staging, [monitor the exact move](DEPLOYMENT.md#monitor-a-completed-rehearsal) to catch later service failures. Monitoring runs in the foreground and leaves rollback off by default. For a merged local release, Loki also checks approved customer examples on the running services. An incorrect total can block promotion even when every health endpoint returns HTTP 200.

For a phased rehearsal with delayed effects such as orders or messages, [pin the expected outcomes and configure two signed reports](DEPLOYMENT.md#verify-signed-customer-outcomes) before rehearsal. This mode disables automatic rollback.

If staged work can leave orders or messages in progress, review [customer outcomes after a local move](DEPLOYMENT.md#check-customer-outcomes-after-a-local-move). The optional application report can hold a phased retry even when every service looks healthy.

Check the result of each step before continuing. The same signed order must have reached the preceding environment, with each healthy deployment still current. An updated order starts over at preview. A workspace that changes only the home repository still uses its signed program. An expansion followed by a retirement can run as a group only on [local rehearsal targets](DEPLOYMENT.md#rehearse-a-phased-workspace) in preview and staging. Each environment must start at the exact healthy base revisions. Loki checks all services after the final step and checks preview again before staging. A failed check can trigger reversal of a new rollout. A phased workspace cannot start hosted preview or move as a group to production. The Hub shows the checks in both directions on the goal page. Older orders without these checks cannot promote or roll back as a group. Review [deployment and recovery controls](DEPLOYMENT.md) first.

Alternatively, `loki start --workspace shop "<brief>" --deploy --target web --destination preview` requests deployment after a successful build. A build that ends without VERIFIED stops before delivery and retains its exit code. The following options apply to `loki start --deploy`.

- With `--target NAME`, every repository the goal changed moves to that target in the order of the goal, as `loki deploy program` does. The target must be listed in the `.loki/policies.json` of each of them. When a step fails, the ones before it are taken back. A goal that changed only the checkout it works from is deployed as `loki deploy to` does it.
- The environment is `--destination`, or production when you name none. The gates are the ones of `loki deploy`: staging comes after preview and production after staging, and production needs a VERIFIED build, a named person's yes for each repository's build (`loki deploy yes`) and an answer to every hold. So a first start with production is refused, says what is missing and names the command to run when it is settled. A VERIFIED build is one whose files a single run sealed: a repository that several work orders changed ends on files no single run sealed, so it reaches preview and staging but not production.
- With no target, only `--destination preview` for a single-phase workspace works. Each changed repository a host can run gets a live preview, one after the other, with the same yes as the preview of one repository. A preview made of a merged change says it is unproven, because no single run sealed that commit.
- A target that uses the host's own command line tool (provider `cli`) takes a preview only: for staging and production that tool ships the folder it runs in, and the change is on its own branch.
- `--health-url`, `--health-match`, `--auto-rollback`, `--canary`, `--env-file` and `--domain` belong to the deploy of one repository. With `--target` they are refused before the goal starts; the target's own settings hold the address and the health path, and `loki deploy secrets` the values.

## Let the goal pick the repos

To see which repositories a change touches before a run, ask the knowledge layer with `loki wide "<change>"` (see docs/wide-change.md). It replaces `loki workspace affected`.

## Verify a run made by an older version

`loki workspace status` lists these runs. Their evidence is under `.loki/workspaces/<name>/<run-id>/`.

`loki verify <run-dir>/composite.json` re-checks the composite offline (add `--pubkey FILE` on another machine). It recomputes the composite hash, re-verifies every child receipt from disk and checks the signature. It prints the integration result and every repo head SHA it attests. It is TAMPERED for a tampered or swapped child, a child head that is not the integrated head, a failed or interrupted integration status or nonzero exit code, an edited integration section, or an `integration.log` that no longer matches its recorded hash. It is UNCHECKED for an unsigned child under a signed composite, and for a legacy composite that predates the integration section and has no integrated head to compare. Deployed-SHA binding is partial: `loki deploy --execute` ships a signed `.well-known/loki-provenance.json` (head_sha, tree_sha, receipt_sha256, run_id, built_at) in the static root of a single-repo nextjs, Vite or built-static project (public/, dist/ or build/) and, when the provider prints a URL, fetches it back through `loki verify --url --expect-sha`. The deploy record's `live_binding` is VERIFIED only when the served doc is signed and names the anchor SHA; a stale or forged doc is FAILED (FAILED_HEALTH, exit 4), an unreachable one is `unchecked`, and docker, python and node projects (no static root) are `unsupported`. A mismatch is retried inside the health attempts and interval budget before it is FAILED, so a URL still serving the previous build for a few seconds is not rolled back at once. A live doc that is unsigned or signed with an unknown key is `unchecked`, not FAILED, so a stale non-loki build serving such a doc passes silently. Under `--allow-unanchored` the anchor is UNPROVEN, so no doc is published and `live_binding` is `unanchored`. The deploy appends `**/.well-known/loki-provenance.json` to `.git/info/exclude` and leaves the file in the working tree. Every `loki deploy --execute` first removes that file from public/, dist/ and build/, so only a doc written by the current deploy ships; an unanchored, unsupported or unsigned deploy ships none. A provider run by hand outside `loki deploy --execute` uploads whatever doc the last loki deploy left, which names that deploy's SHA, not the new build. If the provider rebuilds remotely from a gitignored root, the doc is lost and the result is `unchecked`. None of this binds a composite: the composite attests what was integrated and tested, not what is running anywhere, and no workspace deploy writes or probes a provenance doc. Exit codes are the single-receipt ones: 0 VERIFIED, 1 TAMPERED, 2 UNCHECKED, 3 UNSIGNED. The composite never reads higher than its weakest child: one NOT PROVEN child caps it at NOT PROVEN.

`python3 autonomy/lib/workspace_metrics.py <run-dir> --attention-min <minutes>` prints `prs`, `prs_per_hour` and `prs_per_attention_minute` for such a run; any value it cannot measure prints `unmeasured`.

If it printed `composite not sealed: <reason>`, seal by hand with `loki verify --seal-composite <run-dir>`; it refuses unless every child has a receipt.

Not measured: no scale test exists for large repo counts. Claim only what you have run.
