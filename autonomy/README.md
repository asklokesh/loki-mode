# autonomy/

The bash side of the `loki` command and the scripts it calls. The program a person runs is `bin/loki`, which hands each command to the TypeScript program in `loki-ts/` (Bun) or to `autonomy/loki`.

- `loki`: the commands that still run in bash. Help, doctor, start and status are generated or run from the registry in `loki-ts/src/cli/registry.ts`.
- `route.sh`: the one place that decides how a `start` is routed.
- `lib/`: helpers the scripts source (config mapping, telemetry, secret scans).
- `quickstart.sh`, `setup-wizard.sh`, `sandbox.sh`, `grill.sh`, `provider-offer.sh`: the guided and isolated runs.

To use Loki, start at the [first-hour page](../docs/QUICKSTART.md); the guide is [docs/v10/GUIDE.md](../docs/v10/GUIDE.md).
