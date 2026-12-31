#!/usr/bin/env bash
# Poll loki status and output structured progress for OpenClaw channel routing
# Usage: poll-status.sh [workdir]
#
# Prints the loki status --json object unchanged, or an error object when loki status fails.

set -euo pipefail

WORKDIR="${1:-.}"
cd "$WORKDIR" || { echo '{"error": "Cannot access workdir: '"$WORKDIR"'"}'; exit 1; }

if ! STATUS_JSON=$(loki status --json 2>/dev/null); then
    echo '{"error": "loki status failed", "suggestion": "Is loki installed and on PATH?"}'
    exit 1
fi

printf '%s\n' "$STATUS_JSON"
