# Demo receipt fixtures

Two things live here. Both are bundled so that `loki demo --offline` (and
`loki tour`) works with zero provider, zero key, zero spend, and zero network.

## Sealed engine10 receipt (verified for real)

`receipt.json`, `events.jsonl` and `pubkey.jwk` come from one run of the engine
(`loki start`, Loki 13.23.0) on a throwaway three-file repo whose task was to
fix a failing `add()`. The engine, its checks and the seal are real; the coding
session is not: a script stood in for the claude CLI and made the one-line fix,
so no model was called and the cost is 0. The receipt still names the provider
and model the run was set to (claude, sonnet), because the engine records its
settings.

Outcome VERIFIED, signed. Its proof record holds what the engine measured: the
repo's own test fails on the old `add()` and passes with the change.
`pubkey.jwk` is the public half of the signing key; the private key was made in
a temp dir for this run and is not kept.

The tour runs the same verifier as `loki verify`:

    loki verify --pubkey skills/fixtures/demo-receipt/pubkey.jwk skills/fixtures/demo-receipt/receipt.json

It prints VERIFIED, then flips one byte in a copy under a temp dir and prints
TAMPERED. `events.jsonl` must stay next to `receipt.json` (the verifier binds the
receipt to it). Do not edit these files: any change makes the receipt TAMPERED.
Paths inside them point at the throwaway run's temp dir; they hold no secrets.

## Legacy proof sample

`proof.json` is a real Evidence Receipt from an earlier build, sanitized (no
machine paths, no secrets), used for the rendered headline the tour prints first.
`verification.hash` is `sample-not-reproducible` on purpose, so this file is
never mistaken for a reproducible run. It is a SAMPLE, not a verdict on the
user's own code.
