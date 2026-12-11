# Troubleshooting

> Removed engine: this page documents the legacy engine (`autonomy/run.sh`), which was removed after 11.231.0. It is kept as history only; nothing here runs now. For the current Loki 10 commands (`loki "<task>"`, `loki owner/repo#N`, `loki backlog`, `loki verify`) see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

Common issues and solutions.

---

## Installation Issues

### Command Not Found: loki

**Symptom:**
```bash
loki --version
# zsh: command not found: loki
```

**Solutions:**

1. **npm global path not in PATH:**
   ```bash
   # Add to ~/.zshrc or ~/.bashrc
   export PATH="$PATH:$(npm config get prefix)/bin"
   source ~/.zshrc
   ```

2. **Reinstall:**
   ```bash
   npm install -g loki-mode
   ```

3. **Use npx:**
   ```bash
   npx loki-mode --version
   ```

### Permission Denied

**Symptom:**
```bash
npm install -g loki-mode
# EACCES: permission denied
```

**Solution:**
```bash
# Fix npm permissions
mkdir -p ~/.npm-global
npm config set prefix '~/.npm-global'
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.zshrc
source ~/.zshrc
npm install -g loki-mode
```

---

## Session Issues

### Session Won't Start

**Symptom:**
```bash
loki start ./prd.md
# Error: Claude CLI not found
```

**Solutions:**

1. **Install Claude CLI:**
   ```bash
   npm install -g @anthropic-ai/claude-code
   claude auth login
   ```

2. **Check provider:**
   ```bash
   loki provider show
   loki provider info claude
   ```

### Max Retries Exceeded

**Symptom:**
```
Max retries (50) exceeded. Stopping.
```

**Solutions:**

1. **Reset retry count:**
   ```bash
   loki reset retries
   ```

2. **Increase limit:**
   ```bash
   export LOKI_MAX_RETRIES=100
   ```

3. **Check for persistent errors in logs:**
   ```bash
   loki logs | grep -i error
   ```

### Session Stuck

**Symptom:** Session not progressing.

**Solutions:**

1. **Check status:**
   ```bash
   loki status
   ```

2. **View logs:**
   ```bash
   loki logs -f
   ```

3. **Force stop and restart:**
   ```bash
   loki stop
   loki reset all
   loki start ./prd.md
   ```

### Rate Limited

**Symptom:**
```
Rate limit detected! Waiting...
```

**Solution:** This is normal. Loki automatically waits and retries. To reduce rate limits:

```bash
# Reduce parallel agents
export LOKI_MAX_PARALLEL_AGENTS=5

# Disable fast tier
export LOKI_ALLOW_HAIKU=false
```

---

## Dashboard Issues

### Dashboard Won't Start

**Symptom:**
```bash
loki dashboard start
# Error: Port 47821 already in use
```

**Solutions:**

1. **Use different port:**
   ```bash
   loki dashboard start --port 8080
   ```

2. **Stop the running dashboard:**
   ```bash
   loki dashboard stop
   ```

### The Dashboard (Control Plane) Is Down

`loki start` brings the dashboard up and its server restarts itself after a crash, so a dashboard that stays down has a reason on record:

```bash
loki control status
# loki control: stopped by you (cli) at <time>; the next `loki start` brings it back, or start it now: loki dashboard
# loki control: down: stopped after 5 restarts in 10 minutes (last exit 1) at <time>; see ~/.loki/control/serve.log; start it: loki dashboard
```

1. **Stopped by you:** a stop is kept on purpose (`~/.loki/control/service.json`). Run `loki dashboard` to start it again.
2. **Gave up after restarts:** read the last lines of `~/.loki/control/serve.log` for the server's own error, fix it, then run `loki dashboard`.
3. **Nothing recorded:** after a reboot nothing starts it before the next `loki start` or `loki dashboard`.
4. **Off on purpose:** `LOKI_CONTROL=0` turns it off; `LOKI_CONTROL_AUTOSTART=0` keeps `loki start` from starting it.

### Dashboard Not Loading

**Symptom:** Browser shows blank page or connection refused.

**Solutions:**

1. **Check if running:**
   ```bash
   loki dashboard status
   ```

2. **Check URL:**
   ```bash
   loki dashboard url
   # Open the URL in browser
   ```

3. **Restart:**
   ```bash
   loki dashboard stop
   loki dashboard start
   ```

---

## API Issues

### API Authentication Failed

**Symptom:**
```
401 Unauthorized
```

**Solutions:**

1. **Send the owner token:** with `LOKI_CONTROL_TOKEN` set on the Control Plane, every `/v1/*` request needs it:
   ```bash
   curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" http://localhost:47821/v1/runs
   ```

2. **With `LOKI_TENANCY=1`:** a scoped token made with `loki enterprise token create` also works for the routes its scopes allow (`docs/authorization.md`). Tokens from `loki enterprise token generate` without `LOKI_TENANCY=1` authenticate nothing.

### API Connection Refused

**Symptom:**
```
curl: (7) Failed to connect to localhost port 47821
```

**Solutions:**

1. **Start API server:**
   ```bash
   loki serve
   # or
   loki api start
   ```

2. **Check status:**
   ```bash
   loki api status
   ```

---

## Notification Issues

### Notifications Not Sending

**Symptom:** No Slack/Discord messages appearing.

**Solutions:**

1. **Check configuration:**
   ```bash
   loki notify status
   ```

2. **Test manually:**
   ```bash
   loki notify test "Test message"
   ```

3. **Verify webhook URL:**
   ```bash
   echo $LOKI_SLACK_WEBHOOK
   ```

4. **Check webhook is active** in Slack/Discord settings.

### Wrong Channel

**Solution:**
```bash
export LOKI_NOTIFY_CHANNELS=slack  # Only Slack
loki notify test
```

---

## Provider Issues

### Wrong Provider

**Symptom:** Using opencode when Claude expected.

**Solution:**
```bash
loki provider show
loki provider set claude
```

### Provider Not Installed

**Symptom:**
```
Error: Provider 'opencode' not installed
```

**Solution:**
```bash
# Install the missing CLI
npm install -g opencode-ai
opencode auth login
```

### Removed Provider

**Symptom:** `loki: provider 'codex' is no longer supported. ...` and exit code 2.

**Solution:** codex, cline, aider and gemini were removed. Use `--provider claude`
or `--provider opencode` (opencode reaches OpenRouter models with
`OPENROUTER_API_KEY`), or unset `LOKI_PROVIDER`:
```bash
unset LOKI_PROVIDER
loki provider set claude
```

---

## Memory/Learning Issues

### Learnings Not Saving

**Symptom:** `loki memory list` shows no entries.

**Solutions:**

1. **Check directory exists:**
   ```bash
   ls -la ~/.loki/learnings/
   ```

2. **Ensure session completed** (learnings extracted at end).

3. **Check CONTINUITY.md** has patterns section.

### Duplicate Learnings

**Solution:** Duplicates are automatically filtered by MD5 hash. If seeing duplicates:

```bash
# Clear and let re-extract
loki memory clear patterns
```

---

## Enterprise Issues

### Token Not Working

**Solutions:**

1. **Check token not revoked:**
   ```bash
   loki enterprise token list --all
   ```

2. **Check expiration:**
   ```bash
   loki enterprise token list
   ```

3. **Replace it (`LOKI_TENANCY=1`):**
   ```bash
   loki enterprise token revoke old-token --org acme
   loki enterprise token create new-token --org acme --role viewer
   ```

### Audit Logs Missing

`~/.loki/dashboard/audit/` is no longer written: that log belonged to the removed Python dashboard server, and `LOKI_ENTERPRISE_AUDIT` no longer exists. The records now are:

1. **A run's event log and receipt:**
   ```bash
   ls .loki/runs/<run id>/      # events.jsonl and receipt.json
   loki verify <run id>
   ```
   No receipt means the run did not reach its seal stage.

2. **Actions taken through the Control Plane:**
   ```bash
   curl -H "Authorization: Bearer $LOKI_CONTROL_TOKEN" "http://127.0.0.1:47821/v1/audit?limit=20"
   ```
   A `loki start` on a laptop is not in this table. Without `LOKI_TENANCY=1` every row's actor is `local`.

See [[Audit Logging]].

---

## Performance Issues

### Slow Execution

**Solutions:**

1. **Enable parallel mode:**
   ```bash
   export LOKI_PARALLEL_MODE=true
   ```

2. **Use simpler complexity:**
   ```bash
   export LOKI_COMPLEXITY=simple
   ```

3. **Disable unnecessary phases:**
   ```bash
   export LOKI_PHASE_E2E_TESTS=false
   export LOKI_PHASE_PERFORMANCE=false
   ```

### High Memory Usage

**Solutions:**

1. **Reduce parallel agents:**
   ```bash
   export LOKI_MAX_PARALLEL_AGENTS=3
   ```

2. **Enable context compaction:**
   ```bash
   # Already enabled by default
   ```

3. **Use Docker sandbox** for isolation.

---

## Getting Help

### Collect Debug Info

```bash
# Version info
loki --version
claude --version

# Current config
loki config show

# Recent logs
loki logs -n 100 > loki-debug.log

# Provider info
loki provider list
loki provider info claude
```

### Report Issue

Include:
1. Loki Mode version
2. Provider and version
3. OS and version
4. Error message
5. Steps to reproduce
6. Debug logs

[Open Issue](https://github.com/asklokesh/loki-mode/issues/new)
