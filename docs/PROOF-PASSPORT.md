# Proof Passport

A proof passport is a run receipt in a form anyone can check offline: the
receipt of `.loki/runs/<run id>/receipt.json` as a signed DSSE envelope plus
the public key that signed it.

Make one for any VERIFIED or ALREADY_SATISFIED run:

```bash
loki verify <run id> --export-dsse > receipt.dsse.json
loki receipt key > pubkey.jwk
```

and check it anywhere with `loki verify --pubkey pubkey.jwk receipt.dsse.json`.

A second verifier that shares no code with Loki needs only Python 3, with no network:

```bash
python3 tools/statement-verify.py --pubkey pubkey.jwk receipt.dsse.json
```

It prints the answer on the first line and exits with the codes of
[STATEMENT-SPEC.md](STATEMENT-SPEC.md), "Results". Get `pubkey.jwk` from the
signer by another road than the statement: a key that arrives beside a file
proves nothing about who wrote it. It does not check Sigstore bundles. A bare
`receipt.json` never gets exit 0 from it: the event log and the other files of
the run are not read, so give it the signed envelope.
The legacy `loki proof passport` (an Outcome Contract bound to a proof page,
`proof-passport.py`) was removed with the proof pages; it now prints one
line pointing here.

## What the labels mean (label definition version 1)

Every receipt and every result Loki writes carries `label_definition_version: 1`.
A label means what this section says, wherever you read it: the terminal, the
pull request, the Hub, `loki verify-pr` and the loki-seal plugin.

- **VERIFIED**: the proof did not come from the hands that made the change. In a
  Loki run that is a session that did not write the change, but read it, wrote the
  proof and Loki ran it before and after: it fails on the code before the change
  and passes with it. For a pull request it is a `Check:` line that passes the
  author rule of `docs/verify-pr.md` ("What the result means"). In both cases the
  checks that cover the change pass and nothing is left open.
- **TESTED**: Loki ran the tests and they pass with the change, but not everything
  VERIFIED asks for is there. For a pull request, its own tests fail before it and
  pass with it, and the same author wrote both. In a Loki run, every line asked for
  has a check that passed, and at most five things still wait for a person.
- **NOT PROVEN**: something asked for is not shown, or a check did not run or did
  not hold. The result says which. In files it is written `NOT_PROVEN`.
- **FAILED**: a check fails because of the change, or Loki could not produce one.

A run can also end before it has a label: ALREADY_SATISFIED (the work was there
already), SPEC_CONFLICT (one question for you) and the outcomes listed in
`docs/exit-codes.md`.

Counts of labels are never carried from one definition version to another. A
receipt sealed before version 1 keeps the word it was sealed with, byte for byte;
Loki reads its words as today's when it shows them and never changes the file.

## Label definition version 2 (not in use)

Version 2 is a stronger rule for VERIFIED. It is built and can be measured on any finished run, but no label is decided
by it. It takes the place of version 1 only in the commit that records a passed result of gate C2: at most 3 wrong
changes called VERIFIED out of 300 held out, with a floor on how many of 300 correct ones are.

Gate C2: not run.

If C2 fails, version 1 stays and this line says so. `benchmarks/sets/custody.py check` compares this line, the version
the engine uses and `benchmarks/sets/RESULTS.json`, and fails when they differ.

Under version 2 a line you asked for is **shown** when all of this holds:

1. A session that never saw the change wrote a test for that line. It gets your request, the lines, the code as it was
   before the change, and the names and signatures of what the change added or changed. It never gets the changed code,
   the author's tests or the author's words. It starts after the build has ended, and its tests are kept in
   `~/.loki/blind`. On Claude, reading that folder or the checkout is denied to the session and it has no shell; on another
   provider nothing enforces this, and the session is only given a separate copy of the old code.
2. The test fails three times out of three on the code before the change, on the same assertion, and passes three times
   out of three after it, in the written order and in shuffled order. When it calls a name the change adds, the code
   before the change gets a stand-in for that name first.
3. The test fails on an assertion again when the changed code is taken back, one function or class at a time (at most ten
   parts, the largest first) or all at once. A failed import or build does not count. Comments, blank lines and types
   are not taken back.
4. Where two writers are asked for, the tests of both hold. The second writer has another brief.

VERIFIED then means that every line is shown and nothing else holds the label. A blind test that fails on the change makes
its line "not shown" and the label TESTED, never FAILED: either the change is wrong or the test asks for more than you did.
A test that gives different results from run to run counts for nothing, and a test that cannot finish is "not run", with
the reason. For a pull request, `loki verify-pr` also counts a test the base commit already has, unchanged by the pull
request, that fails three times on the base commit and passes three times on the pull request.

To measure it, beside the label a run already has:

```bash
loki verify <run id> --label-version 2                # one writer; add --writers 2 for a second
LOKI_E10_WALL=blind loki start "<task>"               # every run, right after it ended (blind2: two writers)
loki verify-pr owner/repo#123 --label-version 2       # tests of the base commit only, no model call
```

The first two start one model session for each writer, on your own account, and run the tests on this machine. Right after
a run, the writers share that run's cost limit when it has one, and nothing is measured once it is used up. The
statement says how many writers ran, on which model, what each test did in every run, what taking the change back broke,
and what it cost. No price or error rate is quoted for version 2: neither has been measured yet.

`loki stats` and the Hub read a rate from the runs of one label definition version, the newest there is, and
show the others beside it.

## Passport on every PR

A VERIFIED Loki 10 PR carries a portable proof passport in its receipt comment (the comment marked `<!-- loki-receipt -->`). It is the run receipt as a signed DSSE envelope (in-toto Statement v1, Ed25519 over the DSSE pre-authentication encoding, the same envelope `loki verify --export-dsse` writes) plus the public JWK of the signing key. The comment also prints the key id and the commit the receipt covers.

To check a supplier's pull request against the key they gave you (the output of `loki receipt key` on their machine, sent to you by a route other than the pull request):

```bash
loki receipt verify --pr https://github.com/owner/repo/pull/123 --pubkey supplier.jwk
```

It reads the pull request and its comments with your own `gh` login, writes nothing to GitHub and calls no model. `--json` prints the same facts.

| Result | Meaning | Exit |
|---|---|---|
| SIGNED BY YOUR KEY, FOR THE CURRENT HEAD | That key signed the receipt, and it names this repository (or the fork the branch is in) and the current head commit. The label in the receipt is shown. | 0, or 4 when the label is not a verified one |
| DOES NOT CHECK | The record was changed, was signed by another key, or names another repository. | 1 |
| CANNOT BE DECIDED | No signed record, receipts that disagree, a pull request that cannot be read, or a receipt for another commit than the head (both are named). | 2 |

Without `--pubkey` it refuses (exit 64). Who posted the comment proves nothing; only the key does, so comments signed by other keys cannot make a receipt pass. The result shows who signed, not that Loki ran anything again; for that use `loki verify-pr`. The receipt names a repository and a commit, not a pull request number, and the event log is not in the comment.

To check offline, with no account and no network, save the two blocks under "A copy to check on another machine" in the comment as `receipt.dsse.json` and `pubkey.jwk`, run `loki verify --pubkey supplier.jwk receipt.dsse.json`, and compare the commit with the head of the pull request yourself.

Key trust: the key inside the comment proves integrity only. Anyone can sign a receipt with their own key and post it with their own matching key. Compare the key id with one you obtained out of band (`loki keys export` prints it), or run `loki verify` with a key file you already trust. `loki review queue` never trusts the embedded key: it checks passports only against `--pubkey FILE` or the local receipt key, and a passport from any other key reads `unchecked`.

What the passport does not cover:

- On a run that is not VERIFIED or ALREADY_SATISFIED the comment says above the two blocks that they show what the run reported, not that the change works. `--export-dsse` refuses such a run and says why.
- `events.jsonl` is not in the envelope, so the event-log checks do not run on a passport. For the full evidence (receipt, event log, key) use `loki receipt bundle <run-id>`.
- The envelope is a copy of the receipt predicate: checks, cost, toolchain, evidence and assumptions are visible to anyone who can read the PR. Two guards keep it from leaking local detail: a receipt that mentions the repository path, your home directory, `/Users/` or `/home/` gets no passport (`receipt holds local paths`), and a passport above 60000 characters is not posted (`passport too large`). In both cases use `loki receipt bundle`.

## The proof as files

`loki receipt files <run-id> [--out <dir>]` writes the proof of a run as files: a readable page (`loki-proof.md`), the receipt card (`card.svg`, `card.pdf`) when the receipt was checked, the signed statement and its public key when the run has them, the pictures the run sealed, and the recordings of its app proof. The folder stays in `.loki/runs/<run-id>/proof` and is never put on the branch. Text on the page is masked. What a picture or a recording shows is not, so look at them before you hand them on. A browser trace is left out, because it can hold request headers.

A pull request takes no file from the token Loki uses, so the receipt comment says that nothing is attached. In your own GitHub Actions workflow that runs `loki start`, upload the folder with `actions/upload-artifact` and set `LOKI_PROOF_ARTIFACT` to the artifact's name on the `loki start` step: the comment then links that workflow run. Leave it unset when nothing is uploaded.

`LOKI_PROOF_ON_PR=1` publishes the proof as one more comment on the pull request, titled "Loki proof". It names the head commit and is written with your own `gh` login. A later push opens a new entry in the same comment and folds the earlier commits below it, each with its result. It is off by default.

`LOKI_PR_PASSPORT=0` turns the passport off; the comment then says `This comment carries no copy of the record: passport disabled (LOKI_PR_PASSPORT=0).` See `docs/merge-queue.md` for `loki review queue`, which ranks open Loki PRs and marks the ones whose passport verifies.


## The record as one file

Loki keeps a record of each repository on the machine that did the work. To keep it when that machine, a vendor or a person leaves, write it out as one file and load it on another machine, inside a checkout of the same repository:

```
loki runs --export record.jsonl
loki receipt key > source.jwk
loki runs --import record.jsonl --pubkey source.jwk
loki runs --imported --pubkey source.jwk
```

The file holds each run's request, result, reasons, model, cost (`not measured` when nothing measured it) and signed receipt. A receipt leaves byte for byte or not at all: one that holds a home folder path or a secret-shaped value is left out and named, because masking it would break its signature. The event log, the run's own files and the signing key are not in the file.

An import is checked whole. A changed, cut or malformed file is refused, the part is named and nothing is written. Imported entries are kept apart from this machine's runs: they read as imported, are never counted as this machine's checks, and a second import adds nothing.

A signature reads as checked only against a key this machine already trusts: `--pubkey <file>`, `receipts.trusted_keys` in `loki.yaml`, or this machine's own key. The file carries no key, so take the public key by another route. The other fields are only as good as whoever handed you the file: its hashes catch damage and casual edits, not someone who rewrites them.
