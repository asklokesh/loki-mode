# Upgrading safely, and leaving

`loki control upgrade-preview` and `loki control leave` only read. They migrate,
delete and uninstall nothing.

## Before an upgrade

```bash
loki control upgrade-preview            # or: --db <file or postgres://host/database>, --json
```

Run it with the new version installed and before anything of that version opens
the store: a Hub, `loki start` (which brings the dashboard up) and `loki control`
commands that use the store apply pending migrations when they open it.

It lists the pending migrations with the first line of each statement, the backup
step for this kind of store, and the last copy the Hub recorded. A store it
cannot read is reported as unknown. The store is opened read-only; SQLite may
create its `-wal` and `-shm` files beside a store file.

Take the copy first:

- SQLite: `loki control backup <file>` while the current Hub runs. With the Hub
  already stopped, copy the store file and any `-wal` file beside it.
- Postgres: dump the database with your server's own tool (`pg_dump`). After
  loading a dump, run `loki control restore --loaded` before any Hub starts.

## Leaving

Do the four steps in order. Run the check after each one.

```bash
loki control leave                                   # all four
loki control leave verify --export /path/to/copy     # one step
```

Each line is `done`, `not done` or `unknown`. Exit 0 means every check is done,
1 that something is not done, 3 that nothing is known to be left but a check
could not be made.

### 1. Export

- Whole Hub, SQLite: `loki control backup <file>`. Keep the `.sha256` and `.keys`
  files beside it.
- Whole Hub, Postgres: a dump made with your server's own tool.
- One organisation, SQLite: `loki control backup <file> --org ID`. On Postgres,
  `--org ID --files-only` copies its files; its database rows are not copied this way.

A whole-Hub or organisation copy puts receipts, logs, pictures and proof pages
in `<file>.files`, with a list of what was left out. `loki control backup <file>
--check` checks it offline. On Postgres, `loki control backup <file> --files-only`
writes that folder alone. Kept secrets and files that are only on runner machines
are not copied. Run records in your repositories stay in each `.loki` folder.

### 2. Verify

`loki control leave verify --export <file>` compares the file with its checksum,
opens a SQLite copy and compares its number of runs with the store. Do this while
the store still exists. It does not compare every record. Check a database server
dump by loading it into a spare database.

### On the other side

A copy carries the public keys receipts are checked with in `<file>.files/receipt-keys`: this computer's and those the owner trusted for runners.
No private key is in it. On another computer, with no Hub and no key of its own:

```bash
loki control backup <file> --check            # checksum, list of files, and every receipt against the keys in the copy
loki verify <file>.files/runs/SOURCE/RUN/receipt.json --pubkey <file>.files/receipt-keys/KID.pem
```

`--check` exits 0 when everything it holds verifies, 1 on a damaged or changed copy or receipt, and 3 when a receipt could not be verified
(unsigned, signed by a key that is not in the copy, or the receipt, its log, a picture or recording it names, or the part receipts of a combined receipt left out). The keys are not signed, so a receipt that verifies agrees with a key
in the copy; compare the key id with one you were given another way to know who signed it.

To make one organisation's copy into a new installation: start the new Hub once, stop it, copy its store file, then
`loki control restore <file> --org ID --into <store copy>` and `loki control restore <store copy>`. The files are put back beside the new Hub.
Some tables are not carried; the command that made the copy names them, and its settings are in `<file>.files/settings` to read.

### 3. Delete

You delete; the check reports what is still there.

- Stop the Hub: `loki control stop`. Remove its service too (step 4), or it
  starts again.
- SQLite: remove the store file and the folder `~/.loki/control`.
- Postgres: drop the database or its tables with your server's own tool.
- Remove the `seen`, `proof-pages` and `requests` folders beside a store you named with `--db` or `LOKI_CONTROL_DB`,
  or in `~/.loki/control` when the Hub used Postgres.
- Remove `~/.loki/secrets`, or the entries in the secret store you configured.
- Revoke the apps, webhooks and keys you registered at your code host, model
  provider, chat and trackers. This cannot be checked from here.
- On Kubernetes, `helm uninstall` keeps some volumes and secrets on purpose. See
  `deploy/helm/README.md` for what each holds.

### 4. Uninstall

- `loki dashboard service uninstall` and `loki control unattended uninstall`
  remove the two background services.
- Remove the program the way you installed it (`docs/INSTALLATION.md`, "Update
  and uninstall"). The command is part of the program, so run the checks before
  this and then confirm that `command -v loki` prints nothing.

The checks cover this computer and the store you name. Other computers that ran
work or connected to the Hub keep their own `~/.loki` folders.
