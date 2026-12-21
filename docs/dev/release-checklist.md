# Release checklist and local CI

Release steps and local CI details for maintainers.

## Local CI Before Every Push

`bash scripts/local-ci.sh` runs the hermetic tests under `tests/min/` (see `docs/TESTING.md`); it
is the pre-push gate and the only test gate (GitHub runs distribution workflows only). `.githooks/pre-push`
enforces the repo-identity check, `bash -n` on `autonomy/loki`, the secret scan,
and the red-main warning; a push is not "done" until `git ls-remote origin refs/heads/main` matches
the local HEAD. `scripts/release.sh` runs no test gate: run `bash scripts/local-ci.sh` before
cutting a release.

The adapters are held to the conformance suite. `tests/min/providers-supported.sh` runs its cases on a
stand-in model for every pinned agent version (`agent_pins` in `providers/model_catalog.json`) and fails
when a pin has no result file in `providers/conformance/`. After bumping an agent version, and once per
release for the cases only a real model can show, run it and commit the result files:

```
bun loki-ts/scripts/conformance.ts --adapter all --write          # stand-in model, no spend
bun loki-ts/scripts/conformance.ts --adapter all --real --write   # release only: spends a few dollars a model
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
SKILL.md                                 # Header (line ~6) AND footer (last line)
Dockerfile                               # LABEL version= AND org.opencontainers.image.version (both, or it drifts)
docker/Dockerfile.sandbox                # Same two labels
plugins/loki-mode/.claude-plugin/plugin.json  # "version": "X.Y.Z" (marketplace.json carries no version)
server.json                              # "version" AND packages[loki-mode].version (MCP registry manifest; enforced by tests/test-server-json-current.sh and tests/min/version-consistency.sh)
CLAUDE.md                                # Version pointer, if present
dashboard/__init__.py                    # __version__ = "X.Y.Z"
mcp/__init__.py                          # __version__ = "X.Y.Z"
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
python3 -c "import ast, os; [ast.parse(open(f'dashboard/{f}').read()) for f in os.listdir('dashboard') if f.endswith('.py')]"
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

False VERIFIED set (GitHub issue 771): `tests/min/false-verified.sh` runs 10 known-wrong changes, one planted change per checker rule (the R rows, with their own `FALSE-VERIFIED-RULES` line) and the correct controls, delivered by the stub provider through the real verify and seal path (no model call, no network, about 10 seconds a row). `bash scripts/release.sh --check-false-verified --notes <notes file>` runs it, records the result (commit, time, sentence, gaps) under `~/.loki-dev/release-evidence/false-verified/`, and refuses (exit 4) as below. `--ship` runs it only when `false-verified` is a required evidence kind (see Evidence below); otherwise it never runs the set and the notes get a computed `### Evidence` line from the last recorded result whose commit has runtime files identical to the candidate, or "not run on this candidate". When it runs, paste its `FALSE-VERIFIED-SET:` sentence into the notes as a `- ` bullet. It refuses with SHIP_FALSE_VERIFIED when a wrong change that is not a named gap reads VERIFIED or ALREADY_SATISFIED, when one is held by a different rule than the one it targets, when a control is not VERIFIED, when any row is INVALID (a timeout, no receipt, no stub session, a patch that did not apply), or when a named gap starts being caught ("gap closed"); and with SHIP_FALSE_VERIFIED_NOTES, printing the exact bullet, when the notes lack the sentence. A "gap closed" refusal after a label fix is good news: move that row from `GAPS` to its held kind in the same change, so a later regression of that kind refuses. The known gaps (`FALSE-VERIFIED-GAPS:`) are printed on every path. The set measures the label rules with lenient stand-ins for the model roles (line check MET, review PASS), so it does not measure how often real sessions catch the gap rows.

Evidence (GitHub issue 776): `--ship` appends a computed `### Evidence` section to the notes, after the Truth meter section. For the candidate (HEAD) it has one bullet per kind, each "yes, on <commit> at <time>" or "not run on this candidate" (release notes are public, so a bullet never carries a machine path or an internal directory name; `--check-evidence --verbose` prints where each kind was read to stderr): `suite`, a full `bash scripts/local-ci.sh` run (LOCAL_CI_ONLY unset) that passed, recorded by local-ci under `~/.loki-dev/release-evidence/suite/`; `false-verified`, the newest `--check-false-verified` record under `~/.loki-dev/release-evidence/false-verified/`; `score`, a blind score in `~/.loki-dev/truth/scores/` (the truth meter's files); `real-run`, rows in the `lever.py userrun` ledger (`~/.loki-dev/db/user-runs.csv`) whose version is the version being shipped. A suite, false VERIFIED or score result counts only when it was recorded on a clean tree at a commit whose runtime files are identical to the candidate (the truth meter's comparison), so a later commit that changes no runtime file keeps it. The ledger records a version, not a commit: to count a real run of the candidate build, record it with `lever.py userrun --version <the version being shipped>`. `bash scripts/release.sh --check-evidence --notes <notes file>` prints the section. Refusing is opt-in: `--require-evidence suite,false-verified,score,real-run` (any subset) makes `--ship` exit 4 with SHIP_EVIDENCE_MISSING when a named kind is not "yes" (real-run needs at least 5 rows, `LOKI_RELEASE_REAL_RUNS_MIN`), and false-verified runs the set at ship. Without the flag the list comes from `~/.loki-dev/release-require-evidence` (kinds separated by commas, spaces or lines, `#` comments); the file is absent today, so the section only reports, because suites run once at the end by founder order. An unknown kind refuses with SHIP_EVIDENCE_UNKNOWN.

### 4. Commit and land

Stage files by name (never `git add -A` or `git add .`). A VERSION push to main publishes to npm under `latest` and `next` at once; the
`publish-npm` job needs only `pack-npm` and never waits on Tests, Security Audit, nightly or the backstop.
For a manual push (`git push origin main`), run `bash scripts/local-ci.sh` first. GitHub Actions publishes
npm, then creates the tag and GitHub Release, builds/pushes Docker (including `:latest`), and updates the Homebrew tap. Do not manually
create tags.

Run the engine end-to-end check alone with `cd loki-ts && bun run test:engine10` (it runs `tests/min/engine10-e2e-stub.sh` through `scripts/local-ci.sh`).

`release.sh --ship` requires no GitHub CI run by default: the gate is one full `bash scripts/local-ci.sh` on the release SHA. To require one again, set LOKI_RELEASE_CI_WORKFLOWS to a comma list of workflow names; `--ship` then refuses with exit 6 (SHIP_CI_NOT_GREEN) unless the latest completed run of each on HEAD, or on its parent when HEAD has none, succeeded, and a gh error or a timeout (LOKI_RELEASE_CI_TIMEOUT_S, default 30) also refuses. `bash scripts/release.sh --check-ci` runs the same check alone.

Before pushing the release commit, run `bash scripts/release.sh --check-clean`: it exits 1 naming any tracked file (for example a stamped `loki-ts/dist/loki.js.map`) the commit left modified; `--bump-only` prints the "stage these files:" list.

### 5. Verify ALL Distribution Channels

```bash
gh run list --limit 1 && gh run watch <run-id>
npm view loki-mode version
npm pack loki-mode --dry-run 2>&1 | grep packages/control-plane
docker pull asklokesh/loki-mode:X.Y.Z && docker run --rm asklokesh/loki-mode:X.Y.Z loki version
brew update && brew info loki-mode
gh release view vX.Y.Z
```

### Publish check
Wait for the Release workflow publish-npm job to land (seconds after the push). `latest` and `next` are set together by that job; do not move them by hand, and never unpublish (npm deprecate is allowed).

### Distribution Channel Checklist

| Channel | Dashboard API | Control Plane | Memory System | Skills/References |
|---------|--------------------------|------------------------------|---------------|-------------------|
| npm     | `dashboard/*.py`         | `packages/control-plane/ui/dist/index.html` | `memory/`     | `skills/`, `references/` |
| Docker  | `COPY dashboard/`        | `deploy/hub/Dockerfile` (Hub image; not published by release.yml) | `memory/` | `skills/`, `references/` |
| Homebrew| Full tarball             | Full tarball                 | Full tarball  | Full tarball |
| VSCode  | DEPRECATED v7.2.0 -- no longer published | -- | -- | -- |
| Release | Skill-only zip           | N/A                          | N/A           | `references/` |

### Credentials (GitHub Secrets)
`NPM_TOKEN`, `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`, `HOMEBREW_TAP_TOKEN`.

## Testing

```bash
npm test
```
