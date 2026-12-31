# CLI reference

Generated from `loki-ts/src/cli/registry.ts` by `scripts/generate-stale-zero.sh` for v13.148.0. Do not edit by hand.
Hidden and legacy-only commands are omitted; see `docs/CLI-INVENTORY.md` for the full inventory.

| Command | Description |
| --- | --- |
| `loki start` | Run the autonomous build (a `jira:KEY` or `linear:KEY` ref also writes the outcome back to that ticket, see docs/trackers.md); an interrupted or cancelled run is offered for resume or a fresh start, and --fresh skips the offer |
| `loki chat` | Interactive chat with the active provider |
| `loki status` | Show run progress and how to resume interrupted work |
| `loki verify` | Deterministic PR verification |
| `loki receipt` (alias: `proof`) | Inspect and share proof-of-run receipts |
| `loki receipt key` | Print the public key that signs receipts (same as loki keys export) |
| `loki receipt list` | List receipts |
| `loki receipt show` | Show a receipt |
| `loki receipt open` | Open a receipt |
| `loki receipt share` | Share a receipt |
| `loki receipt card` | Write the receipt as a card to share: SVG, PDF and text |
| `loki receipt md` | Print a Markdown summary of a receipt |
| `loki receipt line` | Say which run, request and acceptance lines a line of code came from |
| `loki receipt files` | Write the proof as files: the readable page, the signed statement and the pictures |
| `loki receipt bundle` | Write a self-verifying receipt bundle |
| `loki stop` | Stop now or use --graceful to finish the current stage |
| `loki undo` | Plan or apply an undo of a run |
| `loki deploy` | Deploy the built product, or put it at a live preview link |
| `loki deploy environments` | What is in preview, staging and production of each target |
| `loki deploy image` | Sign or import a verified build's image digest for a configured Kubernetes, pipeline, or GitOps target |
| `loki deploy controller` | [Use `request` for a GitOps observation request or `import FILE` to record the signed observation for the same move. Check `controller_verified` in the reply.](DEPLOYMENT.md#import-a-gitops-controller-observation) |
| `loki deploy payments` | [Compare signed payment reports against the approved intake with --expected-outcomes-sha256](DEPLOYMENT.md#reconcile-a-payment-batch) |
| `loki deploy expectations` | Calculate the operation and outcome digests for a private intake file |
| `loki deploy to` | Move a build to preview, staging or production |
| `loki deploy yes` | Say yes to a target, by a named person |
| `loki deploy program` | Plan, deploy across repositories, monitor a local rehearsal or roll back in reverse |
| `loki deploy holds` | What a named person must answer for in a change |
| `loki deploy approve` | Answer a hold, as the approver named for it |
| `loki deploy accept` | Accept a held build with a named operator and reason. Requires `--expected-deploy ID` from the deployment you reviewed in `loki deploy environments --json`. |
| `loki deploy secrets` | Values a deploy needs, kept outside every agent session |
| `loki deploy plan` | What a deploy would change; it changes nothing |
| `loki deploy database` | Create the database of an environment |
| `loki deploy rollback` | Try to restore the previous healthy build. Requires the reviewed `--expected-deploy ID`. If the deployment changed, review the replacement first. GitOps waits for acceptance before reversing pending migrations. |
| `loki deploy incident` | Link an incident to the build that caused it |
| `loki deploy reconcile-data` | [Reopen signed migration results after interrupted acceptance, or review the original SQLite rehearsal state after rollback or automatic reversal. The deployment stays held.](DEPLOYMENT.md#reconcile-an-uncertain-sqlite-reversal) |
| `loki deploy serving` | Ask the target what serves real requests now. For a production target with numbers or availability, also keeps one reading of each |
| `loki deploy recovery` | Turn automatic take-back on or off for a target, by a named approver. With a database it also reverses the release's applied migrations |
| `loki deploy history` | Every deploy, check and rollback |
| `loki deploy watch` | Say what looking after this app is doing now, or turn it on or off (asks the Hub) |
| `loki deploy previews` | The live previews of this project |
| `loki deploy down` | Remove a live preview and its database |
| `loki doctor` | Check setup and explain missing prerequisites; --json, --fix, --requirements, --repo (repo profile with a 0-100 readiness score and fixes) |
| `loki config` | Manage configuration |
| `loki config show` | Show config |
| `loki config list` | List config (alias of show) |
| `loki config init` | Create config |
| `loki config edit` | Edit config |
| `loki config path` | Print config path |
| `loki config set` | Set a value |
| `loki config get` | Get a value |
| `loki control` | Open and manage Loki Hub (open, serve, share, service, link, connect, backfill, prune, stop, status, jobs) |
| `loki control notify` | Send a test notice through each channel that is set |
| `loki control open` | Open the dashboard in your browser (starts it when needed) |
| `loki control serve` | Run the control plane and UI |
| `loki control backfill` | Ship DIR/.loki/runs to the control plane |
| `loki control prune` | Delete matching runs |
| `loki control stop` | Stop the running control plane; with --all, the kill switch (same as loki stop --all): mark every open program stopped and stop every live Loki 10 run |
| `loki control status` | Show control plane reachability |
| `loki control jobs` | Recurring jobs, work that starts by itself: list them with when each starts, how it is doing, last start, cost and pace; add one; turn one on or off; run one now; move the old schedules over |
| `loki control runners` | Experimental: the receipt keys Hub runners reported (keys), and the owner's trust or revocation of one (trust, revoke <runner-id> <kid>); a loki start --program --hub part counts only under a trusted key |
| `loki control grants` | What a goal may do without asking again: list the grants, give one, take one back (a person only) |
| `loki control holes` | Known holes in the dependency files: scan this folder, list what is kept, ask the Hub for a fix, record a person's decision, set the rule, make the report |
| `loki control chat` | Who in chat is which person (`people`, `match`, `unmatch`), how the chat door is connected, and whether it answers |
| `loki control playbooks` | Saved ways of doing a piece of work: list, save from a run, write, run, remove, restore |
| `loki control tools` | The company tools runs may call: list, add, allow or refuse, turn writes on or off, test, call, past calls, remove or forget the sign-in |
| `loki control signals` | Signals from other systems and the proposals made from them |
| `loki control book` | The book of a repository: make (the cost first, then --yes), show, save, edit a paragraph, start or drop an edit |
| `loki control a2a` | Work other agents ask this Hub for: the card, the tasks, cancel one, and the services that may start work inside a limit |
| `loki control env` | Saved set-up environments: save, list, open, forget; keep on or off sets the Environments switch |
| `loki control train` | Work waiting behind other work that touches the same files |
| `loki control backlog` | Sort a repository's open issues into groups, show them, and set how many ready ones are taken a day (take, take off), under the Backlog switch |
| `loki control preview` | A running preview of an app: up, list, down |
| `loki control estate` | What your repositories are built on: scan, show, add or remove a standing rule |
| `loki control teams` | Monthly money pools per team: show, set, remove |
| `loki control numbers` | A number read before and after a change: add a source, watch, read, list |
| `loki control events` | Send this Hub's events to another system: set, test, tail, off; and your own steps asked about each open change (stations list, add, test, remove) |
| `loki control backup` | Copy the Hub's store and its files, without kept keys unless --with-keys |
| `loki control restore` | Put a copy of the Hub's store back, with the Hub stopped |
| `loki control drill` | Rehearse a lost worker and a stale approval on throwaway work; asks a person first |
| `loki control upgrade-preview` | List the store migrations this version would apply, and the backup step; changes nothing |
| `loki control leave` | Check each step of leaving (export, verify, delete, uninstall); deletes nothing |
| `loki control setup` | Turn on the parts that fit one person, a team or a company after one yes to the list and what each uses; --undo puts the last set-up back |
| `loki control share` | Open this Hub to your network (a sign-in page at a second address), close it again, or show where it is open |
| `loki control service` | Keep the Hub running all the time: install or remove a LaunchAgent (macOS) or a systemd user service (Linux), and print the set-up link |
| `loki control link` | Print a new one-time owner link for this computer's Hub, for set-up or when nothing else lets you in |
| `loki control connect` | Make this computer use the Hub at an address as you (a code, then Connect in the Hub); connect off forgets it |
| `loki control unattended` | Opt-in login helper that continues open programs after a reboot or logout |
| `loki issues close owner/repo#N` | Close an issue whose pull request is merged: shows the comment it writes on the issue (what was asked, what Loki's own run showed, what a person was asked to read), then links the pull request, gives the issue its labels and closes it. `--pr N` names the pull request, `--dry-run` changes nothing |
| `loki practice` | Replay reviewed changes from issues and report test results. Include cost, time and the reason for each result |
| `loki practice status` | How far the last practice is, with the result and reason of each change |
| `loki practice stop` | End the running practice; finished changes keep their result |
