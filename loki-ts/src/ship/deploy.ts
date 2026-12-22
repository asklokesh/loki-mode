// `loki deploy`: print the deploy command for a project, or, with --execute, run it as its own step once the evidence gate passes. It is the one way a
// build leaves this machine: `loki deploy to`, `loki deploy --execute --target` and a cut-over of loki modernize all reach a host's tool through
// execute() below. Once .loki/policies.json lists targets, the front is moveTo in environments.ts (allow list, order of environments, a named
// person's yes, every hold answered) and hostTool here is the provider it calls.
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
import type { DeployProvider, DeployResult } from "./providers.ts";
import { maskValues } from "./secrets.ts";
import { sessionProblem, type Environment } from "./ledger.ts";
import { BOLD, clearProvenance, domainStep, GREEN, loadEnvFile, NC, probeHealth, probeLiveBinding, recordOnChange, RED, writeDeployRecord, writeProvenance, YELLOW } from "./record.ts";
import type { LineAfter, LinesResult } from "./after_deploy.ts";
import type { PreviewResult } from "./preview.ts";

export interface DeployOpts {
  dir: string; clip: boolean; execute: boolean; healthUrl: string; healthMatch: string; autoRollback: boolean;
  canary: boolean; destination: string; envFile: string; domain: string; target: string;
}
const NO_FLAGS: DeployOpts = { dir: ".", clip: true, execute: false, healthUrl: "", healthMatch: "", autoRollback: false, canary: false, destination: "", envFile: "", domain: "", target: "" };

const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const err = (s: string): void => { process.stderr.write(`${s}\n`); };
const nowZ = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const git = (dir: string, args: readonly string[]): string => { const r = safeGitSpawn(dir, args, { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : ""; };

/** Parses the loki deploy flags. A refusal carries its message and exit code (the order of checks is the bash one). */
export function parseDeployArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): DeployOpts | { done: number } | { error: string; code: number } {
  const o: DeployOpts = { ...NO_FLAGS, dir: env["TARGET_DIR"] || "." };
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
        let text = "", part = "";
        const show = (t: string): void => { const m = mask(t); text += m; process.stdout.write(m); };
        const child = spawn(argv[0]!, argv.slice(1), { cwd: dir, env: env(), stdio: ["inherit", "pipe", "pipe"] });
        const take = (b: Buffer): void => {
          if (!masks) { text += b.toString("utf8"); process.stdout.write(b); return; }
          part += b.toString("utf8"); // whole lines only: a value cut in two by a chunk would not be found
          const at = part.lastIndexOf("\n") + 1;
          if (at > 0) { show(part.slice(0, at)); part = part.slice(at); }
        };
        const end = (rc: number): void => { if (part) show(part); part = ""; res({ rc, text }); };
        child.stdout.on("data", take);
        child.stderr.on("data", take);
        child.on("error", () => end(127));
        child.on("close", (code) => end(code ?? 1));
      });
    },
    capture(argv: readonly string[]): { rc: number; text: string } {
      const r = spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env: env(), stdio: ["inherit", "pipe", masks ? "pipe" : "inherit"], encoding: "utf8" });
      if (masks) process.stderr.write(mask(r.stderr ?? ""));
      return { rc: r.status ?? 1, text: mask(r.stdout ?? "") };
    },
    flyVersion(): string {
      const r = spawnSync("fly", ["releases", "--json"], { cwd: dir, env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (r.status !== 0) return "";
      try { const rel = JSON.parse(r.stdout) as Array<{ Version?: unknown }>; const v = rel[0]?.Version; return v === undefined || v === null ? "" : String(Math.trunc(Number(v))); } catch { return ""; }
    },
  };
}

/** How one deploy ended. ran: the provider's deploy command was started; at false nothing left this machine. tookBack: its own rollback exited 0. */
interface Executed { rc: number; ran: boolean; url: string; unhealthy: boolean; tookBack: boolean }
const refusedExecute = (rc = 1): Executed => ({ rc, ran: false, url: "", unhealthy: false, tookBack: false });
/** The target this deploy is for and what its deploy step may read; absent when .loki/policies.json lists no targets. */
export interface ForTarget { target: string; environment: Environment; secrets: Record<string, string> }

/** The one place a deploy command is run. Evaluates the gate, then executes and records, or refuses naming every failed check. Returns the deploy's exit code (1 on refusal). */
async function execute(dir: string, type: string, o: DeployOpts, env: NodeJS.ProcessEnv = process.env, to?: ForTarget): Promise<Executed> {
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
  let canaryKind = "";
  if (o.canary) {
    if (command === "vercel --prod") { canaryKind = "vercel"; execCmd = "vercel"; }
    else if (command === "fly deploy") { canaryKind = "fly"; execCmd = "fly deploy --strategy canary"; }
    else {
      err(`${RED}REFUSED: --canary is not supported for: ${command}${NC}`);
      err("  This provider documents no staged rollout verb (Vercel: deploy then 'vercel promote'; Fly: 'fly deploy --strategy canary'). Nothing was run.");
      return refusedExecute();
    }
  }
  if (o.destination === "staging") {
    if (command === "vercel --prod") execCmd = "vercel";
    else {
      err(`${RED}REFUSED: --destination ${o.destination} is not supported for: ${command}${NC}`);
      err("  No non-production verb is documented for this provider (Vercel: 'vercel' without --prod). Nothing was run.");
      return refusedExecute();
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
      return refusedExecute();
    }
    const loaded = loadEnvFile(o.envFile, join(dir, ".env.example"));
    if ("error" in loaded) {
      err(`${RED}REFUSED: --env-file: ${loaded.error || "the env file could not be parsed"}${NC}`);
      err("  Nothing was run.");
      return refusedExecute();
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
  const reasons = gate(dir, command, o.destination, env, to);
  const target = targetOf(command, o.destination);
  if (!to && !targetYes(dir, target, env)) { // a target on the allow list came through moveTo: the list, and for production a named person's yes for the build, is its yes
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
    return refusedExecute();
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
  out(o.canary ? `Running (canary): ${execCmd}${envDisp}` : `Running: ${execCmd}${envDisp}`);
  out("");
  // The rollback target is resolved before deploying: afterwards the previous Fly release is no longer the newest.
  let rbCmd = "", rbNote = "";
  if (healthUrl) {
    const raw = rollbackFor(type, command);
    if (raw.startsWith("manual:")) rbNote = raw.slice(7);
    else if (raw.includes("<captured-version>")) {
      const fv = io.flyVersion();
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
  if (canaryKind === "vercel") {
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
        out(`Promoting: vercel promote ${purl}`);
        execDisp = `${execDisp}; vercel promote ${purl}`;
        const prc = io.run(["vercel", "promote", purl]);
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
    const found = await after.runLines(after.proofAtReceipt(rp), deployedUrl, join(dirname(rp), "app-proof", "after-deploy"));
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
    treeSha, destination: o.destination, deployedUrl, healthUrlSource: healthSrc, envKeys: envPairs.map((p) => p[0]), envSource: o.envFile, domain: o.domain,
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
  const ended = rc !== 0 ? rc : healthStatus === "FAILED_HEALTH" ? (postRb === "FAILED_HEALTH" ? 5 : 4) : dom.rc !== 0 ? 6 : failed.length ? 4 : 0;
  return { rc: ended, ran: true, url: deployedUrl, unhealthy: healthStatus === "FAILED_HEALTH", tookBack: rbAttempted && rbExit === 0 };
}

/** A preview of a target on the allow list: the same preview as an unlisted host's, with the target's own login. */
async function hostPreview(r: Parameters<DeployProvider["deploy"]>[0]): Promise<DeployResult> {
  const p = await import("./preview.ts");
  const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: "preview", target: r.target.name };
  const made = await p.createPreview(r.repoDir, p.typeAt(r.repoDir, r.commit), o, r.env, r.commit, { target: r.target.name, environment: "preview", secrets: r.secrets });
  if (!made.state || !made.state.url) return { ok: false, ref: null, url: null, note: "the preview step made none, and the reasons are above", exit: made.rc };
  const live = made.rc === 0;
  return { ok: true, ref: made.state.id, url: made.state.url, note: live ? `it was made as preview ${made.state.id}` : `preview ${made.state.id} was made and is not usable`, exit: made.rc, ...(live ? {} : { unhealthy: true as const }) };
}
/** The provider `cli` of a target: a host's own command line tool. A preview is made of the commit in a checkout of its own (preview.ts); anything else is run by
 *  execute() in the folder that holds the build. */
export const hostTool: DeployProvider = {
  name: "cli",
  rehearsal: false,
  async deploy(r): Promise<DeployResult> {
    const no = (note: string, exit?: number): DeployResult => ({ ok: false, ref: null, url: null, note, ...(exit === undefined ? {} : { exit }) });
    if (r.environment === "preview") return hostPreview(r);
    const at = git(r.repoDir, ["rev-parse", "HEAD"]);
    if (at !== r.commit) return no(`the host's tool ships the folder it runs in, and that is at ${at.slice(0, 12) || "no commit"}, not at ${r.commit.slice(0, 12)}: check the build out first`);
    const type = detectType(r.repoDir);
    if (!type) return no("this folder is no project a host's tool can deploy: name it with --dir");
    const o: DeployOpts = { ...NO_FLAGS, ...r.options, dir: r.repoDir, execute: true, destination: r.environment, target: r.target.name };
    const d = await execute(r.repoDir, type, o, r.env, { target: r.target.name, environment: r.environment, secrets: r.secrets });
    if (!d.ran) return no("the deploy step refused it, and the reasons are above: nothing was deployed", d.rc);
    if (d.tookBack) return no("it was not healthy, and the host's own rollback put its previous release back", d.rc);
    if (d.unhealthy && o.canary) return no("the canary was not healthy", d.rc);
    if (d.rc !== 0 && ![4, 5, 6].includes(d.rc)) return no(`the host's tool ended with exit ${d.rc}`, d.rc);
    return { ok: true, ref: null, url: d.url || null, note: d.unhealthy ? "it was deployed and is not healthy" : d.rc === 6 ? "it was deployed, and its domain or certificate is not right" : "it was deployed", exit: d.rc, ...(d.rc !== 0 ? { unhealthy: true as const } : {}) };
  },
  // No host documents a verb that puts one named commit back, so Loki does not claim one: the build stays, held, and a person is told what to do.
  rollback: async (r) => ({ ok: false, ref: null, url: null, note: `the host's tool cannot be told to go back to ${r.commit.slice(0, 12)}: use its own rollback or dashboard, or check that build out and deploy it again` }),
};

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
  const p = await import("./preview.ts");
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
    const { printPreviews, removePreview } = await import("./preview.ts");
    const dir = resolve(env["TARGET_DIR"] || ".");
    if (args.length > (args[0] === "down" ? 2 : 1)) { err("Usage: loki deploy previews | loki deploy down <preview id or address>"); return 2; }
    return args[0] === "down" ? removePreview(dir, args[1] ?? "", env) : printPreviews(dir, env);
  }
  const o = parseDeployArgs(args, env);
  if ("done" in o) return o.done;
  if ("error" in o) { err(o.error); return o.code; }
  const session = o.execute ? sessionProblem(env) : null; // with or without --target: nothing leaves this machine on an agent's word
  if (session) { err(`loki deploy --execute: ${session}`); return 1; }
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
