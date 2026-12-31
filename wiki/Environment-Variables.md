# Environment Variables

Reference for Loki Mode environment variables. The supported settings are listed in [docs/environment-variables.md](https://github.com/asklokesh/loki-mode/blob/main/docs/environment-variables.md).

---

## Core Settings

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_PROVIDER` | `claude` | AI provider: claude, opencode or an agent in a container (docs/coding-agents.md) (cline and aider were removed and exit 2) |
| `LOKI_MAX_RETRIES` | - | Not read (removed legacy loop) |
| `LOKI_BASE_WAIT` | - | Not read (removed legacy loop) |
| `LOKI_MAX_WAIT` | - | Not read (removed legacy loop) |
| `LOKI_SKIP_PREREQS` | - | Not read (removed legacy loop) |

---

## Dashboard & API

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_DASHBOARD` | unset | `true` asks for the dashboard in a container, which then binds where the published port reaches it. `LOKI_CONTROL=0` is what turns the dashboard off |
| `LOKI_DASHBOARD_PORT` | `57374` | Port of the removed classic FastAPI server; `loki docker` uses it as the host port for a container's dashboard. The Control Plane uses `--port` (default 47821) |
| `LOKI_DASHBOARD_HOST` | - | Not read: the Control Plane's bind address is `LOKI_CONTROL_HOST` (loopback unless set) |
| `LOKI_DASHBOARD_CORS` | - | Not read: it belonged to the removed classic server; the Control Plane sets no CORS headers |
| `LOKI_TLS_CERT` | - | Not read: use `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` on a non-loopback bind, or put a TLS proxy in front |
| `LOKI_TLS_KEY` | - | Not read (see `LOKI_TLS_CERT`) |
| `LOKI_API_TOKEN` | - | Bearer token for the trigger server's `/jobs` (`loki trigger`); the Control Plane token is `LOKI_CONTROL_TOKEN` |

---

## Control Plane (the dashboard)

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_CONTROL` | on | `0` turns the Control Plane off everywhere |
| `LOKI_CONTROL_PORT` | `47821` | Port for `loki control serve`; `0` means any free port |
| `LOKI_CONTROL_AUTOSTART` | on | `0`: `loki start` neither starts nor revives the dashboard; `loki dashboard` still does |
| `LOKI_CONTROL_RESTART_MAX` | `5` | Crashes allowed in 10 minutes before `loki control serve` stops restarting its server; `0` never restarts |
| `LOKI_CONTROL_RESTART_BACKOFF_MS` | `1000` | First restart delay, doubled each time up to 30 seconds |
| `LOKI_HUB_REGION` | unset | Region of this Hub's database; organisations pinned elsewhere are refused |

`loki start` brings the dashboard up when none is running. A stop (`loki control stop`, `loki dashboard stop`, Stop in Settings) is kept until the next `loki start` or `loki dashboard`. See [docs/control-plane-migration.md](https://github.com/asklokesh/loki-mode/blob/main/docs/control-plane-migration.md).

## Resource Monitoring

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_RESOURCE_CHECK_INTERVAL` | - | Not read (removed legacy loop) |
| `LOKI_RESOURCE_CPU_THRESHOLD` | - | Not read (removed legacy loop) |
| `LOKI_RESOURCE_MEM_THRESHOLD` | - | Not read (removed legacy loop) |

---

## Security & Autonomy

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_STAGED_AUTONOMY` | - | Not read (removed legacy loop) |
| `LOKI_AUTONOMY_OVERRIDE` | `on` | When `on`, Loki passes `--append-system-prompt` to the Claude provider authorizing autonomous operation so the agent does not refuse work due to a conflicting global `~/.claude/CLAUDE.md` (v7.7.31). The override is narrow: it does not relax safety rules, keeps commits local-only and staged by path, and leaves destructive/irreversible actions out of scope. Set to `off` to disable. |
| `LOKI_NO_NEW_SESSION` | (unset) | Not read (removed legacy loop); `loki docker` still sets it. Use `loki start --detach` to run in the background. |
| `LOKI_FORCE_NEW_SESSION` | (unset) | Not read (removed legacy loop). |
| `LOKI_SETTING_SOURCES` | `on` | An engine session on the Agent SDK (the default) loads no settings source; only the auth and proxy settings of your user settings are carried over. The bash and non-engine Claude routes, and engine sessions with `LOKI_E10_INVOKER=cli`, load the user settings source only. With `LOKI_PROJECT_SETTINGS=1` the bash Claude routes pass `--setting-sources user,project,local`, and `LOKI_SETTING_SOURCES=off` then drops the flag. |
| `LOKI_PARTIAL_MESSAGES` | `on` | When `on` (default), Loki passes `--include-partial-messages` on the bash Claude route (`providers/claude.sh`) so output streams as it is written (v7.8.0). Set to `off` to receive output only at message boundaries. `loki start` does not read it. |
| `LOKI_STRICT_MCP` | `1` | When on (default), Loki passes `--strict-mcp-config` to the Claude CLI, so a run loads MCP servers ONLY from Loki's own `--mcp-config` bundle (which includes your `~/.claude/mcp.json` overlay) and ignores all other MCP sources (your claude.ai connectors, user and plugin servers, and a working-directory `.mcp.json`). When the bundle cannot be written the session has no MCP server. `loki heal`, `loki agent run`, `loki review`, `loki edit` and the quickstart question pass it too; `loki chat` keeps your own servers. Set to `0` to let other MCP sources load on these routes. Sessions on the Agent SDK, reviewers and single-question calls are always strict. Gated on CLI support (older `claude` degrades to no-op). |
| `LOKI_BARE_SUBCALLS` | `1` | When on (default), Loki passes `--bare` to its cheap, self-contained internal subcalls (USAGE generation, conflict resolution, the reviewer and adversarial votes, the grill) to skip hooks/LSP/auto-memory/CLAUDE.md auto-discovery for a faster, cheaper, cache-friendlier call (v7.33.0). Does NOT apply to the main RARV loop (so PRD/codebase analysis, which rides that loop, is unaffected) nor to the Bun-route council voter (it deliberately keeps auto-discovered context to preserve voter judgment). IMPORTANT: `--bare` reads Anthropic auth strictly from `ANTHROPIC_API_KEY` or an `apiKeyHelper` (it does not read OAuth/keychain), so Loki only enables it when one of those is present; on a subscription/OAuth login the subcalls run full-auth exactly as before (no behavior change). Set to `0` to disable entirely. Gated on CLI support. |
| `LOKI_REVIEW_TOOL_GUARD` | `1` | When on (default), Loki passes `--disallowedTools` to reviewer and adversarial subcalls denying Edit/Write/NotebookEdit and the common git-mutation forms (commit/reset/push/checkout/clean/rm/stash, including the `git -C`/`--git-dir`/`-c` flag-prefixed forms) so a review agent does not casually mutate your tree (v7.33.0). Read-only git stays allowed. This is a guardrail, not a sandbox (a determined agent can still write via other shell commands); commit before agent waves. Set to `0` to disable. Gated on CLI support. |
| `LOKI_NO_SESSION_PERSIST` | `0` | When `1`, Loki passes `--no-session-persistence` so a run leaves no Claude session state on disk (useful for ephemeral/CI runs) (v7.34.0). Default `0` (sessions persist as before). Gated on CLI support. |
| `LOKI_AUDIT_LOG` | - | Accepted and ignored (`loki config validate` says so); the audit log it switched was removed |
| `LOKI_MAX_PARALLEL_AGENTS` | - | Not read (removed legacy loop) |
| `LOKI_SANDBOX_MODE` | - | Set by `loki sandbox` inside its own sandbox; it does not make `loki start` use one (use `--isolation container`) |
| `LOKI_ALLOWED_PATHS` | - | SANDBOX-SCOPED: host paths the sandbox may mount writable. Does NOT restrict agent writes. |
| `LOKI_BLOCKED_COMMANDS` | see below | SANDBOX-SCOPED: blocked `loki sandbox run` argv. Does NOT filter agent-issued commands. |
| `LOKI_PROMPT_INJECTION` | unset | A run reads `.loki/HUMAN_INPUT.md` unless this is `0` or `false`; `loki sandbox prompt` needs it set to `true` |

**Default Blocked Commands:**
```
rm -rf /,dd if=,mkfs,:(){ :|:& };:
```

### Web access and secret files are blocked by default

Claude workers cannot use web search or web fetch, and cannot read secret files, unless you opt in. This is intended: a worker that follows a prompt-injected instruction in a web page or file could otherwise send your credentials to an outside site.

- `WebFetch` and `WebSearch` are denied.
- `Read` of anything matching `.env*` (so `.env`, `.env.local`, `.envrc`, `.env.prod`, `.env.keys`, and the templates `.env.example`, `.env.sample`, `.env.template`), `*.pem`, and anything under `.aws/` or `.ssh/` is denied, anywhere on disk. The templates are blocked too: a deny beats any allow, so they cannot be carved out of the glob without missing secret names.

This applies to every Claude route, with `LOKI_PERMISSION_POLICY` set to `compiled` or `legacy`. If the policy cannot be compiled (invalid `LOKI_WEB_ALLOW_DOMAINS`, or Node missing), Loki warns and runs in `plan` mode. Punycode (`xn--`) domains are rejected the same way.

This is not complete secret-file protection: `Read` denies do not stop `Bash(cat .env)` under `--dangerously-skip-permissions`.

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_WEB_ALLOW_DOMAINS` | (unset) | Comma list of ASCII hostnames (for example `docs.python.org,*.example.com`). Allows `WebFetch` for those domains only; `WebSearch` stays denied. Enforced with `LOKI_PERMISSION_POLICY=compiled`; the legacy route keeps both tools denied and warns. |
| `LOKI_WEB_POLICY` | (unset) | Set to `off` to disable the default web and secret-file rules entirely (the previous behavior). |

---

## Enterprise Features

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_ENTERPRISE_AUTH` | - | Enables nothing (`loki enterprise` says so); sign-in is set with `loki enterprise sign-in` |
| `LOKI_AUDIT_VERIFIER` | the installed `loki` | Command the `verify.sh` in a `loki receipt bundle --audit` archive runs |
| `LOKI_QUEUE_AUTO_RECONCILE` | off | Set to 1 on the loopback Hub to reconcile signed payment exports without resubmitting orders |
| `LOKI_QUEUE_RECEIPTS_DIR` | unset | Absolute directory of private provider receipt exports |
| `LOKI_QUEUE_SETTLEMENT_ACCOUNT` | unset | Provider account alias required for signed settlement |
| `LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY` | unset | Settlement exporter public key in lowercase hexadecimal |
| `LOKI_AUDIT_OUTBOUND` | off | Include reported container proxy decisions in the run log at session end |
| `LOKI_CONTROL_EVIDENCE_HOLDS` | no inventory | Private evidence hold inventory for team retention previews |
| `LOKI_MERGE_QUEUE_EVIDENCE_DIR` | no queue submission | Directory for signed merge group evidence under a separate branch permission |
| `LOKI_GITHUB_QUEUE_OBSERVE` | off | Check queue rules without submitting a merge |
| `LOKI_AUDIT_EXPECT_KID` | unset | Key id that `verify.sh` requires; same as its `--expect-kid` |

Removed with the dashboard audit log (read by nothing now): `LOKI_ENTERPRISE_AUDIT`, `LOKI_AUDIT_DISABLED`, `LOKI_AUDIT_SYSLOG_HOST`, `LOKI_AUDIT_SYSLOG_PORT`, `LOKI_AUDIT_SYSLOG_PROTO`, `LOKI_AUDIT_NO_INTEGRITY`, `LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_RETENTION_DAYS`. Where audit records live now: [[Audit Logging]].

### Sign-in through an identity provider

Set with `loki enterprise sign-in`, not with environment variables. `LOKI_OIDC_ISSUER`, `LOKI_OIDC_CLIENT_ID` and `LOKI_OIDC_AUDIENCE` enable nothing.


## Budget Control (v5.37.0)

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_BUDGET_LIMIT` | - | Maximum cost in USD (e.g., `5.00`). Session stops when exceeded |

---

## SDLC Phases

Removed with the legacy loop: nothing reads `LOKI_PHASE_UNIT_TESTS`, `LOKI_PHASE_API_TESTS`, `LOKI_PHASE_E2E_TESTS`, `LOKI_PHASE_SECURITY`, `LOKI_PHASE_INTEGRATION`, `LOKI_PHASE_CODE_REVIEW`, `LOKI_PHASE_WEB_RESEARCH`, `LOKI_PHASE_PERFORMANCE`, `LOKI_PHASE_ACCESSIBILITY`, `LOKI_PHASE_REGRESSION` or `LOKI_PHASE_UAT`.

---

## Completion & Loop Control

Removed with the legacy loop: `LOKI_COMPLETION_PROMISE` and `LOKI_MAX_ITERATIONS` are ignored (a config file that sets them is told so). A run ends at its verdict.

---

## Completion Council (removed)

`LOKI_COUNCIL_ENABLED`, `LOKI_COUNCIL_SIZE`, `LOKI_COUNCIL_THRESHOLD`, `LOKI_COUNCIL_CHECK_INTERVAL`, `LOKI_COUNCIL_MIN_ITERATIONS` and `LOKI_COUNCIL_STAGNATION_LIMIT` configured the completion council of the legacy loop, which was removed in 11.232.0. Nothing acts on them now. A config file that still sets them (or `completion.council.*` in loki.yaml) is accepted: `loki config validate` prints one line saying the key is ignored. See [[Completion Council]].

---

## Proof of Run (removed)

`LOKI_PROOF`, `LOKI_PROOF_PUBLIC_URL` and `LOKI_HOSTED_ENDPOINT` configured the proof pages (`.loki/proofs/<id>/`) of the legacy loop and `loki proof share --hosted`. A Loki 10 run writes no proof page and nothing reads these names. Every run seals a signed receipt at `.loki/runs/<run id>/receipt.json`; see `loki receipt --help`.

---

## Model Selection & Routing

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_ALLOW_HAIKU` | `false` | Enable Haiku for fast tier |
| `LOKI_CLAUDE_TASK_BUDGET` | unset | Positive token count passed to the Agent SDK as `taskBudget {total}` (advisory countdown across the agentic loop; `LOKI_BUDGET_LIMIT` still enforces spend) |

---

## Parallel Workflows

Removed with the legacy loop: nothing reads `LOKI_PARALLEL_MODE`, `LOKI_MAX_WORKTREES`, `LOKI_MAX_PARALLEL_SESSIONS`, `LOKI_PARALLEL_TESTING`, `LOKI_PARALLEL_DOCS`, `LOKI_PARALLEL_BLOG` or `LOKI_AUTO_MERGE`. To work several issues at once: `loki start owner/repo --label L --parallel K`.

---

## Complexity Tier

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_COMPLEXITY` | unset (`standard`) | simple, standard, complex; used when choosing Claude effort and model flags |

---

## GitHub Integration

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_GITHUB_ACCESS` | unset | `repo` refuses a run when the sign-in is known to reach beyond the repository, or its reach cannot be read; a fine-grained token states none and is not refused |

The variables below belonged to the removed legacy loop. `loki github status` still prints some of them; a `loki start` run does not act on them. A config file that sets one is told it is ignored.

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_GITHUB_IMPORT` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_PR` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_SYNC` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_REPO` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_LABELS` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_MILESTONE` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_ASSIGNEE` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_LIMIT` | - | Not read (removed legacy loop) |
| `LOKI_GITHUB_PR_LABEL` | - | Not read (removed legacy loop) |

---

## Notifications

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_SLACK_WEBHOOK_URL` | - | Slack incoming webhook URL |
| `LOKI_NOTIFY_DESKTOP` | on in a terminal | `0` turns off the notice on your own screen |
| `LOKI_WEBHOOK_URL` | - | Generic webhook URL |
| `LOKI_WEBHOOK_SECRET` | - | HMAC-SHA256 key for the `X-Loki-Signature: sha256=<hex>` header (receivers recompute it over the raw body); without it nothing is sent |

**Example - Slack notifications:**
```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/services/T00/B00/xxx"
```

---

## Usage Examples

### Minimal Setup (Individual)
```bash
# Just start - defaults work great
loki start ./my-prd.md
```

### Development Setup
```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/..."
export LOKI_BUDGET_LIMIT=10.00
```

### TLS/HTTPS Setup
`--tls-cert` and `--tls-key` are refused. On a non-loopback bind (`LOKI_CONTROL_HOST` plus `LOKI_CONTROL_TOKEN`) the Control Plane serves https when `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` name a certificate and its key; a TLS proxy in front of it is the alternative.

### Enterprise Setup (Token Auth)
```bash
# The Control Plane checks one owner token
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
# Optional, off by default: organisations, roles and scoped API tokens (docs/authorization.md)
# export LOKI_TENANCY=0
export LOKI_ISOLATION=worktree,container   # sessions and checks run in containers
```

Sign-in through an identity provider is set with `loki enterprise sign-in`, not here.

### CI/CD Setup
```bash
export LOKI_CONTROL=0
export LOKI_BUDGET_LIMIT=10.00
```

### Monitoring Setup (v5.38.0)
```bash
# Prometheus scraping
# Point Prometheus at the Control Plane: http://127.0.0.1:47821/v1/metrics, with the token in ~/.loki/control/token as its bearer token

# Budget limit
export LOKI_BUDGET_LIMIT=10.00
```
