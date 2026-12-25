// The help of `loki verify` for a change. New file: it is the text of change.ts, kept apart so the code there can be read.
export const CHANGE_HELP = `loki verify - check the change in this folder and write down one verdict with its evidence

USAGE:
    loki verify [<base-ref>] [options]

DESCRIPTION:
    Checks the commits since this branch left its base, merge-base(base, HEAD)..HEAD,
    as a pull request would show them. The verdict comes from programs only: a build,
    the project's own tests, syntax, secrets, dependencies, the running app. A model
    may read the diff beside them; what it says never changes the verdict or the exit
    code. With an e10-* run id or a receipt file, loki verify checks that run's signed
    receipt instead (docs/exit-codes.md).

ARGUMENTS:
    <base-ref>    Branch or ref to compare with. Default: main, then master.
                  origin/<ref> is tried before the local <ref>.

OPTIONS:
    --base <ref>       Same as the argument.
    --out <dir>        Where the evidence goes. Default: .loki/verify
    --block-on <list>  Severities that block, with commas. Default: critical,high
    --no-llm           Do not ask a model to read the diff. The verdict and the exit
                       code are the same either way.
    --json             Print the evidence document on stdout
                       (loki verify --json | jq .verdict). It is still written to
                       <out>/evidence.json, and the lines for people go to stderr.
    --fast             Only the checks that need no model and no network, in
                       milliseconds. Takes [ROOT], the three options below and
                       --json. Exit 0 PASS, 1 FAIL, 2 no such folder,
                       3 INCONCLUSIVE, 64 unknown option.
    --path <dir>       With --fast: the folder to check.
    --diff-base <ref>  With --fast: only the files that differ from ref.
    --no-cache         With --fast: read every file again.
    --explain          Print every gate that ran, what ran it, how it ended and what
                       was compared, before the verdict.
    --check-fresh      Check nothing again: read <out>/evidence.json and say whether
                       it still holds. FRESH (0) when HEAD is the graded commit and
                       the working tree is clean (.loki/ does not count), STALE (2)
                       when either changed, ERROR (3) when there is no evidence or
                       it cannot be read.
    --hosted           Add what the embedded Autonomi Verify engine says under
                       "hosted" in evidence.json. The verdict and the exit code stay
                       as they are, and nothing changes when it cannot run.
    --seal-composite <run-dir>
                       Seal a workspace run into one signed receipt
                       (composite.json). loki verify <composite.json> checks it
                       again offline.
    --max-age <DUR>    With a receipt: refuse one whose signed issue time is older
                       than DUR (Ns, Nm, Nh, Nd or seconds), is missing, or is more
                       than 300s in the future. Exits 2 (UNCHECKED).
    --require-exogenous
                       With a run receipt: exit 4 when a VERIFIED receipt has no
                       passing check the agent could not shape, or records no
                       provenance (or set LOKI_VERIFY_REQUIRE_EXOGENOUS=1).
    attestation.dsse.json
                       An evidence bundle, written with LOKI_ATTEST=1 or
                       loki proof bundle --attest: loki verify <that file> checks it
                       and every file it names, and one beside a run receipt is
                       checked with the receipt.
    -h, --help         Show this help.

GATES:
    build              npm, go or cargo, when the project has a build command
    tests              the project's npm test (vitest, jest, mocha), pytest or
                       unittest, go test, cargo test, node --test
    static_analysis    syntax of the changed files (node, tsc or bun, python, bash -n)
    nomock             a list or table whose rows are made up in the source
    secret_scan        gitleaks when it is installed, else Loki's own key patterns
    dependency_audit   known holes the change brings, from its dependency files
    runtime            a project that serves HTTP is started, asked for a page and
                       stopped. LOKI_RUNTIME_GATE=0 leaves it out.
    spec_drift         the spec against its lock (loki spec lock)

VERDICT:
    VERIFIED   no finding, a change that is not empty, every gate conclusive, and a
               test that fails on the code before the change, passes on it and was
               not written with the change (it was there before)
    CONCERNS   findings under the blocking severity, a gate that applied and
               could not finish, or no test that shows the change (the line
               "Shown by" says why)
    BLOCKED    a finding at or above the blocking severity

    A gate that does not apply is skipped and changes nothing. Only commits count:
    commit your changes first.

EXIT CODES:
    0  VERIFIED
    1  CONCERNS
    2  BLOCKED, or this folder is not a git repository
    3  it could not be completed, or the change is empty
    64 unknown option or unexpected argument

OUTPUT:
    <out>/evidence.json   every fact, for programs (schema 1.0)
    <out>/report.md       the verdict and the findings, for people

`;
