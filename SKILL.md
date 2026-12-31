---
name: loki-mode
description: Runs a software factory that turns an issue, a spec or a task into a pull request with a signed receipt of what was checked. Use when the user says Loki Mode or asks to build, fix or verify software autonomously.
---

# Loki Mode

<!-- Loki Mode v13.143.0 -->

Loki takes the user's task, builds and checks it, and returns a pull request or a local branch with a signed receipt. The installed `loki` program carries the guide for its own version, so read it from there and do not work from memory.

1. Run `loki help skill`.
2. When the output starts with `# Loki skill guide`, follow it. It covers how to start a run, follow it and report the outcome.
3. When the shell cannot find `loki`, tell the user that Loki is not installed, and that `npm install -g loki-mode` installs it. Ask before installing.
4. When the output is anything else, the installed version is older than this skill. Tell the user to upgrade with `npm install -g loki-mode@latest` (or `loki self-update`), then run step 1 again. Ask before upgrading.

Report the exact outcome and cite the signed receipt. State any holds, omitted checks, stand-ins or missing observations. A preview, merged commit and healthy production deployment are separate results.

<!-- Loki Mode v13.143.0 -->
