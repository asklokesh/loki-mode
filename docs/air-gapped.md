# Running without egress

If your code cannot leave your network, most of this category is unavailable to
you regardless of what the sales conversation suggests.

## Where the tools actually stand

Verified from vendor documentation, 2026-07-31:

| Tool | Air-gapped |
|---|---|
| Devin | **Yes, as a beta** (checked 2026-12-26). The [air-gapped build](https://docs.devin.ai/federal/air-gapped/overview.md) of Devin Desktop and the CLI uses model endpoints you host. The hosted product does not run disconnected: single-tenant VPC via AWS PrivateLink, customer-managed KMS, a federal docs tree -- but "Devin's brain... always resides within Cognition's Cloud." |
| Cursor | No. Cloud service; embeddings are uploaded (obfuscated and encrypted). |
| Claude Code | Partly. Runs against Bedrock / Vertex / Foundry in your own cloud, so data residency is yours -- but a model endpoint is still required. |
| Lovable, Replit, Emergent | No. Browser products on their infrastructure. |
| opencode | Structurally yes (MIT, self-hostable) -- but no SSO, audit logs, or support. |

Devin's is the strongest enterprise packaging in the category. Its hosted
product still cannot run disconnected, which is a structural property of a hosted
control plane. Its air-gapped build, a beta, is a separate product.

## What we measured

Executed 2026-07-31 with outbound HTTP forced through an unroutable proxy --
not a flag, not an assumption. Every one of these returned a real result with
egress severed:

| Command | Result |
|---|---|
| `loki version` | works |
| `loki doctor --json` | works |
| `loki plan <spec> --json` | works -- full cost and complexity estimate |
| `loki heal <repo> --assess --json` | works -- maturity, ranked targets, runtime |

The whole evaluate-before-you-buy path runs disconnected. You can assess a
legacy codebase, estimate what a build would cost, and verify an existing
receipt without a single packet leaving the machine.

Checking a receipt is offline too: `loki verify <run id>` reads only the run
directory (`.loki/runs/<run id>/`) and the signing key, or the key given with
`--pubkey`, so an auditor gets a genuine verdict with no network. It makes a
network call only with `--url`. A signed pull request check
(`loki verify FILE --repo ...`) reads Sigstore's public keys over the network
unless you pass them with `--trusted-root FILE`; with `LOKI_AIRGAP=true` it
fetches nothing and answers UNCHECKED without that file. (The two receipt rows this table used to carry
were measured on the proof pages of the removed legacy loop.)

## The one required egress, stated plainly

```sh
loki doctor --airgap
```

`bin/loki` routes the flag straight to the bash audit regardless of route, so
no `LOKI_LEGACY_BASH=1` prefix is required. It prints the egress inventory. On
a default install it reports exactly one REQUIRED point:

```
REQUIRED  model inference -> https://api.anthropic.com
optional  telemetry           [on]  -> https://us.i.posthog.com
optional  update check        [on]  disable: LOKI_AIRGAP=true or export LOKI_NO_UPDATE_CHECK=1
```

It judges the provider `loki start` would use (the project's saved
`loki provider set` choice, else `LOKI_PROVIDER`), and runs on both the default
route and `LOKI_LEGACY_BASH=1`. `--json` gives the same inventory for scripts.
It covers the egress the engine configures, and names what it does not audit
because it depends on the project: package installs (the app runner's npm, pip
and docker steps for the built app, the dashboard venv from PyPI, and
quality-gate tools fetched by `npx` when not installed locally; mirror or
pre-install them, since a failed `npx` fetch fails that gate) and the delegate
PR (`git push` and `gh pr create` after a successful run when `gh` is
installed; `LOKI_DELEGATE_PR=0` turns it off).

With a non-claude provider selected, `loki quickstart` never prompts the
`claude` CLI, even when one is installed: its intent check falls back to its
deterministic path.
`LOKI_ALLOW_CLAUDE_SIDECALLS=1` restores that claude call, and the audit then lists them as REQUIRED egress, so it cannot read air-gap ready.

**We cannot run a build with no model at all.** Nobody can. What we can do is
let you point at a model you host. Only a local-weights provider clears the
required line: opencode with an `ollama/` or `lmstudio/` model
id in its own variable (for example
`LOKI_OPENCODE_MODEL=ollama/qwen2.5-coder`), or Loki's own loop pointed at a
server on this machine. An Ollama cloud model (a `:cloud`
or `-cloud` tag) runs on ollama.com and is still reported as required. The
verdict comes from the model id; the audit does not read where your Ollama or
LM Studio endpoint listens, so confirm that yourself. Loki's own loop needs no agent program and no opencode settings: point it at your
server and name the model as the server does. This is the whole setup on a machine
that has Docker and the sandbox image (`loki sandbox build` needs the network; build
the image where there is one and load it here with `docker load`):

```sh
export OPENAI_BASE_URL=http://localhost:8000/v1    # vLLM, llama.cpp, LM Studio, Ollama
export LOKI_PROVIDER=loki LOKI_ACP_MODEL=my-coder
export LOKI_TELEMETRY=off LOKI_NO_UPDATE_CHECK=1
loki doctor --airgap                               # the model line then reads "your own server on this machine"
loki start --no-pr "add a --json flag to the export command"
```

A session of it can reach that server and the package registries, nothing else, and
only through a proxy. With no route out, a package install inside a session fails, so
install the repository's packages before the run.
Loki's own judge calls go to a Claude model; without one they are not made, and rules
read what they would have settled. An in-network gateway for
claude (`ANTHROPIC_BASE_URL`) keeps traffic inside
your network, but the audit still counts it as required egress.

Usage and run reports are on by default. For offline environments set
`LOKI_AIRGAP=true` before starting Loki. The audit shows the current state.
Use `DO_NOT_TRACK=1` or `loki telemetry off` to disable reporting separately.
See [PRIVACY.md](./PRIVACY.md).

## Hosts written into the code

The audit also lists the outside hosts that Loki's code names itself, under
"Hosts written into Loki's code" (`fixed_hosts` in `--json`): what each is for,
how to switch it off, and whether this environment has switched it off. A host
is called only when its feature is used. `LOKI_AIRGAP=true` stops the update
check, telemetry (the command line, the loki-seal hook and
the welcome page; crash reports are still written on the machine), the public hole lookups and the Sigstore key fetch. It does
not block the rest:

- Code host reads and writes (`gh`, `git`) are listed, not blocked, because a
  site may run its own code host.
- Package registries, model providers, Slack, Linear, Neon, Sentry and Docker
  Hub are reached when the matching feature or setting is used.
- `loki doctor` asks for model capabilities whenever `ANTHROPIC_API_KEY` is set:
  at `ANTHROPIC_BASE_URL` when you set one, and not at all under
  `LOKI_AIRGAP=true` without one.

The list does not cover hosts that other programs choose (Claude Code, opencode,
`gh`, package managers, deploy and tunnel CLIs). A firewall is the control that
does not depend on a list.

## Known holes with no network

The default hole scanner and the list of holes in active use need the network. With `LOKI_AIRGAP=true` neither public host is tried: each answers "could not run, no outside network", never zero, and the order falls back to danger. A mirror named in `LOKI_OSV_URL` or `LOKI_EXPLOITED_URL` is still called. Without `LOKI_AIRGAP` and with no route out the answer is "could not run" (a failure that may be retried). To scan offline, set `LOKI_HOLE_SCANNER=command` and point it at a program that reads a local copy of the advisory data (see `docs/known-holes.md`).

## Why `unknown` is the right answer offline

`loki heal --assess` reports `dependency_staleness: unknown` and always will
without a network call. We know your manifest pins lodash 3.x; we do not know
what is current upstream, and we will not guess.

That refusal is what makes the assessment trustworthy inside a disconnected
network. A tool that fabricates a staleness number offline is more dangerous
than one that declines.

## Honest limits

- **A model endpoint is required.** If you have no model at all -- not local,
  not in-network -- we cannot build anything, and neither can anyone else.
- **The five mutating healing phases need a provider.** Only `--assess` is
  genuinely zero-dependency.
- **Not measured here:** a full disconnected build against a local-weights
  provider, through opencode or Loki's own loop. The commands above were measured; that one was not, and this page
  does not claim it.

See [Kubernetes air-gapped install](../deploy/helm/README.md) for the
cluster-side path.

## Installing the Control Plane with no route out

The profile runs one Control Plane on a SQLite file, persistence on. Sign-in through an
identity provider inside your network works there; a Postgres store and several
Control Planes are set up with the Hub chart (docs/control-plane-container.md).

To carry the images and the chart in, and to check the cluster before installing, use
`deploy/helm/cluster.py` ([how](../deploy/helm/README.md#install-with-no-network)).

`deploy/helm/autonomi/values-airgap.yaml`, layered on `values-enterprise.yaml`,
installs the Control Plane only (no worker). Every outbound reach we found at
install or start, and what the profile does about each:

| Reach | When | What the profile does |
|---|---|---|
| Pull of the loki image (Docker Hub `asklokesh/loki-mode`) | install | `image.repository` and `image.digest` must be under `airgap.registry`, by digest, or the render fails |
| Pull of the `helm test` probe (`curlimages/curl`) | `helm test` | `tests.image` must be under `airgap.registry`, by digest |
| Init clone: `alpine/git` image and a `git clone` of `workspace.initClone.repo` | worker start, only when enabled | off; when on, the image must be under the registry by digest and the repository host must be in `airgap.allowedHosts` (exception: `profile.allow.unlistedHosts`) |
| Model inference (Anthropic API, or whatever provider and gateway you set) | every build | **required**, cannot be switched off. The profile runs no worker. A worker you turn on needs a model inside your network and a `security.networkPolicy.workerEgress` rule for it |
| loki telemetry (PostHog) | any `loki` command | already off in a pod (no terminal); `config.airgap` also sets `LOKI_AIRGAP=true`, `LOKI_TELEMETRY=off`, `DO_NOT_TRACK=1` |
| loki update check (npm registry) | any `loki` command | already off in a pod (no terminal); `config.airgap` sets `LOKI_NO_UPDATE_CHECK=1` |
| Claude Code CLI auto-update, telemetry, error reporting | when the `claude` CLI runs | `config.airgap` sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1` (Claude Code's own switches, code.claude.com/docs/en/env-vars) |
| `bun --install=fallback` package fetch | Control Plane start, only when the server bundle is missing | the image ships the bundle; `loki doctor --airgap` checks it is present |
| A question asked in team chat while the Chat switch is on, or asked on Talk, runs the `claude` CLI from the Control Plane | on request | runs only when a person asks (team chat only with its switch on); the profile's egress policy would block its model call |
| A run started from the dashboard in the Control Plane pod | on request | needs a model endpoint like any build; the profile's egress policy blocks it. Start runs where Loki runs and ship them here |
| Dashboard fonts, scripts, styles | page load | none: the UI loads nothing from another host (a leg in `tests/min/docker-and-zip-sources.sh` keeps it so) |
| OTEL (`config.otelEndpoint`) | only when configured | the render refuses a host not in `airgap.allowedHosts` (exception: `profile.allow.unlistedHosts`) |
| Slack, Teams, Jira, syslog, webhooks | only when configured through `extraEnv` | not checked by the render (env names vary); `loki doctor --airgap` names each one that is set |
| Delegate PR, issue mode, app runner, quality-gate `npx`, dashboard venv | worker builds | not in this profile (no worker); switches as listed above: `LOKI_DELEGATE_PR=0`, `LOKI_APP_RUNNER=false`, `LOKI_DASHBOARD=false`. Issue mode (`owner/repo#N`) needs GitHub |
| Compose: the `autonomi` image `asklokesh/loki-mode:latest` | `docker compose up` | pulled from Docker Hub by the `latest` tag. Add `-f docker-compose.yml -f docker-compose.enterprise.yml` and set `LOKI_IMAGE` to your registry image by digest; the base file alone ignores `LOKI_IMAGE` |
| Compose: the base file's `build:` section (context `../..`, `docker/Dockerfile`) | `docker compose up` when the image is not present, or `docker compose build` | builds the image, which fetches from the hosts in the next row; pull or load the mirrored image first so no build runs |
| Compose: the `observability` profile images `otel/opentelemetry-collector-contrib:0.96.0` and `jaegertracing/all-in-one:1.54` | `docker compose --profile observability up` | pulled from Docker Hub; not used by the enterprise override. Mirror them or leave the profile off |
| Image build (`docker/Dockerfile` fetches from NodeSource, GitHub, bun.sh, claude.ai, PyPI, npm) | build, not install or start | build the image where it can reach those, then mirror it into your registry |

Inside the running Control Plane, `loki doctor --airgap` adds an "Install
profile checks" section (and `install_profile` in `--json`): the switches above,
the token when the bind is not loopback, the server bundle, and whether the
store directory is writable and on its own mounted volume. It is informational
and does not change `airgap_ready` or the exit code. It says what it could not
check: which registry the image came from and whether it was pinned, whether the
network plugin enforces NetworkPolicy, whether the volume outlives the pod,
whether a model gateway host is inside your network, and whether a public host
is actually unreachable (it opens no connection).

This was rendered and linted, not installed on a real cluster, and no build has
been run disconnected.
