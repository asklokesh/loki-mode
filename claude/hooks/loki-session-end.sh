#!/usr/bin/env bash
# The SessionEnd hook that stored Claude Code transcripts is removed with the Python memory engine.
# This file stays, and does nothing, because an older `loki memory enable-hook` wrote its path into
# ~/.claude/settings.json: a missing file would fail every /clear there. Delete that SessionEnd entry
# to be rid of it. The MCP tool loki_memory_capture_session_summary stores a session.
exit 0
