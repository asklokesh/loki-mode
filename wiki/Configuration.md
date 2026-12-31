# Configuration

Complete guide to configuring Loki Mode.

---

## Configuration Priority

A run reads, highest first: a command-line flag, an environment variable, `loki.yaml` (the repository root, then `~/.loki/loki.yaml`; see [docs/loki.yaml.example](https://github.com/asklokesh/loki-mode/blob/main/docs/loki.yaml.example)), then the built-in default.

The `config.yaml` files described on this page are not read by a `loki start` run: nothing loads them automatically, and `loki start --config <path>` is refused. `loki config` still creates, shows and validates them. Set environment variables or use `loki.yaml` to change a run.

---

## Config File Locations

| Location | Scope | Path |
|----------|-------|------|
| **Project** | Single project | `.loki/config.yaml` |
| **User** | All projects | `~/.config/loki-mode/config.yaml` |

---

## Initialize Configuration

```bash
# Create project config
loki config init

# View current config
loki config show

# Edit config
loki config edit

# Show config path
loki config path

# Check loki.yaml, or a config file you name
loki config validate [FILE]

# The recognised keys and the variable each maps to
loki config schema
```

---

## Complete Configuration Schema

```yaml
#===============================================================================
# Loki Mode Configuration
# Documentation: https://github.com/asklokesh/loki-mode/wiki/Configuration
#===============================================================================

#-------------------------------------------------------------------------------
# Core Settings
#-------------------------------------------------------------------------------
core:
  # Maximum retry attempts before giving up
  max_retries: 50

  # Base wait time between retries (seconds)
  base_wait: 60

  # Maximum wait time for exponential backoff (seconds)
  max_wait: 3600

#-------------------------------------------------------------------------------
# Dashboard Settings
#-------------------------------------------------------------------------------
dashboard:
  # Enable web dashboard
  enabled: true

  # Sets LOKI_DASHBOARD_PORT, the port of the removed classic server; the Control
  # Plane does not use it (its port is --port, default 47821)
  port: 57374

#-------------------------------------------------------------------------------
# Security Settings
#-------------------------------------------------------------------------------
security:
  # SANDBOX-SCOPED: host paths the Docker sandbox may mount writable
  # (empty = all). Does not restrict agent writes inside the workspace.
  allowed_paths: ""

  # Comma-separated command substrings `loki sandbox run` refuses. Unset, the
  # sandbox blocks: rm -rf /, dd if=, mkfs and the bash fork bomb. A value may
  # not contain $ ` | ; & < > ( ) { } [ ] or a backslash (config values are
  # exported to the environment), so a pattern like the fork bomb can only come
  # from that built-in default.
  # blocked_commands: "rm -rf /,dd if=,mkfs"

#-------------------------------------------------------------------------------
# Model Selection & Routing
#-------------------------------------------------------------------------------
model:
  # Model for each tier
  # planning: ""
  # development: ""
  # fast: ""

#-------------------------------------------------------------------------------
# Complexity Tier
#-------------------------------------------------------------------------------
complexity:
  # Complexity tier: auto, simple, standard, complex
  tier: auto

#-------------------------------------------------------------------------------
# Notifications
#-------------------------------------------------------------------------------
notifications:
  # Enable desktop notifications
  enabled: true

```

---

## Configuration Examples

### Minimal (Individual Developer)

```yaml
# .loki/config.yaml
dashboard:
  enabled: true

notifications:
  enabled: true
```

### Startup Team

```yaml
# .loki/config.yaml
core:
  max_retries: 100

notifications:
  enabled: true
```

### Enterprise

```yaml
# .loki/config.yaml
security:
  allowed_paths: "/app/src,/app/tests"

notifications:
  enabled: true
```

No config key sandboxes a run or makes it wait for approval. To isolate a run, use
`loki start --isolation container`.

### CI/CD Pipeline

```yaml
# .loki/config.yaml
core:
  max_retries: 20

dashboard:
  enabled: false

complexity:
  tier: simple

notifications:
  enabled: false
```

---

## Environment Variable Override

Each recognised config key has one environment variable name (the list is
`LOKI_CONFIG_MAP` in `autonomy/lib/config-map.sh`, printed by `loki config schema`).
Settings of the removed legacy loop are not on that list: `loki config validate`
says a file that still holds one is ignoring it. The settings Loki supports are listed in
[docs/environment-variables.md](https://github.com/asklokesh/loki-mode/blob/main/docs/environment-variables.md).

## Output-token compressor (caveman)

Loki integrates [caveman](https://github.com/JuliusBrussee/caveman), an optional
Claude Code skill that compresses the model's OUTPUT tokens only (keeping all
technical substance). It is ACTIVATED on free-form generation and
HARD-SUPPRESSED on trust-gate calls (review verdict, evidence parses), so it does
not change a verdict or completion decision. Claude-provider-only; on opencode
the run is unaffected.

```bash
export LOKI_CAVEMAN=0                 # opt out (default on)
export LOKI_CAVEMAN_LEVEL=full        # lite | full | ultra | wenyan*; unset: lite for planning, else full
```

Savings are output-token-only and bounded; Loki discloses the savings class and
never quotes a dollar figure.

---

## Security Considerations

### File Permissions

Config files with sensitive data should have restricted permissions:

```bash
chmod 600 .loki/config.yaml
```

### Secrets Management

Never commit secrets to version control. Use environment variables for:
- API tokens
- Webhook URLs
- Credentials

```bash
# .env (gitignored)
LOKI_SLACK_WEBHOOK_URL=https://hooks.slack.com/...
LOKI_CONTROL_TOKEN=secret_token
```

```bash
# Load before running
set -a; source .env; set +a
loki start ./prd.md
```

### CORS Configuration

For production deployments, restrict CORS origins:

```bash
# LOKI_DASHBOARD_CORS is no longer read
```

`LOKI_DASHBOARD_CORS` belonged to the removed classic server (#677). The Control Plane sets no CORS headers and listens on 127.0.0.1 unless `LOKI_CONTROL_HOST` and `LOKI_CONTROL_TOKEN` are set. See [[Security]] for details.

### Symlink Protection

The config-file loader refuses a symlinked project-relative file to prevent path traversal.
Absolute paths and paths under your home directory are accepted.
