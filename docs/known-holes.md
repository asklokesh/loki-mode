# Known holes

Loki reads the dependency files of a repository, asks which packages have a known security hole, keeps what it finds, starts a fix, and shows when the hole is gone. This page says what it reads, what leaves the machine, who gets a label and who does not. Every part is code only, tried with stand-ins: no real advisory service and no shared Hub has been tried.

## Commands

    loki control holes scan          read this folder, ask, keep the answer here, send it to the Hub when one answers
    loki control holes list          what is kept, most urgent first, each with where it stands
    loki control holes fix           ask the Hub to start a fix (one pull request for all safe steps)
    loki control holes decide KEY does-not-apply|accept|go-breaking|withdraw --reason TEXT [--until DATE]
    loki control holes rule [--set FILE]
    loki control holes report [--csv]
    loki control holes import FILE.sarif --repo OWNER/NAME   put another scanner's findings on the Hub
    loki control holes imported                              the imported findings, most dangerous and oldest first
    loki control holes fix-imported KEY... [--yes]           show the expected cost; with --yes, start one fix per repository (a person only)

`scan` and `list` need no Hub. The result is kept in `.loki/holes/findings.json` of the folder. A person's decision, the rule and the report use the Hub's records, and `report` falls back to this folder's list when no Hub is set. An agent's session cannot decide or change the rule.

For a company's own scheduler with no Hub, run `loki control holes scan --json` in each folder; the exit code is 1 when the scan could not run, and a scan that could not run is never shown as zero holes.

On a Hub, a repository a person scanned once is scanned again by a queue item of kind `scan`. A worker of this release takes it by name and runs it in its own checkout; an older worker never gets one.

## What is read

Read in full: `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `uv.lock`, `poetry.lock`, `Cargo.lock`. Read in part, never as complete: `requirements.txt` that is not fully pinned, and `go.mod` with a `replace` line. Not read, and named in the result: `bun.lockb`, `Pipfile.lock`, a manifest with no lockfile, and every ecosystem other than npm, PyPI, Go and crates.io. A hole is called gone only when every dependency file of its ecosystem was read in full.

## What leaves the machine

With the default scanner: the ecosystem, the name and the version of each public package. Never code, a path or a repository name. A private name (your own registry settings, the Go tool's private setting, and the prefixes the organisation lists) is never sent. A name of unknown origin is not sent unless an admin turns that on, and the result says how many names were not asked about. The list of holes in active use is fetched whole, so nothing about you goes with it. `LOKI_HOLE_SCANNER=command` runs your own program instead (it can read a local copy of the advisory data on a machine with no network, and what it sends is its own business); `none` turns the check off. With `LOKI_AIRGAP=true` the default scanner does not run; point `LOKI_OSV_URL` at a mirror in your network, or use the command scanner.

## The pull request

A pull request from a run that changed a dependency file, or whose task names an advisory, carries a "Known holes" section: which asked holes are gone, which stay, which came, what was not read in full, and whether the scan lowered the label.

## Who gets a label, and who does not

The scan never raises a label by itself. A change gets VERIFIED through the scan only when the scan stands (every asked hole is gone, nothing new came, every file of the ecosystem was read in full) and every changed file is a dependency file. A change that bumps a package and also edits code is judged by the code's own checks, and the scan can only lower the result. A scan that could not run leaves the label where it was and says so. A run that touches no dependency file and names no advisory behaves as it always did.

## Not tried

The default scanner and the list of holes in active use have been run only against stand-ins. A shared Hub, many repositories and the scheduled rescan have not been tried.
