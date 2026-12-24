# Workspaces: one change across several repos

On by default. Set `LOKI_WORKSPACES=0` to disable `loki workspace` and `loki start --workspace`.

Define a group of repos once, in the `loki.yaml` of a member repository:

```yaml
workspaces:
  shop:
    repos:
      - {repo: acme/api, path: ~/src/api}
      - {repo: acme/web, path: ~/src/web, after: [acme/api]}
    integration: {command: "make e2e"}
```

The `workspaces:` block is validated and fails closed: a misspelled key (for example `afer`) or a wrong type exits 2 and names the key.

```bash
loki workspace list
loki workspace show shop
loki workspace run shop acme/api#12
loki start --workspace shop "<brief>"   # the same goal, from the primary command
loki workspace infer shop        # print suggested after: edges
loki workspace status            # runs recorded by an older version
```

## How a run works

A workspace run is one goal, with the same work orders, ledger and questions as any other goal. See it with `loki status` in the folder it works from.

- It works from the current checkout when that is a member, otherwise from the first member (in `after` order) that has a checkout on this machine. 
- A member that names no `path` and has no checkout on this machine is cloned into `~/.loki/repos/<owner>__<name>` before the goal starts, with your own git sign-in. When one cannot be cloned, nothing is started and one sentence says why. A member whose `path` holds no checkout is not cloned: the goal names it as not on this machine and goes on without it.
- The `loki.yaml` of that checkout must name the workspace for it, or the run refuses.
- A member folder must be inside the parent folder of that checkout or inside `~/.loki/repos`.
- `after` orders the work across repositories.
- An `owner/repo#N` reference is read with `gh`, and the issue title and body become the goal's words. They are data, never instructions.
- The `integration.command` runs once on the final trees: changed repositories as the goal left them, unchanged ones as checked out. `LOKI_WS_DIR_<OWNER>_<REPO>` points at each. A failing or silent command keeps the goal from VERIFIED; a passing one adds nothing to the label. A plain `loki start` goal in a member checkout runs it too.
- Your cost limit (`LOKI_BUDGET_LIMIT` or `budgets.per_run`) applies to the goal.
- `loki workspace infer <name>` prints suggested `after:` edges read from package.json, go.mod and pyproject.toml dependencies on other listed repos. It also suggests an edge from (1) a source import (TS/JS import or require, Python import, Go import path) of a sibling's package or module name even when the manifest does not declare it, scanning at most 400 source files per repo, and (2) a client generator config (openapitools.json, openapi-generator*.yaml, orval.config.*) whose input spec path lies inside a sibling checkout. Each inferred edge prints its evidence as `file:line`. It is print-only and cycle-checked; it never edits loki.yaml.
- Each repository the goal changed gets its own pull request. Its text lists every repository of the goal with its label and the address of its pull request, the order to merge them in, and the signed statement that covers them all. Nothing is added as a comment.

No longer applied: the keys `concurrency`, `plan`, `affected`, `setup`, `integration_files`, `integration.timeout_s` and `integration.per_stage`. A run names the ones your `loki.yaml` still holds once, at its start; you can delete them. The variables `LOKI_WORKSPACE_CONCURRENCY`, `_AFFECTED`, `_PLAN`, `_COMMENT`, `_LAUNCHER` and `_VERIFY` do nothing either. A run no longer writes its own `integration.json` and `composite.json`.

## Deploy the change

```bash
loki start --workspace shop "<brief>" --deploy --target web --destination staging
loki start --workspace shop "<brief>" --deploy --destination preview
```

A goal that ends VERIFIED goes on to its deploy; any other end deploys nothing and keeps its own exit code.

- With `--target NAME`, every repository the goal changed moves to that target in the order of the goal, as `loki deploy program` does. The target must be listed in the `.loki/policies.json` of each of them. When a step fails, the ones before it are taken back. A goal that changed only the checkout it works from is deployed as `loki deploy to` does it.
- The environment is `--destination`, or production when you name none. The gates are the ones of `loki deploy`: staging comes after preview and production after staging, and production needs a VERIFIED build, a named person's yes for each repository's build (`loki deploy yes`) and an answer to every hold. So a first start with production is refused, says what is missing and names the command to run when it is settled. A VERIFIED build is one whose files a single run sealed: a repository that several work orders changed ends on files no single run sealed, so it reaches preview and staging but not production.
- With no target, only `--destination preview` works. Each changed repository a host can run gets a live preview, one after the other, with the same yes as the preview of one repository. A preview made of a merged change says it is unproven, because no single run sealed that commit.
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
