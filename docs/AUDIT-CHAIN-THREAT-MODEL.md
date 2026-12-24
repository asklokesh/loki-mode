# What the audit hash chain does and does not prove

Loki's wedge is a receipt the buyer verifies without trusting us. That claim is
only worth making if we are precise about what the current chain actually
proves. This document states the limit, with a reproduction, because a
tamper-evidence claim that does not hold is worse than no claim: a buyer may
rely on it.

## Measured: the chain is re-forgeable

`src/audit/log.js` computes each entry hash as an unkeyed SHA-256 over public
fields, with a constant genesis:

- genesis is the literal string `GENESIS` (`src/audit/log.js:16`)
- `_computeHash` (`:127-134`) hashes `{seq,timestamp,who,what,where,why,metadata,previousHash}`
- every input to that hash is present in the file the attacker is editing

Nothing in the recipe is secret, so anyone who can write the log can recompute a
complete, internally consistent chain over invented history. Reproduced on
v9.28.1:

```
honest verify   : {"valid":true,"entries":2,"brokenAt":null,"error":null}
forged verify   : {"valid":true,"entries":2,"brokenAt":null,"error":null}
forged contents : NEVER HAPPENED | ALSO FORGED
```

The history was replaced wholesale and `verifyChain()` reported `valid: true`.

### The same holds for the dashboard chain

`autonomy/lib/audit_verify.py` is a separate implementation with the same property:
genesis is the constant `"0" * 64` (`_GENESIS`), and `_compute_chain_hash` is an
unkeyed `sha256(prev_hash + entry_json)`. Its writer has since been deleted (see
"What exists today"); the verifier still recomputes each entry with the recipe
that writer used (`json.dumps(entry, sort_keys=True, default=str)`, field
`_integrity_hash`, in `verify_log_integrity`). Forged with that recipe,
`verify_log_integrity` reports:

```
forged verdict: {'valid': True, 'entries_checked': 2, 'first_tampered_line': None, ...}
contents      : NEVER HAPPENED | ALSO FORGED
```

One methodological note, because it nearly produced a false all-clear here: a
first forgery attempt using a guessed field name returned `valid: False` with
`entries_checked: 0`. That was the verifier rejecting the probe's SCHEMA, not
detecting tampering. A failed exploit can mean the probe was wrong rather than
the target is sound, and `entries_checked: 0` is the tell. Any future test of
this property must assert that entries were actually checked.

## What this means

The chain detects **accidental corruption and truncation**: a partial write, a
dropped line, a byte flip. Those are real failure modes and catching them has
value.

It does **not** detect a deliberate rewrite by anyone with write access to the
log, which is the threat an audit trail exists to address. Under the standard
audit-log threat model the writer is the adversary, and an unkeyed chain the
writer can recompute offers that adversary no obstacle.

Note the failure direction. A broken chain is strong evidence of a problem. An
intact chain is NOT evidence of integrity, because it is exactly what both an
honest run and a competent forgery produce. Absence of evidence is not evidence
of absence.

## What would actually close it

Tamper-evidence requires something the log's writer cannot reproduce. In
increasing order of strength:

1. **A keyed MAC** with a key the agent cannot read. Moves the problem to key
   custody; on a developer laptop where the agent runs as the user, there is
   often nowhere to put such a key that the agent cannot reach.
2. **An external witness**: periodically pin the chain tip somewhere append-only
   that the agent cannot rewrite. Nothing in Loki does this today.
3. **A signature over the tip** with a key held off the machine.

Only 2 and 3 survive an adversary who controls the machine, which is the case
that matters for a receipt a third party is meant to trust.

## What exists today

- No witness exists. `src/audit/crosslink.js` (`reconcileWitnessedPrefix`) and
  the `loki audit link-manifest` and `loki audit verify-manifest` commands that
  used it were deleted: they anchored `.loki/loki-run.json`, which only the
  removed legacy loop wrote. The writer (`writeWitness`) and the unified
  agent-plus-dashboard verifier (`crossLink`, `verifyUnified`) had no caller and
  were removed, and `LOKI_AUDIT_WITNESS_COMMAND` was read only by the deleted
  event subscriber.
- Nothing writes an agent chain either: that subscriber (`src/audit/subscriber.js`,
  started only by the legacy loop removed in 11.232.0) was deleted.
- The dashboard audit log writer (`log_event`, rotation, retention and syslog
  forwarding) was deleted with the Python dashboard server it belonged to, so
  nothing has written `~/.loki/dashboard/audit/` since. `autonomy/lib/audit_verify.py` is
  now only a verifier for logs older installs left there:
  `verify_log_integrity()` and `python3 autonomy/lib/audit_verify.py verify|tip <dir>` and
  `prefix <dir> <n>`. The settings that configured the writer
  (`LOKI_AUDIT_DISABLED`, `LOKI_ENTERPRISE_AUDIT`, `LOKI_AUDIT_SYSLOG_*`,
  `LOKI_AUDIT_MAX_SIZE_MB`, `LOKI_AUDIT_MAX_FILES`, `LOKI_AUDIT_NO_INTEGRITY`,
  `LOKI_AUDIT_RETENTION_DAYS`) are gone with it.
- What a Loki 10 run does have is different from both chains: its event log
  `.loki/runs/<run id>/events.jsonl` is bound by `events_sha256` into a receipt
  signed with an Ed25519 key, and `loki verify` checks both (see
  [audit-logging.md](audit-logging.md)). The signing key normally sits on the
  same machine as the run, so the off-machine limits above still apply to it.

## Current honest claim

Until a witness or off-machine signature is wired, the supportable claim is:

> A log written with either hash chain (the agent chain or the dashboard chain,
> both now without a writer) detects corruption and truncation. It is not
> tamper-proof against an adversary with write access to the log.

Do not describe the current chain as tamper-proof, tamper-resistant, or as
evidence a third party can rely on for integrity against a motivated writer.
