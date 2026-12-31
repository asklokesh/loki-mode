// loki deploy: the evidence a deploy leaves behind and the probes that check it afterwards. The signed loki.deploy/1 record, the signed
// provenance doc a static root ships, the bounded health probe, the live-binding probe and the domain TLS proof.
// Ported from _deploy_record, _deploy_write_provenance, _deploy_probe_health, _deploy_probe_live_binding, _deploy_domain_step and
// _deploy_env_load in autonomy/loki.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { signDeployRecord, signProvenance } from "../util/receipt_signer.ts";
import { atomicWriteText } from "../util/atomic.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import type { LinesResult } from "./after_deploy.ts";
import { domainVerb } from "./adapters/host_cli.ts";
import { deploysDir, runSelf } from "./gate.ts";

export const RED = "\x1b[0;31m", GREEN = "\x1b[0;32m", YELLOW = "\x1b[1;33m", BOLD = "\x1b[1m", NC = "\x1b[0m";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nowZ = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const posInt = (v: string | undefined, dflt: number): number => (v !== undefined && /^[0-9]+$/.test(v) ? Number(v) : dflt);
/** How often a deploy's health is asked, and the seconds between: LOKI_DEPLOY_HEALTH_ATTEMPTS / _INTERVAL. */
export const healthTries = (env: NodeJS.ProcessEnv): { attempts: number; interval: number } => ({ attempts: Math.max(1, posInt(env["LOKI_DEPLOY_HEALTH_ATTEMPTS"], 5)), interval: posInt(env["LOKI_DEPLOY_HEALTH_INTERVAL"], 3) });

/** Bounded poll of a URL: the last HTTP status and whether any attempt was 2xx (and, with `match`, held the string). */
export async function probeHealth(url: string, match = "", env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; code: string; attempts: number }> {
  const { attempts, interval } = healthTries(env);
  let code = "000";
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual" });
      code = String(res.status).padStart(3, "0");
      const body = match ? await res.text() : "";
      if (res.status >= 200 && res.status < 300 && (!match || body.includes(match))) return { ok: true, code, attempts: i };
      if (!match) await res.body?.cancel();
    } catch { code = "000"; }
    if (i < attempts && interval > 0) await sleep(interval * 1000);
  }
  return { ok: false, code, attempts };
}

/** 0 VERIFIED (a signed doc names the anchor), 1 MISMATCH (a doc was served but is forged or names another sha, still so on the last try), 2 UNCHECKED. */
export async function probeLiveBinding(dir: string, url: string, anchor: string, env: NodeJS.ProcessEnv = process.env): Promise<0 | 1 | 2> {
  const attempts = posInt(env["LOKI_DEPLOY_HEALTH_ATTEMPTS"], 5), interval = posInt(env["LOKI_DEPLOY_HEALTH_INTERVAL"], 3);
  let rc = 2;
  for (let i = 1; i <= attempts; i++) {
    rc = runSelf(["engine10", "verify", "--url", url, "--expect-sha", anchor], { cwd: dir, env }).status ?? 2;
    if (rc === 0) return 0;
    if (i < attempts && interval > 0) await sleep(interval * 1000);
  }
  return rc === 1 ? 1 : 2;
}

/** Removes the provenance doc from every candidate static root so only a doc written by this deploy can ship. */
export function clearProvenance(dir: string): void {
  for (const r of ["public", "dist", "build"]) rmSync(join(dir, r, ".well-known", "loki-provenance.json"), { force: true });
}

/** Writes and signs <root>/.well-known/loki-provenance.json; false (and no file) when anything is missing or the doc could not be signed. */
export function writeProvenance(dir: string, root: string, head: string, tree: string, receiptSha: string, runId: string): boolean {
  const f = join(root, ".well-known", "loki-provenance.json");
  rmSync(f, { force: true });
  if (!head || !tree || !receiptSha || !runId) return false;
  try {
    mkdirSync(join(root, ".well-known"), { recursive: true });
    const signed = signProvenance(head, tree, receiptSha, runId, nowZ());
    if (!signed) return false;
    writeFileSync(`${f}.tmp`, JSON.stringify(signed, null, 2) + "\n");
    renameSync(`${f}.tmp`, f);
  } catch { rmSync(f, { force: true }); return false; }
  const ex = safeGitSpawn(dir, ["rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" });
  if (ex.status === 0 && ex.stdout.trim()) {
    const p = ex.stdout.trim().startsWith("/") ? ex.stdout.trim() : join(dir, ex.stdout.trim());
    try {
      const have = existsSync(p) ? readFileSync(p, "utf8").split("\n").includes("**/.well-known/loki-provenance.json") : false;
      if (!have) { mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, "**/.well-known/loki-provenance.json\n"); }
    } catch { /* the exclude line is a convenience */ }
  }
  return true;
}

export interface DeployFacts {
  command: string; exitCode: number; runId: string; anchor: string; healthStatus: string; healthUrl: string;
  rollbackAttempted: boolean; rollbackExit: number | null; receiptSha: string; startedAt: string; finishedAt: string; target: string; canary: boolean;
  postRollbackHealth: string; healthHttpCode: string; healthMatch: string; treeSha: string; destination: string; deployedUrl: string; healthUrlSource: string;
  envKeys: string[]; envSource: string; domain: string; domainStatus: string; tlsStatus: string; tlsNotAfter: string; domainProvenance: string; liveBinding: string;
  /** The lines of the build's app proof on the live address (after_deploy.ts runLines); absent when the build has no app proof. */
  lines?: LinesResult;
  cohort?: Awaited<ReturnType<typeof import("./after_deploy.ts").observeTrial>>;
  /** A live preview's own facts (ship/adapters/hosted_preview.ts): written only for --destination preview. */
  preview?: PreviewFacts;
}
export interface PreviewFacts { id: string; label: string; proven: boolean; why: string; host: string; database: { provider: string; project_id: string; name: string } | null; removed: boolean; /** What the safety list said before the publish. */ safety: string; /** The app proof's lines on the live link, null with no app proof. */ live_lines: string | null; before_production: string[] }

/** Writes the executed deploy's own signed record under .loki/deploys and returns its path ("" when it could not be written). Never holds a value from --env-file, only key names. */
export function writeDeployRecord(dir: string, f: DeployFacts, env: NodeJS.ProcessEnv = process.env): string {
  const ddir = deploysDir(dir, env);
  try { mkdirSync(ddir, { recursive: true }); } catch { return ""; }
  const stamp = nowZ().replace(/[-:]/g, "");
  const path = join(ddir, `${stamp}-${process.pid}.json`);
  const now = nowZ();
  const body = {
    schema: "loki.deploy/1", receipt_sha256: f.receiptSha, head_sha: f.anchor, target: f.target, started_at: f.startedAt || now, finished_at: f.finishedAt || now,
    canary: f.canary, recorded_at: now, command: f.command, exit_code: f.exitCode, authorizing_run_id: f.runId, anchor_sha: f.anchor, anchor_state: "anchored", anchor_proven: true,
    health_status: f.healthStatus || "unchecked", health_url: f.healthUrl, rollback_attempted: f.rollbackAttempted, rollback_exit: f.rollbackExit,
    post_rollback_health: f.postRollbackHealth || "unchecked", health_match: f.healthMatch, tree_sha: f.treeSha, destination: f.destination, deployed_url: f.deployedUrl,
    health_url_source: f.healthUrlSource, env_keys: [...f.envKeys].sort(), env_source: f.envSource, domain: f.domain, domain_status: f.domainStatus,
    tls_status: f.tlsStatus || "unchecked", tls_not_after: f.tlsNotAfter, domain_provenance: f.domainProvenance, live_binding: f.liveBinding || "unchecked",
    health_http_code: /^[0-9]+$/.test(f.healthHttpCode) ? Number(f.healthHttpCode) : null,
    ...(f.cohort ? { cohort: f.cohort } : {}),
    ...(f.lines ? { app_proof_lines: f.lines } : {}),
    ...(f.preview ? { preview: f.preview } : {}),
  };
  try {
    const signed = signDeployRecord(body);
    atomicWriteText(path, JSON.stringify(signed ?? body, null, 2) + "\n");
    if (!signed) {
      process.stderr.write(`${YELLOW}WARNING: the deploy record is UNSIGNED (no signing key); it verifies as UNCHECKED.${NC}\n`);
    }
  } catch { return ""; }
  return path;
}

/** C2 delivery: when ~/.loki/delivery.json exists, puts the executed deploy on its Change through `loki internal delivery-record`, bounded (LOKI_DELIVERY_RECORD_TICKS x 0.1 s, default 10 s). Never changes the deploy's exit code. */
export async function recordOnChange(dir: string, rec: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const settings = join(env["LOKI_DATA_DIR"] || join(env["HOME"] ?? "", ".loki"), "delivery.json");
  if (!rec || !existsSync(settings)) return;
  const abs = rec.startsWith("/") ? rec : join(process.cwd(), rec);
  const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", "internal", "delivery-record", abs], { cwd: dir, env: { ...env, LOKI_E10_REPO_DIR: dir }, stdio: ["ignore", "ignore", "inherit"] });
  const ticks = posInt(env["LOKI_DELIVERY_RECORD_TICKS"], 100);
  const done = new Promise<boolean>((res) => { child.on("close", () => res(true)); child.on("error", () => res(true)); });
  const timeout = sleep(ticks * 100).then(() => false);
  if (await Promise.race([done, timeout])) return;
  child.kill("SIGTERM");
  await sleep(200);
  if (child.exitCode === null) child.kill("SIGKILL");
  process.stderr.write("loki deploy: putting the deploy on its Change took too long and was stopped; the deploy record is unchanged\n");
  await Promise.race([done, sleep(2000)]);
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
function parseEnvFile(path: string, label: string): Map<string, string> {
  const found = new Map<string, string>();
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  lines.forEach((raw, i) => {
    let line = raw.trim();
    if (!line || line.startsWith("#")) return;
    if (line.startsWith("export ")) line = line.slice(7).trimStart();
    if (!line.includes("=")) throw new Error(`${label} line ${i + 1} is not KEY=VALUE`);
    const eq = line.indexOf("=");
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if (!ENV_KEY.test(k)) throw new Error(`${label} line ${i + 1} has an invalid key name`);
    const quoted = /^(["'])((?:(?!\1).)*)\1\s+#/.exec(v); // a quoted value with a comment after it
    if (quoted) v = quoted[2]!;
    else if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1);
    else if (v.startsWith("#") && /^\s/.test(line.slice(eq + 1))) v = ""; // `KEY=#x` is a value; only `KEY= #x` is a comment
    else if (v.includes(" #")) v = v.slice(0, v.indexOf(" #")).trimEnd();
    if (v.includes("\0")) throw new Error(`${label} key ${k} has a NUL byte in its value`);
    found.set(k, v);
  });
  return found;
}
/** KEY=VALUE pairs of an env file, parsed with no shell evaluation, sorted by key. Every key in .env.example must be present, but for the ones the deploy gives itself
 *  (`given`: a preview's own database address). An error names keys and lines, never a value. */
export function loadEnvFile(path: string, example: string, given: readonly string[] = []): { pairs: Array<[string, string]> } | { error: string } {
  try {
    const env = parseEnvFile(path, "env file");
    if (env.size === 0) throw new Error("env file has no KEY=VALUE entries");
    if (existsSync(example)) {
      const missing = [...parseEnvFile(example, ".env.example").keys()].filter((k) => !env.has(k) && !given.includes(k)).sort();
      if (missing.length) throw new Error(`env file is missing key(s) listed in .env.example: ${missing.join(", ")}`);
    }
    return { pairs: [...env.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
  } catch (e) {
    return { error: /^(env file|\.env\.example)/.test((e as Error).message) ? (e as Error).message : "cannot read the env file" };
  }
}

export interface DomainResult { status: "attached" | "manual" | "failed" | ""; tls: string; notAfter: string; provenance: string; rc: number }
/** --domain: attach with the provider's documented verb, then prove TLS with openssl. tls is "valid" only when the handshake gave a cert and `x509 -checkend 604800` accepted it. rc is 6 on a failed attach or invalid TLS. */
export async function domainStep(dir: string, command: string, domain: string, deployedUrl: string, head: string, run: (argv: string[]) => number, env: NodeJS.ProcessEnv = process.env): Promise<DomainResult> {
  const out: DomainResult = { status: "", tls: "unchecked", notAfter: "", provenance: "unchecked", rc: 0 };
  let hint = "";
  process.stdout.write(`Attaching domain: ${domain}\n`);
  const verb = domainVerb(command, domain, deployedUrl);
  if (verb) {
    hint = verb.hint;
    if (!verb.argv) { process.stderr.write(verb.missing); out.status = "failed"; }
    else { out.status = run(verb.argv) === 0 ? "attached" : "failed"; }
  } else {
    out.status = "manual";
    hint = `${command.split(" ")[0]} has no wired domain verb: add ${domain} in its dashboard, then point DNS at the record it shows`;
    process.stdout.write(`  Manual step: ${hint}.\n`);
  }
  if (out.status === "failed") process.stderr.write(`${RED}Domain attach failed.${NC}\n`);
  if (spawnSync("openssl", ["version"], { encoding: "utf8" }).error) {
    process.stdout.write("TLS: openssl not found. tls_status=unchecked (never a claim of valid).\n");
  } else {
    const s = spawnSync("openssl", ["s_client", "-servername", domain, "-connect", `${domain}:443`], { input: "", encoding: "utf8", timeout: 15000, env });
    const pem = s.stdout ?? "";
    if (pem.includes("BEGIN CERTIFICATE")) {
      const x = spawnSync("openssl", ["x509", "-noout", "-enddate", "-checkend", "604800"], { input: pem, encoding: "utf8", env });
      const na = /^notAfter=(.*)$/m.exec(x.stdout ?? "")?.[1]?.trim() ?? "";
      if (!na) out.tls = "invalid";
      else out.tls = x.status === 0 ? "valid" : "expiring";
      if (na) { const t = Date.parse(`${na.replace(/ GMT$/, "")} UTC`); out.notAfter = Number.isFinite(t) ? new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z") : na; }
    } else out.tls = "invalid";
    process.stdout.write(`TLS: ${domain} tls_status=${out.tls}${out.notAfter ? ` (not after ${out.notAfter})` : ""}\n`);
    if (out.tls === "expiring") process.stderr.write(`${YELLOW}  The certificate expires within 7 days.${NC}\n`);
  }
  if (out.tls === "invalid") {
    process.stderr.write(`${RED}TLS invalid for ${domain}: no usable certificate was served. DNS may not point at the provider yet.${NC}\n`);
    if (hint) process.stderr.write(`  ${hint}.\n`);
  } else {
    let psha = "";
    try { const r = await fetch(`https://${domain}/.well-known/loki-provenance.json`, { signal: AbortSignal.timeout(5000) }); if (r.ok) psha = String(((await r.json()) as { head_sha?: string }).head_sha ?? ""); } catch { /* unchecked */ }
    if (psha && head && psha === head) out.provenance = "match";
    else if (psha) { out.provenance = "mismatch"; process.stderr.write(`${YELLOW}Provenance head_sha ${psha.slice(0, 12)} differs from the deployed ${head.slice(0, 12)}.${NC}\n`); }
    process.stdout.write(`Provenance: ${out.provenance}\n`);
  }
  out.rc = out.status === "failed" || out.tls === "invalid" ? 6 : 0;
  return out;
}
