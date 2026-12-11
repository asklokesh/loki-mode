/**
 * Loki Mode TypeScript CLI dispatcher (Bun runtime).
 *
 * Phase 2 of the bash->Bun migration. Routes the commands listed in HELP
 * (and the internal/help/version plumbing) to TypeScript ports; commands
 * that are still bash-owned are routed by name in the bin/loki shim. Keep
 * HELP in step with the dispatch() case labels (tests/commands/cli_help_routes.test.ts).
 *
 * See docs/architecture/ADR-001-runtime-migration.md and
 * /Users/lokesh/.claude/plans/polished-waddling-stardust.md.
 */
import { runVersion } from "./commands/version.ts";
import { runProvider } from "./commands/provider.ts";
import { runKnowledge, runMemory } from "./commands/memory.ts";
import { installCrashHandlers } from "./runner/crash.ts";
import { resolveSdkMode } from "./runner/sdk_mode.ts";

const HELP = `Loki Mode (TypeScript port, Phase 2 of bash->Bun migration)

Usage: loki <command> [args...]

Bun-native commands:
  version [--json]       Print Loki Mode version (--json: version, runtime, install_path)
  status [--json|--badge|--probe|--follow]  Show current orchestrator status
  stats [--json] [--efficiency]   Session statistics
  pause | resume | cancel  Ask the active Loki 10 run to pause, resume or cancel at the next stage boundary
  intent show <run>      Print a past run's intent card and answer
  provider show [name]   Show current provider
  provider list          List available providers and install status
  memory list [--json]   Cross-project learnings counts
  memory lessons [--json] PR review lessons with their uses and outcomes
  memory forget <prl-id> Delete one PR lesson and print its text
  memory learn <o/r#PR>  Learn lessons from a merged PR's review comments (or --recent N, max 20)
  memory search <text> [--json] Search runs, decisions and semantic memory (bash route also: episodic, skills, handoffs, vector)
  memory index [rebuild] Show or rebuild memory index
  doctor [--json]        System prerequisites health check
  rollback <subcmd>      Restore .loki/ state from a checkpoint
                         (subcmds: list | show <id> | to <id> | latest)
  runs [--json]          List runs across the projects registered with: loki projects add <path>
  undo <run-id> [--plan|--dry-run] Plan or apply (LOKI_UNDO=1) an undo of a run; verifies the receipt first
  proof <subcmd>         Inspect/share proof-of-run artifacts
                         (subcmds: list | show <id> | open <id> | share <id>)
  wiki <subcmd>          Auto-generated, cited codebase wiki + Q&A
                         (subcmds: generate | show [section] | ask "<question>")
  queue <subcmd>         Overnight issue queue with a morning digest
                         (subcmds: add <issue...> | list | run [--no-pr])
  issues run [owner/repo] Triage every open issue and run the actionable ones; too-large ones become stacked PRs
                         (flags: --label L --limit N --parallel K --draft --dry-run --json --yes --comment --triage --no-split)
  verify-pr <url|o/r#N>  Verify a PR against its linked issue in a sandbox (LOKI_VERIFY_PR=1)
  answer [run] [text]    Answer a BLOCKED run; it continues under the same run id (text, --text, or the Control Plane answer file)
                         On a PARTIAL run's review question: loki answer <run> --accept, or --text "<what you want>"
  address <o/r#N> [--post] Answer review comments on a Loki PR: one verified run per comment; --post pushes and replies
  claim list | --takeover N The issue claims on origin (loki/issue-N branches); take a stopped holder's issue over
  control <subcmd>       Control plane (on by default; LOKI_CONTROL=0 turns it off)
                         (subcmds: open [--no-open] | serve [--port N] [--db PATH] | backfill [DIR] | stop | status)
  dashboard              Open the dashboard in your browser (same as: control open)
  estimate [--json]      Cost estimate for a run (the same estimate 'loki start' prints)
  kpis [--json]          KPI snapshot (alias of: report kpis)
  report kpis            Canonical KPI snapshot report
  improve [why <run>]    Why runs fail: ranked causes, one run step by step, the counted loop, marks, export
  trust <subcmd>         Trust trajectory derived from proof-of-run history
  crash <subcmd>         Inspect or submit scrubbed local crash reports
  contract <spec.md>     Print the spec delivery contract and write .loki/contract.json
  start [flags]          Run the Loki 10 engine (--attempts N, --dry-run)
                         (--spec-first writes .loki/specs/<slug>.md and stops; --spec FILE runs against the edited spec)
  plan <task> --spec     Write the acceptance criteria to .loki/specs/<slug>.md for you to edit
  slack serve [--port N] [--host H]   Serve the Slack inbound handler (needs SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET)
  engine10 <subcmd>      v10 engine router (run, status, verify, keys, dashboard, modernize)

Unknown commands exit 2 with a suggestion; run 'loki help' for the full list.
`;

async function dispatch(argv: readonly string[]): Promise<number> {
  // v8.1: resolve the one-switch SDK mode (LOKI_SDK_MODE=off|judges|full) into
  // the per-site LOKI_SDK_* flags before any Bun SDK site reads them. Mirror of
  // the bash resolver (run.sh sources autonomy/lib/sdk-mode.sh). No-op when the
  // mode is unset; an explicit per-site flag always wins. See runner/sdk_mode.ts.
  resolveSdkMode();
  const cmd = argv[0];
  const rest = argv.slice(1);

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;

    case "version":
    case "--version":
    case "-v":
      return await runVersion(rest);

    case "provider":
      return runProvider(rest);

    case "memory":
      return runMemory(rest);
    case "lessons": // R3 approved learning: `loki lessons [approve|apply <id>]` is `loki memory lessons ...`
      return runMemory(["lessons", ...rest]);
    case "knowledge":
      return runKnowledge(rest);
    case "ask": {
      const { runAsk } = await import("./commands/ask.ts");
      return runAsk(rest);
    }

    case "status": {
      // CLI-MODERN-2: `loki status` shows Loki 10 runs only; the legacy box is gone from this path.
      const { runModernStatus } = await import("./commands/run_status.ts");
      return runModernStatus(rest);
    }

    case "onboard": { // ADR-0007: bin/loki routes only `loki onboard pr` here; plain `loki onboard` is the bash codebase tour
      if (rest[0] !== "pr") { process.stderr.write("loki onboard: the codebase tour runs in the bash CLI; the onboarding pull request is: loki onboard pr\n"); return 2; }
      const { runOnboardPr } = await import("./commands/onboard.ts");
      return runOnboardPr(rest.slice(1));
    }

    case "runs": {
      const { runRunsList } = await import("./commands/run_status.ts");
      return runRunsList(rest);
    }

    case "intent": {
      const { runIntentShow } = await import("./commands/run_status.ts");
      return runIntentShow(rest);
    }

    case "pause":
    case "resume":
    case "cancel": {
      const { runControlVerb } = await import("./commands/run_status.ts");
      return runControlVerb(cmd, process.env);
    }

    case "stats": {
      const { runStats } = await import("./commands/stats.ts");
      return runStats(rest);
    }

    case "doctor": {
      const { runDoctor } = await import("./commands/doctor.ts");
      return runDoctor(rest);
    }

    case "estimate": {
      const { runEstimate } = await import("./runner/router/cost_preview.ts");
      return runEstimate(rest, { repoDir: process.cwd(), env: process.env });
    }

    case "kpis": {
      // Phase K MVP (v7.5.28): read-only KPI snapshot derived from
      // existing .loki/ state. No new instrumentation.
      //
      // CLI consolidation (Phase B): `kpis` is now a deprecated alias of the
      // canonical `report kpis`. Pass aliasOf so the one-line pointer fires on
      // the Bun route (kpis is Bun-native; bin/loki routes both `kpis` and
      // `report kpis` here). Suppressed under --json/-q/--quiet by the helper.
      const { runKpis } = await import("./commands/kpis.ts");
      return runKpis(rest, { aliasOf: "kpis" });
    }

    case "report": {
      // CLI consolidation (Phase B): `report kpis` is the canonical reporting
      // entry for the KPI snapshot. `report` is bash-routed for every other
      // subcommand (session/metrics/cost/export/share/dogfood); bin/loki
      // two-token-routes ONLY `report kpis` to Bun (mirroring `trust detail`,
      // including its flag-anywhere scan), because kpis is Bun-only. So this Bun
      // `report` arm is reached solely when `kpis` is the report subcommand; it
      // emits NO deprecation pointer (it is the canonical form). `kpis` is
      // matched as the FIRST non-flag token after `report` (so `report kpis
      // --json` and `report --json kpis` both route here), NOT anywhere in the
      // argv. A bare `kpis` token appearing as a POSITIONAL VALUE of a different
      // report subcommand -- e.g. `report export json kpis`, where `kpis` is the
      // export output filename -- must NOT be hijacked; it is delegated to bash,
      // the owner of the report noun, exactly as on main (v7.31.0). Only the
      // subcommand token is stripped before forwarding to runKpis; the flags are
      // preserved.
      const firstSub = rest.find((a) => !a.startsWith("-"));
      if (firstSub === "kpis") {
        const { runKpis } = await import("./commands/kpis.ts");
        let dropped = false;
        const kpisArgs = rest.filter((a) => {
          if (!dropped && a === "kpis") {
            dropped = true;
            return false;
          }
          return true;
        });
        return runKpis(kpisArgs);
      }
      process.stderr.write(
        `Unknown report subcommand: ${firstSub ?? "(none)"}. Available: kpis\n`,
      );
      return 2;
    }

    case "review": {
      // `review queue` is Bun-only (bin/loki routes exactly `review queue` here); every other `review` form is the bash command.
      if (rest[0] === "queue") {
        const { runReviewQueue } = await import("./commands/review_queue.ts");
        return runReviewQueue(rest.slice(1));
      }
      process.stderr.write("loki review is the bash command; only `loki review queue` runs in the Bun CLI\n");
      return 2;
    }

    case "trust": {
      // R4: visible trust trajectory. Read-only derivation from proof-of-run
      // history (.loki/proofs/) showing whether the agent is earning autonomy
      // on THIS repo over time (council pass-rate up, interventions down...).
      // Complements `kpis` (single-run snapshot); does not duplicate it. The
      // bin/loki shim allowlist includes "trust" so this is the live Bun route;
      // bash cmd_trust is the no-bun fallback.
      // D3: LOKI_OUTCOMES_SOURCE=control adds the Control Plane accuracy ledger; unset, the call below is the only one made
      const { runTrust, runTrustControl, outcomesFromControl } = await import("./commands/trust.ts");
      if (outcomesFromControl()) return runTrustControl(rest);
      return runTrust(rest);
    }

    case "rollback": {
      // v7.5.2: wire the checkpoint rollback API (was dead code per H4).
      const { runRollback } = await import("./commands/rollback.ts");
      return runRollback(rest);
    }

    case "undo": {
      // UNDO-1/2: --plan is read-only; apply is behind LOKI_UNDO=1.
      const { runUndo } = await import("./commands/undo.ts");
      return runUndo(rest);
    }

    case "proof":
    case "receipt": {
      // R1 (SLICE B): inspect/share proof-of-run artifacts. The Bun port
      // implements list/show/verify/open natively (share shells out to
      // `gh gist create` after a redaction-preview confirmation). The bin/loki
      // shim allowlist DOES include "proof", so when bun is
      // installed a real `loki proof` invocation routes here -- this is the
      // live route. The bash cmd_proof (autonomy/loki) is the fallback for
      // no-bun systems kept at parity
      // (see loki-ts/tests/commands/proof.test.ts). `loki receipt` is a friendly
      // alias for `loki proof` (parity with the bash proof|receipt dispatch).
      const { runProof } = await import("./commands/proof.ts");
      return runProof(rest);
    }

    case "crash": {
      // Crash Reporting Phase 0 (local-only, ZERO network egress): inspect and
      // manually submit scrubbed crash reports written to .loki/crash/ by the
      // capture hook (src/runner/crash.ts -> autonomy/lib/crash_capture.py).
      // For a real `loki crash` invocation to route here in production, "crash"
      // must be added to the bin/loki shim allowlist (cross-slice dependency,
      // not part of this slice). Until then, exercise via `bun src/cli.ts crash`
      // or LOKI route once the shim is updated.
      const { runCrash } = await import("./commands/crash.ts");
      return runCrash(rest);
    }

    case "improve": {
      // loki improve: why runs fail (blame per run, causes across runs, a counted loop, marks, export). Read and advise only.
      const { runImprove } = await import("./commands/improve.ts");
      return runImprove(rest);
    }

    case "wiki": {
      // R5: auto-generated, cited per-project codebase wiki + Q&A (Loki's
      // DeepWiki). Bun implements `show` natively (reads .loki/wiki/*.md);
      // `generate` and `ask` delegate to the bash CLI -> Python core, which
      // owns the codebase index, provider call, and citation grounding. The
      // bin/loki shim allowlist includes "wiki", so this is the live route
      // when bun is installed (see loki-ts/tests/commands/wiki.test.ts).
      const { runWiki } = await import("./commands/wiki.ts");
      return runWiki(rest);
    }

    case "contract": {
      // D65-SPEC: spec to delivery contract (gated by LOKI_CONTRACT=1 inside main).
      const { main: contractMain } = await import("./features/contract.ts");
      return contractMain(rest);
    }

    case "control": {
      // D56 control plane (on by default; LOKI_CONTROL=0 disables, handled inside runControl).
      // bash cmd_control (autonomy/loki) is the no-bun fallback.
      if (rest[0] === "serve") await runNotice(); // E3: the newer-release line, never waiting on the network
      const { runControl } = await import("./commands/control.ts");
      return runControl(rest);
    }

    case "dashboard": {
      // `loki dashboard` (also `dashboard open` and `dashboard start`) is `loki control open`; `dashboard stop` and `dashboard status` are `control stop|status`. bin/loki sends `dashboard` to the bash CLI,
      // whose cmd_dashboard calls the same `control open` and keeps the classic server's stop/status/url; this arm serves the Bun entry run directly.
      const { runControl } = await import("./commands/control.ts");
      if (rest[0] === "stop" || rest[0] === "status") return runControl(rest); // #743: `loki dashboard stop|status` are the Control Plane's
      return runControl(["open", ...rest.filter((a, i) => !(i === 0 && (a === "open" || a === "start")))]);
    }

    case "internal": {
      // v7.5.3: hidden internal subcommand surface used by autonomy/run.sh
      // to drive Phase 1 hooks (findings persistence, override council,
      // handoff doc) once per iteration. NOT user-facing -- absent from
      // top-level help text.
      //
      // v7.5.5 (#204): bare `loki internal` and `--help` now print a
      // discoverable subcommand listing instead of failing silently. The
      // surface is still flagged "internal" so users know it is a runtime
      // hook, not part of the supported public CLI.
      const subcmd = rest[0];
      const isHelp = !subcmd || subcmd === "--help" || subcmd === "-h" || subcmd === "help";
      if (isHelp) {
        // v7.5.6 (council R5 #1): list the Phase 1 env vars so operators
        // have an on-CLI discovery path to the toggles that drive the
        // RARV-C closure flow. References point at the canonical doc
        // (CHANGELOG #204 + skills/healing.md) for the longer story.
        const help = [
          "loki internal -- runtime hooks driven by autonomy/run.sh",
          "",
          "Subcommands:",
          "  phase1-hooks    Persist structured findings, run override council,",
          "                  append learnings, and write the escalation handoff",
          "                  doc once per iteration. Driven by run.sh; not",
          "                  intended for direct invocation.",
          "  sdk-judge       (v8) Run a one-shot schema-constrained judge via the",
          "                  raw @anthropic-ai/sdk (pure HTTPS, no binary) and print",
          "                  the parsed JSON. Fail-closed: non-zero + no stdout ->",
          "                  the bash caller falls back to claude/text. Driven by",
          "                  the SDK judge sites (LOKI_SDK_* flags).",
          "  skill-checks    Run the checks declared in .claude/skills/*/SKILL.md",
          "                  (the skill_checks quality gate). Exit 0 pass, 1 a check",
          "                  failed, 3 runner error. Driven by run.sh.",
          "  sdk-text        (v8) The free-form (no-schema) sibling of sdk-judge for",
          "                  prose sites (grill, prd-enrich). Prints raw text; same",
          "                  fail-closed contract.",
          "  triage          Classify work items (JSON on stdin) as implement, spec",
          "                  or human with a one-line reason. Driven by loki backlog.",
          "  tracker-list    List the open items of a Jira project or Linear team",
          "                  (jira:PROJ, linear:TEAM) as JSON. Driven by loki backlog.",
          "  role-preview    Check the per-role models and print one line per role",
          "                  (exit 2 on a bad value). Driven by the issue dry-run.",
          "  delivery-record Put an executed deploy on its Change (deploy.recorded).",
          "                  Driven by loki deploy --execute when delivery.json is set.",
          "  delivery-status The deploys of a Change or pull request. Driven by",
          "                  loki deploy status when delivery.json is set.",
          "",
          "Phase 1 (RARV-C closure) env vars:",
          "  LOKI_INJECT_FINDINGS=1   Persist structured reviewer findings to",
          "                           .loki/state/findings-<iter>.json so the",
          "                           next iteration can address them.",
          "  LOKI_OVERRIDE_COUNCIL=1  Allow a 3-LLM override panel to lift a",
          "                           BLOCK when counter-evidence is presented.",
          "                           See LOKI_OVERRIDE_JUDGES (csv),",
          "                           LOKI_OVERRIDE_PANEL_SIZE,",
          "                           LOKI_OVERRIDE_REAL_JUDGE.",
          "  LOKI_AUTO_LEARNINGS      Append failure rootcauses to",
          "                           .loki/state/relevant-learnings.json so the",
          "                           next iteration avoids repeats. DEFAULT ON;",
          "                           set =0 to disable. Episodic-memory mirror is",
          "                           opt-in via LOKI_AUTO_LEARNINGS_EPISODE=1.",
          "  LOKI_HANDOFF_MD=1        Write a structured human handoff doc to",
          "                           .loki/escalations/<ts>.md before PAUSE.",
          "",
          "All four are default-on as of v7.5.3. Set to 0 to disable.",
          "Reference: CHANGELOG.md (search 'Phase 1') and skills/healing.md.",
          "",
          "These commands are wired into the autonomous loop and may change",
          "without notice. Do not script against them.",
          "",
        ].join("\n");
        process.stdout.write(`${help}\n`);
        return 0;
      }
      if (subcmd === "phase1-hooks") {
        const { runInternalPhase1Hooks } = await import("./commands/internal_phase1.ts");
        return runInternalPhase1Hooks(rest.slice(1));
      }
      if (subcmd === "sdk-judge") {
        // v8: bash->raw-SDK judge bridge. Reads a prompt + JSON schema, runs the
        // pure-HTTPS @anthropic-ai/sdk judge, prints the parsed JSON. Fail-closed
        // (non-zero + no stdout) so the bash caller falls back to claude/text.
        const { runInternalSdkJudge } = await import("./commands/internal_sdk_judge.ts");
        return runInternalSdkJudge(rest.slice(1));
      }
      if (subcmd === "sdk-text") {
        // v8: free-form (no-schema) sibling for prose sites (grill, prd-enrich).
        // Prints raw text; same fail-closed contract (non-zero + no stdout).
        const { runInternalSdkText } = await import("./commands/internal_sdk_judge.ts");
        return runInternalSdkText(rest.slice(1));
      }
      if (subcmd === "role-preview") {
        // ROLE-MODELS: the role part of `loki start <owner/repo#N> --dry-run`. autonomy/route.sh calls it before it prints the route, with the
        // run's provider (--provider P, as route.sh resolved it) and the role settings in env. Exit 0 with the lines on stdout, or 2 with the
        // refusal on stderr and nothing on stdout (the same refusal the real start makes).
        const { rolePreview } = await import("./util/claude_model.ts");
        const pi = rest.indexOf("--provider"), provider = (pi >= 0 ? rest[pi + 1] ?? "" : "").trim().toLowerCase() || undefined;
        const r = rolePreview(process.env, provider);
        if ("error" in r) { process.stderr.write(`start: ${r.error}\n`); return 2; }
        process.stdout.write(r.lines.map((l) => `${l}\n`).join(""));
        return 0;
      }
      if (subcmd === "reviewer-git-env") {
        // FC-REVIEWER-GIT-CONFIG-EXEC: the bash reviewer dispatch (run.sh) spawns claude with the shared git allowlist; this prints the
        // GIT_* env reviewerGitEnv() adds, NUL-separated KEY=VALUE, for `env`. Fail-closed: non-zero + no stdout.
        try {
          const { reviewerGitEnv } = await import("./util/safe_git.ts");
          const e = reviewerGitEnv(process.cwd(), process.env);
          for (const [k, v] of Object.entries(e)) if (k.startsWith("GIT_") && v !== undefined && v !== process.env[k]) process.stdout.write(`${k}=${v}\0`);
          return 0;
        } catch (err) {
          process.stderr.write(`reviewer-git-env: ${(err as Error).message}\n`);
          return 1;
        }
      }
      if (subcmd === "skill-checks") {
        // Bash-route bridge to the skill_checks quality gate (same runSkillChecks as the Bun route). Runs the checks declared in
        // <cwd>/.claude/skills/*/SKILL.md. rc 0 = passed, 1 = a check failed (detail on stdout), 3 = the runner itself errored (fail closed).
        try {
          const { runSkillChecks } = await import("./util/skill_checks.ts");
          const r = await runSkillChecks(process.cwd());
          process.stdout.write(`${r.detail}\n`);
          return r.passed ? 0 : 1;
        } catch (err) {
          process.stderr.write(`skill-checks: ${(err as Error).message}\n`);
          return 3;
        }
      }
      if (subcmd === "spec-text") {
        const { runInternalSpecText } = await import("./commands/start.ts");
        return runInternalSpecText(rest.slice(1));
      }
      if (subcmd === "exec-manifest") {
        const { runInternalExecManifest } = await import("./commands/internal_exec_manifest.ts");
        return runInternalExecManifest(rest.slice(1));
      }
      if (subcmd === "triage") {
        const { runTriageCli } = await import("./features/triage.ts");
        return runTriageCli(rest.slice(1));
      }
      if (subcmd === "tracker-list") {
        const { runTrackerListCli } = await import("./features/tracker_intake.ts");
        return runTrackerListCli(rest.slice(1));
      }
      if (subcmd === "delivery-record") {
        // C2: `loki deploy --execute` (autonomy/loki _deploy_record_change) after its signed record; exit 0 whatever happens
        const { recordPerformedDeploy } = await import("./integrations/delivery.ts");
        if (rest[1]) await recordPerformedDeploy(process.env.LOKI_E10_REPO_DIR ?? process.cwd(), rest[1]);
        return 0;
      }
      if (subcmd === "delivery-status") {
        const { runDeliveryStatus } = await import("./integrations/delivery.ts");
        return runDeliveryStatus(rest.slice(1));
      }
      process.stderr.write(`Unknown internal subcommand: ${subcmd}\n`);
      process.stderr.write(`Run 'loki internal --help' for the supported list.\n`);
      return 2;
    }

    case "start": {
      // The Loki 10 engine for --attempts, --spec and --dry-run (see the header of commands/start.ts).
      await runNotice(); // E3: the shim sends these start forms here; every other start reaches engine10 below
      const { runStart } = await import("./commands/start.ts");
      return runStart(rest);
    }

    case "slack": {
      const { runSlackCli } = await import("./contrib/slack_inbound.ts");
      return runSlackCli(rest);
    }

    case "queue": {
      const { runQueue } = await import("./commands/queue.ts");
      return runQueue(rest);
    }

    case "outbox": { // A3: inspect and drain the outbound spool
      const { runOutbox } = await import("./commands/outbox.ts");
      return runOutbox(rest);
    }

    case "issues": {
      if (rest[0] === "watch") return (await import("./commands/issues_watch.ts")).runIssuesWatch(rest.slice(1)); // the always-on loop around `issues run`
      const { runIssues } = await import("./commands/issues_run.ts");
      (await import("./contrib/index.ts")).registerContrib();
      return runIssues(rest);
    }

    case "claim": { // ADR-0007: the issue claims on origin (list) and an explicit takeover
      const { runClaim } = await import("./commands/issues_run.ts");
      return runClaim(rest);
    }

    case "verify-pr": {
      // VPR-2: PR code runs only through the VPR-1 container sandbox; gated by LOKI_VERIFY_PR=1 inside runVerifyPr.
      const { runVerifyPr } = await import("./commands/verify_pr.ts");
      return runVerifyPr(rest);
    }

    case "address": {
      const { runAddress } = await import("./commands/verify_pr.ts");
      return runAddress(rest);
    }
    case "answer": {
      const { runAnswerCli } = await import("./features/blocked_answer.ts");
      return runAnswerCli(rest);
    }

    case "completion": {
      // Hidden plumbing (not in HELP): generated completions; installs run automatically.
      const { runCompletion } = await import("./commands/completion.ts");
      return runCompletion(rest);
    }

    case "__complete": {
      const { runDynComplete } = await import("./commands/completion.ts");
      return runDynComplete(rest);
    }

    case "engine10": {
      await runNotice(); // E3: loki start / loki "<task>" / loki owner/repo#N reach here from the shim
      const { runEngine10 } = await import("./engine10/cli.ts");
      const { registryLoader } = await import("./engine10/registry.ts");
      (await import("./contrib/index.ts")).registerContrib();
      return runEngine10(rest, registryLoader);
    }

    default:
      // D3: `loki outcomes` is a bash command; autonomy/loki cmd_outcomes hands it here only with LOKI_OUTCOMES_SOURCE=control. Unset, it is
      // an unknown command here, as before.
      if (cmd === "outcomes" && process.env.LOKI_OUTCOMES_SOURCE === "control") {
        const { runOutcomesControl } = await import("./commands/trust.ts");
        return runOutcomesControl(rest);
      }
      // Unknown command: print help and exit 2. Bash-owned commands are
      // routed by name in bin/loki and never reach this dispatcher.
      process.stderr.write(`Unknown command: ${cmd}\n`);
      {
        const { suggestCommand } = await import("./cli/registry.ts");
        const hint = cmd === undefined ? undefined : suggestCommand(cmd);
        if (hint) process.stderr.write(`Did you mean 'loki ${hint}'?\n`);
      }
      process.stderr.write(HELP);
      return 2;
  }
}

// Crash Reporting Phase 0: register uncaughtException / unhandledRejection
// handlers before dispatch so a fatal error captures a scrubbed local report
// (then preserves normal crash semantics: log + exit 1). Local-only, no egress.
installCrashHandlers();

// SIGINT handler -- propagate Ctrl-C to a clean exit so child processes
// spawned via Bun.spawn (e.g. doctor's network probes) don't outlive us.
// Standard convention: 128 + signal number.
// A Loki 10 supervisor (runner/worker_proc.ts spawnWorker) sets this symbol while it owns the stop: it terminates the
// worker gracefully, records usage, and exits 130 itself, so these immediate exits must stand down.
/** E3: the newer-release line before a run or the Hub starts (util/update_check.ts noticeOnRun); never throws, never waits on the network. */
async function runNotice(): Promise<void> {
  try {
    const [{ noticeOnRun }, { getVersion }] = await Promise.all([import("./util/update_check.ts"), import("./version.ts")]);
    noticeOnRun(getVersion());
  } catch { /* a notice never breaks the command it is attached to */ }
}
const ownsStop = (): boolean => (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] === true;
process.on("SIGINT", () => { if (!ownsStop()) process.exit(130); });
process.on("SIGTERM", () => { if (!ownsStop()) process.exit(143); });

// Conservative capture (plan section 9): a plain nonzero exit from a command
// that returned a status cleanly (doctor failing a check, an unknown subcommand,
// a usage error) is NOT a crash and must not write a crash report. Genuine
// crashes are caught by the uncaughtException / unhandledRejection handlers
// installed above, which capture + exit 1 themselves. So the terminal exit is
// left unwrapped on purpose.
const code = await dispatch(Bun.argv.slice(2));
process.exit(code);
