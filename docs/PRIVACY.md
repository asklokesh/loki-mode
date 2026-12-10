# Loki Mode Privacy and Telemetry

This document is an honest, complete disclosure of what Loki Mode collects, what
it never collects, and how to turn collection off. If anything here does not
match the code, the code is the bug; please open an issue.

## Summary

- Anonymous diagnostics are ON BY DEFAULT for an ordinary individual install,
  and AUTO-OFF in enterprise, CI, and air-gapped contexts. This covers the CLI
  (command events, plus session events on the legacy bash engine) and the
  welcome page form. What is sent by default is ONLY anonymous diagnostics:
  operating system family, CPU architecture, Loki version, install channel, a
  traffic class, the command name from a fixed list, and a random per-machine
  id. Error types and stack signatures go only into local crash reports and are
  never sent. The payload NEVER includes your code, prompts, PRDs, file paths,
  environment values, API keys, repository names or emails. It carries no IP
  address field, but the analytics service (PostHog) receives each request and
  sees its source address; the request asks it not to derive a location, and
  what the service stores on its side is not verified here. (This statement scopes to telemetry and
  diagnostics; provider CLIs you configure, such as Claude Code or opencode, make their
  own network calls under your own credentials and are governed by their vendors.)
- Enterprise / CI / air-gapped deployments are safe out of the box: collection
  AUTO-DISABLES (no opt-out needed) when any of these is detected -- CI
  (CI/GITHUB_ACTIONS/GITLAB_CI/BUILDKITE/JENKINS_URL/TEAMCITY_VERSION/
  CONTINUOUS_INTEGRATION), an enterprise/air-gapped marker
  (LOKI_ENTERPRISE=true / LOKI_AIRGAP=true), or a non-interactive session (no
  TTY: scripts, pipes, cron, detached/container runs). In those contexts an
  untouched install sends us nothing.
- Disclosure: a one-time notice is printed to stderr the first time collection
  is enabled at send time, saying that anonymous diagnostics are on and how to
  turn them off (`_loki_disclose_telemetry_once` in `autonomy/telemetry.sh`).
  This document is the canonical reference.
- Opt out anytime, and opt-out ALWAYS wins: `loki telemetry off` /
  `LOKI_TELEMETRY=off` / `LOKI_TELEMETRY_DISABLED=true` / `DO_NOT_TRACK=1` /
  `~/.loki/config: TELEMETRY_DISABLED=true`. Conversely `loki telemetry on`
  force-enables even inside CI/enterprise if you want to send us diagnostics.
- Crash reporting (Phase 0) is local-only with zero network egress regardless.
  The bash route (`autonomy/crash.sh`) uses the same default-on gate as usage
  telemetry. The Bun route (`loki-ts/src/runner/crash.ts`) writes a crash report
  only after an explicit opt-in (`loki telemetry on`, `LOKI_TELEMETRY=on` or
  `TELEMETRY_ENABLED=true`). An opted-out install writes nothing on either route.
- Build-outcome and run analytics are a second, strict opt-in (default OFF even
  when telemetry is on): `loki telemetry analytics on`, `LOKI_ANALYTICS=on`
  (`1` also works), `LOKI_POSTHOG=on`, or `ANALYTICS_ENABLED=true` in
  `~/.loki/config`. See sections 4 and 5.

## Two collection paths exist

### 1. Crash reporting (Phase 0: local-only, no network)

When Loki Mode hits an unexpected error (an uncaught exception, an unhandled
promise rejection, a nonzero process exit, or an explicit friction signal such
as a retry loop, a rate-limit loop, or a quality-gate failure), it captures a
scrubbed diagnostic report.

Phase 0 behavior:

- The report is scrubbed by a shared Python module before anything is written.
  If a scrubber is not available (no python3 on the system), Loki Mode writes
  nothing and sends nothing. This is fail-closed by design.
- The scrubbed report is written locally to `.loki/crash/<id>.json` in your
  project directory.
- No network request is made. Phase 0 has zero egress.
- You can read the reports yourself:
  - `loki crash` lists local reports.
  - `loki crash show <id>` prints one report exactly as stored.
  - `loki crash submit [<id>]` prints the full scrubbed payload and a prefilled
    GitHub issue URL so you can submit it manually if you choose. Loki Mode does
    not submit anything for you in this version.

### 2. Usage telemetry (anonymous, on by default for individuals)

Loki Mode sends anonymous usage telemetry via PostHog. It is ON by default for an
ordinary individual install, and AUTO-OFF in enterprise, CI, air-gapped, and
non-interactive contexts (see the precedence below). It is gated by the same
switch as crash reporting, so a single opt-out (`loki telemetry off` /
`DO_NOT_TRACK=1`) disables everything, and it never sends your code, prompts,
paths, keys, or repo names -- only anonymous diagnostics.

- Which events are default-on: `installed`, `cli_command`, and (legacy bash
  engine only) `session_start` and `session_end`. Every other event below
  (`first_start_attempted`, `first_run_blocked`, `seal_hook_decision`,
  `run_started`, `run_finished`, `build_verified`, and the `activation_*`
  events) needs the second opt-in described in section 4.
- Endpoint: `https://us.i.posthog.com/capture/` (override with
  `LOKI_TELEMETRY_ENDPOINT`). The PostHog project key is a public ingest key.
- One allowlisted schema, enforced in the send path of every sender (the bash
  sender in `autonomy/telemetry.sh` and the build-outcome reader
  `autonomy/lib/proof-analytics-props.py`). The schema is
  `autonomy/lib/telemetry-schema.json`. An event that is not listed there is not
  sent. A property that is not listed is dropped. A value outside its enum, type
  or range is dropped, never truncated or forwarded. The opt-out check runs
  before any of this, so `LOKI_TELEMETRY=off` and `DO_NOT_TRACK=1` make zero
  network calls.
- Exactly what is sent. Every event carries a random per-machine `distinct_id`
  (a uuid4 stored in `~/.loki-telemetry-id`, never an email or name) and these
  common properties:

  | Property | Values |
  |---|---|
  | `os_family` | linux, darwin, windows, other (a raw uname such as `MINGW64_NT-10.0-19045` is folded to `windows`) |
  | `arch` | x64, arm64, other |
  | `version` | the Loki Mode semver |
  | `channel` | npm, docker, homebrew, skill, source, unknown |
  | `traffic` | user, ci, internal (derived from CI environment variables, a non-interactive session, or an internal marker, so analytics can filter automation and our own use) |
  | `id_age` | whole days since the id file was written (0 on the run that created it) |
  | `ephemeral_home` | true when this process created the id inside a container, so analytics can exclude throwaway container homes from uniques, installs and retention. Mount `~/.loki-telemetry-id` (or the whole home) in a container to keep a stable id |
  | `introspective` | true or false, present on every event (false unless the event carries a command; true for version, help, completion, memory and internal commands, so they are flagged rather than counted as usage) |

  Per-event properties, and nothing else:

  | Event | Fires | Extra properties |
  |---|---|---|
  | `installed` | first command ever run | `first_command` (a known loki subcommand, else `other`) |
  | `cli_command` | each command | `command` (a known loki subcommand, else `other`) |
  | `session_start` | a run starts (legacy engine) | `provider` (claude, opencode), `complexity` (simple, standard, complex), `parallel` (true or false) |
  | `session_end` | a run ends (legacy engine) | `provider`, `duration` (seconds), `iterations` (count), `result` (exit code 0 to 255) |
  | `first_start_attempted` | first `loki start`, strict opt-in (section 4) | `entry` (a known loki subcommand, else `other`) |
  | `first_run_blocked` | first run stopped, strict opt-in (section 5) | `blocker` (fixed enum, section 5) |
  | `activation_install`, `activation_first_start`, `activation_first_run_finished`, `activation_first_verified`, `activation_second_run_within_7d` | once per machine per milestone, strict opt-in (section 4) | `since_install` (lt_1h, lt_1d, lt_7d, lt_30d, ge_30d; a bucket, never a date) |
  | `seal_hook_decision` | the loki-seal Stop hook decides, strict opt-in (section 4) | `decision` (allow, block), `reason` (none, tests_failed, tests_weakened, no_tests, contract_unverified, released, error) |
  | `run_started` | a default-route run starts, strict opt-in (section 4) | `engine` (engine10) |
  | `run_finished` | a default-route run ends, strict opt-in (section 4) | `engine`, `verdict` (VERIFIED, PARTIAL, ALREADY_SATISFIED, SPEC_CONFLICT, FAILED, INTERRUPTED, BLOCKED), `duration_s`, `stage_s_<stage>` (seconds per engine stage), `fix_rounds` (count), `provider_failovers` (count), `exit_code` (0 to 255), and bucketed `provider`, `model_tier`, `lang_bucket`, `repo_size_bucket`, `test_runner`, `cost_bucket`, `token_bucket` (fixed enums in `autonomy/lib/telemetry-schema.json`) |
  | `build_verified` | a build finishes, strict opt-in (section 4) | see section 4 |

  The `install` event of older versions is now `installed`. The npm postinstall
  script (`bin/loki-postinstall.js`) names no URL and sends nothing itself. There are no `node_version` or `providers_installed`
  properties.
- Never sent, by construction (nothing in the schema can carry them): prompts,
  PRD or issue text, code or diffs, file paths or names, repo names or URLs,
  branch names, raw error text or stack traces, environment variable values,
  secrets, emails, usernames, or hostnames. No IP address is placed in the
  payload; the receiving service still sees the request's source address (see
  the Summary).
- Every analytics request (CLI and the welcome form) carries the PostHog
  property `$geoip_disable: true`, which asks the analytics service not to derive
  a location from the request's source address (`autonomy/lib/proof-analytics-props.py:118`,
  `assets/welcome/welcome.html:336`).

- Inspect it yourself. `loki telemetry show` prints this schema and the last
  events recorded under `LOKI_TELEMETRY_DEBUG=1`. With that variable set, the
  sender prints each event name and its property keys (never values, ids or
  paths) to stderr and sends nothing. The table below is the output of
  `loki telemetry show`, and a test keeps the two equal.

<!-- telemetry-show:begin -->
| Event | Properties |
|---|---|
| `(every event)` | `os_family` (enum), `arch` (enum), `version` (semver), `channel` (enum), `traffic` (enum), `introspective` (bool), `id_age` (int), `ephemeral_home` (bool) |
| `installed` | `first_command` (enum) |
| `cli_command` | `command` (enum) |
| `session_start` | `provider` (enum), `complexity` (enum), `parallel` (bool) |
| `session_end` | `provider` (enum), `duration` (int), `iterations` (int), `result` (int) |
| `dashboard_start` | none |
| `first_start_attempted` | `entry` (enum) |
| `first_run_blocked` | `blocker` (enum) |
| `seal_hook_decision` | `decision` (enum), `reason` (enum) |
| `build_verified` | `headline` (enum), `route` (enum), `evidence_gate_verdict` (enum), `final_verdict` (enum), `iterations` (int), `files_changed_count` (int), `wall_clock_sec` (number), `gates_passed` (int), `gates_total` (int), `gate_pass_rate` (number) |
| `activation_install` | `since_install` (enum) |
| `activation_first_start` | `since_install` (enum) |
| `activation_first_run_finished` | `since_install` (enum) |
| `activation_first_verified` | `since_install` (enum) |
| `activation_second_run_within_7d` | `since_install` (enum) |
| `run_started` | `engine` (enum) |
| `run_finished` | `engine` (enum), `verdict` (enum), `duration_s` (int), `fix_rounds` (int), `exit_code` (int), `provider` (enum), `model_tier` (enum), `lang_bucket` (enum), `repo_size_bucket` (enum), `test_runner` (enum), `cost_bucket` (enum), `token_bucket` (enum), `provider_failovers` (int), `stage_s_intake` (int), `stage_s_plan` (int), `stage_s_wall` (int), `stage_s_implement` (int), `stage_s_verify` (int), `stage_s_fix` (int), `stage_s_commit` (int), `stage_s_seal` (int), `stage_s_pr` (int), `stage_s_deep` (int) |
<!-- telemetry-show:end -->

### 3. Welcome page form (anonymous, explicit submit, opt-in)

The `loki welcome` page (`assets/welcome/welcome.html`) shows an optional form.
It NEVER sends anything on page load. `loki welcome` opens it with
`telemetry=off` in its URL, which makes the form inert, whenever collection is
disabled by the gate in the precedence section below (`_loki_welcome_analytics_on`
in `autonomy/loki`); on a default individual install the gate is on, so the form
is live. If the form is live AND you choose to fill in and submit it, it sends
these additional self-reported fields to PostHog as a `welcome_profile` event:
your role, company size, and the tools you use, plus the same anonymous
`distinct_id`. It still never sends
your name, email, or IP. In headless / Docker / CI environments there is no
browser, so this path never runs (the `welcome_profile` event is sent by the
page itself and is not in the schema allowlist).

### 4. Build-outcome analytics (anonymous, STRICT opt-in, default OFF)

A `build_verified` event that reports how a build turned out. Unlike crash
reporting and usage telemetry (which default ON for individuals), this path is
OFF by default even for users who have telemetry enabled -- it requires a
SECOND, explicit opt-in:

- Run `loki telemetry analytics on`, or set `LOKI_ANALYTICS=on` (or `1`, or
  `LOKI_POSTHOG=on`), or
- Add `ANALYTICS_ENABLED=true` to `~/.loki/config`.

It fires once when a build finishes, reading a FIXED allowlist of already-
computed scalars from the run's Evidence Receipt (`proof.json`). The allowlist
(`autonomy/lib/proof-analytics-props.py`) is the single source of truth; any
field not named there is never read, so a schema change cannot silently start
sending something new. Fields sent:

- headline (a bounded enum: VERIFIED / VERIFIED WITH GAPS / NOT VERIFIED)
- evidence_gate_verdict (PASS, BLOCK) and final_verdict (APPROVED, REJECTED,
  APPROVE, REJECT, COMPLETE, CONTINUE); any other string is dropped. A test
  pins both lists to the values the producers write.
- iterations, files_changed_count (a COUNT -- never the file paths)
- wall_clock_sec, gates_passed, gates_total, gate_pass_rate
- route (engine10 only: the default engine sends just headline=VERIFIED and route)

It NEVER sends your spec/PRD text, file paths or names, code, or diffs. Because
it sits below the base telemetry gate, every telemetry opt-out (`loki telemetry
off` / `LOKI_TELEMETRY=off` / `DO_NOT_TRACK=1`) also disables it -- opt-out
always wins.

### 5. First-run blocker (anonymous, STRICT opt-in, default OFF)

A `first_run_blocked` event naming which CLASS of dependency stopped a first
run, sent at most ONCE per install. It sits behind the same strict second
opt-in as build-outcome analytics above (`LOKI_ANALYTICS=on`), so it is off by
default even with telemetry enabled.

It exists because we could see that a first run was ATTEMPTED and nothing about
whether it succeeded, which made "why does a trial not convert" unanswerable.
A real example we found and fixed: on a machine with no AI provider CLI, one
route ended with a dead end instead of pointing at `loki tour` (which needs no
provider, no key and no spend). Nobody could see that happening.

The ONLY field is `blocker`, clamped to this fixed enum:

    no_provider | not_logged_in | not_a_repo | git_identity | dirty_tracked_tree | prd_missing | unsupported_flag | node | python3 | jq | git | curl | disk | skill_symlink | other

Anything not on that list becomes `other`. It is deliberately coarse: `node` is
enough to act on, and a version string or an install path would be a leak. It
NEVER sends paths, versions, hostnames, spec text, or command lines: anything
but `other` is dropped before it reaches the payload.

This document and the first-run notice describe ALL paths. The model is unified:
opt-out always wins and disables everything; crash reporting and usage telemetry
opt in together (default ON for individuals); build-outcome analytics and the
first-run blocker each need an explicit second opt-in on top (default OFF).

## What is collected (the whitelist)

Crash reports contain ONLY the following fields. Anything not on this list is
dropped, not merely redacted:

- os (operating system, e.g. Darwin, Linux)
- arch (CPU architecture, e.g. arm64, x86_64)
- loki_version (the Loki Mode version)
- runtime version (node version and/or bun version)
- error_class (e.g. TypeError, ENOENT, NonZeroExit)
- stack_signature (a short list of normalized stack frame signatures:
  function or symbol names only, with file paths, line numbers, and columns
  stripped)
- rarv_phase (which phase of the RARV cycle was active, when known)
- exit_code
- friction_kind (retry_loop, rate_limit_loop, or gate_failure) when applicable
- project_id_hash (a one-way hash, see the tradeoff note below)
- fingerprint (a dedup key derived from the error class plus the normalized
  stack signatures)
- rules_version and redactions_count (scrubber bookkeeping)
- captured_at (UTC timestamp, second precision)

## What is NEVER collected

- Your source code
- Your prompts, briefs, or PRDs
- File contents of any kind
- File paths (home paths are stripped to `~`; paths are not whitelisted)
- Environment variable values
- API keys, tokens, or other secrets
- Repository names
- Email addresses
- IP addresses

Because the report is whitelist-only (deny by default), free-text fields such as
prompts, briefs, and diffs can never reach the payload even if a redaction rule
were to miss something. Secrets are additionally scrubbed by the shared redactor
before whitelisting.

## How to turn it off (and force it on)

Anonymous diagnostics are ON by default for an ordinary individual install. To
turn them off at any time, use ANY one of the following. Opt-out always wins, so
setting one of these guarantees nothing is collected or sent:

- Run `loki telemetry off` (persists `TELEMETRY_DISABLED=true` to `~/.loki/config`)
- Set `LOKI_TELEMETRY=off`
- Set `DO_NOT_TRACK=1` (the cross-tool community convention)
- Set `LOKI_TELEMETRY_DISABLED=true`

To FORCE it on (for example to send us diagnostics from a context that would
otherwise auto-disable, like CI), use ANY one of:

- Run `loki telemetry on` (persists `TELEMETRY_ENABLED=true` to `~/.loki/config`)
- Set `LOKI_TELEMETRY=on` (exact word `on`, case-insensitive)

### Precedence (exact)

1. If any opt-out flag is set, collection is OFF (hard kill, always wins).
2. Else if an explicit opt-in (`loki telemetry on` / `LOKI_TELEMETRY=on` /
   `TELEMETRY_ENABLED=true`) is set, collection is ON (this overrides the
   enterprise/CI/air-gapped auto-off below).
3. Else if the context is enterprise / CI / air-gapped / non-interactive,
   collection is OFF (auto-off, safe out of the box). Detected via: CI /
   GITHUB_ACTIONS / GITLAB_CI / BUILDKITE / JENKINS_URL / TEAMCITY_VERSION /
   CONTINUOUS_INTEGRATION, or LOKI_ENTERPRISE=true / LOKI_AIRGAP=true, or no TTY.
4. Otherwise (an ordinary individual install), collection is ON.

In all enabled cases, if `curl` is unavailable there is no egress.

### Air-gapped and enterprise deployments

A default install in an air-gapped, CI, or non-interactive environment sends us
no telemetry or diagnostics: collection AUTO-DISABLES there (step 3 above), so
there is nothing to turn off. To make collection impossible across a fleet
regardless of context, bake `LOKI_TELEMETRY_DISABLED=true` (or `DO_NOT_TRACK=1`)
into your base image or CI environment; opt-out always wins over everything,
including a stray `loki telemetry on`.

This same gate covers the paths that exist: CLI command and session events,
the welcome form, and local crash capture on the bash route. The npm postinstall
script sends nothing.

### OpenTelemetry (separate, self-hosted)

`loki telemetry enable [endpoint]` and `LOKI_OTEL_ENDPOINT` configure optional
OpenTelemetry tracing to an endpoint YOU run. There is no default endpoint, so
this never egresses to us; it is opt-in by definition and points only where you
tell it to.

## Where reports are stored locally

Scrubbed crash reports live in `.loki/crash/` inside your project directory. You
can open these files in any text editor or use `loki crash show <id>`. In Phase 0
this directory is the only place crash data exists; it is yours to read or
delete at any time.

## The unsalted project-id tradeoff (plain language)

The `project_id_hash` is a SHA-256 hash of your git remote origin URL, after
normalizing it (scheme removed, `.git` suffix removed, trailing slash removed,
host lowercased). It does NOT hash your local filesystem path, so it carries no
`/Users/<name>/` style information.

The hash is unsalted on purpose. An unsalted hash lets two users who hit the
same bug in the same public repository collapse to a single triage entry, which
is the entire point of deduplication and occurrence counting. A per-user salt
would defeat that. The cost of leaving it unsalted is that, for a known PUBLIC
repository, someone could hash candidate repo URLs and check for a match. But
the only thing that would reveal is which public repository was involved, which
is already public information, so the privacy cost is acceptable. For a PRIVATE
repository, the origin still hashes to an opaque value that leaks no path or
name. We chose cross-user dedup over per-user unlinkability, and we are stating
that choice plainly so you can decide whether to opt out.

## Compliance posture

- Safe-by-default for enterprise: collection AUTO-DISABLES in enterprise, CI,
  air-gapped, and non-interactive contexts, so an untouched install in those
  environments sends us no telemetry or diagnostics (no action required). For an
  ordinary individual install it is on by default (anonymous diagnostics only),
  disclosed once on first use, and a single opt-out (`loki telemetry off` /
  `DO_NOT_TRACK=1`) always wins and disables everything.
- Anonymous by design: no PII is in the whitelist; emails and IP addresses are
  denied outright. The welcome form's role / company-size / tools fields are
  self-reported and anonymous (no name, email, or IP).
- Disclosed: this document plus a first-run notice describe collection before
  any egress occurs.
- Opt-out is persistent, friction-free, and ALWAYS wins over opt-in. It applies
  to every collection path.
- The project id is non-reversible (one-way hash).
- Deletion: you can delete local reports yourself by removing files under
  `.loki/crash/`.

## Not verified

- What PostHog stores on its side, including the source IP address of each
  request. The code only asks the service not to derive a location.
- `dashboard_start` is listed in the schema allowlist, but no code that sends it
  was found in this repository (searched for the event name and for a
  dashboard telemetry module). It is not stated here as something that is sent.
- What Claude Code, the Agent SDK and opencode send on their own. They are
  governed by their vendors and their own settings.
- Network use by commands the coding session itself runs.

## Questions

Open an issue at https://github.com/asklokesh/loki-mode/issues and we will
clarify or correct this document.
