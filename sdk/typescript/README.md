# loki-mode-sdk

TypeScript/JavaScript SDK for [Loki Mode](https://github.com/asklokesh/loki-mode), the autonomous multi-agent development platform.

## Install

```bash
npm install loki-mode-sdk
```

## Quick Start

```typescript
import { AutonomiClient } from 'loki-mode-sdk';

// Defaults: LOKI_CONTROL_URL, else http://127.0.0.1:47821 (LOKI_CONTROL_PORT);
// token: LOKI_CONTROL_TOKEN, else your own (~/.loki/control/token) for the Hub you
// started on this machine.
const client = new AutonomiClient();

// Control Plane status
console.log(await client.getStatus());

// Recent runs
for (const r of await client.listRuns()) {
  console.log(r.id, r.status);
}
```

## API Reference

The SDK talks to the Loki Control Plane (`loki dashboard`, default port 47821).
The routes it calls are frozen: a field they answer with keeps its name and type, and a change that cannot keep that gets a new path beside the old one
([docs/api-runs-v1.md](https://github.com/asklokesh/loki-mode/blob/main/docs/api-runs-v1.md)).
The classic dashboard server on port 57374 was removed.

### Client Methods

- `client.getStatus()` - Control Plane status and version
- `client.listRuns(undefined, status?)` - List runs (`running` or `completed`)
- `client.getRun(runId)` - Run details (`source:run`, or a bare run id)
- `client.getRunTimeline(runId)` - A run's events
- `client.queryAudit()` - The Control Plane's audit log

Projects, tenants, API keys, tasks, `cancelRun`, `replayRun` and
`verifyAudit` have no Control Plane equivalent. Those methods reject with
`NotAvailableOnControlPlaneError` before any request, and the message names
what to use instead.

## Requirements

- Node.js 18+
- Running Loki Mode instance (`npm install -g loki-mode`)

## License

Business Source License 1.1 -- see [LICENSE](../../LICENSE)
