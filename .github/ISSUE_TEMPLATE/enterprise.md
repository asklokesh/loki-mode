---
name: Enterprise Issue
about: Report issues with enterprise features (OTEL, roles and tokens, audit, policies, integrations)
title: "[Enterprise] "
labels: enterprise
assignees: ''
---

## Enterprise Feature

Which enterprise feature is affected?

- [ ] Organisations, roles and API tokens (LOKI_TENANCY)
- [ ] OTEL / Observability
- [ ] Policy Engine
- [ ] Audit Trail
- [ ] Jira Integration
- [ ] Linear Integration
- [ ] Slack Integration
- [ ] Teams Integration
- [ ] GitHub Actions Integration
- [ ] Control Plane (Hub) API
- [ ] MCP Server
- [ ] A2A Protocol
- [ ] Python SDK (`loki-mode-sdk`)
- [ ] TypeScript SDK (`loki-mode-sdk`)
- [ ] Other: ___

## Description

Describe the issue. Include error messages, unexpected behavior, or missing functionality.

## Configuration

Which environment variables are set? (redact secrets)

```bash
LOKI_TENANCY=
LOKI_CONTROL_TOKEN=(set/unset)
LOKI_RECEIPT_SIGNING_KEY_FILE=(set/unset)
LOKI_TRACE_ENDPOINT=
LOKI_JIRA_URL=
SLACK_BOT_TOKEN=(set/unset)
```

## Steps to Reproduce

1. Set environment variables: `...`
2. Run: `...`
3. Observe: `...`

## Expected Behavior

What you expected to happen.

## Actual Behavior

What actually happened. Include relevant log output.

## Environment

- **OS:** (e.g., macOS 15.3, Ubuntu 24.04)
- **Loki Mode version:** (`loki version`)
- **Node.js version:** (`node --version`)
- **Python version:** (`python3 --version`)
- **Installation method:** (npm, Docker, Homebrew, manual)
- **Dashboard running:** (yes/no, port)

## Logs

Include relevant logs from `.loki/logs/` or dashboard output:

```
Paste log output here
```
