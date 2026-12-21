# Known issues

Issues in the current release that are known and not yet fixed. Report new ones with `loki crash` or at https://github.com/asklokesh/loki-mode/issues.

## What a container run cannot do yet

A run's sessions and checks are in containers by default. A repository whose tools the image does not have (Go, Rust, Java, Ruby and others), or whose
Python environment was made on another system, runs on your machine instead, and the run's isolation line says so. Build an image with your tools on
`loki-mode:sandbox` and name it in `LOKI_SANDBOX_IMAGE` to change that. A test that needs the network, or a database on your machine, fails in the
container the same way with and without the change; `--isolation worktree,host` runs it as before. Claude Code's own sign-in stays in your keychain, which a
container cannot read: `claude setup-token`, or an API key, lets its sessions use one.

## Which engine runs

From 11.4.0, `loki start`, `loki "<task>"`, `loki owner/repo#N` and `loki quick` run the Loki 10 engine whatever the flag order or input form. The previous loop was removed: `--engine legacy` and `LOKI_ENGINE=legacy` are refused with one line, a PRD of any size runs Loki 10 (one over 100000 bytes is handed over as its file and the sessions read it from there), and a flag only it honored (`--simple`, `--sandbox`, `--ship`, `--parallel` without a number, ...) is refused with exit 2 and names its replacement. `--pr` is accepted (Loki 10 opens the PR by default), `--quiet` and `--resume` are honored, and `--dry-run` prints the route, max-cost and run cap without starting. Check with `loki route start <args> --json`: it reports `engine`, `adapter`, `reason` and `capability_differences`. The full table is in the Routing contract section of `docs/exit-codes.md`.

## Exit codes

The exit code of every command is listed in `docs/exit-codes.md`. Two things are kept as they are for compatibility:

- `loki run` (deprecated alias of `loki start <issue-ref>`) exits 1 on an unknown option, not 64.
- `loki start` without `LOKI_DURABLE_STATE=1` has no finer run-outcome signal than 0 versus nonzero.

An empty diff has a distinct exit code only for `loki verify` (3). `loki quick`, `loki start` and `loki run` do not define one.
