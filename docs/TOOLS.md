# Bundled tools

`tools/` holds 8 standalone scripts that ship with loki-mode. They read
artifacts a run leaves behind and answer one question each. None of them starts
a build or spends money on inference.

One qualification to that, because "read-only" is not true of all of them:
`probe-model-catalog.py` makes network requests to provider documentation pages.

The example output on this page was captured against loki-mode 9.8.1.

## Running them

Most of these files are not marked executable, so invoke them through the
interpreter rather than as `./tools/x.py`:

```
python3 tools/<name>.py [args]
node    tools/<name>.mjs [args]
```

Installed from npm, they live under the package root. `ls tools/` lists what shipped.

Searching the codebase is `loki ask` and `loki memory search`.

The receipt and merge-gate tools (`receipt-*`, `ci-gate.py`, `gate-*`,
`policy-*`, `baseline-pin.py`, `cost-guard.py`, `cost-history.py`,
`cost-per-outcome.py`, `verification-tax.py`, `verify-demo.sh`) read the legacy
loop's `.loki/proofs/<id>/proof.json` and were removed with it. A Loki 10
run's receipt is checked with `loki verify <run id>`; see `loki receipt --help`.

## Checking a statement without Loki

`statement-verify.py` is a second verifier for receipts and key-signed
statements ([STATEMENT-SPEC.md](./STATEMENT-SPEC.md)). It shares no code with
Loki, needs only Python's standard library and uses no network.

```
python3 tools/statement-verify.py --pubkey KEY.jwk FILE
python3 tools/statement-verify.py --conformance DIR
```

The first line it prints is the answer. With `--pubkey` it exits 0 when the
statement holds and the label passes, 1 when it does not hold, 2 when it was not
checked, 4 when it holds and the label does not pass, and 64 on wrong usage. A
bare `receipt.json` never exits 0: what sits beside it in the run folder is not
checked, so one that would pass exits 2. With `--conformance`, 0 means every
key-signed case in the folder came out as its manifest says, 1 that some did not
(or that there was none), and 2 that the manifest could not be read. Get the key
from the signer by another road, never from the statement.

## Exit codes

For the exit codes of the `loki` CLI itself (`loki start`, `loki verify`,
`loki ci`, `loki doctor`), see [exit-codes.md](./exit-codes.md). That is a
separate contract; this page does not restate it.

---

## Internal and maintenance

These are benchmark harnesses and repo maintenance scripts, not CI-composable
gates.

Several of these carry version-stamped internal release notes as their
docstrings rather than user-facing descriptions, so what follows is a description
of observed behaviour, not a quoted one.

### `probe-model-catalog.py`

Fetches provider documentation pages, extracts model IDs by regex, and compares
them against `providers/model_catalog.json`. It reports and never auto-rewrites
the catalog.

```
$ python3 tools/probe-model-catalog.py
== claude ==
   known in catalog: 4
   found in docs:    14
   NEW CANDIDATES:   claude-haiku-4-5-20251001, claude-opus-4-1, ...

To adopt a new model: edit providers/model_catalog.json -> bump latest_<tier>
and add to models[]. Then re-run this script to confirm it disappears from new_candidates.
```
`--strict` exits nonzero when new models are found. Note it may still probe
sections for removed providers; Loki no longer runs them, so
those candidates are not adoptable.

### `statement-verify.py`

A second verifier for Loki statements (see [STATEMENT-SPEC.md](./STATEMENT-SPEC.md))
that shares no code with Loki. Python 3 standard library only; no network and no
subprocess.

```
python3 tools/statement-verify.py --pubkey KEY.jwk FILE   # a DSSE envelope or a bare receipt.json
python3 tools/statement-verify.py --conformance DIR       # DIR holds manifest.json
```

The first line is the answer. Exit codes: 0 holds and the label passes, 1 does
not hold, 2 not checked, 4 holds and the label does not pass, 64 usage. A bare
`receipt.json` never gets 0, because the files beside it are not checked. Get
the key from the signer by another road, never from the statement.

### `outcome-canary*.py`

The five canary scripts plan, record, evaluate, receipt and verify a canary
between two measured routes. Run them as
`loki outcomes canary <plan|record|evaluate|receipt|verify>`;
`loki outcomes canary <command> --help` lists each one's arguments.
