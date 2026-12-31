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

## Pull requests

A run opens a pull request by default. `--no-pr` keeps the result local.

```bash
loki start owner/repo#123            # opens a pull request
loki start ./prd.md --no-pr          # keeps the branch local
```

The `LOKI_GITHUB_*` import, sync and pull request settings belonged to the removed legacy engine: nothing reads them.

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
