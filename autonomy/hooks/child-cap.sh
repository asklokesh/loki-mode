#!/bin/sh
# The PreToolUse hook that refuses a child session past the cap a person set (LOKI_MAX_CHILD_SESSIONS), for a session of the Claude Code CLI
# (loki-ts/src/runner/providers.ts hostGuardSettingsJson); the Agent SDK route counts in its own process (host_guard.ts createChildCapHook).
# New file: a CLI hook is a command, and the Bash guard beside it answers for another tool. Args: the cap, the path prefix of the slots, one directory a child.
cat > /dev/null
i=0
while [ "$i" -lt "$1" ]; do # mkdir is atomic: two hooks at once never take one slot, and a refusal takes none
    i=$((i + 1))
    [ -d "$2.$i" ] && continue
    mkdir "$2.$i" 2>/dev/null && exit 0
done
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"LOKI_MAX_CHILD_SESSIONS: this session may start %s child session(s), and it has. Do the rest here."}}\n' "$1"
