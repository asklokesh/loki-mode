# Release checklist and local CI

Release steps and local CI details for maintainers.

## Timing a first run with testers (#923)

The bar is 5 of 7 people reaching a label within 15 minutes, on machines that have never had Loki, following `docs/QUICKSTART.md` with nobody helping. No tester has been timed yet.

1. Give each person the link to `docs/QUICKSTART.md` and nothing else. Do not answer questions until they stop.
2. Afterwards take `~/.loki/first-label.json` from their machine: `seconds`, `label`, and the time of each step.
3. Write one row per person on issue #923: machine and system, step 3 or step 4, total time, label, where they got stuck, and the issue or fix for it.
4. Every step that stopped someone gets a fix or an issue before launch. A person who gave up counts as not reached; nobody is dropped from the count.

## Prepare a reviewable release

Pushing a changed `VERSION` to main triggers distribution. Version preparation, a passing candidate decision and permission to publish are separate steps.

1. Inspect the current release, outgoing commits, tracked changes and untracked files. Run the affected tests. Use `bash scripts/release.sh minor --dry-run` for a feature. Use `patch` for a fix and `major` for an architecture change.
2. Run the chosen bump once with `--bump-only`. It updates version markers and builds the CLI without staging, committing or pushing.
3. Write the top changelog section. Check it with `bash scripts/release-notes.sh "$(cat VERSION)"`. Save the same source section as a notes file outside the checkout. Start with `## vX.Y.Z`. Compare both using `bash scripts/release-notes.sh "$version" --file "$file"`. Only the default public rendering adds the diet ledger, which must be generated from the release commit. Keep validation logs, private scores and waivers out of public notes.
4. Review the diff by name. Prepare a clean local release commit and keep its index empty. Use this exact revision for the builds, checks and evidence below. Earlier or dirty builds are diagnostic.
5. Review the version, revision, local package digest, migration steps, checks and intended destinations. A changed package or revision needs fresh evidence. Stop before distribution until authorized.

The pre-push hook also checks repository identity, shell syntax and secrets. After release confirm the remote main reference matches the intended commit.

### Adapter coverage

The adapters are held to the conformance suite. `tests/min/providers-supported.sh` runs its cases on a
stand-in model for every pinned agent version (`agent_pins` in `providers/model_catalog.json`) and fails
when a pin has no result file in `providers/conformance/`, or when that file was made with another program than
`agent_checksums` names. Bumping an agent means its version in `agent_pins`, its sha256 for each platform in
`agent_checksums` (Claude Code: `manifest.json` in the pinned Agent SDK), and its version and package checksums in
`docker/Dockerfile.sandbox` (`npm view <package>@<version> dist.integrity`). `.github/workflows/agent-pins.yml` then
runs the suite on the new program in real containers on the pull request and each night on main; make that check required on main. After a
bump, and once per release for the cases only a real model can show, run it and commit the result files:

```
bun loki-ts/scripts/conformance.ts --adapter all --write          # stand-in model, no spend
bun loki-ts/scripts/conformance.ts --adapter all --real --write   # release only: spends a few dollars a model
bun loki-ts/scripts/conformance.ts --adapter all --runner         # what a runner's worker gets: time bound and canaries, no spend
```

Loki's own loop is part of Loki, so it always runs. Its version is `LOOP_VERSION` in `loki-ts/src/runner/agent_loop.ts` and
`agent_pins.loki`: raise both when its prompt, its tools or its loop change. Its result file says no case has run until the
nightly run of `.github/workflows/agent-pins.yml` (also startable by hand, `workflow_dispatch`) has run the 20 cases in real containers on the
stand-in model, with no key and no paid call. That run uploads the record as the artifact `conformance-loki`; the workflow commits nothing.
A run on a pull request uploads none. Download it from a green run on main (`gh run download <run id> -n conformance-loki -D providers/conformance`), check that `adapter` is `loki`,
`agent_version` is the pin and `boundary` starts with `container`, and commit the file. Never write the loop's record from
`tests/min/providers-supported.sh` or with the stand-in docker on PATH: it would claim a boundary nobody ran. Only after a committed run do
the README and the formula name the loop.

Codex and Gemini CLI are skipped unless their programs are on PATH. Put the pinned ones there for the run, without
installing anything for the machine; the first run replaces the result files that say no case has run:

```bash
(cd docker/agents && npm ci --ignore-scripts)    # the versions and checksums the image gets
PATH="$PWD/docker/agents/node_modules/.bin:$PATH" bun loki-ts/scripts/conformance.ts --adapter codex,gemini --write
```

When a new model ships, add its row to `providers/model_catalog.json` and its price to `loki-ts/data/model-pricing.json`, then move
`cli_aliases` to it. Helpers follow. `label_models` in the same catalog names the models the label calls run on (line check, judge,
reviewer, test writer, proof writer). It does not move with the aliases: change it only after a calibration run on the new model.

An adapter reads "full" only when every case passed, the real-model ones included; otherwise "limited",
with the missing capabilities and cases named.

### Retain the published package

For the enterprise round, an authorized custodian retains the original publication workflow's
`pack-npm` SHA-256 and full commit separately from the npm responses. A rerun that finds an
existing version must use the original publisher's digest. Seeing the version or tag alone
cannot establish which archive was published.

Keep the post-release simulator report with the distribution receipt and
its independently supplied digest. The simulator binds the exact candidate
archive and revision offline. The publication workflow and registry evidence
establish publication separately. The 49 base suites and the 19 mandatory
supplemental fixture results have separate coverage. A missing mandatory
result holds the simulator verdict. Declared optional omissions remain
visible. A linked outcome in this report establishes synthetic fixture
coverage only, with customer qualification and independent decision accuracy
reported separately when available.

The pack job retains each tarball under `npm-tarball-<run_id>-<pack_attempt>`.
The digest covers the tarball itself. The artifact service's ZIP digest is different.
In the original `publish-npm` job, locate the `LOKI_NPM_PUBLISH` entry. Save just its
JSON object as `publisher.json` beside the registry files. Independently check the
repository, workflow, run ID, packaging and publishing attempts, version, full
commit and archive SHA-256 in the original run. A retry can publish a package
from an earlier packaging attempt. An already-existing version emits no new
publication receipt. If the original record is missing, leave this check on HOLD.
Keep credentials and raw workflow logs out of the capture.

After the registry and both tags have converged, retain the exact public tarball and the
three unmodified JSON responses in one new private directory outside the checkout. Use
the version URL `https://registry.npmjs.org/loki-mode/<VERSION>` for `version.json` and
the matching `/loki-mode/latest` and `/loki-mode/next` endpoints for `latest.json` and
`next.json`. Retain the archive identified by the version response. Never put request
headers, credentials or an npm configuration file in this directory.

From the clean built release checkout, the custodian can prepare the receipt offline.

```bash
python3 -IB scripts/release_evidence.py --retain-distribution \
  "$FULL_COMMIT" "$ORIGINAL_WORKFLOW_SHA256" "$CAPTURE/loki-mode-$VERSION.tgz" "$CAPTURE"
```

Use absolute paths and a directory owned by the custodian with mode 0700. The reader compares
the archive's SHA-256 and npm SHA-512 integrity, original source stamp, file inventory,
payload and normalized permissions. It never installs the package, fetches responses,
changes tags or overwrites a receipt. Retain the complete directory. Communicate the
resulting `distribution_receipt_sha256` independently of the files. A partial attempt
needs a separate capture. Keep the original attempt for investigation. Unavailable
inputs leave the [post-release exercise](../../deploy/helm/README.md) on HOLD.
A local match establishes agreement with these inputs. Authenticating their origin
and validating publisher attestations remain separate custodian responsibilities.

After a release ships, run post-release distribution validation:
- npm: use a separate working copy of the approved archive for the installation smoke check and run `bash package/bin/loki version` after unpacking.
- Docker: `docker pull asklokesh/loki-mode:<VERSION>`, `docker run --rm <img> version`,
  `doctor --json`, `status --json`
- Brew: WebFetch the live formula, verify version + sha256
- Both routes (Bun + LOKI_LEGACY_BASH=1) on each channel

Cleanup after every local-ci run and post-release validation uses
`loki_run_tmp_cleanup` (see `docs/dev/tmp-cleanup.md`).

## Release Workflow

Start with syntax and the tests for the affected behavior. A full clean run is required for the normal release path.

### 1. Version Bump - ALL Files

```
VERSION                                  # Single line: X.Y.Z
SKILL.md                                 # Keep the header and footer in sync and stay under 500 lines
package.json                             # "version": "X.Y.Z"
Dockerfile                               # LABEL version= AND org.opencontainers.image.version (both, or it drifts)
docker/Dockerfile.sandbox                # Same two labels
plugins/loki-mode/.claude-plugin/plugin.json  # "version": "X.Y.Z" (marketplace.json carries no version)
packages/loki-seal/.claude-plugin/plugin.json   # "version": "X.Y.Z" (the publish-plugin job fails the release when it is not the release version)
server.json                              # "version" AND packages[loki-mode].version (MCP registry manifest; enforced by tests/test-server-json-current.sh and tests/min/version-consistency.sh)
CLAUDE.md                                # Version pointer, if present
CHANGELOG.md                             # Add new version entry at top
docs/INSTALLATION.md                     # Version header
wiki/Home.md, wiki/_Sidebar.md, wiki/API-Reference.md
.github/workflows/loki-issue-to-pr.yml, docs/examples/loki-issue-to-pr.yml.example, docs/v10/GUIDE.md   # the Actions workflow ref, version default and npm install (bumped by release.sh)
README.md, docker/docker-compose.yml            # Docker image tags (MAJOR/MINOR bumps)
```

The CHANGELOG.md entry must be a full section, not a one-line placeholder:
a summary line, one or more `### ` subsections (Added, Fixed, etc.)
with a `- ` bullet for every user-visible change, and, if this version
republishes a version that never reached npm, that version's own section
carried forward too. `scripts/release-notes.sh <version>` extracts and
validates this section the same way release.yml does; `.githooks/pre-push`
runs it on any push whose remote ref is `refs/heads/main` and whose VERSION
actually changes there, and release.yml refuses to publish the release if
the section is missing, empty, or not fully written. release.yml runs this
extraction BEFORE tagging, so a notes failure never burns a version
number.

Carrying another version's notes forward is explicit only:
`--include v1,v2,...` names the versions to append, each under its own
"## vX.Y.Z changes (first published in vNEW)" heading; release.yml itself
passes no `--include`, so a version that never reached npm gets its
section written directly into the new CHANGELOG entry by hand (as done for
10.0.1 and 10.2.1). An earlier revision auto-detected candidates from the
section's own prose and an npm-published check; two rounds of review found
it could still pull in a HIGHER, already-published version named only for
context (the v9.22.13 bug: its body says "v9.24.0 is the next version on
npm") or over-carry on a stale npm read, so auto-detect was removed
entirely rather than patched again.

### 2. Build the local package

Use a clean checkout with its pinned dependencies already available. Set `REVIEW` to an empty private output directory outside the repository. See [temporary directory cleanup](tmp-cleanup.md) for transient files.

```bash
set -e
(cd loki-ts && bun run build)
(cd packages/control-plane/ui && bun run build)
(cd packages/control-plane && bun run build:server)
npm pack --offline --ignore-scripts --json --pack-destination "$REVIEW" >"$REVIEW/pack.json"
package="$REVIEW/loki-mode-$(cat VERSION).tgz"
shasum -a 256 "$package"
```

Inspect the manifest, binaries, CLI chunks, dashboard assets and server. Test the extracted archive under an isolated home. Check its version and help. Exercise the packaged Hub on loopback with a temporary identity. Verify health, refusal of unauthenticated access to private data and an authorized read. Stop only the instance created for this check. Test a clean installation separately where installs are allowed. Keep the developer's global CLI unchanged.

The distribution workflow runs `prepublishOnly`, stamps the publishing commit into the manifest, packs on its runner and checks that archive. The public archive can differ from the one measured locally. Inspect its digest and contents separately.

### 3. Gather evidence

```bash
bash scripts/release.sh --check-clean
bash scripts/local-ci.sh --list
bash scripts/local-ci.sh
bash scripts/release.sh --check-false-verified
bash scripts/release.sh --check-calibration
bash scripts/release.sh --check-evidence --json --notes "$notes" --candidate-package "$package"
```

Set `notes` to the reviewed file. Run each check to completion and inspect its own exit. The JSON command is read-only, reports all gates together and exits 4 on a hold. A newer incomplete attempt takes precedence over a previous pass. Keep the records private.

Use a separate checkout with its own dependencies for each candidate. A full run checks
installed direct runtime dependency manifests before and after the tests. Missing or changed
manifests invalidate the attempt even if Git reports a clean tree. Inspect the installation
and repeat the full run on one stable build. These checks do not cover every dependency file.

| Check | Condition |
| --- | --- |
| Source and package | The clean revision, version and notes agree. Archive paths, bytes and required runtime files match the candidate. |
| Suite | The full plan from `scripts/local-ci.sh --list` passed. `LOCAL_CI_ONLY` is useful for diagnosis. |
| Known wrong changes | Use the release wrapper and inspect standing, thin, rule and generated groups. Read the named gaps separately. The test uses a stand-in model. |
| Calibration | Changes to decision code require valid committed results after the relevant change. The reference is the preceding stable release. |
| Predictions | `benchmarks/sets/PREDICTIONS.json` has complete thresholds declared before the measurements. |
| Blind scores | Each required held-out set meets its committed bars. Readiness also requires zero wrong approvals. Inspect `checks.score.measurements` for each set. |
| Real use | At least five distinct dated scenarios with valid outcomes and prices for this build. Failures and partial outcomes remain visible. |

If the decision rules change, commit the reviewed engine first. Run the public replay on its clean revision with the same
repetitions as the previous release. Confirm the eight public snapshots are already available for offline work. Use the four
scripted configurations together. Keep private evaluation inputs and real provider credentials separate.

```bash
version=$(cat VERSION)
results_dir=benchmarks/h2h/results
H2H_NO_AUTH_LINK=1 python3 -IB benchmarks/h2h/h2h.py --suite replay \
  --configs loki-cal-merged,loki-cal-nofix,loki-cal-plant,loki-cal-inert \
  --reps 1 --jobs 1 --out "$results_dir/calibration-$version.json"
```

The example assumes one repetition. Confirm the prior count, the committed task list, every result and the measured engine
revision before using it. The replay can fetch missing snapshots, so use an offline environment for an offline run. Commit
only the reviewed result directly on its measured parent. Preserve both commits. A squash or rebase changes the measured
identity. Rebuild the package and repeat all release gates at the final revision. A passing scripted replay measures label
regression on known tasks. The separate blind and real-use requirements still apply.

Default check records live under `~/.loki-dev/release-evidence`. Score files in `~/.loki-dev/truth/scores` identify `set`, `half` (`heldout`), the applicable `label_version`, `complete`, `counts`, `totals` and `cost_usd`. The `engine` identifies `sha`, `dirty: false`, `frozen_utc` and `package_sha256`. Freeze the score at or after the candidate commit. The private `~/.loki-dev/db/user-runs.csv` includes `date,version,scenario,verified,partial,failed,cost_usd,sha,package_sha256`. Dates are ISO calendar dates from the commit's UTC day to today. A repeated date and scenario is a duplicate. Keep other builds separate. Never relabel synthetic records as customer outcomes.

Check product pages against [the UI rules](ui-rule.md) and repeat the affected journeys, including refusals and recovery. The release script checks syntax, types, version consistency, notes and gitleaks. Additional workflows can be required through `LOKI_RELEASE_CI_WORKFLOWS`. Check their revisions, since `--check-ci` can use the parent when there is no completed run on the candidate.

### Candidate custody before publication

This procedure requires a separate owner decision. Keep the candidate on hold without an approved scorer, explicit access to the chosen set and an authorized budget. Do not create a release tag to run an evaluation. The tagged `custody.py run` route still requires an actual release tag. A private candidate score cannot promote a label version or change the public C2 result.

Use one custodian on one protected host with the same private home and independently retained records across checkouts. Both commands check reservations in `~/.loki-dev/truth/custody`. Local records cannot coordinate different machines, detect deleted history, authenticate the custodian to another operator or control an older copy of the tool. Stop if that continuity cannot be established.

1. Finish and commit the counts, denominators and positive floors before opening any held-out set. Review the committed scorer, its measurement method and the package it must run. Freeze the clean untagged commit, archive and exact hashes. Keep the encrypted set, manifest, prediction file, spend ledger and results index committed. A new commit or package needs a new review. A spent set stays spent.
2. Inspect `python3 -IB benchmarks/sets/custody.py candidate --help` for the required fields. Only the custodian supplies the private approval, an owner-only regular file `approve-<set>.json` in the custody directory. Require exactly `schema` set to `loki.candidate-custody/1`, `approved` set to true, `set`, `decision`, the full `commit`, `package_sha256`, repository-relative `scorer` and `scorer_sha256`. The tool never creates approval. Keep the key in its existing private location outside the checkout. The approval file represents local operator intent. It has no independent signature.
3. A candidate attempt reserves both the set and the content before decryption. A failed or interrupted attempt consumes that opportunity. Keep the records even on refusal. Investigate an interrupted attempt and any private temporary files with the custodian. Never delete a marker to retry. The tagged route also records its use locally and preserves its existing same-decision retry rule only for tagged runs.
4. The reviewed Python scorer runs from a private copy with a fresh home, no inherited credentials and no interactive output. It receives `HELDOUT_DIR`, `HELDOUT_COUNTS`, `CANDIDATE_PACKAGE`, `CANDIDATE_PACKAGE_SHA256` and `CANDIDATE_COMMIT`. Require the scorer to exercise the supplied bytes, verify the measured population and report only the declared counts and their `_of` totals, `set`, the matching `label_version` when declared, `sha`, `package_sha256`, `complete` and `cost_usd` in the counts file. This environment does not sandbox a process. Independently enforce access and network restrictions.
5. Inspect the private score in `~/.loki-dev/truth/scores` with the original reservation and scorer status. A miss exits 1. A scorer failure keeps its nonzero exit. Exit 0 measures the committed bars. The release gate also requires zero wrong approvals. Older scores cannot stand in for this measurement. Preserve the exact package and the signed source of any claim separately. The aggregate release reader alone cannot verify who produced a score or whether the scorer exercised each case.

Both evidence checks require the original file in `scores/candidate-<commit>-<set>.json`, the exact approval, both `spent-<digest>.json` reservations and the `complete-<set-digest>.json` record under `custody`. Completion binds the score bytes to the reservation. Digests use SHA-256 over the set name and sealed plaintext respectively. Keep the original owner-only files in place. A loose summary, moved record or missing completion cannot authorize release.

For a historical tagged decision, the summary must name its `tag` and `decision` and match the local release tag on the measured commit. The local `main` branch must descend from that commit and contain the corresponding manifest fingerprint, spend entry and passing counts. These historical records are usable for count diagnostics. Package checks require the package digest in the public result itself. Legacy counts alone never recorded that digest.

Reconcile the local spend record and all outcomes through a separate review without editing the measured commit. Resolve custody across operators and verify the origin of the release evidence before using this protocol outside a controlled rehearsal. No approval here permits publication, provider access or a change to the default label.

### 4. Authorized release only

Stage by name and keep the reviewed release commit on the expected branch. Run `bash scripts/release.sh --check-clean` again. The following command pushes to main and triggers publishing. It rechecks the committed version and local package without another bump.

```bash
bash scripts/release.sh --ship --notes "$notes" --candidate-package "$package"
```

An explicit legacy `--require-evidence` subset or a skipped wrong-change set is an exception. A waiver stays visible in private evidence and cannot turn the full decision green. Never substitute an exception for a normal release check.

The workflow publishes to npm, creates the tag and GitHub release, builds images and updates other channels. Do not tag manually. Check the remote commit, tag, versions, digests and channel state. Keep website deployment, social announcements, merge enablement and production rollout under their own approvals.

### 5. Verify ALL Distribution Channels

```bash
gh run list --limit 1 && gh run watch <run-id>
bash scripts/smoke-channels.sh X.Y.Z   # npm, the npm SDK, PyPI, the container image, Homebrew, the MCP registry
npm pack loki-mode --dry-run 2>&1 | grep packages/control-plane
gh release view vX.Y.Z
```

The Release workflow runs `scripts/smoke-channels.sh` itself as its last job (`smoke-channels`), after every publish job: each channel must serve the
version and what it serves must start. A red one names the channel. Nothing waits on it.
The next release may start when `publishing-done` ends. A failure means a channel was not published. Check the registry and channel results separately.

The GitHub release waits for the npm package and Docker jobs so it can attach both optional software bills of materials (SBOMs) before publication. npm publishing still depends only on the package job. Docker checks for newer tags before moving `latest`, even when the current tag has yet to be created.

Check the GitHub release assets for `loki-mode-npm.spdx.json` and `loki-mode-image.spdx.json`. A failed or skipped producer, an unsuccessful download or an unusable report leaves that file off the release. Read the release job summary for warnings even if the job passed. Record any missing inventory and fix it for the next release. Published assets are immutable.
`loki-mode-sdk` on npm and PyPI is published only when `sdk/typescript` or `sdk/python` changed since the last version the registry has; its number is then the release number. The channel check of the run leaves out an SDK that was not published; by hand, name the others: `--only npm,docker,homebrew,mcp-registry`.

### Publish check
Treat `publish-npm` success as an upload receipt. Public reads can lag by more than 15 minutes. Wait for `verify-npm-registry` to read the exact version and revision, compare the public archive with its registry integrity and the original publisher digest when available, and reconcile `latest` and `next`. A preexisting version has no new publisher digest. Retain the original publication evidence separately.

For delayed visibility, confirm the run, commit, failed step and public package state. After the run ends, retry only the failed verifier with `gh run rerun <run-id> --job <verify-npm-registry-job-id>`. Its dependent MCP publication and channel checks can run again. Stop on a digest or revision mismatch and investigate the original inputs. Never force a new publication, move tags by hand or unpublish.

Tags move only to a version whose tarball the registry serves. After a later release proves its own version, `recheck-npm-registry` reads once each version npm accepted in the last 90 days that no run has seen served, and lists it as served with the recorded sha256, still missing, or unknown. A wrong digest fails that job. Versions published before this record existed are not listed.

### Distribution Channel Checklist

| Channel | Dashboard API | Control Plane | Skills/References |
|---------|--------------------------|------------------------------|-------------------|
| npm     | `autonomy/lib/project_registry.py` | `packages/control-plane/ui/dist/index.html` | `skills/`, `references/` |
| Docker  | `COPY autonomy/`         | `deploy/hub/Dockerfile` (Hub image; not published by release.yml) | `skills/`, `references/` |
| Homebrew| Full tarball             | Full tarball                 | Full tarball |
| VSCode  | DEPRECATED v7.2.0 -- no longer published | -- | -- |
| Release | Skill-only zip           | N/A                          | `references/` |

### Credentials (GitHub Secrets)
`NPM_TOKEN`, `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`, `HOMEBREW_TAP_TOKEN`.

## Testing

```bash
npm test
```

## Diet ledger: a fate for every shipped folder

`python3 scripts/diet-ledger.py` prints the lines Loki ships (the files git tracks that `package.json` "files" lists), per language and per top-level
folder, and the net change since the previous release tag; `--line` prints the one line `scripts/release-notes.sh` puts under `### Diet` in every
release's notes (`tests/min/release-notes.sh` checks it is there). At 12.0.0 it counts 66,575 lines of Python and 24,494 lines of bash in
`autonomy/loki`.

Every row below names a fate (ported to TypeScript or deleted) and the release that does it. Release names are the rows of the plan's section 8.2
table. "Basis" says where the fate comes from: "plan 6" and "plan 8.2" are the plan's own words; "proposed" is the ledger's reading of the file, to be
confirmed when the capability list for that code is written, which happens before the deletion merges (`docs/dev/diet-capability-lists.md` holds the
lists for the 12.1 and 12.2 deletions). A "kept" row is the one case that cannot be ported: it runs inside the repository's own Python interpreter.
`tests/min/release-notes.sh` fails when a shipped Python folder, an `autonomy/**/*.sh` file or either named row is missing from these tables.

### `autonomy/loki` and `autonomy/**/*.sh`

| File | Lines | Fate | Target release | Basis |
| --- | ---: | --- | --- | --- |
| `autonomy/loki` (bash, no extension) | 17,182 | ported, then deleted with the bash CLI | Scale | plan 6 |
| `autonomy/app-runner.sh` | 1,944 | ported | 12.1 Base | proposed: plan 6 names deploy and workspace paths in bash for 12.1; this file is read as a deploy path |
| `autonomy/crash.sh` | 106 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/docker-run.sh` | 464 | ported | 12.1 Base | proposed: plan 6 names deploy and workspace paths in bash for 12.1; this file is read as a deploy path |
| `autonomy/edit.sh` | 262 | ported | Runner and entry | proposed: loki edit is one provider pass; the plain runner replaces the bash command |
| `autonomy/grill.sh` | 451 | ported | Plan and goals | proposed: the spec grill belongs to plan/ |
| `autonomy/hooks/child-cap.sh` | 9 | kept | none | a CLI hook has to be a command; it holds the cap a person set on child sessions |
| `autonomy/hooks/migration-hooks.sh` | 473 | deleted | Transform | plan 8.2: old modernize code deleted when transform/ ships |
| `store-episode.sh` (in autonomy/hooks) | 54 | deleted (done, slimming release) | Knowledge | plan 6: memory is replaced by knowledge/ |
| `autonomy/hooks/validate-bash.sh` | 1,641 | ported | 13.0 Core | proposed: the command guard is containment |
| `autonomy/intent.sh` | 414 | ported | Plan and goals | proposed: the intent ledger belongs to plan/ |
| `autonomy/issue-providers.sh` | 674 | ported | Runner and entry | proposed: tracker entry |
| `autonomy/lib/browser-open.sh` | 51 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/lib/chat.sh` | 571 | ported | Runner and entry | proposed: chat entry moves with the runner |
| `autonomy/lib/bun-entry.sh` | 69 | ported | Scale | the resolver of the TypeScript entry; goes with the last shell command |
| `autonomy/lib/claude-flags.sh` | 983 | ported | 13.0 Core | plan 8.2: adapter contract |
| `autonomy/lib/config-map.sh` | 1,160 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/lib/engine10-push.sh` | 1,074 | ported | 12.1 Base | proposed: the push child belongs with deploy and integrate |
| `autonomy/lib/json-output.sh` | 38 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/lib/mcp-config.sh` | 220 | ported | 13.0 Core | proposed: adapter contract |
| `autonomy/lib/run-summary.sh` | 105 | ported | Scale | proposed: rest of the bash CLI (a TypeScript twin exists) |
| `autonomy/lib/secret-scan.sh` | 186 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/lib/skill-link-heal.sh` | 189 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/mobile-verify.sh` | 66 | ported | 13.0 Core | proposed: with the bash verify path |
| `autonomy/provider-offer.sh` | 594 | ported | 13.0 Core | proposed: adapter contract |
| `quickstart.sh` (in autonomy/) | 1,772 | deleted (done) | 12.2 Launch | proposed: loki quickstart is folded in the registry; 12.2 deletes folded commands with no stored run |
| `autonomy/route.sh` | 646 | ported | 13.0 Core | proposed: what-next and model policy move into the core |
| `autonomy/sandbox.sh` | 2,287 | ported | 13.0 Core | plan 8.2: containment in the core for every adapter |
| `setup-wizard.sh` (in autonomy/) | 175 | deleted (done) | 12.2 Launch | proposed: loki setup is folded in the registry; 12.2 deletes folded commands with no stored run |
| `autonomy/spec.sh` | 859 | ported | Plan and goals | proposed: the living spec belongs to plan/ |
| `autonomy/telemetry.sh` | 510 | ported | Scale | proposed: rest of the bash CLI |

### Shipped Python

| Folder or file | Python lines | Fate | Target release | Basis |
| --- | ---: | --- | --- | --- |
| `autonomy/trigger-server.py` (named) | 3,660 | ported; kept this release | Runner and entry | proposed: the webhook receiver, remote-submit API and Sentry intake are entry paths; plan 6 names this row. Kept in the slimming release because `loki trigger` in `autonomy/loki` still starts it (line 9281) and TypeScript names it as the shared steering rule |
| `workspace.py` in autonomy/lib (named) | 1,029 | deleted (13.43.0) | Plan and goals | plan 4 step 4: work orders are built from it, not beside it; plan 6 names this row |
| `autonomy/` Python, every other file | 9,207 | ported or deleted with the bash CLI | Scale | plan 6; each file's capability list is written before it is deleted |
| `memory/` | 15,667 | deleted (done, slimming release) | Knowledge | plan 6: replaced by knowledge/ after the MCP port |
| `learning/` | 3,254 | deleted (done, slimming release) | Knowledge | plan 6: replaced by knowledge/ after the MCP port |
| `tools/` | 6,413 | index and search ported; the rest deleted if uncalled | Knowledge | plan 6 and 8.2: the old index tools go in Knowledge |
| `dashboard/` | 1,352 | deleted | Company | deleted (done: registry and the audit check moved to autonomy/lib/) |
| `magic/` | 3,316 | kept until the bash CLI goes | Scale | `loki magic` and three MCP tools run on it (`docs/dev/diet-ledger.md`) |
| `agents/custom_agents.py` | 280 | ported | Plan and goals | proposed: with the MCP and managed-agent tools |
| `agents/hub_install.py` | 665 | ported | Plan and goals | proposed: with the MCP and managed-agent tools |
| `managed_registry.py` (in agents) | 247 | deleted (done, slimming release) | Plan and goals | nothing called it; row in diet-ledger.md |
| `integrations/openclaw/bridge/__init__.py` | 1 | ported | Scale | proposed: rest of the Python |
| `integrations/openclaw/bridge/__main__.py` | 88 | ported | Scale | proposed: rest of the Python |
| `integrations/openclaw/bridge/schema_map.py` | 181 | ported | Scale | proposed: rest of the Python |
| `integrations/openclaw/bridge/watcher.py` | 100 | ported | Scale | proposed: rest of the Python |
| `managed.py` (in providers) | 940 | deleted (done, slimming release) | 13.0 Core | nothing called it; row in diet-ledger.md |
| `scripts/usage-governor.py` | 1,383 | ported | Runner and entry | proposed: the usage governor belongs to the plain runner |
| `scripts/vpr-pytest-boot/loki_vpr_boot.py` | 162 | kept | - | proposed: runs inside the verify-pr sandbox for Python repositories, not Loki's own code path |
| `scripts/vpr-pytest-boot/loki_vpr_plugin.py` | 34 | kept | - | proposed: same |
| `scripts/vpr-pytest-boot/loki_vpr_site.py` | 18 | kept | - | proposed: same |
