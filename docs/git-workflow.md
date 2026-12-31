# Git Workflow

Branch protection and Git best practices for Loki Mode.

## Overview

Loki Mode includes branch protection features that prevent direct commits to main/master branches and enforce a clean PR-based workflow. This ensures code review, quality gates, and audit trails for all changes made by autonomous agents.

## Configuration

### Options of `loki start`

| Setting | Default | Description |
|---------|---------|-------------|
| `--no-pr` | off | Keep the work on the run's local branch: push nothing and open no pull request |
| `--isolation` or `LOKI_ISOLATION` | `worktree` | Where the run works (see [Where a run works](#where-a-run-works)) |
| `--no-follow` or `pr: { follow: false }` in `loki.yaml` | follows | See [After the pull request opens](#after-the-pull-request-opens) |
| `--base-current` or `LOKI_BASE_CURRENT=1` | off | Build on the branch you are on and open the pull request into that branch |

## Manual Git Workflow

To work by hand, follow these best practices:

### 1. Create Feature Branch

```bash
git checkout -b feature/my-feature
```

### 2. Run Loki Mode

```bash
loki start ./prd.md
```

The run commits on its own `loki/<run id>` branch, not on the branch you created (see [Where a run works](#where-a-run-works)).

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

With a GitHub `origin` and a signed-in GitHub CLI, a run pushes its branch `loki/<run id>` and opens a pull request
when it ends. `--no-pr` turns that off.

## Where a run works

A run works in a git worktree of its own, on its own branch, and your checkout, its index and your uncommitted files stay as they are. The run prints
where the worktree is, removes it once the pull request holds the work, and keeps it, with the reason, otherwise. `loki status`, `loki verify`,
`loki answer` and `loki stop` typed in the checkout find the newest run there. `--isolation checkout` works in the checkout instead.

## When the pull request cannot be opened

The outcome line names the kind of failure, and the signed record beside the receipt (`receipt-publish.json`) keeps it:

| Class | What it means |
| --- | --- |
| policy | the host or the repository refuses it by a rule: a hook, branch protection, pull requests from collaborators only |
| auth | there is no login, or the login may not do it |
| no-diff | the branch holds nothing the base does not |
| rate-limit | the host asked for fewer calls; try later |
| network | the host did not answer, or answered with a server error |
| other | none of these; the host's own words follow |

The finished work is on the run's branch either way: `loki start --resume <run>` publishes it without building it again.

## After the pull request opens

When you type `loki start` at a terminal and it opens a GitHub pull request, the same command goes on following
it until it is merged or closed, for up to 7 days. It prints one line saying so. A fix starts another Loki run,
which costs money: `--max-cost` holds each of those runs, not their sum, and only one works at a time. Ctrl-C or
closing the terminal stops it, with the fix it was working on. After Ctrl-C the command ends with the exit code of the
run itself. `--no-follow`, or `pr: { follow: false }` in `loki.yaml`, turns it off.

It follows only a command you typed yourself and wait for. It does not follow from a script, make, npm or npx, a git
hook, a pipe, the background (`&`) or CI, with `LOKI_NONINTERACTIVE`, `--json`, `--detach` or `--no-pr`,
with `--deploy`, `--workspace`, `--spec`, `--spec-first` or `--dry-run`,
from a start made by the Hub, a queue, a watch or another Loki run, after a run you cancelled or your spend limit
stopped, after `loki resume` or `loki answer`, while Loki delivers the repository, or where a watch on this machine
already covers it. A pull request of `--attempts` 2 or more, one of a split goal that is opened for the whole, and one
from your fork are not followed.

For any other Loki pull request, from any folder:

    loki address owner/repo#N --watch --post

Each pass reads the pull request and, when its head, comments, checks or mergeable state changed, runs
`loki address` in a fresh clone at the pull request head, never in your checkout. A failing check, a review
comment from someone with write access and a conflict with the base each get one Loki run, and a change lands
only when that run's own receipt is VERIFIED. Without `--post` nothing is pushed or posted. It never merges and
never force-pushes, stops a check after 2 verified fixes, and never changes a rule file or a secret-named file on
its own (`LOKI_ADDRESS_RULE_FILES` in [environment-variables.md](environment-variables.md)). It ends when the pull
request is merged or closed, or after 7 days. The hand-off (`.loki/review/HANDOFF.md`) names this command for every
GitHub pull request Loki opens. `loki issues watch owner/repo` does the same for every Loki pull request of a
repository, as a service.

Claude Code's `/ship` and `/steward` watch a pull request from an open terminal session; they do not start in a
headless (`claude -p`) or bypass-permissions session, so Loki cannot start them for you. When a pull request
carries PR Steward's label `claude-pr-steward-watching`, Loki steps aside there, so two agents never push to one
branch.

## Agent Action Audit

There is no per-operation log of the git commands an agent runs. Earlier
versions of this page described `.loki/logs/agent-audit.jsonl` and
`loki audit log`; nothing writes that file any more and the command was
removed. What exists for a run:

- The run's event log, `.loki/runs/<run id>/events.jsonl`, records each stage
  and, when the run opens a pull request, a `pr.opened` event.
- The run's signed receipt, `.loki/runs/<run id>/receipt.json`, records the
  commit the run started from (`base_sha`) and the commit it ended on
  (`head_sha`). `loki verify <run id>` checks it.
- The commits themselves are in git history.

See [Audit Logging](audit-logging.md).

## Git Hooks

A run's commit runs your repository's commit hooks, and a hook that refuses is obeyed (`LOKI_E10_COMMIT_HOOK_BYPASS=1`
commits past it). Loki's own push does not run your `pre-push` hook; the second example guards pushes you make.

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

1. **Review changes before merging**:
```bash
# Check PR diff
gh pr diff 123

# View commits
gh pr view 123 --web
```

2. **Use squash merge** to keep history clean:
```bash
gh pr merge 123 --squash
```

3. **Delete feature branches after merge**:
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

1. Keep each run's `.loki/runs/<run id>/` (event log and signed receipt) and check it with `loki verify`
2. Configure branch protection in repo settings
3. Require approval from CODEOWNERS
4. Enable commit signing (GPG)
5. Retain Git history (no force pushes)

## Integration with GitHub Actions

### Code review on pull requests

Loki no longer ships a pull request review action (removed in the release after 11.178.0). For review on pull requests use Claude Code itself: `anthropics/claude-code-action@v1`, `/code-review --comment` from a terminal, or Code Review on Team and Enterprise plans. A workflow pinned to an older tag (`asklokesh/loki-mode@v5` and the like) keeps working. To turn a labelled issue into a verified pull request in GitHub Actions, see [Triggers without a cloud](v10/GUIDE.md#triggers-without-a-cloud).

## Troubleshooting

### Branch Already Exists

```bash
# List existing Loki branches
git branch -a | grep loki/

# Delete an old run branch
git branch -D loki/RUN_ID

# Or delete remote branch
git push origin --delete loki/RUN_ID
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
git checkout loki/RUN_ID
git fetch origin
git merge origin/main

# Resolve conflicts
git status
# Edit conflicted files
git add .
git commit -m "Resolve merge conflicts"

# Push updated branch
git push origin loki/RUN_ID
```

### Detached HEAD State

```bash
# Check current state
git status

# Return to the run branch
git checkout loki/RUN_ID

# Or create new branch from current commit
git checkout -b my-branch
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

- [Audit Logging](audit-logging.md) - Run event logs, receipts and Hub actions
- [GitHub Integration](../skills/github-integration.md) - Issue import and PR creation
- [Enterprise Features](../wiki/Enterprise-Features.md) - Branch protection setup
- [Contributing](../.github/CONTRIBUTING.md) - Contribution guidelines
