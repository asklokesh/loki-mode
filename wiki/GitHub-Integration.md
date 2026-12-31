# GitHub Integration

> Removed engine: this page documents the legacy engine (`run.sh`), which was removed after 11.231.0. It is kept as history only; nothing here runs now. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Use GitHub issues as specs and automate PR creation.

---

## Overview

Loki Mode integrates with GitHub to:

- Use issues as specs (converted to PRD markdown internally)
- Create pull requests automatically
- Sync task status with issues
- Notify on completion

---

## Prerequisites

Install and authenticate GitHub CLI:

```bash
# Install gh
brew install gh

# Authenticate
gh auth login
```

---

## Run an Issue

```bash
loki start owner/repo#123
loki start https://github.com/owner/repo/issues/123
loki start 123                       # an issue of this checkout's GitHub repository
loki start owner/repo#123 --dry-run  # preview; nothing runs
loki start owner/repo --label bug    # every open issue with the label
```

The pull request that comes out of the run links the issue.

---

## Automatic PR Creation

When a session completes, Loki Mode can create a PR:

```bash
# Create a PR on completion
export LOKI_GITHUB_PR=true

# Start session
loki start ./prd.md
```

### PR Format

Generated PRs include:

- Summary of changes
- Link to original issue
- Test results
- Closes issue reference

```markdown
## Summary
Implements feature requested in #123.

## Changes
- Added authentication module
- Updated API endpoints
- Added tests

## Test Results
- Unit tests: 45 passing
- Integration tests: 12 passing

Closes #123
```

---

## Notifications

Sync status back to the source issue as comments:

```bash
export LOKI_GITHUB_SYNC=true

# Webhook for status updates
export LOKI_WEBHOOK_URL="https://your-webhook.com/github"
```

---

## Configuration

### Environment Variables

| Variable | Description |
|----------|-------------|
| `LOKI_GITHUB_IMPORT` | Import open issues as tasks on start |
| `LOKI_GITHUB_SYNC` | Post status updates as issue comments |
| `LOKI_GITHUB_PR` | Create a PR on completion |
| `GITHUB_TOKEN` | GitHub API token (uses gh auth if not set) |

### Config File

```yaml
# .loki/config.yaml
github:
  import: true
  sync: true
  pr: true
  pr_label: loki-mode
```

---

## Troubleshooting

### Authentication Failed

```bash
# Re-authenticate
gh auth login

# Verify
gh auth status
```

### Repository Not Found

```bash
# Name the repository explicitly
loki start owner/repo#123

# Or set remote
git remote set-url origin https://github.com/owner/repo.git
```

### Rate Limiting

GitHub API has rate limits. If you hit them:

```bash
# Check rate limit
gh api rate_limit

# Use token for higher limits
export GITHUB_TOKEN=ghp_xxx
```

---

## See Also

- [[CLI Reference]] - GitHub commands
- [[Notifications]] - Notification setup
- [[Use Cases]] - GitHub workflow examples
