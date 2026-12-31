# Use Cases

Common ways to use the current engine. Every run works in its own git worktree and branch, so your checkout is not touched, and seals a receipt under `.loki/runs/<run id>/`.

## Build from a spec

Write what you want in a Markdown file (`todo-app.md`):

```markdown
# Todo Application

## Requirements
- [ ] Add, edit and delete todos
- [ ] Mark as complete and filter by status
- [ ] Persist in localStorage
```

```bash
loki start todo-app.md --dry-run    # check the setup; starts nothing
loki start todo-app.md
loki status --follow                # watch it; loki logs shows the output
```

## Fix a bug from a GitHub issue

```bash
loki start https://github.com/myorg/myapp/issues/42
```

See [[GitHub Integration]].

## A small task in words

```bash
loki quick "add unit tests for the login form"
```

## Work through a backlog

```bash
loki backlog owner/repo --label bug --dry-run
loki backlog owner/repo --label bug --concurrency 2
```

## Cap what a run may spend

```bash
loki start todo-app.md --budget 5.00
```

## Check a change before merging

```bash
loki verify main       # verify the branch against main
loki receipt list
```

## Confirm the plan before the build

```bash
LOKI_CONFIRM=1 loki start owner/repo#123    # on a terminal
```

## Audit export

```bash
# Every run receipt whose head commit is in a range (use two tags of your repository)
loki receipt bundle --audit v1.4.0..v1.5.0 --out monthly-audit.tgz

# Actions taken through the Hub (page with next_cursor for more than 200)
curl -s -H "Authorization: Bearer $(cat ~/.loki/control/token)" \
  "http://127.0.0.1:47821/v1/audit?since=2026-11-01&until=2026-12-01&limit=200" > hub-actions.json
```

## Notices

```bash
export LOKI_SLACK_WEBHOOK_URL="https://hooks.slack.com/services/T00/B00/xxx"
loki control notify test
```

A run then sends a notice when it asks a question, is blocked, opens a pull request or finishes. See [[Notifications]].

## Several repositories

```bash
loki projects add ~/services/api-gateway    # the folder must exist
loki projects discover
loki projects list
```

## See Also

- [[Getting Started]]
- [[CLI Reference]]
- [[Enterprise Features]]
