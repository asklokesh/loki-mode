# GitHub Integration

Give Loki a GitHub issue and it opens a pull request. The classic engine's `loki issue`, `loki import` and `LOKI_GITHUB_*` import and sync settings were removed; the commands below are the current ones.

## Prerequisites

Install the [GitHub CLI](https://cli.github.com/) and sign in:

```bash
brew install gh     # or your system's package manager
gh auth login
```

## One issue

Run from a checkout of the repository:

```bash
loki start owner/repo#123
loki start https://github.com/owner/repo/issues/123
loki start 123                        # an issue of this checkout's repository
loki start owner/repo#123 --dry-run   # check the flags and preflight, start nothing
loki start owner/repo#123 --no-pr     # keep the result on a local branch
```

A run opens a pull request by default.

## Several issues

```bash
loki start owner/repo --label bug --parallel 2
loki backlog owner/repo --label bug --dry-run   # list each issue's triage, launch nothing
loki backlog owner/repo --issues 1,2,3
```

## Pull requests and the repository

```bash
loki verify-pr owner/repo#45      # check any pull request in a container (needs Docker), no model call
loki github status
loki github setup --dry-run       # label an issue, get a pull request: show what would be written
loki github publish               # push to GitHub and set a loki/receipt commit status
```

## Troubleshooting

```bash
gh auth status                    # signed in?
git remote get-url origin         # is this the repository you meant?
gh api rate_limit                 # GitHub rate limits
export GITHUB_TOKEN=ghp_xxx       # a token in place of gh's sign-in
```

## See Also

- [[CLI Reference]] - Command reference
- [[Notifications]] - Notification setup
