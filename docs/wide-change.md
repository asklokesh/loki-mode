# One change, every repository

You say a change once, in a sentence. Loki finds the repositories it applies to, shows the lines that say so, tries it on a few, lets you approve the way of doing it once, and then carries it through the rest in dependency order. Each repository gets an ordinary Loki run with its own proof, its own label and its own pull request. One board follows all of them, and the same line says how far it is for you, for the owners and for whoever asks.

One such change is called a wide change. Command line: `loki wide`. Hub: Work, then "In every repository it applies to" in the start box; the page is `#wide/<id>`.

You make five decisions: what to add, what to change, Go, approve the way, and mark the verified ones ready for review. Loki makes the rest and shows what it decided.

## The whole story, in ten steps

1. Install Loki and open the Hub. The Repositories page lists the repositories Loki found on this machine. There is nothing to learn yet.

2. Add the rest in one act. On Repositories choose "Add many" and give a folder that holds checkouts, the address of an owner on your code host (for example `https://host/acme`), or a file of addresses. Loki uses the sign-in this machine already has, lists what that sign-in may read, and shows one table before it does anything: how many it listed, how many it will add, which it skips and why (archived, forks, empty), which are already here, and how much disk the clones need against what is free. Press Add. A skipped row has "add anyway". From a terminal it is the same act: `loki knowledge add <folder or owner address>`. If the sign-in is lost half way or the disk fills, the rows that were not added wait, and the same command finishes them later; nothing is added twice. The host lists only what your sign-in may read, so a private repository you cannot read is not listed. One call adds every repository in the folder, so you never add them one at a time.

3. Write the change once, in the start box on Work, third choice "In every repository it applies to". An optional second field takes an example: a commit where the change was already done by hand (`commit:<repo>@<sha>`), an issue (`issue:<repo>#<n>`) or a file (`file:<repo>:<path>`). From a terminal: `loki wide "<the change>"`, with `--example` for the example (the example is read with the sign-in of a Hub, so it needs one running on this machine). The text of the change is frozen when it is made.

4. Read the scope. Loki reads every repository you may read and says, for example, "287 of 287 read: 41 need it, 9 I am not sure about, 237 do not." It has already looked more than once: for the words of your sentence, then for other wordings it learned from what it found (a wrapper around the old call, a constant the change removes) and for repositories that declare they depend on the ones found. The rounds are listed on the page and in `loki wide show`. A repository whose only lines are in vendored, generated or lock files is "not sure", never "need it". For a repository with several packages the lines are grouped by package. Under the list Loki asks you to check a sample of five it left out: "This one needs it" puts it in with your reason. A model never puts a repository with a found line out, and never puts one in without a cited line.

5. See the plan with its numbers before Go. "41 runs, 3 at once. About $X to $Y and about H hours, from your last 20 runs on this machine", or, when this machine has no finished run, "No figure yet: the first 3 will give one." These are the model costs the runs recorded, nothing else. The plan also shows the pull requests each owner would get. Two fields are empty unless you set them: stop starting runs at an amount (`--stop-at`), and at most N open pull requests for one owner (`--per-owner`). Press Go.

6. The pilot. Three runs open draft pull requests, and nobody is told yet. The page shows one real change they made (`loki wide diff <id> --repo <name>` from a terminal), the way Loki wrote from them, and what the pilot did not show. If a pilot changed something the search never looked for, the repositories that hold it are put back on "not sure", and the way cannot be approved until you place them. Approve the way.

7. The rest run in order. A library others depend on goes first, and the repositories that depend on it wait until its pull request is merged, not just verified. The card names the owners it waits for. "The others can go now" lets them start anyway, with an optional version to use that goes into their briefs as data (`loki wide go <id> --others --use-version "<version>"`). A repository nothing depends on never waits. When many fail for the same reason, you get one card for the reason, not one per repository. A start that the machine refuses, for a lost sign-in or a full disk, holds the change once and uses up no try.

8. Owners get a pull request that explains itself. Once the way is approved, Loki posts one comment on each pull request: what this is, who asked and when, why this repository (the lines found), how it was done and that it was tried first elsewhere, what was checked, how to ask for a change (an ordinary review comment, or a commit on the branch) and how to say no (close it: Loki does not reopen it and you see the owner's last words under "The owner said no"). A host that does not allow a comment is told so on the row and nothing is posted. You mark the verified drafts ready for review in one act: "Mark the N verified ready for review", or `loki wide ready <id>`.

9. Anyone asks "are we done". The board, `loki wide show` and Montrics print the same line: how many are in scope, merged, open by owner with their age, left out with reasons, what was spent and what that is per merged pull request.

10. The end. When the last pull request is merged, Loki searches every repository again and says "The old way is in 0 places", or names the places and why (still open, left out, the owner said no, a repository added since). You can look again on any later day with `loki wide look <id>`. `loki wide undo <id>` lists what taking the change back would do in each repository.

## What it needs

The repositories must be connected to the knowledge layer of the machine (step 2). A wide change reads that layer and nothing else, so a repository that is not connected is not found. With nothing connected, creating one says how to add them: "Add many" on Repositories in the Hub, `loki knowledge add <a folder that holds your checkouts>` from a terminal. A Hub that already knows some folders reads them without another command.

A run starts in a checkout on the machine that runs it, and a copy Loki keeps up to date for itself is such a place too. In this release the runs start on the machine that holds the checkouts: the machine of the command, or a Hub that runs on it. A Hub that other machines reach starts none and answers 409 `starts_elsewhere` to the acts that would. There the scope can be read and decided, and `loki wide` on the machine with the checkouts carries the owner's own changes. A change made there by a signed-in person shows its scope and goes no further.

## The path, in detail

1. Scoping. Loki reads every connected code repository you may read, searches each for the signs of the change (given by you, or written by a model from your sentence, or, when no model answers, the code words of the sentence itself) and places each one:
   - in: the repository has at least one hit that a model or you cite.
   - unsure: there is a hit but nobody has said it applies (a name in a comment or a README, lines only under vendored or generated files, a dependent of a repository that was found, a repository that holds a name the pilot removed).
   - out: no sign found. It is counted and listed with its reason, never dropped.
   - unread: no checkout here, or it could not be read. The cause is on the row.
   The count is always N of N: sources read plus sources unread is every source.
2. You decide the scope: put a repository in or out with a reason, set the pilot, change the plan. Go is refused while any repository is unsure, and it names them. A repository that could not be read can be put neither in nor out.
3. Pilot. Loki picks a few repositories that differ most, always with the ones that others in scope depend on. Their pull requests are drafts and no owner comment is posted before the way is approved.
4. The way. When the pilot ends, Loki writes a short text from what the runs did and what tripped them, and under it what the pilot did not show. A person edits it if needed and approves it under their name. Its hash is kept on every later try and in the run's environment. After approval it cannot be edited; a new wide change is the way to change it.
5. Waves. The rest go in waves, in dependency order from the edges the repositories declare about each other (manifests and the catalogue file). A repository starts only when every repository it needs that is in scope has its pull request merged, or was left out by a person, or a person let the others go. A wave that is not all good holds the change.
6. Held. For each repository that did not end good you choose: send it again with a note, leave it out, or let it stand. Sending again makes the next try of the same piece of work, under the same change id. Letting it stand keeps the label as it is and is written on the try with your name. A pull request the owner closed is never sent again by "all"; sending it again is a person's act, with a note.
7. What the owners say. Loki does not answer a review by itself in this release. The pull request is an ordinary one: anybody can comment on it or push to its branch.
8. Done. When the last wave ends, Loki searches again and writes where the old way still is. Pull request states keep being read.

The last search reads each repository as it was last synced to this machine. A pull request merged a moment ago is counted once its repository is synced; Look again reads them once more.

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
loki wide "<the change>"           make one and print the scope, the plan and its figures
     [--only a,b] [--sign <words>] [--pilot-count N] [--wave-size N|auto] [--at-once N] [--ask-each-wave] [--no-draft]
     [--example commit:<repo>@<sha> | issue:<repo>#<n> | file:<repo>:<path>] [--stop-at <usd>] [--per-owner N]
loki wide list [--all]
loki wide show [<id>] [--place in|out|unsure|unread] [--repo <name>] [--hits N] [--all]
loki wide scope <id> [--in <repo>] [--out <repo>] --why "..." [--pilot a,b] [--go]
     [--pilot-count N] [--wave-size N|auto] [--at-once N]
loki wide go <id>                  approve the scope, or decide what happens to each one a wave is held for:
     [--again <repo>] [--leave-out <repo>] [--stand <repo>] [--rest again|leave-out|stand] [--note "..."]
     [--others [--use-version "<version>"]]   let the repositories that depend on a library go before its pull request is merged
loki wide way <id> [--approve | --edit <file>]
loki wide again <id> <repo> --note "..."
loki wide stop <id> [--reason "..."]
loki wide undo <id> [--apply] [--repo a,b]
loki wide run <id>                 go on carrying a change after the command was stopped
loki wide events <id> [--after N]  everything that was decided, by whom and when
loki wide look [<id>]              search every repository again for what is left of the old way
loki wide ready <id> [--repo a,b]  mark the verified draft pull requests ready for review
loki wide diff <id> --repo <name>  the change one of the first few made
```

`show` prints, near the top, the one line everybody gets: "41 in scope: 37 merged, 3 open (payments 2, search 1), 1 the owner said no. Spent $S, $T per merged. The old way is in 4 places in 3 repositories." Before the first search at the end it says "not searched again yet". `--json` on a command that reads gives one JSON object with the same `headline`, the plan, the rounds, `left` and the counts by owner.

`ready`, `go` and the other acts are a person's: an agent seat is refused with exit 4. `look` writes what it found on the record, so it is a person's too; `diff` only reads.

With a Hub running on the machine the command calls its routes, so there is never a second driver. Without one, the command itself carries the change and has to stay open, or be picked up again with `loki wide run`; `--no-wait` returns at once. Without a Hub the owners' comment and the pull request state go through `gh` on this machine, so they work for GitHub pull requests only; an example needs a Hub.

## Numbers

Montrics counts these runs like any other. The link on the page opens it held to this one change (`#montrics?goal=<id>`).

## Hub routes

| Route | Body | Answer |
|---|---|---|
| `POST /v1/wide` | `{ text, only?, signs?, plan?, example? }` | 201 `{ id }`; 400 empty text or `not_yours` for an example the asker may not read; 409 when nothing is connected |
| `GET /v1/wide` | `?state=open` or `all`, `?repo=` | `{ read_at, wide }` |
| `GET /v1/wide/:id` | | the record without its items, with `counts`, `headline`, `by_owner`, `needs` and `can` |
| `GET /v1/wide/:id/items` | `?place=&state=&wave=&owner=&cursor=&limit=` | `{ items, next }` |
| `GET /v1/wide/:id/events` | `?after=<seq>` | `{ events }` |
| `POST /v1/wide/:id/scope` | `{ set?, pilot?, plan?, go? }` | 200; 409 `not_waiting`; 400 `unsure_left` |
| `POST /v1/wide/:id/way` | `{ text?, approve? }` | 200; 409 outside the way's turn |
| `POST /v1/wide/:id/go` | `{ items?, all?, note?, others?, use_version? }` | 200; 400 `undecided`; 409 `starts_elsewhere` |
| `POST /v1/wide/:id/stop` | `{ reason }` | 200 |
| `POST /v1/wide/:id/undo` | `{ apply?, repos? }` | `{ plan }`; 409 `undo_off` with apply when it is off |
| `GET /v1/wide/:id/diff` | `?repo=<name>` | `{ repo, run_id, diff, cut }` |
| `POST /v1/wide/:id/ready` | `{ repos? }` | `{ marked, not: [{ repo, why }] }`; person only; 409 before the way is approved |
| `POST /v1/wide/:id/look` | | the view, with `left` read again; person only |

Reads and `look` need the `runs:read` scope, starting one `work:start`, and the other writes `runs:write`. A person held to some repositories reaches these routes and sees only theirs.

## Settings of a plan

`pilot` 3, `wave_size` unset (Loki proposes 5, then doubling), `ask_each_wave` off, `at_once` 3, `draft_pr` on (always on for the pilot). `stop_at_usd` and `per_owner_open` are empty and are set by a person only; they can be changed while the change is running or held. Loki sets no limit of its own; every one can be set to anything before Go.

## What is not done yet

- No wide change has been tried on real repositories yet.
- Items do not run on runners yet, and the record is a file of this machine, not a shared store.
- Several similar diffs are not grouped for review.
- A review comment or a red check from an owner is not answered automatically, and a repository that came out good cannot be sent again.
- A sign cannot be added after the first reading. Give it with `--sign` when the change is made.
- A coordinated feature across a few repositories, a deploy in order and taking back in reverse, and a change kept as a standing rule are later releases.

`loki workspace affected` is gone: `loki wide` replaces it. `loki workspace run` still works.
