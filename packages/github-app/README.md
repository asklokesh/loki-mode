# Loki verify GitHub App

Status: built, not yet registered and not yet run against GitHub (github.com or a GitHub Enterprise Server). The hermetic test (`tests/min/github-app.sh`, against a fake GitHub API) is written and has not been run either. Nothing here has been seen working end to end; treat the first real install as the first test.

A team installs the App and picks repositories. The service then opens one pull request in each picked repository that adds `.github/workflows/loki-verify.yml`, the file that turns on the "Loki verify" check. It is a separately hosted service with its own dependencies: it is not part of the npm package (`package.json` "files" does not list it).

The separate opt-in listener for one enrolled GitHub Enterprise Server repository
reads incident identity metadata through a local socket. It is not started by the
workflow setup service. See [Read an enterprise payment incident](../../docs/DEPLOYMENT.md#read-an-enterprise-payment-incident).

## What it does and does not do

- On `installation.created` and `installation_repositories.added` it queues the picked repositories. On every start it also reads all installations from GitHub and queues all their repositories, so a restart picks up anything a lost queue or a missed webhook left behind (a pass that fails is tried again after 30 seconds, then at growing intervals up to 10 minutes, until one succeeds). Every step is idempotent, so that pass opens only missing pull requests.
- For each repository it reads the repository record, the pull request list, the default branch, and whether the file exists on it. It writes three things at most: the branch `loki/add-verify`, one file on that branch, and one pull request from it. It never pushes to the default branch, never changes another file, never merges.
- It skips a repository when: it is archived, disabled, a fork, or empty; the file already exists on the default branch; the branch `loki/add-verify` exists; or a pull request from that branch was ever opened, open or closed (a closed one means the team said no, so it is never reopened). Each skip is logged with its reason.
- It does not skip repositories that have GitHub Actions turned off: reading that setting needs the "administration" permission, which the App does not ask for. The pull request is opened anyway and the file does nothing until Actions is on.
- A pull request that fails to open (after the branch and file were written) is cleaned up by deleting our own branch, so the next run can try again. If the process is killed hard between creating the branch and opening the pull request, the branch stays and the repository is skipped as "branch exists" from then on: delete `loki/add-verify` in that repository to let it try again. A normal stop (SIGTERM) finishes the repository in progress, then stops before the next one (also for an "all repositories" install), and cuts any rate-limit wait short.

## Permissions

Exactly these, set in `src/manifest.ts`: contents write, workflows write, pull requests write, metadata read. No events are subscribed (GitHub delivers `installation` and `installation_repositories` to every App). GitHub makes an App ask for write access to the contents of the picked repositories to add one file; the service uses it only as described above and reads no other code. Teams that refuse that can run `loki verify-pr init --link` (added with the 11.248.0 work, not in every tree) or copy the file themselves.

## Register the App (the owner, once)

```
cd packages/github-app && bun install --frozen-lockfile --ignore-scripts
bun run register -- --url https://where-the-service-runs.example --out "$HOME/loki-verify-app.env"
```

This serves one page on 127.0.0.1 only. Open the printed address, click the button, approve on GitHub. GitHub redirects back, the one-time code is exchanged, and the App id, slug, webhook secret and private key are written to the file you named, with mode 600 (an existing file is never overwritten). The script prints no secret, and does not store the OAuth client secret. Options: `--org ORG` registers under an organization, `--name`, `--private` (only the owning account can install it). The file is created, empty and with mode 600, before anything is registered, so a path that cannot be written fails at the start; if registration does not finish (Ctrl-C included), the empty file is removed. It holds the private key: keep it outside the repository (the command above writes it to your home directory; `*.env` is also git-ignored and excluded from the image build context).

For a company's own server, set `GH_HOST=ghe.example.com` for the same command; the credentials file then also holds `GH_HOST` (with `http://` when the server is given that way). A `*.ghe.com` data residency host is refused for now. The install link on a server is `https://<host>/github-apps/<name>/installations/new`. Each company registers its own App on its own server, and runs its own copy of the service.

## Run it (anywhere a container runs)

```
docker build -f packages/github-app/Dockerfile -t loki-verify-app .      # from the repository root
docker run -p 8080:8080 --env-file "$HOME/loki-verify-app.env" loki-verify-app
```

Or without a container: `bun src/server.ts` with the same variables in the environment. The service must be reachable by GitHub at the `--url` you registered (HTTPS in front of it is the host's job). Give a container a stop grace period of 30 seconds or more.

| Variable | Meaning |
| --- | --- |
| `APP_ID`, `WEBHOOK_SECRET` | required; the service refuses to start (exit 2, naming the variable) without them |
| `PRIVATE_KEY` or `PRIVATE_KEY_FILE` | required, one of them; a PEM, with real newlines or literal `\n` |
| `GH_HOST` | a GitHub Enterprise Server host (`ghe.example.com`); unset means github.com. API base is `https://<host>/api/v3` |
| `RUNS_ON` | runner label passed to the workflow generator for a server that is not github.com |
| `PORT` | default 8080 |
| `APP_SLUG` | the App's name in its install URL; read from GitHub when unset |
| `PACE_MS` | pause after each opened pull request, default 1000 (GitHub asks for about a second between writes) |

A `GH_HOST` or `RUNS_ON` the workflow generator refuses stops the service at start (exit 2).

Routes: `GET /` the install page, `GET /healthz`, `POST /webhook` (signature required; 401 without a valid `X-Hub-Signature-256`, 202 once accepted).

The Dockerfile pins its base image by exact tag (`oven/bun:1.4.2`), not digest: no digest is recorded in the repository to copy. The image build runs `server.js --check`, which fails the build if the bundled workflow generator cannot load.

## Queue, restarts and limits

GitHub gets its 202 at once and the work happens after, in memory. One repository is processed at a time per installation, up to 4 installations in parallel, at most 20000 repositories queued (more are dropped and logged as `queue full`). The Octokit throttling plugin is turned off; this service's own pacing and waits below are the only ones. When GitHub says to slow down (403 or 429 with retry-after or an empty quota) the service waits and retries, and it sleeps until the reset time when a response shows the quota nearly spent.

A restart loses whatever was queued. There is no `POST /reconcile` and no reinstall step: the startup pass on the next start does the same job for every installation, and it is safe to repeat. After a long outage, restart the service. A very large organisation means that pass reads every repository again on each start (a few GitHub calls per repository).

## What is stored

Nothing. There is no database and no file the service writes: GitHub already keeps the installations and their repositories. The credentials live in the environment you give it.

## What is logged

One JSON line per event on stdout: start, webhook received (event name, installation id, selection, repository count), queued, opened (repository and pull request number), skipped (repository and reason), error (repository and the first line of the error, with anything shaped like a token masked), rate-limit waits, idle, stopped. Never a token, a key, a signature or a webhook payload body. Repository names and installation ids are logged.

## Remove it

Uninstall the App from the organization or account settings (GitHub then stops sending events), delete the App in its settings if you registered it, and stop the service. Pull requests it opened stay as they are; closing one is the way to say no, and the service never opens another in that repository. Nothing else needs cleaning up because nothing was stored.

## Notes for whoever builds on this

`src/workflow.ts` imports the one generator, `initWorkflow(version, { host, runsOn })` in `loki-ts/src/commands/verify_pr.ts`, and passes the repository's `VERSION` file as it was at build time. That import pulls the engine's graph into the bundle (about 700 modules, 7.6 MB). Moving `initWorkflow` into a small module that `verify_pr.ts` re-exports would shrink the image and drop three of the Dockerfile's installs.
