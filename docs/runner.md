# The always-on runner

A runner is Loki on a machine that stays on: a small cloud machine, or a CI runner you own. It takes work from your Hub, builds it, and keeps at it while your laptop is closed. You start, answer, approve and stop its work from the Hub, team chat, one tracker or the command line.

This is one runner for one team. A fleet of runners is not built.

What has been shown so far is shown by tests with a stub model: real processes, a real Hub and the real engine, killed and started again. No real goal has been left on a runner for 48 hours yet, and the container has not been run by these tests.

## Start it

You need a Hub the runner can reach, with its queue on, and its token. One command starts a Hub and a runner on the same machine:

```bash
export LOKI_CONTROL_TOKEN="$(openssl rand -hex 32)"   # keep it in a secret store
export ANTHROPIC_API_KEY=... GITHUB_TOKEN=...
LOKI_QUEUE=control docker compose -f deploy/hub/compose.yaml --profile runner up -d --build
```

With a Hub that is already there (started with `LOKI_QUEUE=control`), the runner alone:

```bash
docker run -d --name loki-runner --init --restart unless-stopped --stop-timeout 60 \
  --user 0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --security-opt no-new-privileges \
  -e LOKI_CONTROL_URL -e LOKI_CONTROL_TOKEN -e ANTHROPIC_API_KEY -e GITHUB_TOKEN \
  -v loki-runner-work:/workspace -v loki-runner-home:/home/loki/.loki \
  asklokesh/loki-mode runner start
```

The container starts as root only to hand its settings over: Loki then becomes the ordinary user `loki`, with no capability left, before it takes any work. See [What the runner holds](#what-the-runner-holds).

On a CI runner you own, or any machine with Loki installed, it is the same command without the container:

```bash
LOKI_CONTROL_URL=https://hub.example.internal LOKI_CONTROL_TOKEN=... loki runner start
```

Add `--once` for a scheduled CI job that should take one piece of work and end. Keep the job's folder and `~/.loki` between jobs, or a job that is cut off starts its work again. `--no-pr` keeps the runner from opening pull requests, and `--max-total-cost USD` stops it taking further work once its spend reaches that amount (`runner give` accepts `--no-pr` too).

The runner says which Hub it takes work from and shows on the Hub's runner list. `LOKI_RUNNER_NAME` names it there.

## Give it work

- From the Hub: start an issue or a goal as usual. On a Hub that serves other machines every start goes to the queue.
- From a laptop, a run that is already going: `loki runner give`. It stops the run here, puts its branch and its record on your repository's origin, and the runner goes on with the same run. You can close the laptop. `loki stop <run id>` still stops it.
- From a laptop, an issue: `loki runner give acme/api#12`. A run of that issue that is going or was stopped here moves as above, also when it works in a folder of its own. With no such run the runner starts the issue, from its open Loki pull request when there is one.
- From chat or the tracker: see below.

`loki runner give` pushes two things to origin: the run's branch, and the run's folder (its event log, plan and checks) under `refs/loki/evidence/<run id>`. The tests and the proof an independent session wrote are in that folder encrypted, with a key made from the Hub's token, so a build session on the runner cannot read them out of git. The security scan reads the change first and a refusal keeps everything here. Set `LOKI_CONTROL_URL` and `LOKI_CONTROL_TOKEN` on the laptop.

A run of a GitHub issue takes its claim along. The issue stays reserved for that run while it waits for the runner, for 24 hours at most, so nobody else starts it in between. The runner then goes on under the same claim and on the same branch, and opens or updates the pull request. `loki claim --takeover <issue>` frees the issue sooner. When another run already works on the issue, nothing is handed over and Loki says who has it.

The run keeps its id, its place in the Hub and its whole record. Its checks are measured on the runner, which installs the project's dependencies again.

## What happens when it stops

The two folders `/workspace` and `~/.loki` hold everything a restart needs.

- Killed, or the machine loses power: when the runner starts again it goes on with the piece of work it held, under the same run. Files the session had already written count as the run's work and are checked like any other. If only the runner died and its build lived on, the build is ended in order first, so nothing is worked on twice.
- Asked to leave (one SIGTERM, as `docker stop` sends): the runner finishes the piece of work it holds, takes no more and exits. If the stop timeout ends first, it is killed, as above.
- Stopped in order (a second SIGTERM, or SIGINT): the build stops, its work so far is on its branch, and the next start goes on with it.
- The Hub is away for a while: the build goes on for as long as its lease lasts (5 minutes by default), and every event the Hub missed is sent when it is back.
- Gone for good: its work returns to the queue when the lease ends, and another runner starts it again. When the Hub has received the record that the lost run
  started a push or a pull request, and the item is not a GitHub issue, the item is held for a person to check the repository first. A record that never
  reached the Hub cannot hold it.
- Killed after a run ended and before the Hub heard: the next start reports that end and does not run the work again. An interrupted look is not run a
  second time. A part of a goal whose result is already on origin is completed from it.
- The Hub refuses the token or limits the rate (401, 403, 429) when an end is reported: the result is kept and sent again. With `--once`, the runner exits
  with the run's code (75 when that is 0) and the next start sends it.

The folder of each piece of work stays under `/workspace/.loki`. Nothing removes old ones, so look at the disk now and then.

If you edit files in the folder of a run that was killed, your edits stay yours: they are not taken in as the run's change, and the receipt names them. When one of them is code, the checks ran with it there, so the run is held for you to look at and not called verified.

## Where its sessions run

In 13.4.0 a runner's sessions run in the runner itself. The container and Kubernetes box drivers, the stop that reaches boxes and the settings are described in [runtime.md](runtime.md).

## Stop a goal

| From | How |
| --- | --- |
| The Hub | Stop on the run's page |
| The command line, on any machine with the Hub's address and token | `loki stop <run id>` |
| Chat | `stop` in the thread |
| The tracker | a comment that says `stop` |

The runner hears it within 10 seconds, gives the run 15 seconds to reach the end of its current step, and then ends it: 45 seconds at most. The work so far stays on the run's branch. The run ends as stopped, and its record says who stopped it and from where. A run stopped while its runner is down gets that end when the runner starts again.

## Chat and the tracker

`loki runner listen` receives messages from Slack and tickets from Linear. It starts nothing itself: it puts goals on the Hub's queue and reads back what happens. Run it beside the runner or the Hub, behind an address those services can reach.

```bash
loki runner listen --port 3000        # /slack and /linear; binds 127.0.0.1 unless --host is given
```

Everything that comes in is treated as untrusted. A request counts only when the service signed it in the last five minutes, a named person sent it, and it came from a connected place. The place decides the repository. The words are only ever a goal, an answer, a yes, `stop`, or nothing, and a goal reaches the build as quoted text that cannot end its own quote.

Every message that needs a person ends with a link to one page of the Hub, Needs you, where each question, approval and hold that waits for you is listed with its answer on it. An answer given there reaches the run the same way as a reply here. Set `LOKI_CONTROL_PUBLIC_URL` to the address people open the Hub on, or the link is the Hub's own.

### Slack

| Setting | What it is |
| --- | --- |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | From your Slack app. Scopes and events are in [slack.md](slack.md); send events to `/slack`. |
| `LOKI_SLACK_CHANNELS` | Connected channels and their repository: `C012ABC=acme/api,C034DEF=acme/web` |
| `LOKI_SLACK_ALLOWED_USERS` | Who may start work, answer and stop: Slack user ids, or `*` for everyone in a connected channel |
| `LOKI_SLACK_APPROVERS` | Who may approve; they need not be on the list above. Empty: nobody can approve from chat. `id=Full Name` also lets that person say yes to a deploy target |

Mention Loki with a goal, or with an issue of the channel's repository (`acme/api#12`). It answers in the thread with the run's link. When the run needs a decision the question comes to the thread; reply with a number, your own words, or `decide`. When a finished run waits for a person's yes, the thread lists what for; say `approve all` or `approve 1 2`.

### Linear

| Setting | What it is |
| --- | --- |
| `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SECRET` | The key Loki comments with, and the webhook's secret. Send issue and comment events to `/linear`. |
| `LOKI_LINEAR_TEAMS` | Connected teams and their repository: `ENG=acme/api` |
| `LOKI_LINEAR_STEER_ACTORS` | Who may start work, answer and stop: Linear user ids |
| `LOKI_LINEAR_APPROVERS` | Who may approve; they need not be on the list above. `id=Full Name` also lets that person say yes to a deploy target |
| `LOKI_LINEAR_LABEL` | The label that starts work. Default `loki` |

Put the label on a ticket, or comment `/loki start`, and the ticket's title and description become the goal. The run link, questions and results are comments; reply in a comment. Linear is the one tracker connected this way. Jira still starts runs on the machine that hosts the trigger server ([trackers.md](trackers.md)).

A yes for one deploy target can be said from chat by a named approver: `approve deploy <target> <preview|staging|production>`, with a commit (7 to 40 hex) after the environment when the yes is for one build. Write the approver as `id=Full Name` in `LOKI_SLACK_APPROVERS` or `LOKI_LINEAR_APPROVERS` (`U123=Ada Lovelace,U456=Grace Hopper`). The Hub records it as `loki deploy yes --by "Ada Lovelace" --via slack:U123` does, and the name must also be an entry of `production.approvers` in `.loki/policies.json`, or the Hub refuses and says so. Someone who is not on the approvers list gets the same refusal as for `approve`, and an approver written as a bare id (no name) is told a deploy target cannot be approved from there. Words after the environment and commit are never read, so nothing is recorded for them. An agent cannot say yes for a person.

### Recover a conversation after a restart

Keep the listener's working folder. It saves the original repository, initiator and connection in `.loki/runner/chat.json` or `.loki/runner/tracker.json`. The channel or team must still point at that repository and the initiator must still be allowed to start work. The person replying must also have permission for that action.

If a signed event identified the workspace, updates pause after a restart until an authorized participant replies in that same workspace and thread. To check in without answering, reply with `/loki status` on the Linear ticket or mention Loki followed by `/loki status` in the Slack thread.

Check the listener's local log for the queue item and reason when a conversation pauses. A changed connection or missing authorization on an older record leaves the work on the original Hub. Review it there, or start a new goal in a new thread. Disconnecting a listener cannot withdraw an operation the Hub has already accepted. Stop that work on the Hub.

Use a separate listener folder per workspace. Some events omit workspace IDs. In that case the listener relies on the configured Hub and provider addresses, the repository mapping and the original initiator. Give each Linear workspace a distinct, stable `LOKI_LINEAR_ACCOUNT` name. A credential change alone cannot tell the listener whether a workspace changed.

## What the runner holds

It holds the Hub's token, the model sign-in and a GitHub token that can push and open pull requests. Give it nothing else. A deploy credential set on the runner by mistake (a hosting token, a cloud key, a cluster config) is removed before a run starts, so no build session and no check can read it. List a name in `session.keep_env` in `~/.config/loki-mode/settings.json` when your tests need it.

The run gets a token that can only send its own events, never the Hub's token.

What a process was started with stays readable to every process of the same user for as long as it runs (`/proc/<pid>/environ` on Linux, `ps -E` on macOS), and a build session is such a process. So the runner does not keep its secrets there:

- `loki runner start` and `loki runner listen` start again at once with an environment that holds no secret, and read the secrets once from a pipe. The runs they start get theirs the same way, and so does the worker of a run whose sessions are in containers: it asks the Hub which hosts are allowed.
- On Linux the runner, each run and its worker also close their own `/proc` entry to other processes of the same user.
- In the container the first process, which Docker starts with every setting, belongs to root, and the sessions belong to `loki`.

A runner is held to the time bound and the canary cases with `bun loki-ts/scripts/conformance.ts --adapter all --runner`.

A build session still has the model sign-in it needs to work. If the container is started without `--user 0`, as 13.0 documented it, the runner works as before and says that the token can be read and how to mend it. On macOS nothing closes a process's memory or `ps -E` to the same user, so what protects the token there is that it is never in an environment.
