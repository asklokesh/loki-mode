# Visual evidence

Loki starts your app for pictures only when the repository allows it, or when the run is inside a container. To allow it, set this in `loki.yaml` on the default branch:

```yaml
verify:
  start_app: true
```

The setting is read where the run's base commit and the default branch meet, so neither a change nor a pull request can turn it on for itself. A clone that does not hold that commit, such as one of depth 1 on a pull request's branch, counts as not allowed: fetch the default branch and its history first. Without it nothing is started, and the receipt and the pull request say in one line that no page was looked at and name the setting. A start script runs with your rights and can write outside the copy described below, to your home folder or to a database for example, which is why it is off until you say so.

`LOKI_VISUAL_EVIDENCE=0` turns the pictures off everywhere. For changed page files, Loki takes a picture of each route with a browser of this computer; the repository needs no browser tool for it. `LOKI_BROWSER` names the program; without it Loki uses an installed browser built on the Chromium engine. With none, the run records "visual evidence skipped: no browser on this computer". Nothing is downloaded inside a run.

The app is started in a copy, not in your folder: each version is checked out into a folder of its own under the run, with its own git data and its own copy of `node_modules` (blocks are shared with yours until one side writes). What a start script installs, cleans or sets up stays in that copy, and the copy is removed afterwards. Files git ignores, such as `.env`, are not in it. On a disk that cannot make such a copy, the packages are links, and an app whose start command installs, cleans or generates files is not started; the run says so.

Playwright e2e media: when the Playwright CLI and `@playwright/test` are installed together in the repo (app directory first, then the repo root), Loki also records a short video of each changed page it screenshotted, one Playwright test per page, saved beside its screenshot (`evidence/<id>/<page>.webm` next to `evidence/<id>/<page>.png`), plus a trace. If no page video was saved, the Playwright runner's own video copies are kept instead (the earlier walkthrough behavior). The `.webm` videos and trace `.zip` files are sha256-hashed into the receipt (`evidence_screens`, the same list as the screenshots), rechecked by `loki verify` (a changed byte reads "evidence video was altered: <path>"), and listed in the PR body Evidence section: each video as a `video:` line under its page's screenshot, each trace as a `trace:` line. The Before / After table lists each side's video in the same cell as its screenshot. Nothing is downloaded. When Playwright is absent the run records "playwright e2e video and trace skipped: ..." under NOT PROVEN and continues; a run where traces were recorded but no video was saved records "playwright e2e video skipped: no video was produced". A skip is a disclosure only and never changes the verdict.

`LOKI_VISUAL_VIDEO=0` turns the videos off; the trace is still recorded (its skip line then reads "playwright e2e trace skipped: ...").

Optional gate: `LOKI_VISUAL_GATE=1` turns a visual evidence capture failure (app not allowed to start, server did not start, screenshots failed, no browser on this computer) into a verify failure. Seal records the reason as `evidence_failed` in the receipt and `loki verify` reports it. A run with no changed page files is not a failure. Unset (default) keeps the current behavior: a skip is only listed under NOT PROVEN.
