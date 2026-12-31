/** The Bun CLI dispatcher: the commands the registry marks Bun-native; bin/loki routes the rest by name. Help comes from cli/registry.ts. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runVersion } from "./commands/version.ts";
import { endPlainly, endQuietly, installCrashHandlers, outputGone } from "./runner/crash.ts";

async function dispatch(argv: readonly string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
    {
      if (cmd === "help" && rest[0] === "skill") { // the guide SKILL.md asks for, from the installed version
        const { getVersion } = await import("./version.ts");
        const { findRepoRootForVersion } = await import("./util/paths.ts");
        const root = findRepoRootForVersion(dirname(fileURLToPath(import.meta.url)));
        process.stdout.write(`# Loki skill guide, version ${getVersion()}\n\n${readFileSync(join(root, "loki-ts", "data", "skill-guide.md"), "utf8")}`);
        return 0;
      }
      const { renderHelp, renderCommandHelp } = await import("./cli/registry.ts");
      const { getVersion } = await import("./version.ts");
      const text = renderHelp(getVersion(), cmd === "help" ? (rest[0] ?? "") : "") ?? (cmd === "help" ? renderCommandHelp(rest) : null);
      if (text === null) { process.stderr.write(`loki help: no topic '${rest[0]}'. Try: loki help, loki help all, loki help renamed\n`); return 2; }
      process.stdout.write(text);
      return 0;
    }

    case "version":
    case "--version":
    case "-v":
      return await runVersion(rest);

    case "provider":
      return (await import("./commands/provider.ts")).runProvider(rest);

    case "memory":
      return (await import("./commands/memory.ts")).runMemory(rest);
    case "lessons": // R3 approved learning: `loki lessons [approve|apply <id>]` is `loki memory lessons ...`
      return (await import("./commands/memory.ts")).runMemory(["lessons", ...rest]);
    case "knowledge":
      return (await import("./commands/memory.ts")).runKnowledge(rest);
    case "ask": {
      const { runAsk } = await import("./commands/ask.ts");
      return runAsk(rest);
    }

    case "status": {
      // CLI-MODERN-2: `loki status` shows Loki 10 runs only; the legacy box is gone from this path.
      const { runModernStatus } = await import("./commands/run_status.ts");
      return runModernStatus(rest);
    }

    case "onboard": {
      if (rest[0] === "org") return (await import("./commands/onboard.ts")).runOnboardOrg(rest.slice(1));
      if (rest[0] !== "pr") return (await import("./commands/onboard.ts")).runOnboard(rest);
      const { runOnboardPr } = await import("./commands/onboard.ts");
      return runOnboardPr(rest.slice(1));
    }

    case "runs": {
      if (rest.includes("--network")) return (await import("./util/outside_log.ts")).runNetworkReport(rest);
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
      if (cmd === "resume" && rest.length && (rest.length !== 1 || !/^e10-[A-Za-z0-9-]+$/.test(rest[0]!))) {
        process.stderr.write("loki: resume takes only an optional run id, never a replacement specification.\n");
        return 2;
      }
      return runControlVerb(cmd, process.env, undefined, cmd === "resume" ? rest[0] : undefined);
    }

    case "stats": {
      const { runStats } = await import("./commands/stats.ts");
      return runStats(rest);
    }

    case "metrics": {
      const { runMetrics } = await import("./commands/metrics.ts");
      return runMetrics(rest);
    }

    case "doctor": {
      const { runDoctor } = await import("./commands/doctor.ts");
      const first = await import("./util/first_label.ts");
      if (!rest.includes("--help") && !rest.includes("-h")) first.startFirstRunClock();
      const rc = await runDoctor(rest);
      if (rest.some((a) => ["--json", "--parts", "--model", "--help", "-h"].includes(a)) || !first.firstRunOpen()) return rc;
      const failed = "Fix the first line of that list, then check again: loki doctor";
      let next = rc === 0 ? "Open the Hub: loki dashboard" : failed;
      try { // local reads only: no model call, no network, no port
        const facts = await (await import("./front/now.ts")).roadFacts(), n = first.roadNext(facts);
        if (rc === 0 && facts.inRepo && facts.host !== "no") next = 'Say what you want: loki "<what you want done>"'; // a start offers the sign-ins itself, not a gh install
        else next = rc !== 0 && n.run === "loki dashboard" ? failed : `${n.say} ${n.run}`;
      } catch { /* the fallback sentence stands */ }
      const line = first.firstRunStep("doctor", next);
      if (line) process.stdout.write(`${line}\n`);
      return rc;
    }

    case "estimate": {
      const { runEstimate } = await import("./runner/router/cost_preview.ts");
      return runEstimate(rest, { repoDir: process.cwd(), env: process.env });
    }

    case "report": { // bin/loki sends exactly `report scorecard` here; every other report is the bash command
      if (rest[0] !== "scorecard") {
        process.stderr.write("loki report: only `loki report scorecard` runs in the Bun CLI\n");
        return 2;
      }
      const { runScorecard } = await import("./metrics/scorecard.ts");
      return runScorecard(rest.slice(1));
    }

    case "review": {
      // `review queue` and `review eval` are Bun-only (bin/loki routes exactly those two forms here); every other `review` form is the bash command.
      if (rest[0] === "queue") {
        const { runReviewQueue } = await import("./commands/review_queue.ts");
        return runReviewQueue(rest.slice(1));
      }
      if (rest[0] === "eval") {
        const { runReviewEval } = await import("./commands/review_eval.ts");
        return runReviewEval(rest.slice(1));
      }
      process.stderr.write("loki review is the bash command; only `loki review queue` and `loki review eval` run in the Bun CLI\n");
      return 2;
    }

    case "rollback": {
      // v7.5.2: wire the checkpoint rollback API (was dead code per H4).
      const { runRollback } = await import("./commands/rollback.ts");
      return runRollback(rest);
    }

    case "undo": {
      if (rest.includes("--distrust")) return (await import("./util/provenance.ts")).runDistrust(rest);
      // UNDO-1/2: --plan is read-only; apply is behind LOKI_UNDO=1.
      const { runUndo } = await import("./commands/undo.ts");
      return runUndo(rest);
    }

    case "proof":
    case "receipt": {
      // The signed receipt of a run, by run id (.loki/runs/<run id>/receipt.json). The bash
      // cmd_proof hands these subcommands here and keeps only releases, passport and chain.
      if (process.env["LOKI_E10_STAGE"] && ["show", "open", "share", "bundle", "md", "files"].includes(rest[0] ?? "")) {
        process.stderr.write("loki receipt: refused: this shell is inside a Loki build session (LOKI_E10_STAGE is set), and a receipt says what the independent checks ran and printed\n");
        return 2;
      }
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
      if (rest[0] === "grants") return (await import("./commands/grants.ts")).runGrants(rest.slice(1));
      // D56 control plane (on by default; LOKI_CONTROL=0 disables, handled inside runControl).
      if (rest[0] === "serve") await runNotice(); // E3: the newer-release line, never waiting on the network
      const { runControl } = await import("./commands/control.ts");
      return runControl(rest);
    }

    case "dashboard": {
      // `loki dashboard` (also `dashboard open` and `dashboard start`) is `loki control open`; `dashboard stop|status|share|service|link|connect` are the same words of `control`. bin/loki sends `dashboard` to the bash CLI,
      // whose cmd_dashboard calls the same `control open` and keeps the classic server's stop/status/url; this arm serves the Bun entry run directly.
      const { runControl } = await import("./commands/control.ts");
      if (["stop", "status", "share", "service", "link", "connect"].includes(rest[0] ?? "")) return runControl(rest);
      return runControl(["open", ...rest.filter((a, i) => !(i === 0 && (a === "open" || a === "start")))]);
    }

    case "internal": {
      // Hidden internal subcommand surface used by Loki's own bash commands.
      // NOT user-facing -- absent from top-level help text.
      //
      // v7.5.5 (#204): bare `loki internal` and `--help` now print a
      // discoverable subcommand listing instead of failing silently. The
      // surface is still flagged "internal" so users know it is a runtime
      // hook, not part of the supported public CLI.
      const subcmd = rest[0];
      const isHelp = !subcmd || subcmd === "--help" || subcmd === "-h" || subcmd === "help";
      if (isHelp) {
        const help = [
          "loki internal -- runtime hooks driven by Loki's own commands",
          "",
          "Subcommands:",
          "  sdk-judge       (v8) Run a one-shot schema-constrained judge via the",
          "                  raw @anthropic-ai/sdk (pure HTTPS, no binary) and print",
          "                  the parsed JSON. Fail-closed: non-zero + no stdout ->",
          "                  the bash caller falls back to claude/text. Driven by",
          "                  the SDK judge sites (LOKI_SDK_* flags).",
          "  sdk-text        (v8) The free-form (no-schema) sibling of sdk-judge for",
          "                  prose sites (grill). Prints raw text; same",
          "                  fail-closed contract.",
          "  model-call      Start claude or opencode with the arguments given, every text it",
          "                  sends to the model masked. Every shell and Python command of Loki",
          "                  that asks a model goes through it (autonomy/lib/bun-entry.sh).",
          "  triage          Classify work items (JSON on stdin) as implement, spec",
          "                  or human with a one-line reason. Driven by loki backlog.",
          "  tracker-list    List the open items of a Jira project or Linear team",
          "                  (jira:PROJ, linear:TEAM) as JSON. Driven by loki backlog.",
          "  front           Read what a person typed at a terminal and hand bin/loki the",
          "                  command line for it (descriptor 3). Starts nothing itself.",
          "  suggest-command The closest command to a mistyped one, or nothing. Driven by",
          "                  the unknown-command line of the bash dispatcher.",
          "  run-home        Print the .loki folder of the newest run when it works",
          "                  outside this checkout",
          "  run-dirs        Print the folder of every run of this repository, oldest",
          "                  first, wherever it worked. Driven by loki cost.",
          "  stop-run        Stop this folder's live Loki 10 run now (SIGTERM after the",
          "                  run.pid checks). Driven by loki stop.",
          "  role-preview    Check the per-role models and print one line per role",
          "                  (exit 2 on a bad value). Driven by the issue dry-run.",
          "  delivery-record Put an executed deploy on its Change (deploy.recorded).",
          "                  Driven by loki deploy --execute when delivery.json is set.",
          "  deploy-receipt  The receipt that authorizes deploying HEAD of a folder (exit 0),",
          "                  the refusal reason (1) or nothing (2). Driven by loki github publish.",
          "  deploy-tree-clean  Empty when the folder's working tree is clean, else why not.",
          "                  Driven by loki github publish.",
          "  deploy-policy   Empty when the policy file permits a deploy from the folder, else",
          "                  the refusal. Driven by the policy test.",
          "  delivery-status The deploys of a Change or pull request. Driven by",
          "                  loki deploy status when delivery.json is set.",
          "  merge-policy    Which VERIFIED changes may merge without a reviewer. Driven by",
          "                  loki merge policy.",
          "  journeys        The journeys a person confirmed. Driven by loki journeys.",
          "  deliver         Delivery from pull request to live. Driven by loki deliver.",
          "",
          "These commands are wired into Loki's own commands and may change",
          "without notice. Do not script against them.",
          "",
        ].join("\n");
        process.stdout.write(`${help}\n`);
        return 0;
      }
      if (subcmd === "front") return (await import("./front/index.ts")).front(rest.slice(1)); // what a person typed at a terminal, before bin/loki routes it
      if (subcmd === "suggest-command") { // the did-you-mean line of the bash dispatcher, so one registry answers for both
        const { suggestCommand } = await import("./cli/registry.ts");
        const hint = suggestCommand(rest[1] ?? "");
        if (hint) process.stdout.write(`${hint}\n`);
        return hint ? 0 : 1;
      }
      if (subcmd === "run-home") { // the bash commands that read the newest run's folder (steer, why, next) are sent where that run works
        const { runHome } = await import("./util/repo_record.ts"), at = runHome(process.cwd(), rest[1]);
        if (at) process.stdout.write(`${at.loki}\n`);
        return at ? 0 : 1;
      }
      if (subcmd === "run-dirs") {
        const { repoRuns } = await import("./util/repo_record.ts");
        const { lokiDir } = await import("./util/paths.ts");
        process.stdout.write(repoRuns(process.cwd(), lokiDir()).map((r) => `${r.dir}\n`).join(""));
        return 0;
      }
      if (subcmd === "stop-run") {
        // `loki stop` (autonomy/loki cmd_stop) on a Loki 10 run: SIGTERM to this folder's live run after the run.pid checks.
        const { runStopVerb } = await import("./commands/run_status.ts");
        return runStopVerb(process.env, undefined, rest[1]);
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
      if (subcmd === "model-call") {
        // The one way a shell or Python command of Loki starts a model program (#741): what it sends is masked, the rest is the program's own.
        const { modelCall } = await import("./runner/sdk_invoker.ts");
        return modelCall(rest.slice(1));
      }
      if (subcmd === "role-preview") {
        // ROLE-MODELS: the role part of `loki start <owner/repo#N> --dry-run`. autonomy/route.sh calls it before it prints the route, with the
        // run's provider (--provider P, as route.sh resolved it) and the role settings in env. Exit 0 with the lines on stdout, or 2 with the
        // refusal on stderr and nothing on stdout (the same refusal the real start makes).
        const { providerOf, rolePreview } = await import("./util/claude_model.ts");
        const pi = rest.indexOf("--provider"), provider = (pi >= 0 ? rest[pi + 1] ?? "" : "").trim().toLowerCase() || undefined;
        const r = rolePreview(process.env, provider);
        if ("error" in r) { process.stderr.write(`start: ${r.error}\n`); return 2; }
        const { policyPreview } = await import("./runner/router/policy.ts");
        const pp = policyPreview(process.env, provider ?? providerOf(process.env), process.cwd());
        if ("error" in pp) { process.stderr.write(`start: ${pp.error}\n`); return 2; }
        process.stdout.write([...r.lines, ...pp.lines].map((l) => `${l}\n`).join(""));
        return 0;
      }
      if (subcmd === "related-preview") {
        // `loki start <several issues> --dry-run` (autonomy/route.sh): what the tickets say about each other, nothing run.
        return (await import("./brief/related.ts")).relatedPreview(rest.slice(1));
      }
      if (subcmd === "spec-text") {
        const { runInternalSpecText } = await import("./commands/start.ts");
        return runInternalSpecText(rest.slice(1));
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
      if (subcmd === "deploy-receipt" || subcmd === "deploy-tree-clean" || subcmd === "deploy-policy") {
        const g = await import("./ship/gate.ts");
        const dir = rest[1] ?? ".";
        if (subcmd === "deploy-tree-clean") { process.stdout.write(g.treeDirty(dir)); return 0; }
        if (subcmd === "deploy-policy") { process.stdout.write(g.policyRefusal(dir)); return 0; }
        const a = g.authorizingReceipt(dir);
        if (a.kind === "ok") { process.stdout.write(a.path); return 0; }
        if (a.kind === "refused") { process.stdout.write(a.reason); return 1; }
        return 2;
      }
      if (subcmd === "delivery-status") {
        const { runDeliveryStatus } = await import("./integrations/delivery.ts");
        return runDeliveryStatus(rest.slice(1));
      }
      if (subcmd === "merge-policy") {
        const { runMergePolicyCli } = await import("./ship/cli.ts");
        return runMergePolicyCli(rest.slice(1));
      }
      if (subcmd === "journeys") {
        const { runJourneysCli } = await import("./ship/cli.ts");
        return runJourneysCli(rest.slice(1));
      }
      if (subcmd === "deliver") {
        const { runDeliverCli } = await import("./ship/cli.ts");
        return runDeliverCli(rest.slice(1));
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

    case "mcp": {
      // The MCP server (src/mcp): `loki mcp`, `loki mcp lsp`, `loki mcp install`. stdout is the protocol, so no notice is printed here.
      const { runMcp } = await import("./commands/mcp.ts");
      return runMcp(rest);
    }

    case "slack": {
      const { runSlackCli } = await import("./contrib/slack_inbound.ts");
      return runSlackCli(rest);
    }

    case "queue": {
      const { runQueue } = await import("./commands/queue.ts");
      return runQueue(rest);
    }

    case "runner": {
      const { runRunner } = await import("./commands/runner.ts");
      return runRunner(rest);
    }

    case "outbox": { // A3: inspect and drain the outbound spool
      const { runOutbox } = await import("./commands/outbox.ts");
      return runOutbox(rest);
    }

    case "issues": {
      if (rest[0] === "watch") return (await import("./commands/issues_watch.ts")).runIssuesWatch(rest.slice(1)); // the always-on loop around `issues run`
      if (rest[0] === "close") return (await import("./commands/issues_close.ts")).runIssuesClose(rest.slice(1)); // an issue whose work is merged: the write-up, the labels, the close
      const { runIssues } = await import("./commands/issues_run.ts");
      (await import("./contrib/index.ts")).registerContrib();
      return runIssues(rest);
    }

    case "claim": { // ADR-0007: the issue claims on origin (list) and an explicit takeover
      const { runClaim } = await import("./commands/issues_run.ts");
      return runClaim(rest);
    }

    case "acp": {
      const { runAcp } = await import("./commands/acp.ts");
      return runAcp(rest);
    }

    case "deploy": {
      const { runDeploy } = await import("./ship/deploy.ts");
      return runDeploy(rest);
    }

    case "workspace": {
      const { runWorkspaceCli } = await import("./workspace/index.ts");
      return runWorkspaceCli(rest);
    }

    case "wide": {
      const { runWide } = await import("./commands/wide.ts");
      return runWide(rest);
    }

    case "verify": {
      if (rest[0]?.startsWith("https://")) {
        const { parsePrRef, runVerifyPr } = await import("./commands/verify_pr.ts");
        if (parsePrRef(rest[0])) return runVerifyPr(rest);
      }
      const { latestVerifyRun, isReceiptForm, runVerify, verifyArgs } = await import("./verify/command.ts");
      const args = verifyArgs(rest);
      const sarif = args.includes("--sarif");
      if (args.length && !sarif && !isReceiptForm(args)) return runVerify(args);
      const asked = sarif ? ["engine10", "export-sarif", ...args.filter((a) => a !== "--sarif")] : ["engine10", "verify", ...args];
      await followRun(asked);
      if (args.length) return dispatch(asked);
      const latest = latestVerifyRun();
      return latest ? dispatch([...asked, latest]) : runVerify(args);
    }

    case "practice": {
      const p = await import("./commands/practice.ts");
      const { ghHost } = await import("./commands/verify_pr.ts");
      const host = ghHost();
      if (host === null) {
        process.stderr.write("loki practice: GH_HOST is not a host name\n");
        return 2;
      }
      const deps = p.productionPracticeDeps(process.env, host);
      const out = (s: string): void => { process.stdout.write(s); };
      if (rest[0] === "job") return p.runPracticeJob(rest[1] ?? "", deps, out);
      return p.runPractice(rest, process.cwd(), host, deps, out, (s) => { process.stderr.write(s); });
    }
    case "compare-fixes": {
      // Candidate code runs only through the same container sandbox as verify-pr.
      const { runCompareFixes } = await import("./features/compare_fixes.ts");
      return runCompareFixes(rest);
    }
    case "verify-pr": {
      // VPR-2: PR code runs only through the VPR-1 container sandbox.
      const { runVerifyPr } = await import("./commands/verify_pr.ts");
      return runVerifyPr(rest);
    }

    case "address": {
      const { runAddress } = await import("./commands/verify_pr.ts");
      return runAddress(rest);
    }
    case "app-proof": { // #910: the per-line proof of an app, the safety list before a publish, the rerun on a live link
      const { runAppProof } = await import("./commands/app_proof.ts");
      return runAppProof(rest);
    }
    case "answer": {
      const { runAnswerCli } = await import("./features/blocked_answer.ts");
      return runAnswerCli(rest);
    }

    case "completions":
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
      if (process.env["LOKI_E10_END_WITH"]) (await import("./util/run_control.ts")).endWithStarter();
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
        const { runOutcomesControl } = await import("./commands/outcomes.ts");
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
      process.stderr.write("Run 'loki help' for the core commands, 'loki help all' for every command.\n");
      return 2;
  }
}

// Local review operations must not follow a run, make a kept copy or activate any live route.
// The installed launcher applies the same guard before its first startup writes.
const [direct, ...options] = Bun.argv.slice(2);
if (direct === "tour" && options.some(a => a === "--delivery" || a.startsWith("--delivery="))) {
  const usage = "Usage: loki tour --delivery [--json]";
  if (options[0] !== "--delivery" || options.length > 2 || (options.length === 2 && !["--json", "--help", "-h"].includes(options[1]!))) {
    process.stderr.write(usage + "\n"); process.exit(64);
  }
  if (options[1] === "--help" || options[1] === "-h") {
    process.stdout.write(usage + "\nRun the local store example in disposable repositories with a scripted provider and a simulated code host. Needs Git, Node and loopback access; Python 3 is not needed. No model account or external service.\n"); process.exit(0);
  }
  // The tour's worker imports this chunk and calls runStore. The build drops an export nothing names, so name both here.
  try { const { runDeliveryTour, runStore } = await import("./ship/tour.ts"); if (!runStore) throw new Error("no tour worker"); process.exit(await runDeliveryTour(options[1] === "--json")); }
  catch {
    const error = "Unable to start the local delivery tour. Check temporary folder access, Git and Node.";
    if (options[1] === "--json") console.log(JSON.stringify({ ok: false, events: [], error }));
    else process.stderr.write("loki: " + error + "\n");
    process.exit(1);
  }
}
if (direct === "deploy" && (options[0] === "image" || options[0] === "controller" || options[0] === "reconcile-data" || options[0] === "expectations" || options[0] === "payments" || options.some((a, i) => (a === "--plan" || a.startsWith("--plan=")) &&
    !(options[0] === "secrets" && options[1] === "run" && options.slice(0, i).includes("--"))))) {
  process.env["GIT_OPTIONAL_LOCKS"] = "0";
  process.env["GIT_ALLOW_PROTOCOL"] = "";
  process.env["GIT_NO_LAZY_FETCH"] = "1";
  process.env["GIT_TERMINAL_PROMPT"] = "0";
  try { process.exit(await (await import("./ship/cli.ts")).runDeployCli(options)); }
  catch { process.stderr.write(options[0] === "reconcile-data" ? "loki: local recovery review unconfirmed. Check deployment history.\n" : "loki: could not read the local deployment plan.\n"); process.exit(1); }
}

// Crash handlers go in before dispatch: a scrubbed local report, then log and exit 1. Nothing leaves the machine.
{ // ONE VERSION PER RUN: a command that does a run, or stays up and starts them, goes on from a kept copy of this package, so an install over it changes nothing under it
  const { handOverToKeptCopy } = await import("./util/engine_copy.ts"), kept = await handOverToKeptCopy(Bun.argv.slice(2));
  if (kept) await import(kept); // the whole command runs from the copy and exits there
}
installCrashHandlers();

// SIGINT and SIGTERM exit 128 + signal, so children do not outlive us. A Loki 10 supervisor (runner/worker_proc.ts) sets
// this symbol while it owns the stop, and these exits stand down.
/** E3: the newer-release line before a run or the Hub starts (util/update_check.ts noticeOnRun); never throws, never waits on the network. */
async function runNotice(): Promise<void> {
  try {
    const [{ noticeOnRun }, { getVersion }] = await Promise.all([import("./util/update_check.ts"), import("./version.ts")]);
    noticeOnRun(getVersion());
  } catch { /* a notice never breaks the command it is attached to */ }
}
/** A run works in a worktree of its own by default (#229), so a command about "the run" typed in the checkout is taken to where that run is. A folder the
 *  person named (LOKI_DIR) or one that holds the run itself is left as it is. */
const RUN_VERBS: ReadonlySet<string> = new Set(["status", "intent", "pause", "resume", "cancel", "proof", "receipt", "answer", "verify", "export-sarif", "stop-run", "app-proof"]);
/** These read a run's record and nothing else of its worktree, and take file and folder names typed in this folder: they stay in it. */
const FILE_VERBS: ReadonlySet<string> = new Set(["proof", "receipt", "verify", "export-sarif", "app-proof"]);
async function followRun(argv: readonly string[]): Promise<void> {
  if (argv[0] === "verify") return; // the change in this folder; a run's receipt is asked for as `engine10 verify`
  const [first, ...rest] = argv, args = first === "engine10" || first === "internal" ? rest : argv, verb = args[0] ?? "";
  const isRun = (a: string | undefined): boolean => /^e10-[A-Za-z0-9-]+$/.test(a ?? ""), back = args.indexOf("--resume");
  const goesOn = back >= 0 && ["engine10", "start", "quick"].includes(first ?? "") ? [first === "engine10" ? args[0] : undefined, args[back + 1], args[back - 1]].find(isRun) : undefined; // `loki start --resume <run>`, the command a finished run names when its pull request was not opened; bin/loki passes it on as `engine10 <run> --resume`
  const asks = RUN_VERBS.has(verb) || goesOn !== undefined || (verb === "runner" && args[1] === "give"); // the run to hand over is where it worked
  if (verb === "app-proof" && ["safety", "accept"].includes(args[1] ?? "")) return; // about this folder's app, not about a run
  if (!asks || args.includes("--help") || args.includes("-h") || args.includes("--audit")) return; // --audit takes a commit range of this checkout, not a run
  const here = process.cwd(), named = process.env["LOKI_DIR"], { resolve } = await import("node:path");
  if (process.env["LOKI_E10_REPO_DIR"] || process.env["LOKI_ISOLATED_WORKTREE"] || (named && resolve(named) !== resolve(here, ".loki"))) return;
  const { runHome } = await import("./util/repo_record.ts"), at = runHome(here, goesOn ?? args.slice(1).find(isRun));
  if (!at) return;
  process.env["LOKI_DIR"] = at.loki;
  if (!at.dir || FILE_VERBS.has(verb)) return;
  process.env["LOKI_FOLLOWED_FROM"] = here; // the folder the person typed in: `loki stop` marks that folder's open program, not the run's worktree
  process.chdir(at.dir);
  process.env["PWD"] = at.dir;
  if (goesOn || verb === "answer" || verb === "resume") Object.assign(process.env, { LOKI_ISOLATED_WORKTREE: at.dir, LOKI_KEEP_RUN_BRANCH: "1" }); // the run goes on in its own worktree, never in one more
}
const ownsStop = (): boolean => (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] === true;
process.on("SIGINT", () => { if (!ownsStop()) process.exit(130); });
process.on("SIGTERM", () => { if (!ownsStop()) process.exit(143); });

// A nonzero status a command returned is not a crash and writes no report.
if (!["completion", "version", "internal"].includes(Bun.argv[2] ?? "")) { // bin/loki asks these on its way to the command: the pipe is read once and is the command's
  const { takeHandedOver } = await import("./util/credential_env.ts"), lost = takeHandedOver(); // #955: what this process may not show in its environment comes over a pipe
  if (lost !== null) process.stderr.write(`loki: ${lost}\n`);
}
const argv = Bun.argv.slice(2), started = performance.now();
let code = 0;
try {
  if (argv[0] === "ask" || argv[0] === "control" || argv[0] === "dashboard") await (await import("./util/funnel.ts")).beginFirstUse(argv);
  await followRun(argv);
  code = await dispatch(argv);
} catch (e) {
  const gone = e as { code?: string; message?: string } | null; // a part of this build removed under a running command: not a crash
  if (gone?.code === "ERR_MODULE_NOT_FOUND" && gone.message?.includes(`${import.meta.dir}/`)) {
    process.stderr.write("loki: this install changed while the command was running, and a part of it is gone. Run the command again.\n");
    process.exit(1);
  }
  if (!outputGone(e)) process.exit(endPlainly(e));
  endQuietly();
}
// Only completed public commands. The engine has its own attempt and receipt
// events. Never forward positional input, flags or internal helper calls.
const verb = argv[0] ?? "";
if (!(verb === "onboard" && !["pr", "org"].includes(argv[1] ?? "")) && ["status", "doctor", "verify", "verify-pr", "proof", "receipt", "deploy", "control", "dashboard", "review", "report",
     "metrics", "stats", "provider", "memory", "onboard", "pause", "rollback", "wiki"].includes(verb) &&
    !argv.some(a => a === "--help" || a === "-h" || a === "--dry-run")) {
  const seconds = Math.floor((performance.now() - started) / 1000);
  try { await (await import("./util/funnel.ts")).reportCommandEnd(verb, code, seconds); }
  catch { /* a missing optional reporter cannot change the command status */ }
}
process.exit(code);
