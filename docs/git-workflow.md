# Git Workflow

Branch protection and Git best practices for Loki Mode.

## Overview

Loki Mode includes branch protection features that prevent direct commits to main/master branches and enforce a clean PR-based workflow. This ensures code review, quality gates, and audit trails for all changes made by autonomous agents.

## Branch Protection

### Enable Branch Protection

```bash
export LOKI_BRANCH_PROTECTION=true
loki start ./prd.md
```

When enabled, Loki Mode automatically:

1. Creates a feature branch: `loki/session-<timestamp>-<pid>`
2. Performs all agent work on the feature branch
3. Creates a PR at session end when `LOKI_AUTO_PR=1` (and GitHub CLI is available)
4. Requires manual review and merge to main

### Feature Branch Naming

Branches are automatically named using this pattern:

```
loki/session-<timestamp>-<pid>
```

Examples:
- `loki/session-20260215-143022-12345`
- `loki/session-20260215-150430-67890`

### Workflow

```
Session Start
    ↓
Create feature branch (loki/session-*)
    ↓
Agent makes changes on feature branch
    ↓
Commit changes to feature branch
    ↓
Session Complete
    ↓
Create PR: feature branch → main
    ↓
Manual Review & Approval
    ↓
Merge to main (squash commit)
    ↓
Delete feature branch
```

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_BRANCH_PROTECTION` | `true` | Run agent work on an auto-created `loki/session-<timestamp>-<pid>` branch |
| `LOKI_AUTO_PR` | off | Set to `1` to push the session branch and open a PR at session end |

## Manual Git Workflow

If branch protection is disabled, follow these best practices:

### 1. Create Feature Branch

```bash
git checkout -b feature/my-feature
```

### 2. Run Loki Mode

```bash
loki start ./prd.md
```

### 3. Review Changes

```bash
git log --oneline
git diff main
```

### 4. Create Pull Request

```bash
# Using GitHub CLI
gh pr create --title "Add my feature" --body "Description"

# Or push and create PR manually
git push origin feature/my-feature
# Then create PR on GitHub.com
```

### 5. Review and Merge

- Request code review from team
- Address feedback
- Merge when approved

## Pull Request Creation

### Automatic PR Creation

When `LOKI_AUTO_PR=1` and GitHub CLI is installed:

```bash
# Loki Mode automatically runs at session end
gh pr create \
  --title "Loki Mode session $(date +%Y-%m-%d)" \
  --body "$(cat .loki/session-summary.md)" \
  --base main \
  --head loki/session-20260215-143022-12345
```

## After the pull request opens

A Loki pull request keeps moving with one command, from any folder:

    loki address owner/repo#N --watch --post

Each pass reads the pull request and, when its head, comments, checks or mergeable state changed, runs
`loki address` in a fresh clone at the pull request head, never in your checkout. A failing check, a review
comment from someone with write access and a conflict with the base each get one Loki run, and a change lands
only when that run's own receipt is VERIFIED. Without `--post` nothing is pushed or posted. It never merges and
never force-pushes, stops a check after 2 verified fixes, and never changes a rule file or a secret-named file on
its own (`LOKI_ADDRESS_RULE_FILES` in [environment-variables.md](environment-variables.md)). It ends when the pull
request is merged or closed, or after 7 days. The hand-off (`.loki/review/HANDOFF.md`) prints this line for every
GitHub pull request Loki opens. `loki issues watch owner/repo` does the same for every Loki pull request of a
repository, as a service.

Claude Code's `/ship` and `/steward` watch a pull request from an open terminal session; they do not start in a
headless (`claude -p`) or bypass-permissions session, so Loki cannot start them for you. When a pull request
carries PR Steward's label `claude-pr-steward-watching`, Loki steps aside there, so two agents never push to one
branch.

## Agent Action Audit

All Git operations performed by agents are logged to `.loki/logs/agent-audit.jsonl`:

```json
{
  "timestamp": "2026-02-15T14:30:00Z",
  "action": "git_commit",
  "agent": "development",
  "branch": "loki/session-20260215-143022-12345",
  "details": {
    "message": "Add authentication module",
    "files_changed": 3,
    "insertions": 150,
    "deletions": 20
  }
}
```

View audit log:

```bash
loki audit log          # most recent entries (optional positional line count)
loki audit log 200

# loki audit log takes a line count, not filter flags. Filter with grep:
loki audit log 500 | grep git_commit
```

## Git Hooks

Loki Mode respects Git hooks:

### Pre-commit Hook

Validate changes before commit:

```bash
#!/bin/bash
# .git/hooks/pre-commit

# Run linter
npm run lint

# Run tests
npm test

# Check for secrets
git diff --cached | grep -E "(API_KEY|SECRET|PASSWORD)" && exit 1

exit 0
```

### Pre-push Hook

Prevent direct pushes to main:

```bash
#!/bin/bash
# .git/hooks/pre-push

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" = "main" ] || [ "$BRANCH" = "master" ]; then
  echo "ERROR: Direct push to $BRANCH is not allowed"
  echo "Please create a feature branch and submit a PR"
  exit 1
fi
```

## Best Practices

### For Loki Mode Sessions

1. **Always enable branch protection in production**:
```bash
export LOKI_BRANCH_PROTECTION=true
```

2. **Review changes before merging**:
```bash
# Check PR diff
gh pr diff 123

# View commits
gh pr view 123 --web
```

3. **Use squash merge** to keep history clean:
```bash
gh pr merge 123 --squash
```

4. **Delete feature branches after merge**:
```bash
gh pr merge 123 --delete-branch
```

### For Development Teams

1. **Require PR reviews** (configure in GitHub repo settings)
2. **Enable status checks** (CI/CD must pass)
3. **Use CODEOWNERS** for automatic reviewers
4. **Enable branch protection rules** in GitHub
5. **Require signed commits** for audit trail

### For Audit Compliance

1. Enable audit logging to track all Git operations
2. Configure branch protection in repo settings
3. Require approval from CODEOWNERS
4. Enable commit signing (GPG)
5. Retain Git history (no force pushes)

## Integration with GitHub Actions

### Automatic PR Creation Workflow

```yaml
# .github/workflows/loki-pr.yml
name: Loki PR Creation
on:
  push:
    branches:
      - 'loki/session-*'

jobs:
  create-pr:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Create Pull Request
        run: |
          gh pr create \
            --title "Loki Mode session $(date +%Y-%m-%d)" \
            --body-file .loki/session-summary.md \
            --base main
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Code review on pull requests

Loki no longer ships a pull request review action (removed in the release after 11.178.0). For review on pull requests use Claude Code itself: `anthropics/claude-code-action@v1`, `/code-review --comment` from a terminal, or Code Review on Team and Enterprise plans. A workflow pinned to an older tag (`asklokesh/loki-mode@v5` and the like) keeps working. To turn a labelled issue into a verified pull request in GitHub Actions, see [Triggers without a cloud](v10/GUIDE.md#triggers-without-a-cloud).

## Troubleshooting

### Branch Already Exists

```bash
# List existing Loki branches
git branch -a | grep loki/session

# Delete old session branch
git branch -D loki/session-20260214-120000-11111

# Or delete remote branch
git push origin --delete loki/session-20260214-120000-11111
```

### PR Creation Fails

```bash
# Check GitHub CLI is installed
gh --version

# Authenticate GitHub CLI
gh auth login

# Check repository permissions
gh repo view

# Manually create PR
gh pr create --title "My PR" --body "Description"
```

### Merge Conflicts

```bash
# Update feature branch with latest main
git checkout loki/session-20260215-143022-12345
git fetch origin
git merge origin/main

# Resolve conflicts
git status
# Edit conflicted files
git add .
git commit -m "Resolve merge conflicts"

# Push updated branch
git push origin loki/session-20260215-143022-12345
```

### Detached HEAD State

```bash
# Check current state
git status

# Return to feature branch
git checkout loki/session-20260215-143022-12345

# Or create new branch from current commit
git checkout -b loki/session-new
```

## Security

### Prevent Secrets in Commits

Use Git hooks or pre-commit framework:

```bash
# Install pre-commit
pip install pre-commit

# .pre-commit-config.yaml
repos:
  - repo: https://github.com/pre-commit/pre-commit-hooks
    hooks:
      - id: detect-private-key
      - id: detect-aws-credentials
  - repo: https://github.com/Yelp/detect-secrets
    hooks:
      - id: detect-secrets
```

### Signed Commits

Require GPG-signed commits:

```bash
# Generate GPG key
gpg --gen-key

# Configure Git to sign commits
git config --global user.signingkey YOUR_KEY_ID
git config --global commit.gpgsign true

# Verify signature
git log --show-signature
```

## See Also

- [Audit Logging](audit-logging.md) - Track Git operations
- [GitHub Integration](../skills/github-integration.md) - Issue import and PR creation
- [Enterprise Features](../wiki/Enterprise-Features.md) - Branch protection setup
- [Contributing](../.github/CONTRIBUTING.md) - Contribution guidelines
