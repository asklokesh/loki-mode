#!/usr/bin/env bash
# Format loki status into human-readable progress message
# Reads JSON from stdin (output of poll-status.sh), outputs formatted text
# suitable for posting to Slack, Discord, or web channels.
#
# Usage: ./poll-status.sh /path/to/project | ./format-progress.sh

set -euo pipefail

python3 -c "
import json, sys

try:
    s = json.load(sys.stdin)

    # Check for error
    if 'error' in s:
        print('Loki Mode [ERROR] - ' + s['error'])
        suggestion = s.get('suggestion')
        if suggestion:
            print('Suggestion: ' + suggestion)
        sys.exit(0)

    if 'run_id' in s and s['run_id'] is None:
        print('Loki Mode [NO RUN] - ' + (s.get('hint') or 'no run recorded in this folder'))
        sys.exit(0)

    def known(x):
        return 'unknown' if x is None or x == '' else str(x)

    state = known(s.get('state'))
    result = s.get('result') or {}
    lines = ['Loki Mode [' + state.upper() + '] - run ' + known(s.get('run_id')) + ' | stage: ' + known(s.get('stage'))]
    lines.append('Outcome: ' + known(result.get('label') or s.get('outcome')))

    cost = s.get('usd_so_far')
    elapsed = s.get('elapsed_s')
    cost_str = 'unknown' if cost is None else '\$' + '{:.2f}'.format(cost)
    time_str = 'unknown' if elapsed is None else '{:.0f}'.format(elapsed / 60) + 'm'
    lines.append('Cost: ' + cost_str + ' | Time: ' + time_str)

    for blocker in s.get('blockers') or []:
        lines.append('Blocker: ' + str(blocker))
    if s.get('pr_url'):
        lines.append('PR: ' + s['pr_url'])
    next_say = (result.get('next') or {}).get('say')
    if next_say:
        lines.append('Next: ' + next_say)
    if state in ('stalled', 'failed', 'budget_stopped', 'waiting_for_input'):
        lines.append('WARNING: run is ' + state + ' -- check loki status')

    print('\\n'.join(lines))
except json.JSONDecodeError:
    print('Loki Mode [ERROR] - Failed to parse status JSON')
except Exception as e:
    print('Loki Mode [ERROR] - ' + str(e))
"
