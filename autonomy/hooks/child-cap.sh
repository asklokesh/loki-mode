#!/bin/sh
# The PreToolUse hook that refuses a child session past the cap a person set (LOKI_MAX_CHILD_SESSIONS), for a session of the Claude Code CLI
# (loki-ts/src/runner/providers.ts hostGuardSettingsJson); the Agent SDK route counts in its own process (host_guard.ts createChildCapHook).
# New file: a CLI hook is a command, and the Bash guard beside it answers for another tool. Args: the cap, the file that holds one byte a child.
cat > /dev/null
printf x >> "$2" || exit 0
n="$(wc -c < "$2" | tr -d ' ')"
[ "$n" -gt "$1" ] || exit 0
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"LOKI_MAX_CHILD_SESSIONS: this session may start %s child session(s), and it has. Do the rest here."}}\n' "$1"
