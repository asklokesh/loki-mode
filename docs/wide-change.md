# One change, every repository

Say a change once. Loki finds the repositories it applies to, shows the lines that say so, tries it on a few, lets a person approve the way of doing it once, and then carries it through the rest in dependency order. Each repository gets an ordinary Loki run with its own proof, its own label and its own pull request. One board follows all of them.

A single one is called a wide change. Command: `loki wide`. Hub: Work, then "In every repository it applies to" in the start box; the page is `#wide/<id>`.

## What it needs

The repositories must be connected to the knowledge layer of the machine (`loki knowledge add <folder or address>`). A wide change reads that layer and nothing else, so a repository that is not connected is not found. With nothing connected, creating one says how to add them: "Add many" on Repositories in the Hub, `loki knowledge add <a folder that holds your checkouts>` from a terminal.

A run can only start in a checkout on the machine that runs it. A repository Loki cloned for its own index is kept as a copy to read, not a checkout to work in, so it is listed as unread with the cause. To include it, run `loki knowledge remove <name>`, then `loki knowledge add <folder>`.

In this release the runs start on the machine that holds the checkouts: the machine of the command, or a Hub that runs on it. A Hub that other machines reach starts none and answers 409 `starts_elsewhere` to the acts that would. There the scope can be read and decided, and `loki wide` on the machine with the checkouts carries the owner's own changes. A change made there by a signed-in person shows its scope and goes no further. Giving the items to runners through the work queue is not built yet.

## The path

1. Scoping. Loki reads every connected code repository you may read, searches each for the signs of the change (text it looks for: given by you, or written by a model from your sentence, or, when no model answers, the code words of the sentence itself) and places each one:
   - in: the repository has at least one hit that a model or you cite. A model's "in" without a cited hit is not accepted; the repository is unsure.
   - unsure: there is a hit but nobody has said it applies, for example a name that appears only in a comment or a README.
   - out: no sign found. It is counted and listed with its reason, never dropped.
   - unread: no checkout here, or it could not be read. The cause is on the row.
   The count is always N of N: sources read plus sources unread is every source.
2. You decide the scope. You may put a repository in or out with a reason, set the pilot, and change the plan. The signs are fixed when the change is made; make a new one to look for something else. Go is refused while any repository is unsure, and it names them. A repository that could not be read can be put neither in nor out.
3. Pilot. Loki picks a few repositories that differ most, always with the ones that others in scope depend on. Their runs are ordinary pieces of work.
4. The way. When the pilot ends, Loki writes a short text from what the runs did and what tripped them, and under it what the pilot did not show. A person edits it if needed and approves it under their name. Its hash is kept on every later try and in the run's environment. After approval it cannot be edited; a new wide change is the way to change it.
5. Waves. The rest go in waves, in dependency order from the edges the repositories declare about each other (manifests and the catalogue file). A repository starts only when every repository it needs that is in scope is good or was left out by a person. A wave that is not all good holds the change. With a pilot of none there is no way to approve, and the waves start at once.
6. Held. For each repository that did not end good you choose: send it again with a note, leave it out, or let it stand. Sending again makes the next try of the same piece of work, under the same change id. Letting it stand keeps the label as it is and is written on the try with your name.
7. Done. When the last wave ends. Pull request states keep being read, and the board counts opened, merged and closed.

## Labels

The label of a try is the run's own label, copied. No code of the wide change decides or renames one. An item is good when its newest try's label is VERIFIED or ALREADY_SATISFIED (shown as ALREADY DONE). Any other word, a marked one such as "VERIFIED (signature not checked)" included, is not good. A run that asks a question has not ended for a wide change: it waits, and the board says "Loki has one question for you." A start whose process ended before it made a run, and a run whose process is gone, end with no label and the reason in words.

## The words on the board

`counts` is defined once and printed the same by the page, `loki wide show --json` and the card on Needs you: sources, read, unread, in, out, unsure, left_out, waiting, running, good, not_good, pr_open, pr_merged, pr_closed, spent_usd (null when a run has no price, with `unpriced` beside it).

## Who may do what

On a machine with no Hub, the owner. On a Hub with sign-in, the person who asked and the admins of the organisation; a member held to some repositories sees and changes only those, and the rows, counts and events of the others are absent. Where a sentence that Loki or a person wrote names a repository they may not see, the name is hidden. They cannot decide for the whole change: the scope, the way, stop and a hold on other repositories are for the person who asked and the admins. The lines found in a repository are shown only to people who may read it now.

Go, approve, send again, leave out, stop and undo are a person's acts. An agent credential, a service token, a run token or a queue token is refused with 403 `person_only`. Every act writes one event with the person's name, one audit row and one span.

Loki's own moves (placing, picking the pilot, writing the way, starting and following runs) are Loki's, and say so.

## The record

`<home>/.loki/wide/<id>/` (with an organisation, `<home>/.loki/wide/<org>/<id>/`) holds `record.json` (written whole, by rename), `events.jsonl` (append only, one event per line, numbered one by one) and `lock`. A live holder of the lock refuses a second driver with its name; the lock of a holder that is gone is taken over.

The try is saved before its run is asked for. After a kill, a try with no request id is looked for by its change id first. When no run shows after a minute, the same try is started again, so one try never has two runs.

The text of a wide change is frozen when it is made. No route and no command edits it.

## Stop and undo

Stop ends the running tries and takes nothing back.

Undo lists, for each repository that has a run, what taking it back would do, through that run's own undo (`loki undo <run>`). It reverts merged commits on a new branch or deletes the local branch. It never pushes, it leaves the remote branch and it leaves the pull request open. Applying from the Hub or with `--apply` needs `LOKI_UNDO=1` on the machine; without it the plan is still listed, with the command to run.

## Command line

```
loki wide "<the change>"           make one and print the scope
     [--only a,b] [--sign <words>] [--pilot-count N] [--wave-size N|auto] [--at-once N] [--ask-each-wave] [--no-draft]
loki wide list [--all]
loki wide show [<id>] [--place in|out|unsure|unread] [--repo <name>] [--hits N] [--all]
loki wide scope <id> [--in <repo>] [--out <repo>] --why "..." [--pilot a,b] [--go]
loki wide go <id>                  approve the scope, or decide what happens to each one a wave is held for:
     [--again <repo>] [--leave-out <repo>] [--stand <repo>] [--rest again|leave-out|stand] [--note "..."]
loki wide way <id> [--approve | --edit <file>]
loki wide again <id> <repo> --note "..."
loki wide stop <id> [--reason "..."]
loki wide undo <id> [--apply] [--repo a,b]
loki wide run <id>                 go on carrying a change after the command was stopped
loki wide events <id> [--after N]  everything that was decided, by whom and when
```

`--json` on a command that reads gives one JSON object. With a Hub running on the machine the command calls its routes, so there is never a second driver. Without one, the command itself carries the change and has to stay open, or be picked up again with `loki wide run`; `--no-wait` returns at once.

## Numbers

Montrics counts these runs like any other. The link on the page opens it held to this one change (`#montrics?goal=<id>`).

## Hub routes

| Route | Body | Answer |
|---|---|---|
| `POST /v1/wide` | `{ text, only?, signs?, plan? }` | 201 `{ id }`; 400 empty text; 409 `nothing_connected` |
| `GET /v1/wide` | `?state=open` or `all`, `?repo=` | `{ read_at, wide }` |
| `GET /v1/wide/:id` | | the record without its items, with `counts`, `needs` and `can` |
| `GET /v1/wide/:id/items` | `?place=&state=&wave=&owner=&cursor=&limit=` | `{ items, next }` |
| `GET /v1/wide/:id/events` | `?after=<seq>` | `{ events }` |
| `POST /v1/wide/:id/scope` | `{ set?, pilot?, plan?, go? }` | 200; 409 `not_waiting`; 400 `unsure_left` |
| `POST /v1/wide/:id/way` | `{ text?, approve? }` | 200; 409 outside the way's turn |
| `POST /v1/wide/:id/go` | `{ items?, all?, note? }` | 200; 400 `undecided`; 409 `starts_elsewhere` |
| `POST /v1/wide/:id/stop` | `{ reason }` | 200 |
| `POST /v1/wide/:id/undo` | `{ apply?, repos? }` | `{ plan }`; 409 `undo_off` with apply when it is off |

Reads need the `runs:read` scope, starting one `work:start`, and the other writes `runs:write`. A person held to some repositories reaches these routes and sees only theirs.

## Settings of a plan

`pilot` 3, `wave_size` unset (Loki proposes 5, then doubling), `ask_each_wave` off, `at_once` 3, `draft_pr` on. Loki sets no limit of its own; every one can be set to anything before Go.

## What is not done yet

- No wide change has been tried on real repositories yet.
- Items do not run on runners yet, and the record is a file of this machine, not a shared store.
- Several similar diffs are not grouped for review.
- A coordinated feature across a few repositories, a deploy in order and taking back in reverse, and a change kept as a standing rule are later releases.

`loki workspace affected` is gone: `loki wide` replaces it. `loki workspace run` still works.
