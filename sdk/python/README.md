# loki-mode-sdk

Python SDK for [Loki Mode](https://github.com/asklokesh/loki-mode), the autonomous multi-agent development platform.

## Install

```bash
pip install loki-mode-sdk
```

## Quick Start

```python
from loki_mode_sdk import Client

# Defaults: LOKI_CONTROL_URL, else http://127.0.0.1:47821 (LOKI_CONTROL_PORT);
# token: LOKI_CONTROL_TOKEN, else your own (~/.loki/control/token) for the Hub you
# started on this machine.
client = Client()

# Control Plane status
print(client.get_status())

# Recent runs
for r in client.list_runs():
    print(r.id, r.status)
```

## API Reference

The SDK talks to the Loki Control Plane (`loki dashboard`, default port 47821).
The routes it calls are frozen: a field they answer with keeps its name and type, and a change that cannot keep that gets a new path beside the old one
([docs/api-runs-v1.md](https://github.com/asklokesh/loki-mode/blob/main/docs/api-runs-v1.md)).
The classic dashboard server on port 57374 was removed.

### Client Methods

- `client.get_status()` - Control Plane status and version
- `client.list_runs(status=None)` - List runs (`running` or `completed`)
- `client.get_run(run_id)` - Run details (`source:run`, or a bare run id)
- `client.get_run_timeline(run_id)` - A run's stages and events
- `client.query_audit()` - The Control Plane's audit log
- `EventStream(client).poll_events(run_id, since=None)` - A run's events

Projects, tenants, API keys, sessions, tasks and `cancel_run` /
`replay_run` have no Control Plane equivalent. Those methods raise
`NotAvailableOnControlPlaneError` before any request, and the message names
what to use instead.

## Requirements

- Python 3.10+
- Running Loki Mode instance (`npm install -g loki-mode`)

## License

Business Source License 1.1 -- see [LICENSE](../../LICENSE)
