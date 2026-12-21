# App proof

`loki app-proof` shows that an app does what its acceptance lines say, by using the running app. It is for a person who wants to trust "it works" without reading code. It makes one model call (the checker session, on the test role model) and runs scripts on your machine.

```bash
loki app-proof run [<run-id>]       # start the app from a clean checkout, prove each line, write .loki/runs/<run-id>/app-proof.json
loki app-proof safety [<folder>] --url <running app>
loki app-proof rerun [<run-id>] --live-url <preview link>
loki app-proof show [<run-id>]
```

## What run does

1. The app is started from a clean checkout of the run's commit (tracked files only, so none of your data files, environment files or database come along) with its documented command. The command, the result and the state of the database are written in the record. With `--url` it uses an app that is already running and says so.
2. A checker session that did not build the app is given the brief, the frozen acceptance lines and the app's address. It writes one script per line: an HTTP script, or a browser script that records a video. It is not shown the code.
3. Loki runs each script and keeps what it printed (and the video) under `.loki/runs/<run-id>/app-proof/`.
4. Each script is run again against a stand-in for the app with the routes the line depends on answering 404. A script that still passes there proves nothing: its line is "not shown: the script does not detect the missing behaviour". A line with no route named is never seen to fail, so it is not shown either.
5. Each line ends shown, not shown or not runnable, with the reason. The label follows the lines only: VERIFIED when there is at least one line and every one is shown, otherwise PARTIAL with the first line that is not.

The record is `app-proof.json`, signed with the receipt key when there is one and citing the receipt's hash. The Hub serves it, each script and each recording through the run's artifact route (`GET /v1/runs/:source/:run/artifact/app-proof.json`).

## What runs on your machine

The scripts are written by a model. Loki runs each one with node, in the run's `app-proof/` folder, with no variable whose name looks like a credential in its environment (a name with KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL, AUTH or SESSION), a 30 second limit and its output kept (secret-shaped text is masked). Read them there before you trust the result: `line-N.mjs` is the script, `line-N.local.log` what it printed against your app, `line-N.stub.log` the run with the routes stubbed out. A script is not sandboxed beyond that, so run `loki app-proof` only on an app you are willing to run.

## The safety list

`loki app-proof safety` runs before any preview is published, and a finding blocks the publish. It checks for: a secret in what the browser downloads (the built client folders, and a secret-named variable with a browser-exposed prefix such as `VITE_` or `NEXT_PUBLIC_`); a route that returns data to a visitor who has not signed in (it needs the running address and says it did not run without one, which also blocks); row level security off on a Postgres database (tables made in SQL files with no `enable row level security`); and a development database pointed at production (an environment file on the production file's host, or a host named as production). It is not a full security review.

## The live link

`loki app-proof rerun --live-url <link>` runs the kept scripts again against the live preview. The result is recorded beside the local one. A line that holds locally and fails on the link is "not shown on the live link" and the label goes to PARTIAL.

## What is not built yet

The preview deploy itself, the step that calls the safety list before it publishes, and the app proof page in the Hub are later work. Until then the safety list and the record are commands you run, and the Hub shows the record through the artifact route.
