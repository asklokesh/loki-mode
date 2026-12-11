# Completion Council

> Removed: the Completion Council belonged to the legacy engine (`autonomy/run.sh`), which was removed in 11.232.0. Nothing runs it now. `loki council` exits 2 with a pointer to `loki start`, and nothing acts on the `LOKI_COUNCIL_*` variables or the `completion.council` config block.

The council was a 3-member vote, every few iterations of the legacy loop, on whether a session was done. A Loki 10 run has no iterations to vote on. It runs a fixed set of stages (intake, plan, implement, verify, commit, seal, pr), and the label comes from what the checks did:

- **Verify checks** run the tests the change touched, static checks of changed files, the full suite, and a secret scan on high risk.
- **The proof road** looks for an agent-independent proof, for example a test the change added that fails on the base commit and passes on the change.
- **Cross-review** reads the committed diff read-only where the risk tier calls for it. A review can only lower the label.
- **Seal** labels the run VERIFIED only when every check passed, an agent-independent check ran and passed, and nothing is open. Otherwise the label is PARTIAL or FAILED, and the signed receipt says why.

Each of these, and the file that does it, is in [skills/quality-gates.md](https://github.com/asklokesh/loki-mode/blob/main/skills/quality-gates.md). For the commands, see [[Home]] and [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).
