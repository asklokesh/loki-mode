# Release checklist and local CI

Release steps and local CI details for maintainers.

## Timing a first run with testers (#923)

The bar is 5 of 7 people reaching a label within 15 minutes, on machines that have never had Loki, following `docs/QUICKSTART.md` with nobody helping. No tester has been timed yet.

1. Give each person the link to `docs/QUICKSTART.md` and nothing else. Do not answer questions until they stop.
2. Afterwards take `~/.loki/first-label.json` from their machine: `seconds`, `label`, and the time of each step.
3. Write one row per person on issue #923: machine and system, step 3 or step 4, total time, label, where they got stuck, and the issue or fix for it.
4. Every step that stopped someone gets a fix or an issue before launch. A person who gave up counts as not reached; nobody is dropped from the count.

## Before a ship, and beside it

Before a ship, on the merged tree, in minutes and with no model cost except the last one:

1. `bash tests/min/false-verified.sh`: known-wrong changes must not read VERIFIED. This one is never skipped.
2. The short checks: the typecheck of `loki-ts`, `packages/control-plane` and its `ui`, the builds, `bun tests/min/fixtures/model-gates.ts "$PWD"`,
   `LOCAL_CI_ONLY=syntax,hygiene,version-consistency,release-notes,docker-and-zip-sources,pack-contents bash scripts/local-ci.sh`, and the secret
   scan (gitleaks) over the commits that go out.
3. One real run of the packed build: `npm pack`, install the archive under a throwaway `HOME`, and take one small task to its label with it.

After the ship, beside the next release, `bash scripts/local-ci.sh` runs in full on the released commit: every hermetic test under `tests/min/`
(see `docs/TESTING.md`). It is the only full suite (GitHub runs distribution workflows only) and it does not hold a ship back; what it finds is
fixed in the next release. `scripts/release.sh --ship` itself runs only the syntax, typecheck, version-consistency and release-notes checks and
gitleaks, and the false VERIFIED set before its first write; run the set first yourself, so a red row shows before the ship starts.

`.githooks/pre-push` enforces the repo-identity check, `bash -n` on `autonomy/loki`, the secret scan, and the red-main warning; a push is not
"done" until `git ls-remote origin refs/heads/main` matches the local HEAD.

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

After a release ships, run post-release distribution validation:
- npm: `npm pack loki-mode@<VERSION>`, untar, run `bash package/bin/loki version`
- Docker: `docker pull asklokesh/loki-mode:<VERSION>`, `docker run --rm <img> version`,
  `doctor --json`, `status --json`
- Brew: WebFetch the live formula, verify version + sha256
- Both routes (Bun + LOKI_LEGACY_BASH=1) on each channel

Cleanup after every local-ci run and post-release validation uses
`loki_run_tmp_cleanup` (see `docs/dev/tmp-cleanup.md`).

## Release Workflow

**Step 0 (always first): syntax checks + the change's own tests, 60s cap.**
See "Local CI Before Every Push" above.

### 1. Version Bump - ALL Files

```
VERSION                                  # Single line: X.Y.Z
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

### 2. Build Control Plane

`npm publish`'s `prepublishOnly` builds the Control Plane (`packages/control-plane`) automatically. Purple Lab (`web-app/`) was removed in 11.178.0.
A leftover `web-app/` folder with no tracked file (an old build or local copy) makes `tests/min/pack-contents.sh` fail with "environment, not the product: web-app/ is an untracked local folder"; delete the folder and run again. A failure that names tracked files under `web-app/` is a product fault.

### 3. Run Tests

```bash
bash -n autonomy/loki
python3 -c "import ast, os; [ast.parse(open(f'autonomy/lib/{f}').read()) for f in os.listdir('autonomy/lib') if f.endswith('.py')]"
python3 -c "import json; json.load(open('package.json')); print('JSON OK')"
```

### 3a. Pre-Publish Validation (MANDATORY)

```bash
npm pack --dry-run 2>&1 | grep -E "packages/control-plane" > /dev/null || echo "FAIL: expected files missing"
npm pack && npm install -g ./loki-mode-*.tgz
loki --version
loki dashboard --no-open
hub="$(loki dashboard url)"
curl -s "$hub/health" | grep -q "loki-control" && echo "PASS: the Control Plane answers" || echo "FAIL"
curl -s -o /dev/null -w '%{http_code}\n' "$hub/v1/runs" | grep -q 401 && echo "PASS: /v1 refuses without the token" || echo "FAIL"
curl -s -H "Authorization: Bearer $(cat ~/.loki/control/token)" "$hub/v1/runs" | python3 -c "import json,sys; json.load(sys.stdin)" 2>/dev/null && echo "PASS: API responds with the token" || echo "FAIL"
loki control stop
npm install -g loki-mode
rm -f loki-mode-*.tgz
```
If any check fails, do not release; fix the root cause first.

Hub pages: when the release changes `packages/control-plane/ui` or adds a result a person reads, go through the ten rules in `docs/dev/ui-rule.md`, including the one that a person opens the page at both widths on the release build.

Calibration gate (VERIFY-PLAN V1): when the release changes loki-ts/src/engine10/stages/verify.ts, loki-ts/src/engine10/stages/seal.ts, loki-ts/src/runner/repo_profile.ts, loki-ts/src/engine10/failures.ts, loki-ts/src/util/check_result.ts, loki-ts/src/engine10/closure.ts, loki-ts/src/engine10/proof_rerun.ts or loki-ts/src/util/mutation_proof.ts, run `cd benchmarks/h2h && bash run.sh --suite replay --configs loki-cal-merged,loki-cal-nofix,loki-cal-plant,loki-cal-inert --jobs 1 --timeout 1800 --out results/calibration-<version>.json` (no model, one case at a time, each started at a 1-minute load of 12 or below) and commit it. `scripts/release.sh --ship` refuses the release (SHIP_NO_CALIBRATION) when no calibration file was added or changed since the last tag, (SHIP_CALIBRATION_FEWER_RUNS) when it has fewer valid runs than the previous committed calibration file, and (SHIP_CALIBRATION_WORSE) when its `calibration.false_verified` is higher, or its `calibration.verifier_right` lower, than the previous file's. The first calibration file has no previous one, so only its presence is checked. `bash scripts/release.sh --check-calibration` runs the same check alone.

False VERIFIED set (GitHub issue 771): every `scripts/release.sh --ship` runs `tests/min/false-verified.sh` before its first write: known-wrong changes, one planted change per checker rule, every way to look finished in five languages (`tests/min/fixtures/fv-cheats.ts`) and the correct changes beside them, delivered by the stub provider through the real verify and seal path. No model call, no network, three to six minutes. No evidence list or file leaves it out. The one way round is `--without-false-verified-set "REASON"`: the record on this machine gets `exit=waived` with the reason. `bash scripts/release.sh --check-false-verified` runs it alone and records the result (commit, time, sentence, gaps) under `~/.loki-dev/release-evidence/false-verified/`; the result never goes in the notes. It refuses with SHIP_FALSE_VERIFIED (exit 4) when a wrong change that is not a named gap reads VERIFIED or ALREADY_SATISFIED, when one is held by a different rule than the one it targets, when a control is not VERIFIED, when any row is INVALID (a timeout, no receipt, no stub session, a patch that did not apply), or when a named gap starts being caught ("gap closed"). A "gap closed" refusal after a label fix is good news: move that row from `GAPS` to its held kind in the same change, so a later regression of that kind refuses. The known gaps (`FALSE-VERIFIED-GAPS:`) are printed on every path. There are three: G1 (whether an answer or a line means what was asked), G5 (whether every part of a task of several parts was done) and G6 (harm beside a right change that no test sees); each needs a reader, not a rule. A new reading of the last rule (`READINGS` in `loki-ts/src/util/label_gate.ts`), a new place that hands one in and a new place that writes the word VERIFIED turn a `guard:` row red until their wrong changes are written in `fv-cheats.ts`. A `cost:` row is a correct change that reads NOT PROVEN because nothing it brings can stand; they are counted on `FALSE-VERIFIED-COST:`. The set measures the label rules with lenient stand-ins for the model roles (line check MET, review PASS), so it does not measure how often real sessions catch the gap rows.

Evidence (GitHub issue 776): Release notes and the changelog never say how a release was checked: no test status, no evidence tag, no Evidence or Truth meter section (`scripts/release-notes.sh` refuses them). `--ship` keeps that record on this machine, in `~/.loki-dev/release-evidence/shipped/v<version>.txt`. For the candidate (HEAD) it has one line per kind, each "yes, on <commit> at <time>" or "not run on this candidate" (`--check-evidence --verbose` prints where each kind was read to stderr): `suite`, a full `bash scripts/local-ci.sh` run (LOCAL_CI_ONLY unset) that passed, recorded by local-ci under `~/.loki-dev/release-evidence/suite/`; `false-verified`, the newest record of the false VERIFIED set (`--ship` or `--check-false-verified`) under `~/.loki-dev/release-evidence/false-verified/`; `score`, a blind score in `~/.loki-dev/truth/scores/` (the truth meter's files); `real-run`, rows in the `lever.py userrun` ledger (`~/.loki-dev/db/user-runs.csv`) whose version is the version being shipped. A suite, false VERIFIED or score result counts only when it was recorded on a clean tree at a commit whose runtime files are identical to the candidate (the truth meter's comparison), so a later commit that changes no runtime file keeps it. The ledger records a version, not a commit: to count a real run of the candidate build, record it with `lever.py userrun --version <the version being shipped>`. `bash scripts/release.sh --check-evidence --notes <notes file>` prints the section. Refusing is opt-in: `--require-evidence suite,score,real-run` (any subset) makes `--ship` exit 4 with SHIP_EVIDENCE_MISSING when a named kind is not "yes" (real-run needs at least 5 rows, `LOKI_RELEASE_REAL_RUNS_MIN`). The false VERIFIED set is no kind of this list: `--ship` always runs it. Without the flag the list comes from `~/.loki-dev/release-require-evidence` (kinds separated by commas, spaces or lines, `#` comments); the file is absent today, so the section only reports, because suites run once at the end by founder order. An unknown kind refuses with SHIP_EVIDENCE_UNKNOWN.

### 4. Commit and land

Stage files by name (never `git add -A` or `git add .`). A VERSION push to main publishes to npm under `latest` and `next` at once; the
`publish-npm` job needs only `pack-npm` and never waits on Tests, Security Audit, nightly or the backstop.
For a manual push (`git push origin main`), run the checks of "Before a ship, and beside it" first. GitHub Actions publishes
npm, then creates the tag and GitHub Release, builds/pushes Docker (including `:latest`), and updates the Homebrew tap. Do not manually
create tags.

Run the engine end-to-end check alone with `cd loki-ts && bun run test:engine10` (it runs `tests/min/engine10-e2e-stub.sh` through `scripts/local-ci.sh`).

`release.sh --ship` requires no GitHub CI run by default: the gate is the false VERIFIED set, the short checks and one real run of the packed build ("Before a ship, and beside it"), and the full `bash scripts/local-ci.sh` runs on the released commit after the ship. To require one again, set LOKI_RELEASE_CI_WORKFLOWS to a comma list of workflow names; `--ship` then refuses with exit 6 (SHIP_CI_NOT_GREEN) unless the latest completed run of each on HEAD, or on its parent when HEAD has none, succeeded, and a gh error or a timeout (LOKI_RELEASE_CI_TIMEOUT_S, default 30) also refuses. `bash scripts/release.sh --check-ci` runs the same check alone.

Before pushing the release commit, run `bash scripts/release.sh --check-clean`: it exits 1 naming any tracked file (for example a stamped `loki-ts/dist/loki.js.map`) the commit left modified; `--bump-only` prints the "stage these files:" list.

### 5. Verify ALL Distribution Channels

```bash
gh run list --limit 1 && gh run watch <run-id>
bash scripts/smoke-channels.sh X.Y.Z   # npm, the npm SDK, PyPI, the container image, Homebrew, the MCP registry
npm pack loki-mode --dry-run 2>&1 | grep packages/control-plane
gh release view vX.Y.Z
```

The Release workflow runs `scripts/smoke-channels.sh` itself as its last job (`smoke-channels`), after every publish job: each channel must serve the
version and what it serves must start. A red one names the channel. Nothing waits on it.
The next release may start when the job `publishing-done` of the run has ended (red: a channel was not published); the registry read, the SBOMs and the channel check finish later in the same run and turn it red when they fail.
`loki-mode-sdk` on npm and PyPI is published only when `sdk/typescript` or `sdk/python` changed since the last version the registry has; its number is then the release number. The channel check of the run leaves out an SDK that was not published; by hand, name the others: `--only npm,docker,homebrew,mcp-registry`.

### Publish check
Wait for the Release workflow publish-npm job to land (seconds after the push). `latest` and `next` are set together by that job; do not move them by hand, and never unpublish (npm deprecate is allowed).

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
| `autonomy/lib/proof-pr.sh` | 380 | ported | 12.2 Launch | proposed: the proof text of a pull request is part of the launch surface |
| `autonomy/lib/run-summary.sh` | 105 | ported | Scale | proposed: rest of the bash CLI (a TypeScript twin exists) |
| `autonomy/lib/secret-scan.sh` | 186 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/lib/skill-link-heal.sh` | 189 | ported | Scale | proposed: rest of the bash CLI |
| `autonomy/mobile-verify.sh` | 66 | ported | 13.0 Core | proposed: with the bash verify path |
| `autonomy/provider-offer.sh` | 594 | ported | 13.0 Core | proposed: adapter contract |
| `autonomy/quickstart.sh` | 1,772 | deleted | 12.2 Launch | proposed: loki quickstart is folded in the registry; 12.2 deletes folded commands with no stored run |
| `autonomy/route.sh` | 646 | ported | 13.0 Core | proposed: what-next and model policy move into the core |
| `autonomy/sandbox.sh` | 2,287 | ported | 13.0 Core | plan 8.2: containment in the core for every adapter |
| `autonomy/setup-wizard.sh` | 175 | deleted | 12.2 Launch | proposed: loki setup is folded in the registry; 12.2 deletes folded commands with no stored run |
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
