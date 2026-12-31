# loki modernize guide

`loki modernize` moves an existing system to a new form in slices. For each
slice it first records what the old code does, then has the new code written,
and calls the slice **proven equal** only when the new code does the same on
every recorded test. A proven slice is switched over on one deploy target at a
time, and can be switched back.

Nobody has moved a real system with it yet. What is shown so far comes from
`tests/min/transform.sh`: made-up systems and stand-in builders.

## A first look, free

```
loki modernize ./shop --to "Python 3.12 with type hints" --dry-run
```

This reads the last commit of `./shop` and prints two things. It runs nothing,
changes nothing and calls no model.

- **The inventory:** units (files that import each other in a circle are one),
  entry points, data stores, dependencies, tests, and what it could not read.
  It is saved as `.loki/transform/<id>/inventory.json` with its date and commit.
- **The slices,** in the order they can be moved, and what stays as it is with
  the reason.

This is the start of the output for docutils 0.22.4, a public Python package
first released in 2002 (204 files):

```
Inventory of commit 88c792c7ef5b, read 2026-12-21T21:52:21.340Z
204 files: Python 129, JavaScript 1
Units: 121 (41148 lines)
Entry points: 13
  docutils/__main__.py (script: /usr/bin/env python3)
  docutils/examples.py (main)
  and 11 more
Data stores: 0
Slices: 30
Left as it is: 90 unit(s)
```

`loki modernize <repo> --assess` gives that first look with a size for each
part. Loki also reads ABAP (abapGit), mainframe source (COBOL, copybooks, JCL),
Salesforce (DX source) and database code in SQL files as systems of their own,
naming what it could not read in them; it reads only and changes nothing. It
does not size ABAP, Apex or SQL files as parts.

## The whole move

```
loki modernize ./shop --to "Python 3.12 with type hints"
```

1. **Record.** For every slice Loki runs the old code on many inputs and keeps
   what it returned, raised, printed, wrote and changed. The inputs come from
   your file (`--cases`), and from a session that sees only the old code of that
   slice and writes no code. The results always come from running the old system.
   Every input is run twice; one that does not give the same result twice is
   dropped. The public names of each Python file are a test too. The tests are
   hashed and kept in `~/.loki/transform/<id>/`. One in five is held out: it is in
   no commit, and a run that writes new code is told only how many of them differ.
2. **Prepare.** One commit on the branch `loki/transform-<id>` puts a switch at
   the old file's place. The old code moves beside it (`tax__old.py`), and the
   recorded tests go to `loki_transform/<slice>/`. Loki writes this commit
   without a model, then runs all recorded tests on the old code through it.
   Every slice gets one test file, `loki_transform/<slice>/test_behaviour.py`, a
   Python 3 test that `python3 -m unittest` or pytest runs, for a program as well
   as for functions: it runs the new program on every recorded input that is in
   the repository and fails when the new program is missing, cannot be executed,
   or gives another exit code, output or file. It never runs the old program. The
   task of the run names this file by its path. Without python3 on the machine the
   slice is held here, with that reason.
3. **Build.** An ordinary `loki start` run writes the new code (`tax__new.py`),
   with its own checks and its own signed receipt.
4. **Prove.** Loki deletes the old code, its history and the recorded tests in a
   throwaway copy and runs every recorded test on the new code, the ones kept
   back included. New code that reads or copies any of those fails here, and a
   change to anything in `loki_transform/` is refused. A difference is
   sent back to a new run until the slice is equal or an attempt gets no closer.
5. **Publish.** One pull request holds the branch, a draft while a slice is not
   proven. Its text names the files no slice holds, with the reason, and what
   the recorded tests did not compare. `--no-pr` leaves it on this machine.

All slices are recorded before the first new code is written. Your own checkout
is never changed: the work is in `.loki/transform/<id>/tree`.

**The old code really runs** on your machine while it is recorded and compared,
without the credentials in your environment but with everything else it can reach.
Keep live databases and services out of its reach, and give your own inputs
(`--cases`) to a program that deletes or sends things.

If it stops, go on with `--resume <id>`. Recorded tests are never recorded again.

## What "proven equal" means

- Every recorded test ran on the new code with the old code deleted, every
  result could be compared, and none differs.
- The tests reach at least 80% of the old code's branches, every public function
  has a test, and the tests of each function see something happen. For a program
  the branches are not counted, and the statement says so.
- Every public name of an old Python file (functions, classes, values) is in the
  new one.
- A slice whose change goes beyond its own new files leaves the recorded tests of
  every other slice as they were.
- The run that wrote the code ended VERIFIED.
  For that the recorded tests, and what a separate session checks, have to enter
  every branch of the new code. Loki can see this in Python, JavaScript,
  TypeScript, Go and Rust, so a slice whose new program is in another language (a
  shell, Perl or Ruby script) is held, also when every recorded run is equal.

The signed statement of a slice names the recorded tests as the source of the
proof, with their number, hash, date, the old commit and who chose the inputs.
Check it with `loki verify .loki/transform/<id>/tree/.loki/transform/<slice>.json`.

It also names what was not compared: speed and memory use, standard error, the
order of keys in a dictionary, what a call leaves in memory for the next one,
anything outside the folder the code runs in (a database, the network), and the
methods of classes no recorded call reaches. A behaviour no recorded test shows is
not covered.

A Python file with functions can also be run as a program. Its runs are recorded
when an input file or the session gives some. With none, the output, the statement
and the question before a cut-over say that nobody tested it.

## Your own test inputs

`--cases FILE` takes one JSON object per line. Plain JSON values are enough.

```
{"entry": "billing/tax.py:total", "args": [10.0, "ca"]}
{"slice": "jobs_report", "args": ["in.txt"], "files": {"in.txt": "a,1\n"}, "stdin": ""}
```

The first form calls a function, the second runs a program (or a file of functions
that is also one); the slice ids are in
the output of `--dry-run`. When your inputs are enough, no session is started.

`loki modernize capture <repo> --to "<target>"` records and stops there. Then write
the new code yourself on a branch made from `loki/transform-<id>`, and check it
with `loki modernize prove <slice> --from <branch>`.

## Switching a slice over

```
loki modernize cutover billing_tax --target staging --health-url https://staging.example.com/health
loki modernize rollback billing_tax --target staging
loki modernize status
```

Run these in the repository. A cut-over is `loki deploy --execute` of the newest
proven commit of the transformation's branch with one setting changed (`SLICE_BILLING_TAX=new`), so
the receipt, policy and health checks of `loki deploy` apply. The old code is in
the same deploy, so a rollback deploys the commit that already runs there with the
setting back. Both work while other slices are being built.

- Each target (`preview`, `staging`, `production`, `live`) needs its own yes. At a
  terminal you type its name; in a script pass `--yes <target>`.
- The host also needs your yes once for each environment, as any `loki deploy` does
  (`loki policy approve deploy:vercel-staging`); a target on your allow list does not.
- A cut-over to `preview` makes a live preview with its own database, after the
  safety list (docs/DEPLOY-PLAN.md). Each one is a new link; remove it with `loki deploy down`.
- Before the deploy, all recorded tests run again with the slices set as they
  will be on that target.
- When the target is not healthy after the switch, Loki deploys the old setting
  again at once.
- `status` shows, for each slice and target, which code runs there, since when,
  and the deploy record.
- A rollback changes code, not data. Rows the new code wrote stay.
- `--env-file` adds your own settings to the deploy.
- When `.loki/policies.json` lists deploy targets, a cut-over goes to the one whose
  provider is `cli`, through the same front as `loki deploy to`: the order of the
  environments, a named person's yes and every hold. `--deploy-target NAME` picks one
  when there are several. A target with your own pipeline cannot take a cut-over.

Once a slice runs everywhere on its new code, removing the old file and the
switch is a normal change.

## What it can move today

| Old code | What a slice is |
| --- | --- |
| Python 3 or 2 | the public functions of a file, or a script |
| Perl, Ruby, shell, JavaScript on Node | a program |

The new code of a program can be in any language: it is one executable file.
The new code of a Python function is Python.

- Classes with no function in front of them, web pages, and programs in other
  languages (Java, PHP, COBOL, C) are in the inventory and are listed as left.
- Python 2 code is recorded on a Python 2. Loki uses `python2.7` or `python2` on
  the machine, or the one named in `LOKI_MOD_OLD_RUNTIME`; with none, the slice is
  held and says so. A Python function that goes from Python 2 to 3 can be proven
  equal, but not switched: one process cannot hold both. Its strings are compared
  by content.
- An object is compared by its class name and its attributes.
- Slices are built one after another, so each deployed commit has its own receipt.

## Flags

| Flag | Meaning |
| --- | --- |
| `--to` | What the new code should be, in your words. |
| `--dry-run` | Inventory and slices only. |
| `--cases` | Your own test inputs. |
| `--budget` | Dollars for the whole move. Each run gets what is left; a step whose cost was not measured ends it. |
| `--provider` | The agent that chooses inputs and writes the new code. |
| `--no-pr` | No pull request. |
| `--resume` | Go on with a transformation id. |

Exit codes: 0 when every slice got as far as asked, 1 when one did not, 2 when
nothing could start.

## A service in any language, at its HTTP edge

`loki modernize edge record --old <address> --port N` passes your requests to the
old service and keeps its answers. `edge replay --new <address>` sends the same
requests to the new one and says how many answers are the same.

- A GET is asked twice while it is recorded. A JSON field that differs between
  the two old answers, a time or an id, is named under the count and not compared;
  it must still be there with the same kind of value. Record again to get this for
  a recording made before.
- A text or page that changes on every request is reported as a difference.
- `--header "Name: value"` on the replay is sent with every request and kept nowhere.

## What it did before

The code of 12.1.0 behind this command (`engine10/modernize`) was replaced and
deleted. It runs from its tag: `git worktree add ../loki-12.1.0 v12.1.0`, then
`../loki-12.1.0/bin/loki modernize`. Each thing it could do, and the leg of
`tests/min/transform.sh` that covers it now:

| Before | Now |
| --- | --- |
| Inventory: files, languages, entry points, tests | TF1, and it is tied to a commit |
| Python import graph, Python 2 source included | TF1 |
| Java import graph | TF1. Compiling the project to run `jdeps` was dropped: an inventory runs nothing |
| Units from import circles, in dependency order | TF1, TF2 |
| Print of units, waves and cost before spending | TF10. Dropped: the cost line, which always read "not measured" |
| Input search guided by the branches not reached | TF3 |
| Choice of the old runtime | TF3 |
| Results recorded with their types, replayed twice | TF3 |
| Sealed tests, one in five held out, 80% branch floor | TF3 |
| Tests must notice empty code | TF3, TF5 |
| Comparison of every case on the new code | TF5 |
| Tests and test settings bound to the seal | TF5 |
| Tolerance, unordered and skipped fields | Dropped: no command could set them, so every comparison was exact, as it is now |
| The project's own tests on the new code | TF6, TF10: the run's own checks |
| Several attempts, a clean worktree for each | TF6 |
| Parallel workers | Dropped: each deployed commit needs its own receipt |
| Budget stop | TF6 |
| One commit per unit, never merged twice | TF6 |
| Going on after a stop | TF3, TF6 |
| Stronger model for very large units | Dropped: a slice is an ordinary run, which sizes itself and picks its model |
| Smaller units after a failed one | Dropped: a smaller unit had no tests of its own and always ended not proven |
| `futurize` before the model | TF6: the task names it when it is installed |
| OpenRewrite for Java | Dropped: no Java unit could be proven, as today |
| Secret scan and pull request | TF10: one for the branch instead of one per wave |
| Report of every unit | TF7, TF10 |
| Old and new side by side, with a routing state | TF4, TF8 |
| One unit on another machine (`modernize unit`) | TF12 |
| Sending units to another machine and checking them again | Dropped: nothing called it. `loki queue work` runs whole runs on other machines |
