// `loki deploy`: print the deploy command for a project, or, with --execute, run it as its own step once the evidence gate passes. It is the one way a
// build leaves this machine: `loki deploy to`, `loki deploy --execute --target` and a cut-over of loki modernize all reach a host's tool through
// execute() below. Once .loki/policies.json lists targets, the front is moveTo in environments.ts (allow list, order of environments, a named
// person's yes, every hold answered) and hostTool here is the provider it calls.
// This step starts after every build and check session has ended. Deploy credentials are taken out of the process environment first
// (credentials.ts) and handed only to the provider commands spawned here. Ported from cmd_deploy and _deploy_try_execute in autonomy/loki.

import { spawnRead } from "../util/child_output.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { safeGitSpawn } from "../util/safe_git.ts";
import { holdDeployCredentials, providerEnv } from "./credentials.ts";
import { askTargetYes, gate, noYes, targetOf, targetYes } from "./gate.ts";
import { deployHelp } from "./help.ts";
import { commandOnPath, detectCicd, detectType, provenanceRoot } from "./providers.ts";
import { CURRENT_RELEASE, envFileVerb, firstInstalledCommand, installHint, isDestructive, NO_STAGED_ROLLOUT, NO_STAGING_COMMAND, optionsForType, rollbackFor, stagedRollout, stagingCommand, type EnvFileVerb, type StagedRollout } from "./adapters/index.ts";
import type { DeployProvider, DeployRequest, DeployResult } from "./providers.ts";
import type { TargetSpec } from "./targets.ts";
import { maskValues } from "./secrets.ts";
import { sessionProblem, type Environment } from "./ledger.ts";
import { offSentence, partOff } from "../util/parts_off.ts";
import { BOLD, clearProvenance, domainStep, GREEN, loadEnvFile, NC, probeHealth, probeLiveBinding, recordOnChange, RED, writeDeployRecord, writeProvenance, YELLOW } from "./record.ts";
import { observeTrial, trialPolicy, type LineAfter, type LinesResult } from "./after_deploy.ts";
import type { PreviewResult } from "./adapters/hosted_preview.ts";

export interface DeployOpts {
  dir: string; clip: boolean; execute: boolean; healthUrl: string; healthMatch: string; autoRollback: boolean;
  canary: boolean; destination: string; envFile: string; domain: string; target: string;
}
export const NO_FLAGS: DeployOpts = { dir: ".", clip: true, execute: false, healthUrl: "", healthMatch: "", autoRollback: false, canary: false, destination: "", envFile: "", domain: "", target: "" };

const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const err = (s: string): void => { process.stderr.write(`${s}\n`); };
const nowZ = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
export const git = (dir: string, args: readonly string[]): string => { const r = safeGitSpawn(dir, args, { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : ""; };

/** Parses the loki deploy flags. A refusal carries its message and exit code (the order of checks is the bash one). */
export function parseDeployArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): DeployOpts | { done: number } | { error: string; code: number } {
  const o: DeployOpts = { ...NO_FLAGS, dir: env["TARGET_DIR"] || "." };
  const bad = (m: string, code = 1): { error: string; code: number } => ({ error: m, code });
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const next = args[i + 1] ?? "";
    switch (a) {
      case "--help": case "-h": case "help":
        for (const l of deployHelp()) out(l);
        return { done: 0 };
      case "--execute": o.execute = true; break;
      case "--allow-unanchored": return bad("loki deploy: --allow-unanchored is removed; a run receipt always records the commit it verified, so there is no unanchored receipt to allow.", 2);
      case "--health-url":
        if (!/^https?:\/\//.test(next)) return bad("loki deploy --health-url requires an http(s) URL");
        o.healthUrl = next; i++; break;
      case "--health-match":
        if (!next || next.startsWith("-")) return bad("loki deploy --health-match requires a string");
        o.healthMatch = next; i++; break;
      case "--auto-rollback": o.autoRollback = true; break;
      case "--canary": o.canary = true; break;
      case "--destination":
        if (!["preview", "staging", "production"].includes(next)) return bad("loki deploy --destination must be one of: preview, staging, production");
        o.destination = next; i++; break;
      case "--dir":
        if (!next || next.startsWith("-")) return bad("loki deploy --dir requires a directory path");
        o.dir = next; i++; break;
      case "--no-clip": o.clip = false; break;
      case "--env-file":
        if (!next || next.startsWith("-")) return bad("loki deploy --env-file requires a file path");
        o.envFile = next; i++; break;
      case "--domain":
        if (!next || next.startsWith("-")) return bad("loki deploy --domain requires a hostname");
        o.domain = next; i++; break;
      case "--target":
        if (!next || next.startsWith("-")) return bad("loki deploy --target requires the name of a target in .loki/policies.json");
        o.target = next; i++; break;
      default:
        if (a.startsWith("--env-file=")) { o.envFile = a.slice(11); if (!o.envFile) return bad("loki deploy --env-file requires a file path"); }
        else if (a.startsWith("--domain=")) { o.domain = a.slice(9); if (!o.domain) return bad("loki deploy --domain requires a hostname"); }
        else if (a.startsWith("--target=")) { o.target = a.slice(9); if (!o.target) return bad("loki deploy --target requires the name of a target in .loki/policies.json"); }
    }
  }
  if (o.envFile) {
    if (!o.execute) return bad("loki deploy --env-file requires --execute (the advisory run pushes nothing)");
    let ok = false;
    try { ok = statSync(o.envFile).isFile(); readFileSync(o.envFile); } catch { ok = false; }
    if (!ok) return bad(`loki deploy --env-file: not a readable file: ${o.envFile}`);
    o.envFile = join(resolve(dirname(o.envFile)), basename(o.envFile));
  }
  if (o.domain) {
    if (!o.execute) return bad("loki deploy --domain requires --execute (the advisory run attaches nothing)");
    o.domain = o.domain.toLowerCase();
    if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(o.domain)) return bad(`loki deploy --domain: not a valid hostname: ${o.domain}`);
  }
  if (o.target && !o.execute) return bad("loki deploy --target requires --execute (or use: loki deploy to <environment> --target NAME)");
  if (o.autoRollback && !o.healthUrl) return bad("loki deploy --auto-rollback requires --health-url (no health signal, no rollback)");
  if (o.healthMatch && !o.healthUrl) return bad("loki deploy --health-match requires --health-url");
  if (o.canary && !o.execute) return bad("loki deploy --canary requires --execute");
  if (o.canary && o.destination && o.destination !== "production") return bad("loki deploy --canary only applies to --destination production");
  if (!o.execute && o.healthUrl) err("Note: --health-url and --auto-rollback only apply with --execute; ignored on this advisory run.");
  if (!existsSync(o.dir) || !statSync(o.dir).isDirectory()) o.dir = ".";
  return o;
}

function copyToClipboard(cmd: string, env: NodeJS.ProcessEnv): string | null {
  if (!cmd || !process.stdout.isTTY) return null;
  const tools: Array<[string, string[]]> = [["pbcopy", []], ["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]], ["clip", []]];
  for (const [t, a] of tools) {
    if (!commandOnPath(t, env)) continue;
    return spawnSync(t, a, { input: cmd, stdio: ["pipe", "ignore", "ignore"], env }).status === 0 ? `  (copied to clipboard: ${cmd})` : null;
  }
  return null;
}

function printInstallHint(type: string): void {
  err(`No deploy CLI found for this ${type} project.`);
  err("Loki never accesses your cloud account or runs deploy for you -- you run");
  err("the printed command. Install one of the following, then re-run 'loki deploy':");
  err("");
  for (const o of optionsForType(type)) {
    err(installHint(o));
  }
}

/** Prints every installed (project type x CLI) option block, idiomatic first. True when at least one was printed; false (with an install hint when asked) when none. */
function printCloudOptions(type: string, clip: boolean, hintOnNone: boolean, executing: boolean, env: NodeJS.ProcessEnv): boolean {
  let printed = false;
  let first = "";
  for (const o of optionsForType(type)) {
    if (!commandOnPath(o.cli, env)) continue;
    if (!printed) { out(`${BOLD}Detected ${type} project. Deploy options (run one yourself):${NC}`); out(""); printed = true; }
    out(`  ${o.provider}:`);
    out(`    ${o.command}`);
    out(`    docs: ${o.docs}`);
    out("");
    first ||= o.command;
  }
  if (printed) {
    out(executing ? "Reviewing this command against the evidence gate (--execute)." : "Loki does not deploy for you. Review, then run the command yourself.");
    if (clip && first) { const n = copyToClipboard(first, env); if (n) out(n); }
    return true;
  }
  if (hintOnNone) printInstallHint(type);
  return false;
}

function printPrAdvice(base: string, head: string, dir: string, env: NodeJS.ProcessEnv): void {
  out("To open a pull request:");
  out(`  git push -u origin ${head}`);
  if (commandOnPath("gh", env)) out(`  gh pr create --base ${base} --head ${head} --title "Loki Mode session changes" --fill`);
  else {
    const url = git(dir, ["remote", "get-url", "origin"]) || git(dir, ["config", "--get", "remote.origin.url"]);
    const m = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url);
    out(m && base && head ? `  Open: https://github.com/${m[1]!}/compare/${base}...${head}?expand=1` : `  Open a pull request for branch ${head} on your git host.`);
  }
  const n = copyToClipboard(`git push -u origin ${head}`, env);
  if (n) out("  (push command copied to clipboard)");
}

const lastUrl = (text: string): string => [...text.matchAll(/https?:\/\/[^\s]+/g)].map((m) => m[0]).pop() ?? "";

/** The provider commands of one deploy, run in `dir` with the deploy credentials and `secrets` in their environment, and only there. With values from the
 *  secrets store, everything a command prints is masked before it is shown or kept. */
function providerIo(dir: string, secrets: Record<string, string>) {
  const env = (): NodeJS.ProcessEnv => ({ ...providerEnv(), ...secrets });
  const masks = Object.keys(secrets).length > 0;
  const mask = (t: string): string => (masks ? maskValues(t, secrets) : t);
  return {
    /** Returns its exit code. */
    run(argv: readonly string[]): number {
      const r = spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env: env(), encoding: "utf8", stdio: masks ? ["inherit", "pipe", "pipe"] : "inherit" });
      if (masks) { process.stdout.write(mask(r.stdout ?? "")); process.stderr.write(mask(r.stderr ?? "")); }
      return r.status ?? 1;
    },
    async stream(argv: readonly string[]): Promise<{ rc: number; text: string }> {
      return await new Promise((res) => {
        let text = "";
        const part = ["", ""]; // one unfinished line for each stream, so that neither cuts into the other
        const show = (t: string): void => { const m = mask(t); text += m; process.stdout.write(m); };
        const take = (b: Buffer, stream: 1 | 2): void => {
          if (!masks) { text += b.toString("utf8"); process.stdout.write(b); return; }
          const i = stream - 1, all = part[i] + b.toString("utf8"); // whole lines only: a value cut in two by a chunk would not be found
          const at = all.lastIndexOf("\n") + 1;
          if (at > 0) show(all.slice(0, at));
          part[i] = all.slice(at);
        };
        const end = (rc: number): void => { for (const rest of part) if (rest) show(rest); part.fill(""); res({ rc, text }); };
        void spawnRead(argv, { cwd: dir, env: env(), stdin: "inherit", live: true, onData: take }).done.then((e) => end(e.error ? 127 : e.code ?? 1));
      });
    },
    capture(argv: readonly string[]): { rc: number; text: string } {
      const r = spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env: env(), stdio: ["inherit", "pipe", masks ? "pipe" : "inherit"], encoding: "utf8" });
      if (masks) process.stderr.write(mask(r.stderr ?? ""));
      return { rc: r.status ?? 1, text: mask(r.stdout ?? "") };
    },
    currentRelease(): string {
      const r = spawnSync(CURRENT_RELEASE.argv[0]!, CURRENT_RELEASE.argv.slice(1), { cwd: dir, env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return r.status === 0 ? CURRENT_RELEASE.read(r.stdout) : "";
    },
  };
}

/** How one deploy ended. ran: the provider's deploy command was started; at false nothing left this machine. tookBack: its own rollback exited 0. */
interface Executed { rc: number; ran: boolean; url: string; unhealthy: boolean; tookBack: boolean }
const refusedExecute = (rc = 1): Executed => ({ rc, ran: false, url: "", unhealthy: false, tookBack: false });
/** The target this deploy is for and what its deploy step may read; absent when .loki/policies.json lists no targets. */
export interface ForTarget { target: string; environment: Environment; secrets: Record<string, string> }

/** The one place a deploy command is run. Evaluates the gate, then executes and records, or refuses naming every failed check. Returns the deploy's exit code (1 on refusal). */
export async function execute(dir: string, type: string, o: DeployOpts, env: NodeJS.ProcessEnv = process.env, to?: ForTarget): Promise<Executed> {
  const io = providerIo(dir, to?.secrets ?? {});
  let healthUrl = o.healthUrl;
  const command = firstInstalledCommand(type, env);
  if (!command) {
    err("");
    err(`${RED}REFUSED: --execute found no installed deploy CLI for this ${type} project.${NC}`);
    err("  Nothing was run. Install one of the CLIs listed above and re-run.");
    return refusedExecute();
  }
  let execCmd = command;
  let staged: StagedRollout | null = null;
  if (o.canary) {
    if ((staged = stagedRollout(command))) execCmd = staged.command;
    else {
      err(`${RED}REFUSED: --canary is not supported for: ${command}${NC}`);
      err(`  ${NO_STAGED_ROLLOUT} Nothing was run.`);
      return refusedExecute();
    }
  }
  if (o.destination === "staging") {
    const other = stagingCommand(command);
    if (other) execCmd = other;
    else {
      err(`${RED}REFUSED: --destination ${o.destination} is not supported for: ${command}${NC}`);
      err(`  ${NO_STAGING_COMMAND} Nothing was run.`);
      return refusedExecute();
    }
  }
  // --env-file: values live only in envPairs and the argv the host's adapter makes of them. Output, the 'Running:' line and the record carry names (K=***).
  let envPairs: Array<[string, string]> = [];
  let envVerb: EnvFileVerb = { before: [], beforeText: "", args: [], argsText: "" };
  if (o.envFile) {
    if (!envFileVerb(command, o.envFile, [])) {
      err(`${RED}REFUSED: --env-file is not supported for: ${command}${NC}`);
      err("  No documented env verb is wired for this provider. Nothing was run.");
      return refusedExecute();
    }
    const loaded = loadEnvFile(o.envFile, join(dir, ".env.example"));
    if ("error" in loaded) {
      err(`${RED}REFUSED: --env-file: ${loaded.error || "the env file could not be parsed"}${NC}`);
      err("  Nothing was run.");
      return refusedExecute();
    }
    envPairs = loaded.pairs;
    envVerb = envFileVerb(command, o.envFile, envPairs)!;
  }
  const { before: envPreArgv, beforeText: envPreDisp, argsText: envDisp } = envVerb;
  const target = targetOf(command, o.destination);
  const raw = (!o.destination || o.destination === "production") ? env.LOKI_CANARY_COHORT : undefined;
  const policy = raw === undefined ? null : trialPolicy(raw, to?.target ?? target);
  if (raw !== undefined && (!policy || !staged?.promote)) {
    err("REFUSED: LOKI_CANARY_COHORT requires valid limits for this target and --canary with a separate promotion step.");
    return refusedExecute();
  }
  const destination = policy ? "production" : o.destination;
  const { reasons, auth: selected } = await gate(dir, command, destination, env, to);
  if (policy && selected.kind === "ok" && selected.anchor === policy.prior) reasons.push("The prior build must differ from the trial.");
  if (!to && !targetYes(dir, target, env)) { // a target on the allow list came through moveTo: the list, and for production a named person's yes for the build, is its yes
    const what = `This deploy runs ${execCmd} with your own login at that host, for the commit the receipt proves.`;
    if (reasons.length || !(await askTargetYes(dir, target, what, env))) reasons.push(noYes(target));
  }
  // A prompt or a policy check can outlive its evidence. Never switch to a different build on the way to the provider.
  let auth = selected;
  if (!reasons.length) {
    const current = await gate(dir, command, destination, env, to);
    auth = current.auth;
    reasons.push(...current.reasons);
    if (selected.kind !== "ok" || auth.kind !== "ok" || selected.anchor !== auth.anchor ||
        selected.receiptSha !== auth.receiptSha || selected.path !== auth.path) {
      reasons.push("the build authorization changed during the deploy check. Check the receipt and retry.");
    }
    if (!to && !targetYes(dir, target, env)) reasons.push(noYes(target));
  }
  if (reasons.length || auth.kind !== "ok") {
    out("");
    err(`${RED}REFUSED: not deploying. The evidence gate did not pass.${NC}`);
    err(`  Would have run: ${command}`);
    err("");
    for (const r of reasons) for (const line of r.split("\n")) if (line) err(`  - ${line}`);
    err("");
    err("  A check that could not be EVALUATED is a refusal, not a pass.");
    err("  Nothing was executed. The advisory command above is unchanged.");
    return refusedExecute();
  }
  const { path: rp, runId, anchor, receiptSha } = auth;
  out("");
  out(`${GREEN}Evidence gate PASSED.${NC} Receipt ${runId || "unknown"} VERIFIED this tree (${anchor.slice(0, 12)}).`);
  if (envPreDisp) out(`Running (env): ${envPreDisp}`);
  out(o.canary ? `Running (canary): ${execCmd}${envDisp}` : `Running: ${execCmd}${envDisp}`);
  out("");
  // The rollback target is resolved before deploying: afterwards the previous release is no longer the newest.
  let rbCmd = "", rbNote = "";
  if (healthUrl) {
    const raw = rollbackFor(type, command);
    if (raw.startsWith("manual:")) rbNote = raw.slice(7);
    else if (raw.includes("<captured-version>")) {
      const fv = io.currentRelease();
      if (fv) rbCmd = raw.replace("<captured-version>", fv);
      else rbNote = CURRENT_RELEASE.unknown;
    } else if (raw === "") rbNote = "no rollback verb is documented for this command";
    else rbCmd = raw;
  }
  // Provenance doc: shipped with the build so the live URL can prove which SHA it serves.
  let liveBinding = "unchecked", provWritten = false;
  const provRoot = provenanceRoot(dir, type);
  clearProvenance(dir);
  const treeSha = git(dir, ["rev-parse", `${anchor}^{tree}`]);
  if (!provRoot) {
    liveBinding = "unsupported";
    err(`Live binding unsupported: a ${type} project has no static root to serve /.well-known/loki-provenance.json, so the live URL is not bound to ${anchor.slice(0, 12)}.`);
  } else if (writeProvenance(dir, provRoot, anchor, treeSha, receiptSha, runId)) {
    provWritten = true;
    out(`Provenance written: ${provRoot}/.well-known/loki-provenance.json`);
  } else err(`${YELLOW}WARNING: the provenance doc could not be signed, so the live URL will not be bound to this SHA.${NC}`);

  let rc = 0;
  const deployArgv = [...execCmd.split(" "), ...envVerb.args];
  let execDisp = `${envPreDisp ? `${envPreDisp}; ` : ""}${execCmd}${envDisp}`;
  if (envPreArgv.length) {
    const erc = io.run(envPreArgv);
    if (erc !== 0) {
      err(`${RED}REFUSED: the env step exited ${erc}: ${envPreDisp}${NC}`);
      err("  The deploy was NOT run.");
      return refusedExecute(erc);
    }
  }
  const startedAt = nowZ();
  let deployedUrl = "", healthSrc = healthUrl ? "flag" : "";
  let healthStatus = "unchecked", rbAttempted = false, rbExit: number | null = null, hcode = "", postRb = "unchecked";
  let autoRollback = o.autoRollback;
  let cohort: Awaited<ReturnType<typeof observeTrial>> | undefined;
  const promote = staged?.promote ?? null;
  if (promote) {
    // Staged: a preview deploy, probe the preview URL, promote only when healthy. Nothing reaches production before the probe.
    rbCmd = ""; autoRollback = false;
    const cap = io.capture(deployArgv);
    rc = cap.rc;
    process.stdout.write(`${cap.text}${cap.text.endsWith("\n") || cap.text === "" ? "" : "\n"}`);
    const purl = lastUrl(cap.text);
    if (rc === 0 && purl) {
      healthUrl = purl; deployedUrl = purl; healthSrc = "captured";
      out(`Probing canary health: ${healthUrl}`);
      const h = await probeHealth(healthUrl, o.healthMatch, env);
      hcode = h.code;
      if (h.ok) {
        healthStatus = "healthy";
        if (policy) {
          cohort = await observeTrial(policy, anchor, purl);
          // The trial can last an hour. The initial preview probe no longer describes the release.
          if (cohort.ok) {
            const latest = await probeHealth(purl, o.healthMatch, env);
            hcode = latest.code;
            if (!latest.ok) {
              healthStatus = "FAILED_HEALTH";
              cohort = { ...cohort, ok: false, reason: "Preview health changed during the trial." };
            } else if (provRoot && (!provWritten || await probeLiveBinding(dir, purl, anchor, env) !== 0)) {
              cohort = { ...cohort, ok: false, reason: "Could not confirm the trial build at the preview URL." };
            }
          }
          if (cohort.ok) {
            const check = await gate(dir, command, destination, env, to);
            if (check.reasons.length || check.auth.kind !== "ok" || check.auth.anchor !== anchor || check.auth.receiptSha !== receiptSha ||
                check.auth.path !== rp || env.LOKI_CANARY_COHORT !== raw || (!to && !targetYes(dir, target, env)))
              cohort = { ...cohort, ok: false, reason: "Authorization changed during the trial." };
          }
          if (!cohort.ok) { rc = 7; err(`Trial NOT promoted. ${cohort.reason}`); }
        }
        if (rc === 0) {
          const go = promote(purl);
          out(`Promoting: ${go.join(" ")}`);
          execDisp = `${execDisp}; ${go.join(" ")}`;
          rc = io.run(go);
        }
      } else {
        healthStatus = "FAILED_HEALTH";
        err("  The canary was NOT promoted. Production is unchanged.");
      }
    } else if (rc === 0) {
      err("  The preview deploy printed no URL, so it cannot be health-checked and is NOT promoted.");
      rc = 4;
    }
  } else {
    let r: { rc: number; text: string };
    const actx = (await import("../engine10/acts.ts")).actCtxOf(dir, env);
    if (!actx) r = await io.stream(deployArgv);
    else { // with a run: intent before, result after, and a deploy with an open intent is never sent again by itself
      let got: { rc: number; text: string } | null = null;
      const res = await (await import("../engine10/acts.ts")).deployAct(actx, { step: "deploy", target, release: anchor, live: () => null,
        send: async () => { got = await io.stream(deployArgv); if (got.rc !== 0) throw new Error(`the deploy command exited ${got.rc}`); } });
      if (!got && res.outcome !== "done") err(`${YELLOW}The deploy to ${target} was not sent again: an earlier try of it has no result. ${res.outcome === "unknown" ? res.why : ""}${NC}`);
      if (!got && res.outcome === "done") out(`This run already deployed ${anchor} to ${target}; it was not sent again.`);
      r = got ?? { rc: res.outcome === "done" ? 0 : 1, text: "" };
    }
    rc = r.rc;
    if (rc === 0) {
      deployedUrl = lastUrl(r.text);
      if (deployedUrl) {
        out(`Live at: ${deployedUrl}`);
        if (!healthUrl) { healthUrl = deployedUrl; healthSrc = "captured"; }
      }
    }
  }
  if (!promote && rc === 0 && healthUrl) {
    out(`Probing health: ${healthUrl}`);
    const h = await probeHealth(healthUrl, o.healthMatch, env);
    hcode = h.code;
    healthStatus = h.ok ? "healthy" : "FAILED_HEALTH";
  }
  // Live binding: the deployed URL must serve the provenance doc for THIS anchor.
  if (provWritten && rc === 0 && healthStatus !== "FAILED_HEALTH" && deployedUrl) {
    out(`Probing live binding: ${deployedUrl.replace(/\/$/, "")}/.well-known/loki-provenance.json`);
    const lb = await probeLiveBinding(dir, deployedUrl, anchor, env);
    if (lb === 0) { liveBinding = "VERIFIED"; out(`${GREEN}Live binding VERIFIED:${NC} ${deployedUrl} serves a signed provenance doc for ${anchor.slice(0, 12)}.`); }
    else if (lb === 1) {
      liveBinding = "FAILED"; healthStatus = "FAILED_HEALTH";
      err(`${RED}FAILED_HEALTH: ${deployedUrl} served a provenance doc that is forged or is not for ${anchor.slice(0, 12)} (stale or wrong build served).${NC}`);
    } else err(`  Live binding unchecked: no verifiable provenance doc could be fetched from ${deployedUrl}. Not a claim the live build is ${anchor.slice(0, 12)}.`);
  }
  if (healthStatus === "FAILED_HEALTH" && liveBinding !== "FAILED") {
    err(`${RED}FAILED_HEALTH: ${healthUrl} did not return 2xx${o.healthMatch ? ` containing "${o.healthMatch}"` : ""} (last status ${hcode || "000"}).${NC}`);
  }
  if (healthStatus === "FAILED_HEALTH") {
    if (autoRollback && rbCmd && !isDestructive(rbCmd)) {
      err(`Rolling back: ${rbCmd}`);
      rbAttempted = true;
      rbExit = io.run(rbCmd.split(" "));
      if (rbExit === 0) {
        err(`Rollback command exited 0. Re-checking health: ${healthUrl}`);
        const h = await probeHealth(healthUrl, "", env);
        if (h.ok) { postRb = "healthy"; err(`${GREEN}Rolled-back service is healthy${NC} (HTTP ${h.code}).`); }
        else { postRb = "FAILED_HEALTH"; err(`${RED}Rolled-back service is STILL unhealthy (last status ${h.code || "000"}).${NC}`); }
      } else err(`${RED}Rollback command exited ${rbExit}.${NC}`);
    } else if (autoRollback) err(`  No automatic rollback ran: ${rbNote || "no allowlisted rollback command"}.`);
    else if (rbCmd) err(`  Re-run with --auto-rollback to roll back automatically, or run: ${rbCmd}`);
  }
  // The lines of the build's own app proof, read-only, beside the health probe. A target's move does this in moveTo, where a line that fails holds the deploy.
  let lines: LinesResult | undefined;
  let failed: LineAfter[] = [];
  if (!to && rc === 0 && healthStatus !== "FAILED_HEALTH" && deployedUrl) {
    const after = await import("./after_deploy.ts");
    const found = await after.runLines({ runDir: dirname(rp), head: auth.head }, deployedUrl, join(dirname(rp), "app-proof", "after-deploy"));
    if (found.run_id) {
      lines = found;
      failed = after.failedLines(found);
      out(`App proof: ${found.note}.`);
      for (const l of found.lines.filter((x) => x.state === "not_run")) out(`  Line ${l.n} was not run there: ${l.reason}.`);
      for (const l of failed) err(`${RED}  ${after.lineWords(l)}${NC}`);
      if (failed.length) err(`  The deploy is there and was not taken back.${rbCmd ? ` To take it back: ${rbCmd}` : ""}`);
    }
  }
  // --domain: only after a deploy that exited 0 and did not fail its health probe.
  let dom = { status: "", tls: "unchecked", notAfter: "", provenance: "", rc: 0 } as { status: string; tls: string; notAfter: string; provenance: string; rc: number };
  if (o.domain && rc === 0 && healthStatus !== "FAILED_HEALTH") {
    dom = await domainStep(dir, command, o.domain, deployedUrl, anchor, (argv) => io.run(argv), env);
    if (dom.status === "attached") execDisp = `${execDisp}; domain ${o.domain}`;
  }
  const rec = writeDeployRecord(dir, {
    command: execDisp, exitCode: rc, runId: runId || "unknown", anchor: anchor || "unknown", healthStatus, healthUrl, rollbackAttempted: rbAttempted, rollbackExit: rbExit,
    receiptSha, startedAt, finishedAt: nowZ(), target: command.split(" ")[0]!, canary: o.canary, postRollbackHealth: postRb, healthHttpCode: hcode, healthMatch: o.healthMatch,
    treeSha, destination, ...(cohort ? { cohort } : {}), deployedUrl, healthUrlSource: healthSrc, envKeys: envPairs.map((p) => p[0]), envSource: o.envFile, domain: o.domain,
    domainStatus: dom.status, tlsStatus: dom.tls, tlsNotAfter: dom.notAfter, domainProvenance: dom.provenance, liveBinding, ...(lines ? { lines } : {}),
  }, env);
  out("");
  if (rc === 0) out(`${GREEN}Deploy command exited 0.${NC}`);
  else err(`${RED}Deploy command exited ${rc}.${NC}`);
  if (healthStatus === "healthy") out(`${GREEN}Health check passed${NC} (HTTP ${hcode}).`);
  else if (healthStatus === "unchecked") out("Health: unchecked (no --health-url, or the deploy did not exit 0). Not a claim the service is healthy.");
  if (rec) out(`Deploy record: ${rec}`);
  else {
    err(`${RED}WARNING: the deploy ran but its record could NOT be written.${NC}`);
    err(`  Command: ${command}`);
    err(`  Authorizing receipt run_id: ${runId || "unknown"}; anchor: ${anchor || "unknown"}`);
    err("  Record this yourself: a deploy with no record of itself is unevidenced.");
  }
  if (rec && !to) await recordOnChange(dir, rec, env); // a target's deploy is put on its Change by moveTo, with its own statement
  // The pages of a deploy with no target, read last so a slow or interrupted read loses no record. A target's move reads them in moveTo. A report only,
  // and only of a build that is still there; filed under this commit only when the address said it serves it.
  if (!to && rc === 0 && healthStatus !== "FAILED_HEALTH" && !rbAttempted && deployedUrl) {
    const { untargetedPages } = await import("./after_deploy.ts");
    for (const l of await untargetedPages({ repoDir: dir, where: `${command.split(" ")[0]!} ${destination || "production"}`, live: deployedUrl, proof: { runDir: dirname(rp), head: auth.head }, build: liveBinding === "VERIFIED" ? anchor : null, env })) out(l);
  }
  const ended = rc !== 0 ? rc : healthStatus === "FAILED_HEALTH" ? (postRb === "FAILED_HEALTH" ? 5 : 4) : dom.rc !== 0 ? 6 : failed.length ? 4 : 0;
  return { rc: ended, ran: true, url: deployedUrl, unhealthy: healthStatus === "FAILED_HEALTH", tookBack: rbAttempted && rbExit === 0 };
}

// ---------- the limited stage of a target (TargetSpec.exposure) ----------

/** A provider that can put a build in front of a share of users only. One without `limited` cannot enforce a limit. */
export type LimitedProvider = DeployProvider & { limited?(r: DeployRequest, percent: number): Promise<DeployResult> };
export interface LimitedStage { percent: number; policy: NonNullable<ReturnType<typeof trialPolicy>>; url: string }
/** What the limited stage did, kept with the move. partial: a share of users may still be on this build. full: the full release was sent and was not
 *  confirmed; absent when it was never sent. */
export interface LimitedRecord { limit_percent: number; prior: string; loki_id: string; partial: boolean; full?: "not written" | "may have written"; trial: Awaited<ReturnType<typeof observeTrial>> | null }

function unenforceable(target: TargetSpec, provider: LimitedProvider | undefined): string | null {
  if (!provider?.limited) return `${target.provider} here cannot send only a share of users to a new build`;
  if (target.pipeline?.image_signer) return "a signed pipeline has no limited run";
  return null;
}

/** The sentence a plan and a yes show for a target that declares an exposure limit; null for every other target. */
export function exposureWords(target: TargetSpec, provider: LimitedProvider | undefined): string | null {
  if (!target.exposure) return null;
  const why = unenforceable(target, provider), limit = `Exposure limit ${target.exposure.limit_percent}% of users before production`;
  return why ? `${limit}: it cannot be enforced (${why}), so nothing is moved to production while the target declares it.`
    : `${limit}: your pipeline holds the share (action limit, input limit_percent); Loki measures it against a control group before it asks for the full release.`;
}

/** The limited stage this production move has to pass, why it cannot run, or null when the target declares no limit. `prior` is the build confirmed live in production: the control group. */
export function limitedStage(target: TargetSpec, provider: LimitedProvider | undefined, commit: string, prior: string | null, env: NodeJS.ProcessEnv): LimitedStage | { refused: string } | null {
  const x = target.exposure;
  if (!x) return null;
  const no = (why: string) => ({ refused: `Target ${target.name} limits a new build to ${x.limit_percent}% of users, and ${why}. Nothing is moved to production.` });
  const why = unenforceable(target, provider);
  if (why) return no(why);
  if (prior === commit) return no("this build is already live in production");
  if (!prior) return no("no different build is confirmed live in production to compare it with");
  const url = target.url?.production;
  if (!url?.startsWith("https:")) return no("the target gives no https production address for the trial monitor to confirm");
  const policy = trialPolicy(env["LOKI_CANARY_COHORT"] ?? "", target.name);
  if (!policy) return no("LOKI_CANARY_COHORT gives no valid trial monitor and limits for this target");
  if (policy.prior !== prior) return no(`LOKI_CANARY_COHORT names another prior build than the one in production (${prior.slice(0, 12)})`);
  if (policy.max_exposure_bps > Math.floor(x.limit_percent * 100)) return no("LOKI_CANARY_COHORT allows a larger share than that");
  const window_s = Math.max(policy.window_s, x.window_s ?? 0);
  if (window_s > 3600) return no("the trial monitor compares at most one hour");
  return { percent: x.limit_percent, policy: { ...policy, window_s }, url };
}

/** The limited run, the comparison with the control group, then the full release through the same provider. Anything short of a confirmed full release
 *  once the limited run may have written is `partial`: not ok, and left for a person. `recheck` reads the authority again after the window. */
export async function limitedRelease(provider: LimitedProvider, request: DeployRequest, stage: LimitedStage, limitId: string,
  recheck: () => Promise<string | null>): Promise<{ result: DeployResult; record: LimitedRecord }> {
  const record: LimitedRecord = { limit_percent: stage.percent, prior: stage.policy.prior, loki_id: limitId, partial: false, trial: null };
  const stopped = (result: DeployResult, why: string): { result: DeployResult; record: LimitedRecord } => ({ record: { ...record, partial: true },
    result: { ...result, ok: false, note: `${why} Up to ${stage.percent}% of users may still be on this build.` } });
  const first = await provider.limited!({ ...request, id: limitId }, stage.percent);
  if (!first.ok) return first.unsure ? stopped(first, `The limited run is unconfirmed: ${first.note}.`) : { result: first, record };
  record.trial = await observeTrial(stage.policy, request.commit, stage.url);
  if (!record.trial.ok) return stopped(first, `Not released to everyone. ${record.trial.reason}`);
  const why = await recheck();
  if (why) return stopped(first, `Not released to everyone. ${why}`);
  const full = await provider.deploy(request);
  if (full.ok) return { result: full, record };
  record.full = full.unsure ? "may have written" : "not written";
  return stopped(full, `The full release was not confirmed: ${full.note}.`);
}

/** `loki deploy --execute --target NAME`: the same move as `loki deploy to`, with the flags of this command. */
async function executeForTarget(o: DeployOpts, env: NodeJS.ProcessEnv, build = ""): Promise<number> {
  const session = sessionProblem(env);
  if (session) { err(`loki deploy --execute --target: ${session}`); return 1; }
  const { moveTo, placeOf } = await import("./environments.ts");
  const { printMove } = await import("./cli.ts");
  const environment = (o.destination || "production") as Environment;
  const commit = build || git(o.dir, ["rev-parse", "HEAD"]);
  try {
    const place = { ...placeOf(o.dir, env), tell: (line: string) => err(`  ${line}`) };
    const target = place.policy.targets.find((t) => t.name === o.target);
    if (target && target.provider !== "cli") { err(`REFUSED: target ${o.target} deploys through its ${target.provider}: loki deploy to ${environment} --target ${o.target}`); return 1; }
    const r = await moveTo(place, { target: o.target, environment, commit, options: o });
    const code = printMove(`${commit.slice(0, 12)} to ${environment}`, r);
    return r.exit ? r.exit : code === 0 ? 0 : r.end === "held" || r.end === "rolled back" ? 4 : 1;
  } catch (e) {
    err(`loki deploy --execute --target ${o.target}: ${(e as Error).message}`);
    return 1;
  }
}

/** The live preview of a project: the deploy step for a build that may not be proven yet. `build`: the commit to show when it is not the one checked out
 *  (`loki start` puts the checkout back). With --target it is the move to preview of that target, gate and record included. The result carries the live
 *  address for what comes after it. */
export async function runPreview(o: DeployOpts, env: NodeJS.ProcessEnv = process.env, build = ""): Promise<PreviewResult> {
  const p = await import("./adapters/hosted_preview.ts");
  if (o.target) {
    const rc = await executeForTarget(o, env, build);
    const state = p.listPreviews(o.dir, env)[0]?.state ?? null;
    const mine = state?.head_sha === (build || git(o.dir, ["rev-parse", "HEAD"])) ? state : null;
    return { rc, url: mine?.state === "live" ? mine.url : "", proven: mine?.proven ?? false, state: mine, record: "" };
  }
  const type = build ? p.typeAt(o.dir, build) : detectType(o.dir);
  if (type) return await p.createPreview(o.dir, type, o, env, build);
  err(`${RED}REFUSED: no live preview was made.${NC}`);
  err(`  - no project a host can run was found in ${o.dir}${build ? ` at ${build.slice(0, 12)}` : ""} (package.json, a built index.html)`);
  return { rc: 1, url: "", proven: false, state: null, record: "" };
}
/** `loki deploy [flags]`. Takes the deploy credentials out of the process environment before anything else runs. */
export async function runDeploy(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  holdDeployCredentials(env);
  if (args[0] === "status" && existsSync(join(env["LOKI_DATA_DIR"] || join(env["HOME"] ?? "", ".loki"), "delivery.json"))) {
    const dir = resolve(env["TARGET_DIR"] || ".");
    process.env["LOKI_E10_REPO_DIR"] = dir;
    const { runDeliveryStatus } = await import("../integrations/delivery.ts");
    return runDeliveryStatus(args.slice(1));
  }
  const { DEPLOY_WORDS, runDeployCli } = await import("./cli.ts");
  if ((DEPLOY_WORDS as readonly string[]).includes(args[0] ?? "")) return runDeployCli(args, env);
  if (args[0] === "previews" || args[0] === "down") {
    const { printPreviews, removePreview } = await import("./adapters/hosted_preview.ts");
    const dir = resolve(env["TARGET_DIR"] || ".");
    if (args.includes("--help")) { for (const l of deployHelp()) out(l); return 0; } // `down --help` is not a preview named --help
    if (args.length > (args[0] === "down" ? 2 : 1)) { err("Usage: loki deploy previews | loki deploy down <preview id or address>"); return 2; }
    return args[0] === "down" ? removePreview(dir, args[1] ?? "", env) : printPreviews(dir, env);
  }
  const o = parseDeployArgs(args, env);
  if ("done" in o) return o.done;
  if ("error" in o) { err(o.error); return o.code; }
  const session = o.execute ? sessionProblem(env) : null; // with or without --target: nothing leaves this machine on an agent's word
  if (session) { err(`loki deploy --execute: ${session}`); return 1; }
  if (o.execute && partOff("deploy/cli", env)) { err(`REFUSED: ${offSentence("deploy/cli")}`); return 1; } // the same door a target has, for a deploy with no target
  if (o.execute && o.destination === "preview") return (await runPreview(o, env)).rc;
  const cicd = detectCicd(o.dir);
  const type = detectType(o.dir);
  if (cicd) {
    out(`${BOLD}CI/CD pipeline detected (${cicd})${NC}`);
    out("Your pipeline deploys on push/merge, so the primary deploy path is");
    out("commit + push + pull request:");
    out("");
    const head = git(o.dir, ["rev-parse", "--abbrev-ref", "HEAD"]) || "HEAD";
    let base = "";
    if (head.startsWith("loki/")) { try { base = readFileSync(join(o.dir, ".loki", "state", "base-branch.txt"), "utf8").split("\n")[0]!.trim(); } catch { base = ""; } }
    if (!base) { const oh = git(o.dir, ["symbolic-ref", "refs/remotes/origin/HEAD"]); if (oh) base = oh.split("/").pop()!; }
    if (base) printPrAdvice(base, head, o.dir, env);
    else {
      out("  Could not determine the PR base branch automatically.");
      out(`  Set your PR base manually when opening the pull request for: ${head}`);
      printPrAdvice("manually-set-base", head, o.dir, env);
    }
    out("");
    if (type) printCloudOptions(type, false, false, o.execute, env);
    if (o.execute) {
      if (type) return o.target ? executeForTarget(o, env) : (await execute(o.dir, type, o, env)).rc;
      err("");
      err(`${RED}REFUSED: --execute has nothing to run here.${NC}`);
      err("  No deployable project type detected, and Loki never runs 'git push'");
      err("  or creates a PR. Run the git advice above yourself.");
      return 1;
    }
    return 0;
  }
  if (!type) {
    err(`No deployable project detected in: ${o.dir}`);
    err("Looked for: package.json (Next.js/Vite/CRA/Node), Dockerfile,");
    err("dist/ or build/ with index.html, requirements.txt, pyproject.toml.");
    err("Run 'loki deploy --dir <path>' to point at your project directory.");
    return 1;
  }
  const printed = printCloudOptions(type, o.clip, true, o.execute, env);
  if (o.execute && printed) return o.target ? executeForTarget(o, env) : (await execute(o.dir, type, o, env)).rc;
  return printed ? 0 : 1;
}
