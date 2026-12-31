# DEPLOY-PLAN.md -- `loki deploy` (original design: advisory print-only; `--execute` now exists)

**Where it runs (12.1).** `loki deploy` and the deploy step of `loki start --deploy` are TypeScript (`loki-ts/src/ship`); the bash deploy block and its `LOCK 7` (bash only) are gone. The text below describes behaviour, which was ported unchanged.

**Where it deploys.** A deploy target and a database each sit behind one small contract (`DeployProvider` and `DatabaseProvider` in `loki-ts/src/ship/providers.ts`), and the core files know no vendor. The open defaults run anywhere: Kubernetes for a deploy target (an image set on one deployment and a rollout waited for, through `kubectl`) and Postgres for a database (any server that speaks the protocol). Your own pipeline and your host's own command line tool are adapters beside them, and so are the hosted vendors named below. A stand-in, the rehearsal pair, runs on this machine only and can be told to fail, to be slow and to forget (`rehearsal/faults.json` in the repository record). Every adapter lives in `loki-ts/src/ship/adapters/` and is judged by the same conformance check.

**Live preview and the rule for it.** A preview and production are different things.

- A preview (`loki deploy --execute --destination preview`, or `loki start "<brief>" --deploy --destination preview`) may be made of any build that starts, proven or
  not, because the build is checked against it. A preview of a build that has not earned VERIFIED is labelled "preview of an unproven build" on its link page, in its
  statement and in the Hub, and its record never verifies as VERIFIED.
- Production (`loki deploy --execute`, or `--destination production`) still needs a VERIFIED receipt for the exact commit, a clean tree and the policy's permission.
- Before running the provider command, the direct deployment path rechecks the selected run, receipt digest, commit, checkout and policy.
  If the receipt disappears or the checkout changes while you confirm the target, Loki stops. Recheck the change before retrying.
  Explicit `--destination production` also verifies the signed staging record for that commit and the receipt it cites.
- Every deploy target needs a person's yes, once: `vercel-preview`, `vercel-staging`, `vercel-production`, `fly-production` and so on. Loki asks for it on a terminal;
  anywhere else it refuses and names the command, `loki policy approve deploy:<target>`. The yes is kept under `deploy_targets` in `.loki/policies.json` with who said it
  and when. A build session is refused when it tries to give it. A file that holds only the yes sets no policy: what `autonomy`, `actions` and `rules` decide does not change.
- A target you list under `production.targets` in the same file is allowed by that list, so it is not asked for again: `loki deploy to preview --target web`, or
  `--target web` beside `--execute --destination preview`. Production of a listed target still needs a named person's yes for the build (`loki deploy yes`).
- Before a preview is published, Loki starts the app from the commit, with the preview's own new database, and runs the safety list on it (docs/app-proof.md). Any
  finding, or a check that could not find out, stops the preview, and the database made for it is removed. A named person can accept one finding on purpose
  (`loki app-proof accept`) for as long as what it was read from does not change; what was accepted, by whom and why is on the statement.
- When the run it shows has an app proof (`loki app-proof run`), its lines are run again on the live link. A line that fails there makes it a preview of an unproven build.
- The statement names what a person you choose must answer for before production: sign-in, payments, personal data, permissions, infrastructure, production data.
- The hosted preview is one adapter (`adapters/hosted_preview.ts`), not the only way to deploy: it uses a hosted host and a hosted Postgres provider. An app that reads `DATABASE_URL` or `POSTGRES_URL`, or uses a Postgres client package, gets its own project at that Postgres provider for each preview:
  a new, empty Postgres database that shares no data, role or password with any other. The app makes its own tables when it builds or starts. An app that reads no
  database address gets none.
- What ships is a clean checkout of the commit: no ignored or untracked file (so no `.env` you keep out of git), no `.loki`. After `loki start` it is the
  commit the run left, because the run puts your checkout back on the branch it started from. `--env-file` values go to the host only. A database address in that file is not
  used, so a preview does not open your real database through those two names.
- The statement names the host, the address, the health probe's result, the database and the time each step took. The link page is served with the preview at
  `/.well-known/loki-preview.html` when the project has a static folder; a copy is in `.loki/previews`.
- `loki deploy previews` lists the previews of a project. `loki deploy down <id>` removes one and its database, and only what a state file signed by this machine names.
  When the host refuses the deploy, the database made for it is removed again.
- It is called a live preview, never production: no custom domain, no data moved in or out, no rollback of data.

Not yet shown: a real preview. Everything above is tested against stand-ins for the hosted host and database commands; no run on a real account has been made or timed.
To make one you need `vercel login` and `neon auth` (or `VERCEL_TOKEN` and `NEON_API_KEY`, which only the deploy step can read, and `NEON_ORG_ID` when your
login covers several organisations).

**Current behavior (v11.7.0).** `loki deploy` still prints the deploy command by default and
runs nothing. Loki deploys only behind `--execute` plus a VERIFIED, HEAD-anchored receipt, a
clean tree, a destructive-op refusal and a policy permission (`.loki/policies.json`
`autonomy: operate`, or an explicit `actions.deploy` allow). With `--health-url URL` it probes the
deployed URL after the command (`--health-match STR` also requires STR in the response).
`--domain HOST` (with `--execute`) attaches a custom domain after a deploy that did not fail health.
A non-2xx result is recorded as FAILED_HEALTH and exits non-zero;
with `--auto-rollback` it also runs the provider's documented rollback verb (`vercel rollback`,
`fly releases rollback <captured version>`; Netlify and Cloudflare print a manual note). With no
URL, health is recorded as "unchecked", never healthy. The deploy record in `.loki/deploys` is a
signed `loki.deploy/1` attestation bound to the receipt that authorized it (fields: receipt_sha256,
head_sha, target, command, health_status, health_url, rollback_attempted, rollback_exit,
started_at, finished_at). It is signed with the existing receipt signer (Ed25519, no new crypto)
and the receipt itself is unchanged. `loki verify <record.json>` re-checks it offline (also with
`--pubkey FILE`; `--receipt FILE` names the cited receipt when it is not beside the record). It
fails closed: a flipped byte is TAMPERED, an unsigned record or an unknown key is UNCHECKED, and a
cited receipt that is not VERIFIED is never reported as VERIFIED.
`loki deploy --execute --canary` is a staged rollout using only documented provider verbs: Vercel
deploys without `--prod`, health-checks the preview URL, then runs `vercel promote <url>` (a failed
probe never promotes); Fly runs `fly deploy --strategy canary`; Netlify and Cloudflare document no
staged path and refuse `--canary` with a sentence saying so.
`loki start --deploy [--health-url U] [--auto-rollback]` chains the same gated command after a start.

Everything below is the original print-only design plan and is kept for history.

**Status:** Architecture plan. No implementation code here. Pattern family: the just-shipped
`loki preview --public` (`_preview_public` at `autonomy/loki:5306`, helpers from `_read_app_state`
at `:5216`, arg parsing in `cmd_preview` at `:5546`-`:5609`, dispatch arm `preview)` at `:14966`).

**Why the original design was print-only.** The README then stated that deploy commands were run by
a human and that Loki did not access cloud accounts. The first version was an **advisory printer**:
it ran `command -v <cli>` ONLY (never the CLI itself, not even `--version`), printed the exact
command, and the **human ran it**. Fully reversible; touched no cloud account.

---

## Product Owner scope locks (RECOMMENDED -- integrator to confirm)

These are the decisions the Product Owner / integrator should lock before build. Each has a
clear recommended default.

### LOCK 1 -- Command surface: NEW top-level command `loki deploy` (not a flag)
- Recommendation: **new top-level `deploy)` dispatch arm + `cmd_deploy()`**, NOT `loki preview --deploy`.
- Justification: `preview` is "show me the local app I already built/started" and is gated on a
  **running app** (`state.json` status=running, live port). `deploy` is conceptually distinct:
  it is a **static, filesystem-only advisory about project type** that must work with nothing
  running and no build started. Folding it into `preview` would force the running-app
  preconditions onto a feature that must not have them (see LOCK 6). Per the CLI-consolidation
  mandate (`autonomy/loki:675`, lean ~17-entry front page), `deploy` does **not** go on the
  front-page command list; it lives in the "More commands" footer (`:728`) and is fully
  documented via `loki deploy --help`. It earns a command (verb users already expect) but not
  front-page real estate.

### LOCK 2 -- Disambiguation: print ALL viable options, most-idiomatic first
- Recommendation: when several `(project-type x installed-CLI)` pairs are viable, **print every
  viable option, clearly labeled, idiomatic one first.** Never silently pick one.
- Precedence (the "idiomatic first" order), recommended default:
  | Detected project type | Idiomatic 1st | Then (if that CLI also installed) |
  |---|---|---|
  | Next.js | Vercel | Netlify, Fly (if Dockerfile present) |
  | Static / SPA (dist/ or build/ + index.html; Vite/CRA) | Netlify | Cloudflare Pages, Vercel |
  | Dockerfile / containerized server | Fly | Cloudflare (wrangler), (Render: doc link only) |
  | Generic Node server (package.json, no static build) | Fly | Vercel |
  | Python (requirements.txt / pyproject.toml) | Fly | (doc links: Render/Railway) |
  - Within each row, only print options whose **CLI is actually installed** (`command -v`).
  - "Idiomatic first" = ordering only; it never suppresses a viable installed alternative.

### LOCK 3 -- Per-provider canonical commands (DOCUMENTED, not invented)
Confidence column: "task" = exactly the form specified in the approved task brief (authoritative
for this build); placeholders are `<...>` the user fills. No flag is invented.

| Provider | CLI binary (`command -v`) | Command printed | Notes / placeholders | Confidence |
|---|---|---|---|---|
| Vercel | `vercel` | `vercel --prod` | none | task / high |
| Netlify | `netlify` | `netlify deploy --prod` | for **static**, append `--dir=<build-output>` (e.g. `dist` or `build`); print the placeholder, do not guess | task / high |
| Fly.io | `flyctl` | `fly deploy` | **Detect `flyctl`, print `fly deploy`** -- the binary is `flyctl` but the canonical subcommand verb is `fly deploy`; this is intentional, not a typo. If no `fly.toml`, append a one-line note: "run `fly launch` once first to create fly.toml" (note text only, never executed) | task / high |
| Cloudflare Pages (static) | `wrangler` | `wrangler pages deploy <build-output>` | placeholder dir | task / high |
| Cloudflare Workers/containers | `wrangler` | `wrangler deploy` | none | task / high |

- Where a flag depends on the project (build dir), print a `<placeholder>` and reference official
  docs rather than inventing. Each printed block ends with the provider's official docs URL.
- **A wrong flag is worse than no feature** -- conservatism over completeness.

### LOCK 4 -- Clipboard: best-effort, cross-platform, never fatal, copy the idiomatic one
- Recommendation: **always copy the idiomatic (first) command**, and print a note:
  `copied to clipboard: <cmd>  (other options shown above)`. Cleaner than "copy only when exactly one".
- TTY gate: skip clipboard entirely when `[ ! -t 1 ]` (meaningless over SSH / pipes / non-TTY).
- Tools, in order, guarded by `command -v`: `pbcopy` (macOS); `wl-copy`, `xclip -selection clipboard`,
  `xsel --clipboard --input` (Linux); `clip.exe`/`clip` (Windows/WSL).
- **Never fatal:** `printf '%s' "$cmd" | <tool> 2>/dev/null || true`. If no tool exists, print is the
  primary output and the command still exits 0. Clipboard failure never changes the exit code.
- These clipboard tools ARE allowed to run. Only the FOUR cloud CLIs are forbidden (LOCK 5).

### LOCK 5 -- NON-EXECUTION is a tested invariant
- The command must **NEVER** invoke vercel / netlify / flyctl / wrangler -- not even `--version`.
- Detection is **`command -v <cli>` ONLY**. No `$cli ...` call anywhere in the code path.
- Proven by SDET test (see Section 8, headline test): PATH stubs for all four that write a sentinel
  IF invoked; after `loki deploy` runs, assert all four sentinels ABSENT **and** the expected
  command string was printed (both halves -- sentinel-absent alone passes vacuously).

### LOCK 6 -- Filesystem-only; NOT gated on a running app
- `loki deploy` is a static advisory. It must work with **nothing running, no build started.**
- It does **NOT** read `app-runner/state.json` and has **no** status=running / live-port
  precondition (this is the key divergence from `_preview_public`). Detection is from project
  files in the target dir, using the same `${TARGET_DIR:-.}` resolution app-runner uses.
- Only two real preconditions: (a) a project type is detected, else honest non-zero exit;
  (b) at least one matching CLI is installed, else honest install hint + non-zero exit.

### LOCK 7 -- Bun parity: bash-only is acceptable
- bash-only, no Bun runner change. Precedent: HUD (`FEAT-HUD`) and preview (`FEAT-PREVIEW-LINK`)
  are bash-only; the Bun runner is dormant for the live/advisory path. State explicitly in CHANGELOG.

---

## 1. Project-type detection (filesystem signals)

Reuse the signals already proven in `autonomy/app-runner.sh`. All checks are read-only file/dir
existence + `grep` on `package.json`. Resolve the directory as `local dir="${TARGET_DIR:-.}"`
(same idiom as `app_runner_init` at `app-runner.sh:739` and `_detect_nextjs_standalone` at `:594`).

Detection cascade (first match wins for the *primary* type label; multiple provider options can
still be offered per LOCK 2):

| # | Type | Signal (exact checks) | Source in repo |
|---|---|---|---|
| 1 | Next.js | `grep -q '"next"' "$dir/package.json"` OR `[ -f "$dir/next.config.js" ]` OR `next.config.mjs`/`next.config.ts` present | mirrors next detection near `app-runner.sh:800-813` |
| 2 | Static / SPA | (`[ -d "$dir/dist" ]` OR `[ -d "$dir/build" ]`) AND a built `index.html` in that dir; OR `grep -q '"vite"' package.json` / CRA (`react-scripts`) | vite signal at `app-runner.sh:697` |
| 3 | Dockerfile / container | `[ -f "$dir/Dockerfile" ]` (and/or `docker-compose.yml`/`compose.yml`) | `app-runner.sh:759`, `:774` |
| 4 | Generic Node server | `[ -f "$dir/package.json" ]` with a `"start"`/`"dev"` script and no static build dir | `app-runner.sh:798`, `:814`, `:821` |
| 5 | Python | `[ -f "$dir/requirements.txt" ]` OR `[ -f "$dir/pyproject.toml" ]` | `app-runner.sh:953` |

- Do **not** call `_detect_nextjs_standalone`'s artifact-only path as the sole Next signal; for an
  advisory we want the *source* signal (`"next"` in package.json / `next.config.*`) since the build
  may not have run yet. (The artifact path keys on `.next/standalone/server.js` -- too narrow here.)
- Type -> candidate providers per the LOCK 2 precedence table.
- If **no** type matches: honest "no deployable project detected here" message naming the signals
  it looked for (package.json / Dockerfile / dist|build / requirements.txt|pyproject.toml), non-zero exit.

---

## 2. Command surface + dispatch wiring

### 2.1 Dispatch arm (new, contiguous block placement)
Add a `deploy)` arm to the dispatch `case` next to `preview)` (`autonomy/loki:14966`):
```
        deploy)
            cmd_deploy "$@"
            ;;
```
No deprecated alias (brand-new verb; nothing to alias).

### 2.2 Function placement -- CONTIGUOUS, for test extractability
Place ALL deploy code as **one contiguous block** so the SDET test can extract it by name anchor
the same way `test-preview-public.sh` extracts the preview block (awk from the first helper def to
the closing `}` of `cmd_deploy`). Recommended location: immediately AFTER `cmd_preview()` ends
(after `autonomy/loki:5649`-area close), so the two advisory features sit together. The block:
- `_deploy_detect_type()`     -- echoes the primary type label (Section 1); always returns 0.
- `_deploy_options_for_type()`-- given type, echoes ordered `provider|cli|command` rows (pure, testable).
- `_deploy_copy_clipboard()`  -- best-effort copy (LOCK 4); always returns 0; TTY/`command -v` guarded.
- `cmd_deploy()`              -- arg parse + orchestration + printing.

Keep helpers pure where possible (take dir / type as args, echo to stdout, `return 0`) so unit
tests can call them directly without a process -- mirrors the pure extractors `_extract_tunnel_url_*`.

### 2.3 `cmd_deploy()` flow
1. Parse args in a `while [ $# -gt 0 ]` loop (mirror `cmd_preview` `:5555`):
   - `--help|-h|help` -> print help block (Section 2.4), `return 0`.
   - `--dir <path>` -> override the project dir to scan (default `${TARGET_DIR:-.}` then `.`).
   - `--no-clip` -> disable clipboard copy.
   - `--json` -> machine-readable output (optional; see 2.5). Lenient on unknown args (no hard
     error -> no behavior drift), matching `cmd_preview`. Guard value-consuming shifts exactly as
     `--provider` does at `:5595`-`:5599` (avoid set -e underflow when a flag is the last arg).
2. `type=$(_deploy_detect_type "$dir")`.
3. If empty -> no-project path: honest message + `return 1`.
4. `options=$(_deploy_options_for_type "$type")`; filter to rows whose CLI is installed
   (`command -v "$cli" >/dev/null 2>&1`).
5. If zero installed CLIs -> no-CLI path: honest install hints for each candidate provider
   (brew + official URL), `return 1` (Section 3).
6. Else: print a header (detected type), then each installed option block (label, command,
   docs URL), idiomatic first. Best-effort copy the first command (LOCK 4). `return 0`.
7. **Never** call any cloud CLI. Print only.

### 2.4 `--help`
Mirror the `cmd_preview` help block (`:5557`-`:5585`). Must state: advisory/print-only; it does NOT
deploy and does NOT run any cloud CLI; it detects project type + your installed CLI and prints the
command for YOU to run; clipboard is best-effort. List options `--dir`, `--no-clip`, `--json`, `--help`.

### 2.5 `--json` (optional, recommended)
Emit `{"type": "...", "options": [{"provider","cli","command","docs"}], "copied": "<cmd|>"}`.
Honest: empty `options` when no CLI installed. Suppress clipboard note under `--json`.

---

## 3. No-CLI-installed path (honest install hints)

Mirror the gh-missing / tunnel-missing block at `autonomy/loki:5413`-`:5433`. For each candidate
provider for the detected type, print to **stderr**, then `return 1`:
```
No deploy CLI found for this <type> project.
Loki never accesses your cloud account or runs deploy for you -- you run the printed command.
Install one of the following, then re-run 'loki deploy':

  Vercel:      brew install vercel       |  https://vercel.com/docs/cli
  Netlify:     brew install netlify-cli  |  https://docs.netlify.com/cli/get-started/
  Fly.io:      brew install flyctl       |  https://fly.io/docs/flyctl/install/
  Cloudflare:  npm i -g wrangler         |  https://developers.cloudflare.com/workers/wrangler/install-and-update/
```
- NEVER fabricate success; NEVER download a binary. Only print candidates relevant to the type.
- Non-zero exit so scripts/CI see the failure.

## 3b. No-detected-project path
Honest message to stderr naming the signals checked (Section 1), `return 1`.

---

## 4. set -e / shellcheck safety (file runs under `set -euo pipefail`)

- Increment counters as `i=$((i + 1))` (never `((i++))`, which returns 1 at zero and aborts).
- All `grep`/`command -v` that may "fail" guarded: `grep -q ... || true` or `if command -v ...`.
- Quote every path: `"$dir"`, `"$dir/package.json"`. Pass paths as argv to any python helper
  (never interpolate into a heredoc) -- mirror `_read_app_state` (`:5219`-`:5227`).
- If a python heredoc is used (e.g. for `--json`), escape `$` that bash must not expand
  (`\$`).
- Clipboard pipeline always `|| true`; never let a missing tool or non-TTY abort.
- Value-consuming flag shifts guarded (`[ $# -ge 2 ] && shift`) -- see `:5595`.
- Capture sub-function exit into a local then `return $rc` (don't bare-return a non-zero call line
  under set -e) -- mirror `:5614`-`:5617`.

---

## 6. Docs to update on release

- `README.md:447` -- change the Deploy "What Works" cell to note advisory-print: e.g.
  "Generates configs/Dockerfiles/CI-CD; `loki deploy` prints the exact deploy command (advisory)".
  Keep "What Doesn't (Yet)": "Does not run deploy -- human runs the printed command." Line 452's
  "Human oversight is expected for deployment" stays TRUE and unchanged.
- `CHANGELOG.md` -- new feature entry (FEAT-DEPLOY): advisory print-only `loki deploy`; non-execution
  invariant; filesystem-only detection; best-effort clipboard; bash-only (Bun parity note).
- `docs/INSTALLATION.md` -- optional "Deploying your build" note pointing at `loki deploy`.
- `wiki/CLI-Reference.md` -- add the `deploy` command entry + options.
- `skills/production.md` -- document the advisory
  deploy step in the production workflow.

---

