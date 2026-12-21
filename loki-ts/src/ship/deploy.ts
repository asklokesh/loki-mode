// `loki deploy`: print the deploy command for a project, or, with --execute, run it as its own step once the evidence gate passes.
// This step starts after every build and check session has ended. Deploy credentials are taken out of the process environment first
// (credentials.ts) and handed only to the provider commands spawned here. Ported from cmd_deploy and _deploy_try_execute in autonomy/loki.

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { safeGitSpawn } from "../util/safe_git.ts";
import { holdDeployCredentials, providerEnv } from "./credentials.ts";
import { askTargetYes, authorizingReceipt, gate, noYes, targetOf, targetYes } from "./gate.ts";
import { DEPLOY_HELP } from "./help.ts";
import { commandOnPath, detectCicd, detectType, firstInstalledCommand, isDestructive, optionsForType, provenanceRoot, rollbackFor } from "./providers.ts";
import { BOLD, clearProvenance, domainStep, GREEN, loadEnvFile, NC, probeHealth, probeLiveBinding, recordOnChange, RED, writeDeployRecord, writeProvenance, YELLOW } from "./record.ts";
import type { PreviewResult } from "./preview.ts";

export interface DeployOpts {
  dir: string; clip: boolean; execute: boolean; healthUrl: string; healthMatch: string; autoRollback: boolean;
  canary: boolean; destination: string; envFile: string; domain: string;
}

const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const err = (s: string): void => { process.stderr.write(`${s}\n`); };
const nowZ = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const git = (dir: string, args: readonly string[]): string => { const r = safeGitSpawn(dir, args, { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : ""; };

/** Parses the loki deploy flags. A refusal carries its message and exit code (the order of checks is the bash one). */
export function parseDeployArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): DeployOpts | { done: number } | { error: string; code: number } {
  const o: DeployOpts = { dir: env["TARGET_DIR"] || ".", clip: true, execute: false, healthUrl: "", healthMatch: "", autoRollback: false, canary: false, destination: "", envFile: "", domain: "" };
  const bad = (m: string, code = 1): { error: string; code: number } => ({ error: m, code });
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const next = args[i + 1] ?? "";
    switch (a) {
      case "--help": case "-h": case "help":
        for (const l of DEPLOY_HELP) out(l);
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
      default:
        if (a.startsWith("--env-file=")) { o.envFile = a.slice(11); if (!o.envFile) return bad("loki deploy --env-file requires a file path"); }
        else if (a.startsWith("--domain=")) { o.domain = a.slice(9); if (!o.domain) return bad("loki deploy --domain requires a hostname"); }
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

const HINTS: Record<string, string> = { vercel: "brew install vercel      ", netlify: "brew install netlify-cli ", flyctl: "brew install flyctl       ", wrangler: "npm i -g wrangler         " };
const HINT_LABEL: Record<string, string> = { vercel: "Vercel:     ", netlify: "Netlify:    ", flyctl: "Fly.io:     ", wrangler: "Cloudflare: " };

function printInstallHint(type: string): void {
  err(`No deploy CLI found for this ${type} project.`);
  err("Loki never accesses your cloud account or runs deploy for you -- you run");
  err("the printed command. Install one of the following, then re-run 'loki deploy':");
  err("");
  for (const o of optionsForType(type)) {
    err(HINT_LABEL[o.cli] ? `  ${HINT_LABEL[o.cli]} ${HINTS[o.cli]} |  ${o.docs}` : `  ${o.provider}:  ${o.docs}`);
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

/** Runs a provider command in `dir` with the deploy credentials in its environment (and only there). Returns its exit code. */
function runProvider(dir: string, argv: readonly string[]): number {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env: providerEnv(), stdio: "inherit" });
  return r.status ?? 1;
}

const lastUrl = (text: string): string => [...text.matchAll(/https?:\/\/[^\s]+/g)].map((m) => m[0]).pop() ?? "";

async function streamProvider(dir: string, argv: readonly string[]): Promise<{ rc: number; text: string }> {
  return await new Promise((res) => {
    let text = "";
    const child = spawn(argv[0]!, argv.slice(1), { cwd: dir, env: providerEnv(), stdio: ["inherit", "pipe", "pipe"] });
    const take = (b: Buffer): void => { text += b.toString("utf8"); process.stdout.write(b); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", () => res({ rc: 127, text }));
    child.on("close", (code) => res({ rc: code ?? 1, text }));
  });
}

function captureProvider(dir: string, argv: readonly string[]): { rc: number; text: string } {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env: providerEnv(), stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" });
  return { rc: r.status ?? 1, text: r.stdout ?? "" };
}

function flyVersion(dir: string): string {
  const r = spawnSync("fly", ["releases", "--json"], { cwd: dir, env: providerEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (r.status !== 0) return "";
  try { const rel = JSON.parse(r.stdout) as Array<{ Version?: unknown }>; const v = rel[0]?.Version; return v === undefined || v === null ? "" : String(Math.trunc(Number(v))); } catch { return ""; }
}

/** The one place a deploy command is run. Evaluates the gate, then executes and records, or refuses naming every failed check. Returns the deploy's exit code (1 on refusal). */
export async function tryExecute(dir: string, type: string, o: DeployOpts, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let healthUrl = o.healthUrl;
  const command = firstInstalledCommand(type, env);
  if (!command) {
    err("");
    err(`${RED}REFUSED: --execute found no installed deploy CLI for this ${type} project.${NC}`);
    err("  Nothing was run. Install one of the CLIs listed above and re-run.");
    return 1;
  }
  let execCmd = command;
  let canaryKind = "";
  if (o.canary) {
    if (command === "vercel --prod") { canaryKind = "vercel"; execCmd = "vercel"; }
    else if (command === "fly deploy") { canaryKind = "fly"; execCmd = "fly deploy --strategy canary"; }
    else {
      err(`${RED}REFUSED: --canary is not supported for: ${command}${NC}`);
      err("  This provider documents no staged rollout verb (Vercel: deploy then 'vercel promote'; Fly: 'fly deploy --strategy canary'). Nothing was run.");
      return 1;
    }
  }
  if (o.destination === "staging") {
    if (command === "vercel --prod") execCmd = "vercel";
    else {
      err(`${RED}REFUSED: --destination ${o.destination} is not supported for: ${command}${NC}`);
      err("  No non-production verb is documented for this provider (Vercel: 'vercel' without --prod). Nothing was run.");
      return 1;
    }
  }
  // --env-file: values live only in envPairs and the provider argv. Output, the 'Running:' line and the record carry names (K=***).
  let envKind = "";
  let envDisp = "", envPreDisp = "";
  let envPairs: Array<[string, string]> = [];
  let envPreArgv: string[] = [];
  if (o.envFile) {
    envKind = ({ "vercel --prod": "vercel", "fly deploy": "fly", "netlify deploy --prod": "netlify", "wrangler deploy": "cloudflare" } as Record<string, string>)[command] ?? "";
    if (!envKind) {
      err(`${RED}REFUSED: --env-file is not supported for: ${command}${NC}`);
      err("  No documented env verb is wired for this provider. Nothing was run.");
      return 1;
    }
    const loaded = loadEnvFile(o.envFile, join(dir, ".env.example"));
    if ("error" in loaded) {
      err(`${RED}REFUSED: --env-file: ${loaded.error || "the env file could not be parsed"}${NC}`);
      err("  Nothing was run.");
      return 1;
    }
    envPairs = loaded.pairs;
    if (envKind === "fly") { envPreArgv = ["fly", "secrets", "set", "--stage"]; envPreDisp = "fly secrets set --stage"; }
    else if (envKind === "netlify") { envPreArgv = ["netlify", "env:import", o.envFile]; envPreDisp = `netlify env:import ${o.envFile}`; }
    else if (envKind === "cloudflare") { envPreArgv = ["wrangler", "secret", "bulk", o.envFile]; envPreDisp = `wrangler secret bulk ${o.envFile}`; }
    for (const [k, v] of envPairs) {
      if (envKind === "vercel") envDisp += ` -e ${k}=***`;
      else if (envKind === "fly") { envPreArgv.push(`${k}=${v}`); envPreDisp += ` ${k}=***`; }
    }
  }
  const reasons = gate(dir, command, o.destination, env);
  const target = targetOf(command, o.destination);
  if (!targetYes(dir, target, env)) {
    const what = `This deploy runs ${execCmd} with your own login at that host, for the commit the receipt proves.`;
    if (reasons.length || !(await askTargetYes(dir, target, what, env))) reasons.push(noYes(target));
  }
  if (reasons.length) {
    out("");
    err(`${RED}REFUSED: not deploying. The evidence gate did not pass.${NC}`);
    err(`  Would have run: ${command}`);
    err("");
    for (const r of reasons) for (const line of r.split("\n")) if (line) err(`  - ${line}`);
    err("");
    err("  A check that could not be EVALUATED is a refusal, not a pass.");
    err("  Nothing was executed. The advisory command above is unchanged.");
    return 1;
  }
  const auth = authorizingReceipt(dir, env);
  const rp = auth.kind === "ok" ? auth.path : "";
  const runId = rp ? basename(dirname(rp)) : "";
  const anchor = git(dir, ["rev-parse", "HEAD"]);
  let receiptSha = "";
  try { receiptSha = String((JSON.parse(readFileSync(rp, "utf8")) as { receipt_sha256?: unknown }).receipt_sha256 || ""); } catch { /* none */ }
  out("");
  out(`${GREEN}Evidence gate PASSED.${NC} Receipt ${runId || "unknown"} VERIFIED this tree (${anchor.slice(0, 12)}).`);
  if (envPreDisp) out(`Running (env): ${envPreDisp}`);
  out(o.canary ? `Running (canary): ${execCmd}${envDisp}` : `Running: ${command}${envDisp}`);
  out("");
  // The rollback target is resolved before deploying: afterwards the previous Fly release is no longer the newest.
  let rbCmd = "", rbNote = "";
  if (healthUrl) {
    const raw = rollbackFor(type, command);
    if (raw.startsWith("manual:")) rbNote = raw.slice(7);
    else if (raw.includes("<captured-version>")) {
      const fv = flyVersion(dir);
      if (fv) rbCmd = raw.replace("<captured-version>", fv);
      else rbNote = "could not read the current Fly release before deploying, so no rollback target is known";
    } else if (raw === "") rbNote = "no rollback verb is documented for this command";
    else rbCmd = raw;
  }
  // Provenance doc: shipped with the build so the live URL can prove which SHA it serves.
  let liveBinding = "unchecked", provWritten = false;
  const provRoot = provenanceRoot(dir, type);
  clearProvenance(dir);
  const treeSha = git(dir, ["rev-parse", "HEAD^{tree}"]);
  if (!provRoot) {
    liveBinding = "unsupported";
    err(`Live binding unsupported: a ${type} project has no static root to serve /.well-known/loki-provenance.json, so the live URL is not bound to ${anchor.slice(0, 12)}.`);
  } else if (writeProvenance(dir, provRoot, anchor, treeSha, receiptSha, runId)) {
    provWritten = true;
    out(`Provenance written: ${provRoot}/.well-known/loki-provenance.json`);
  } else err(`${YELLOW}WARNING: the provenance doc could not be signed, so the live URL will not be bound to this SHA.${NC}`);

  let rc = 0;
  const deployArgv = execCmd.split(" ");
  if (envKind === "vercel") for (const [k, v] of envPairs) deployArgv.push("-e", `${k}=${v}`);
  let execDisp = `${envPreDisp ? `${envPreDisp}; ` : ""}${execCmd}${envDisp}`;
  if (envPreArgv.length) {
    const erc = runProvider(dir, envPreArgv);
    if (erc !== 0) {
      err(`${RED}REFUSED: the env step exited ${erc}: ${envPreDisp}${NC}`);
      err("  The deploy was NOT run.");
      return erc;
    }
  }
  const startedAt = nowZ();
  let deployedUrl = "", healthSrc = healthUrl ? "flag" : "";
  let healthStatus = "unchecked", rbAttempted = false, rbExit: number | null = null, hcode = "", postRb = "unchecked";
  let autoRollback = o.autoRollback;
  if (canaryKind === "vercel") {
    // Staged: a preview deploy, probe the preview URL, promote only when healthy. Nothing reaches production before the probe.
    rbCmd = ""; autoRollback = false;
    const cap = captureProvider(dir, deployArgv);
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
        out(`Promoting: vercel promote ${purl}`);
        execDisp = `${execDisp}; vercel promote ${purl}`;
        const prc = runProvider(dir, ["vercel", "promote", purl]);
        if (prc !== 0) rc = prc;
      } else {
        healthStatus = "FAILED_HEALTH";
        err("  The canary was NOT promoted. Production is unchanged.");
      }
    } else if (rc === 0) {
      err("  The preview deploy printed no URL, so it cannot be health-checked and is NOT promoted.");
      rc = 4;
    }
  } else {
    const r = await streamProvider(dir, deployArgv);
    rc = r.rc;
    if (rc === 0) {
      deployedUrl = lastUrl(r.text);
      if (deployedUrl) {
        out(`Live at: ${deployedUrl}`);
        if (!healthUrl) { healthUrl = deployedUrl; healthSrc = "captured"; }
      }
    }
  }
  if (canaryKind !== "vercel" && rc === 0 && healthUrl) {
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
      rbExit = runProvider(dir, rbCmd.split(" "));
      if (rbExit === 0) {
        err(`Rollback command exited 0. Re-checking health: ${healthUrl}`);
        const h = await probeHealth(healthUrl, "", env);
        if (h.ok) { postRb = "healthy"; err(`${GREEN}Rolled-back service is healthy${NC} (HTTP ${h.code}).`); }
        else { postRb = "FAILED_HEALTH"; err(`${RED}Rolled-back service is STILL unhealthy (last status ${h.code || "000"}).${NC}`); }
      } else err(`${RED}Rollback command exited ${rbExit}.${NC}`);
    } else if (autoRollback) err(`  No automatic rollback ran: ${rbNote || "no allowlisted rollback command"}.`);
    else if (rbCmd) err(`  Re-run with --auto-rollback to roll back automatically, or run: ${rbCmd}`);
  }
  // --domain: only after a deploy that exited 0 and did not fail its health probe.
  let dom = { status: "", tls: "unchecked", notAfter: "", provenance: "", rc: 0 } as { status: string; tls: string; notAfter: string; provenance: string; rc: number };
  if (o.domain && rc === 0 && healthStatus !== "FAILED_HEALTH") {
    dom = await domainStep(dir, command, o.domain, deployedUrl, anchor, (argv) => runProvider(dir, argv), env);
    if (dom.status === "attached") execDisp = `${execDisp}; domain ${o.domain}`;
  }
  const rec = writeDeployRecord(dir, {
    command: execDisp, exitCode: rc, runId: runId || "unknown", anchor: anchor || "unknown", healthStatus, healthUrl, rollbackAttempted: rbAttempted, rollbackExit: rbExit,
    receiptSha, startedAt, finishedAt: nowZ(), target: command.split(" ")[0]!, canary: o.canary, postRollbackHealth: postRb, healthHttpCode: hcode, healthMatch: o.healthMatch,
    treeSha, destination: o.destination, deployedUrl, healthUrlSource: healthSrc, envKeys: envPairs.map((p) => p[0]), envSource: o.envFile, domain: o.domain,
    domainStatus: dom.status, tlsStatus: dom.tls, tlsNotAfter: dom.notAfter, domainProvenance: dom.provenance, liveBinding,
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
  if (rec) await recordOnChange(dir, rec, env);
  if (rc === 0 && healthStatus === "FAILED_HEALTH") return postRb === "FAILED_HEALTH" ? 5 : 4;
  if (rc === 0 && dom.rc !== 0) return 6;
  return rc;
}

/** The live preview of a project: the deploy step for a build that may not be proven yet. `commit`: the build to show when it is not the one checked out
 *  (`loki start` puts the checkout back). The result carries the live address for what comes after it. */
export async function runPreview(o: DeployOpts, env: NodeJS.ProcessEnv = process.env, commit = ""): Promise<PreviewResult> {
  const p = await import("./preview.ts");
  const type = commit ? p.typeAt(o.dir, commit) : detectType(o.dir);
  if (type) return await p.createPreview(o.dir, type, o, env, commit);
  err(`${RED}REFUSED: no live preview was made.${NC}`);
  err(`  - no project a host can run was found in ${o.dir}${commit ? ` at ${commit.slice(0, 12)}` : ""} (package.json, a built index.html)`);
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
  if (args[0] === "previews" || args[0] === "down") {
    const { printPreviews, removePreview } = await import("./preview.ts");
    const dir = resolve(env["TARGET_DIR"] || ".");
    if (args.length > (args[0] === "down" ? 2 : 1)) { err("Usage: loki deploy previews | loki deploy down <preview id or address>"); return 2; }
    return args[0] === "down" ? removePreview(dir, args[1] ?? "", env) : printPreviews(dir, env);
  }
  const o = parseDeployArgs(args, env);
  if ("done" in o) return o.done;
  if ("error" in o) { err(o.error); return o.code; }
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
      if (type) return tryExecute(o.dir, type, o, env);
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
  if (o.execute && printed) return tryExecute(o.dir, type, o, env);
  return printed ? 0 : 1;
}
