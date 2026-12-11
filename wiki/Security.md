# Security

Security best practices and features in Loki Mode.

---

## Overview

Loki Mode is designed with security in mind:

- **Local execution** - All processing happens locally
- **No data exfiltration** - Code stays on your machine
- **Provider-based auth** - Uses provider's authentication
- **Optional isolation** - Docker sandbox for untrusted code

---

## Security Hardening (v5.25.0 - v5.38.0)

The following security fixes were applied in v5.25.0 - v5.38.0:

| Vulnerability | Fix | Details |
|---------------|-----|---------|
| **Path Traversal** | Input sanitization | API endpoints now validate and reject path components containing `..` or absolute paths to prevent directory traversal attacks |
| **Cross-Site Scripting (XSS)** | Output encoding | Dashboard frontend escapes all user-supplied content before rendering into the DOM |
| **Python Code Injection** | Input validation | Server-side endpoints that accept user input validate against injection patterns before processing |
| **Memory Leak** | Resource cleanup | Fixed a memory leak in the SSE (Server-Sent Events) endpoint where client disconnections were not properly releasing resources |
| **Signal Blocking** | Signal handler hardening | Signal handlers (SIGTERM, SIGINT) are now properly configured to prevent signal blocking during critical shutdown operations |
| **Unrestricted CORS** | Configurable origins | CORS is now configurable via the `LOKI_DASHBOARD_CORS` environment variable. Default is localhost-only (`http://localhost:57374,http://127.0.0.1:57374`) |
| **WebSocket Auth Gap** | Token query param | WS /ws endpoint requires auth token when enterprise/OIDC enabled |
| **SETUID/SETGID Caps** | Capability removal | Docker sandbox no longer grants SETUID/SETGID capabilities |
| **CORS Wildcard** | Runtime warning | Warning logged when LOKI_DASHBOARD_CORS=* (overly permissive) |
| **Log Tampering** | Chain hashing | SHA-256 hash chain on audit entries, verify_log_integrity() |
| **Shell Injection** | Input validation | Budget limit check uses numeric validation + sys.argv passing |

### Configuring CORS

`LOKI_DASHBOARD_CORS` belonged to the removed classic dashboard server (#677) and is not read any more. The Control Plane (default port 47821) sets no CORS headers; it listens on 127.0.0.1 unless `LOKI_CONTROL_HOST` and `LOKI_CONTROL_TOKEN` are set. The table above records fixes made to the removed server.

---

## Data Privacy

### What Gets Sent to AI Providers

| Data | Sent | Notes |
|------|------|-------|
| Your code | Yes | Sent to AI provider for analysis |
| Spec content (PRD/issue/YAML) | Yes | Required for task understanding |
| Learnings | No | Stored locally only |
| API keys | No | Never logged or transmitted |
| Credentials | No | Should be in .env (gitignored) |

### Local-Only Data

The following stays on your machine:

- `.loki/` - Session state, logs, queues
- `~/.loki/` - Global learnings and settings
- `~/.config/loki-mode/` - User configuration

---

## Authentication

### Provider Authentication

Loki Mode uses your existing CLI authentication:

```bash
# Claude
claude auth login

# opencode (OpenRouter and other model providers)
opencode auth login
```

Credentials are managed by the provider CLIs, not Loki Mode.

### Enterprise Token Authentication

The Control Plane checks one owner token, `LOKI_CONTROL_TOKEN`: with it set, every `/v1/*` request needs `Authorization: Bearer <token>`.

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"
loki control serve
curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" http://localhost:47821/v1/runs
```

Without `LOKI_TENANCY=1`, `loki enterprise token generate` writes `~/.loki/dashboard/tokens.json`, which no server reads since the classic dashboard server was removed (#677).

### Roles and scoped tokens (`LOKI_TENANCY=1`, off by default)

With `LOKI_TENANCY=1` on the Control Plane, organisations have members with a role (`owner`, `admin`, `member`, `viewer`) and scoped API tokens:

```bash
export LOKI_TENANCY=1
loki enterprise token create dash-bot --org acme --role viewer
```

A scoped token can read its organisation's runs and answer a blocked question; it cannot ship runs (ingest needs the owner token), and per-organisation runner tokens are not built. Per-team permissions and OIDC login are not implemented. See `docs/authorization.md`.

------|-------------|
| `admin` | Full access (all scopes) |
| `operator` | Session control, read/write |
| `viewer` | Read-only |

```bash
loki enterprise token generate viewer-bot --scopes read --expires 30
```

---

## Secrets Management

### Environment Variables

Never commit secrets to version control:

```bash
# Create .env file
cat > .env << 'EOF'
ANTHROPIC_API_KEY=sk-ant-xxx
LOKI_SLACK_WEBHOOK=https://hooks.slack.com/xxx
EOF

# Add to .gitignore
echo ".env" >> .gitignore
```

### Webhook Security

Webhook URLs should be stored in environment variables:

```bash
# Secure storage
export LOKI_SLACK_WEBHOOK="$(<~/.secrets/slack-webhook)"
export LOKI_DISCORD_WEBHOOK="$(<~/.secrets/discord-webhook)"
```

---

## Sandbox Mode

For untrusted code or CI/CD, use Docker sandbox:

```bash
# Enable sandbox
export LOKI_SANDBOX_MODE=true

# Or use CLI flag
loki start ./prd.md --sandbox
```

### Sandbox Features

| Feature | Description |
|---------|-------------|
| Network isolation | Optional network restrictions |
| Filesystem limits | Mounted directories only |
| Resource limits | CPU and memory caps |
| No host access | Cannot access host system |

### Sandbox Configuration

```yaml
# .loki/config.yaml
sandbox:
  enabled: true
  network: false
  memory_limit: "4g"
  cpu_limit: "2"
  mounts:
    - "./:/workspace:rw"
    - "~/.npm:/root/.npm:ro"
```

---

## Audit Logging

Nothing to enable. Loki keeps three records:

| Record | Where | Integrity |
|--------|-------|-----------|
| Run event log | `.loki/runs/<run id>/events.jsonl`, append-only, written only by the run's supervisor | bound into the receipt by `events_sha256` |
| Receipt | `.loki/runs/<run id>/receipt.json`, sealed at the end of the run | signed with an Ed25519 key (`LOKI_RECEIPT_SIGNING_KEY`, `LOKI_RECEIPT_SIGNING_KEY_FILE`, else `~/.loki/keys/receipt-ed25519.pem` generated on first use) |
| Hub actions | the Control Plane's `actions` table, `GET /v1/audit` (owner token) | none beyond the database; the writer never stores secrets |

```bash
loki verify <run id>     # signature, event log hash, seq continuity, no tamper.detected event
loki receipt key         # public key to verify on another machine: loki verify --pubkey <file>
```

The receipt key normally lives on the machine that ran the run, so a receipt
shows the log was not changed after the seal by someone without that key; it
does not protect against someone who controls that machine. Lines appended to
the event log after the seal are not covered. See
`docs/AUDIT-CHAIN-THREAT-MODEL.md`.

Gaps: there is no syslog, file or SIEM export of the Hub `actions` rows other
than paging `GET /v1/audit`, no retention setting for them, and no streaming.
Actions outside the Hub (a `loki start` on a laptop) are recorded only in the
run's event log and receipt. Full details: [[Audit Logging]].

Removed: the hash-chained dashboard audit log under `~/.loki/dashboard/audit/`,
its syslog forwarding, `loki enterprise audit`, and `LOKI_ENTERPRISE_AUDIT` /
`LOKI_AUDIT_SYSLOG_*`. Nothing has written that log since the Python dashboard
server was removed; `python3 dashboard/audit.py verify <dir>` still checks one
an older install left.

---

## Best Practices

### For Individual Developers

1. **Use .gitignore** - Never commit `.env`, `.loki/`, credentials
2. **Review specs** - Check spec content (PRDs, issue bodies, YAML briefs) before sharing
3. **Update regularly** - Keep Loki Mode and provider CLIs updated
4. **Use strong tokens** - Generate unique tokens for each use case

### For Teams

1. **Keep run records** - Keep `.loki/runs/` and check runs with `loki verify`
2. **Use sandbox** - Isolate execution in shared environments
3. **Rotate tokens** - Set expiration on API tokens
4. **Review learnings** - Check cross-project learnings before sharing

### For Enterprises

1. **Enable all enterprise features**:
   ```bash
   export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # owner token for the Control Plane
   export LOKI_SANDBOX_MODE=true
   ```

2. **Use token scopes** - Limit token permissions
3. **Centralize logging** - Ship `.loki/runs/*/events.jsonl` and paged `GET /v1/audit` output with your own log shipper (Loki has no SIEM forwarding)
4. **Network policies** - Restrict outbound connections in sandbox

---

## Sensitive Files

These files contain sensitive data and should be protected:

| File | Content | Protection |
|------|---------|------------|
| `.env` | API keys, webhooks | gitignore, chmod 600 |
| `~/.loki/dashboard/tokens.json` | API tokens (hashed) | chmod 600 |
| `~/.loki/learnings/*.jsonl` | Project patterns | Review before sharing |
| `.loki/logs/*.log` | Session logs | May contain code snippets |
| `.loki/runs/<run id>/events.jsonl` | Run event log | What the run did; review before sharing |
| `~/.loki/keys/receipt-ed25519.pem` | Receipt signing private key | chmod 600 (Loki sets it), directory 700 |

---

## Reporting Vulnerabilities

If you discover a security vulnerability:

1. **Do not** open a public GitHub issue
2. Email security concerns to the maintainers
3. Include steps to reproduce
4. Allow time for a fix before disclosure

---

## See Also

- [[Enterprise Features]] - Enterprise security features
- [[Sandbox Mode]] - Docker isolation
- [[Audit Logging]] - Compliance logging
- [[Configuration]] - Security configuration options
