#!/usr/bin/env bash
# Loki Mode PostToolUse Hook - Metrics Tracking
# Tracks tool usage for efficiency metrics (async)

INPUT=$(cat)
TOOL_NAME=$(echo "$INPUT" | python3 -c "import sys,json; print(json.load(sys.stdin).get('tool_name',''))")
CWD=$(echo "$INPUT" | python3 -c "import sys,json; print(json.load(sys.stdin).get('cwd',''))")

# Log to metrics file
LOKI_ROOT="${LOKI_TARGET_DIR:-$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$CWD")}" # RELEASE D4: Loki's folder lives at the repository root, never under the cwd of one tool call (a <crates>/.loki/logs made Cargo read .loki as a workspace member)
METRICS_DIR="$LOKI_ROOT/.loki/metrics"
mkdir -p "$METRICS_DIR"

TIMESTAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
tool_escaped=$(printf '%s' "$TOOL_NAME" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()),end="")')
echo "{\"timestamp\":\"$TIMESTAMP\",\"tool\":$tool_escaped,\"event\":\"PostToolUse\"}" >> "$METRICS_DIR/tool-usage.jsonl"

exit 0
