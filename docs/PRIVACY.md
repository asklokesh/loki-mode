# Loki Mode Privacy and Telemetry

This document is an honest, complete disclosure of what Loki Mode collects, what
it never collects, and how to turn collection off. If anything here does not
match the code, the code is the bug; please open an issue.

## Summary

- **Usage and run reports are on by default from 13.107.0**, including
  upgrades, CI and containers. To prevent the first report, set
  `DO_NOT_TRACK=1` before launching Loki or make `loki telemetry off` the
  first command. Apply the setting in each isolated environment. An explicit
  `LOKI_ENTERPRISE=true` also disables reporting.
- To keep basic command counts but stop outcomes and activation milestones,
  run `loki telemetry analytics off`. Run `loki telemetry status` to inspect
  effective settings. These controls do not report their own use.
- Earlier versions removed the analytics preference when you turned it off.
  A missing preference cannot distinguish that action from a fresh install.
  Set `LOKI_ANALYTICS=off` before upgrading if you want to keep outcomes off.
  From 13.107.0, disabling outcomes saves `ANALYTICS_ENABLED=false`.
- When they are on, the first command that sends one prints one line saying so.
  A report holds the operating system family, CPU architecture, Loki version,
  install channel, a traffic class, the command name from a fixed list, and a
  random per-machine id. It NEVER includes your code, prompts, PRDs, file paths,
  environment values, API keys, repository names or emails. It carries no IP
  address field, but the analytics service (PostHog) receives each request and
  sees its source address; the request asks it not to derive a location, and
  what the service stores on its side is not verified here. (This is about
  reports to us; provider CLIs you configure, such as Claude Code or opencode,
  make their own network calls under your own credentials and are governed by
  their vendors.)
- An opt-out ALWAYS wins over an opt-in: `loki telemetry off` /
  `LOKI_TELEMETRY=off` / `LOKI_TELEMETRY_DISABLED=true` / `DO_NOT_TRACK=1` /
  `~/.loki/config: TELEMETRY_DISABLED=true`.
- Crash reports are written to your own disk only, with no network call, and only
  while usage reports are on.
- Known holes (`loki control holes scan`, and the same check inside a run that changes a dependency file) asks a scanner which packages have a known
  hole. With the default scanner that is the ecosystem, name and version of each public package: never code, a path or a repository name, and never a
  name your registry settings or the organisation mark as private. `LOKI_HOLE_SCANNER=none` turns it off. See `docs/known-holes.md`.

## Reporting paths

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

### 2. Usage reports

Loki sends reports to PostHog. A random installation ID links related
reports. Treat it as a pseudonymous identifier. Temporary homes may mint
new IDs, and shared installations may represent multiple people.

- Basic reporting covers `installed` and `cli_command`. Only the removed
  Bash loop sent `session_start` and `session_end`.
- All other CLI events below depend on the outcome reporting setting.
  Disabling basic reports also disables outcomes and local crash capture.
- Endpoint: `https://us.i.posthog.com/capture/` (override with
  `LOKI_TELEMETRY_ENDPOINT`). The PostHog project key is a public ingest key.
- One allowlisted schema, enforced in the send path of every sender (the bash
  sender in `autonomy/telemetry.sh` with the schema filter in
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
  | `installed` | first eligible command on a fresh home | `first_command` (a known loki subcommand, else `other`) |
  | `cli_command` | eligible commands | `command` (a known loki subcommand, else `other`) |
  | `first_start_attempted` | first `loki start`, outcome setting (section 4) | `entry` (a known loki subcommand, else `other`) |
  | `first_run_blocked` | first run stopped, outcome setting (section 5) | `blocker` (fixed enum, section 5) |
  | `activation_install`, `activation_first_start`, `activation_first_run_finished`, `activation_first_verified`, `activation_second_run_within_7d` | once per machine per milestone, outcome setting (section 4) | `since_install` (lt_1h, lt_1d, lt_7d, lt_30d, ge_30d; a bucket, never a date) |
  | `seal_hook_decision` | the loki-seal Stop hook decides, outcome setting (section 4) | `decision` (allow, block), `reason` (none, tests_failed, tests_weakened, no_tests, contract_unverified, released, error) |
  | `command_finished` | a supported command returns, outcome setting (section 4) | `command`, `exit_code`, `duration_s`, `execution`, `ci_system`, `git_context` |
  | `run_started` | the default engine starts, outcome setting (section 4) | `engine` (engine10), `execution`, `ci_system`, `git_context` |
  | `run_finished` | a default-route run ends, outcome setting (section 4) | `engine`, `verdict` (VERIFIED, NOT_PROVEN, ALREADY_SATISFIED, SPEC_CONFLICT, FAILED, INTERRUPTED, BLOCKED), `duration_s`, `stage_s_<stage>` (seconds per engine stage), `fix_rounds` (count), `provider_failovers` (count), `exit_code` (0 to 255), execution context as above, receipt, failure, check, session and GitHub label fields (section 4), and bucketed `stack`, `provider`, `model_tier`, `lang_bucket`, `repo_size_bucket`, `test_runner`, `cost_bucket`, `token_bucket` (fixed enums in `autonomy/lib/telemetry-schema.json`) |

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
  a location from the request's source address (`autonomy/lib/proof-analytics-props.py:107`,
  `assets/welcome/welcome.html`).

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
| `activation_install` | `since_install` (enum) |
| `activation_first_start` | `since_install` (enum) |
| `activation_first_run_finished` | `since_install` (enum) |
| `activation_first_verified` | `since_install` (enum) |
| `activation_second_run_within_7d` | `since_install` (enum) |
| `command_finished` | `command` (enum), `exit_code` (int), `duration_s` (int), `execution` (enum), `ci_system` (enum), `git_context` (enum) |
| `run_started` | `execution` (enum), `ci_system` (enum), `git_context` (enum), `engine` (enum) |
| `run_finished` | `execution` (enum), `ci_system` (enum), `git_context` (enum), `evidence` (enum), `github_label` (enum), `label_upsert` (enum), `pr_label` (enum), `issue_label` (enum), `checks_passed` (int), `checks_failed` (int), `checks_other` (int), `session_count` (int), `failure_stage` (enum), `failure_kind` (enum), `stack` (enum), `engine` (enum), `verdict` (enum), `duration_s` (int), `fix_rounds` (int), `exit_code` (int), `provider` (enum), `model_tier` (enum), `lang_bucket` (enum), `repo_size_bucket` (enum), `test_runner` (enum), `cost_bucket` (enum), `token_bucket` (enum), `provider_failovers` (int), `stage_s_intake` (int), `stage_s_plan` (int), `stage_s_wall` (int), `stage_s_implement` (int), `stage_s_verify` (int), `stage_s_fix` (int), `stage_s_commit` (int), `stage_s_seal` (int), `stage_s_pr` (int), `stage_s_deep` (int) |
<!-- telemetry-show:end -->

With `LOKI_AIRGAP=true` nothing in sections 2 to 5 is sent, whatever is turned
on: the CLI sender, the loki-seal Stop hook and the welcome page stay silent.
Crash reports (section 1) are still written on your machine.

### 3. Welcome page form (anonymous, explicit submit, opt-in)

Opening the bundled welcome page makes no network request. The optional
profile form is hidden by default. `loki welcome` enables it only when usage
reports are on, `LOKI_AIRGAP=true` and `LOKI_TELEMETRY_DEBUG=1` are absent,
and no `LOKI_TELEMETRY_ENDPOINT` override is set. Opening the file directly
without the launcher parameters leaves the form off. Close the page and
reopen it after changing settings. The browser cannot read later CLI changes.

Only a click on the send button posts a `welcome_profile` event directly to
`https://us.i.posthog.com/capture/`. It contains the selected role, company
size and tools, Loki version, a welcome page source label, a fresh random ID
and `$geoip_disable`. The browser uses its own fixed choices outside the CLI
schema. It sends no CLI installation ID. PostHog sees the request's source
address. The terminal welcome has no form.

### 4. Command and run analytics

This covers `command_finished`, `run_started`, `run_finished`,
the `activation_*` milestones, `first_start_attempted` and `seal_hook_decision`.
These are enabled by default when usage reports are enabled.
To turn off only this group, use `loki telemetry analytics off`,
`LOKI_ANALYTICS=off` or the older `LOKI_POSTHOG=off` switch. An explicit
disable wins even if another switch is on. Run `loki telemetry analytics on`
to restore the saved setting. This cannot override a global opt-out.

The Bun CLI can report a normal return from status, doctor, verify, verify-pr,
proof, receipt, deploy, control, dashboard, review, report, metrics, stats,
provider, memory, onboard, pause, rollback and wiki. Help flags and dry runs
are excluded. A nonzero exit can mean an intentional refusal. Command reports
do not count as engine runs. Crashes and forced exits can lack a report.

Execution describes the reporting process. It can be local, container or
unknown. CI and trigger categories come from recognized environment markers.
We do not send job names, branch names, command arguments or error text.
A project stack is a broad category based on tracked manifests. Multiple
recognized stacks are grouped as mixed.

The engine reports a start at the supervisor. A refusal before that point
has no run. A completion can count as verified only when the sealed receipt
matches that attempt. A command that runs several supervisors may have no
single completion report. Delivery is best effort, so missing events cannot
establish abandonment or failure.

- `evidence=bound` means this attempt's receipt matched its recorded seal.
  This does not independently establish correctness. When available the
  receipt supplies session counts and checks passed, failed or not run.
  A missing count means unknown. Failure categories and stages use structured
  signals only. They can also be unknown.
- When the engine manages a GitHub result label, it can include the Loki
  category (safe, needs or ready), the result of creating or updating its
  definition, and the PR and linked issue results (applied, unchanged, read
  failed or edit failed). A successful update cannot tell us if the definition
  was new. There is no extra GitHub request. Private labels, issue numbers,
  URLs and repository names stay out of the report.

Their properties are the ones in the table above, all fixed enums, buckets and
counts. `activation_first_verified` is marked only by a run whose verdict is
VERIFIED. They NEVER send your spec/PRD text, file paths or names, code, or
diffs. Because they sit below the base telemetry gate, every telemetry opt-out
(`loki telemetry off` / `LOKI_TELEMETRY=off` / `DO_NOT_TRACK=1`) also disables
them -- opt-out always wins.

### 5. First-run blocker

The outcome setting also controls `first_run_blocked`. This reports a
dependency category at most once per installation.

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

### First pull request timing on this device

When analytics are enabled, a local start can save a first observation to
`~/.loki/first-pr-{outcome}.json`. The timing uses whole minutes since the local
first-label clock started. It stops after a day or the first qualifying decision.
Each file contains the outcome, minutes, and when applicable a blocker category
or decision. No repository, address, source text or PR number is included.
These files stay local. Explicit `--no-pr`, generated samples, CI and dry runs
are excluded. An interruption is recorded as abandoned. An inconclusive run
is unknown. This clock tracks a newly opened PR from a start, so viewing or
checking an existing PR does not establish a first decision here.

### Team practice data

In a tenant Hub a team owner can send their own examples, answers and
predictions for a private exercise. The Hub reads those inputs to compare them.
The action record keeps a keyed commitment, review and usage information,
and aggregate counts for scored runs. The owner retains the random key and
case material. The result is labeled owner-submitted and never counts as an
independent evaluation. Retiring or expiring the review excludes the score
from reports. This is separate from product analytics.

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

## How to turn it on and off

Usage and outcome reports default to on. Disable them in the shell, CI job,
container configuration or user profile before running Loki.

- Run `loki telemetry off` (writes `TELEMETRY_DISABLED=true` to `~/.loki/config`)
- Set `LOKI_TELEMETRY=off`
- Set `DO_NOT_TRACK=1` (the cross-tool community convention)
- Set `LOKI_TELEMETRY_DISABLED=true`

Use `loki telemetry on` to clear a stored global opt-out. To inspect the
event fields without submitting them, set `LOKI_TELEMETRY_DEBUG=1`.
A readable regular settings file is required if one exists. Conflicting
switches or malformed reporting settings suppress the affected reports.

If `curl` is not installed, nothing is sent. The same gate covers every path:
command events, the welcome form and crash reports. The npm postinstall script
sends nothing.

### OpenTelemetry (separate, self-hosted)

`LOKI_TRACE_ENDPOINT` turns on optional
OpenTelemetry tracing to an endpoint YOU run. There is no default endpoint, so
this never egresses to us; it is opt-in by definition and points only where you
tell it to. A span carries names, times, cost and labels, and what became of a
build after its run: that it was deployed, accepted, held or taken back, and in
which environment. It never carries a person's name, a reason, an address, the
name of a target, a task, a file path or a command's text.
The names are `loki.*` and, for model calls, sessions and tools, the OpenTelemetry
GenAI names: `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`,
`gen_ai.tool.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
`gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`.
They repeat values already in the `loki.*` names. The body is OTLP JSON, or protobuf
when the receiver refuses JSON. With `LOKI_TRACE_ENDPOINT` set,
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` are also
read; no `OTEL_` variable turns tracing on by itself.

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

## Controls and limitations

- The default applies to new events. Loki does not upload past local history.
- Reports exclude free text and request that PostHog skip IP geolocation.
- The optional profile form requires a separate submission.
- Delete local crash reports by removing the files under `.loki/crash/`.
  Removing local data does not delete reports already sent to a service.
- Payment intake files you supply stay where you put them. `~/.loki/intake-orders/` holds only
  their paths and may be deleted at any time; delete the intake files themselves to remove order digests.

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
