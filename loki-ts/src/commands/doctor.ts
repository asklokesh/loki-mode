// The single doctor implementation. autonomy/loki cmd_doctor delegates here via
// _loki_bun_delegate and keeps only a minimal "bun route unavailable" fallback.
//
// Behavioral parity targets:
//   - Text mode: sectioned PASS/FAIL/WARN output, summary footer, exit 1 on
//     any FAIL (warnings ok).
//   - JSON mode: emit the structure documented in the migration inventory and
//     produced by python3 in cmd_doctor_json. Exit 1 when summary.ok is false,
//     matching text mode and the documented CI/init-container gate contract.
//
// Network probes (MiroFish) use AbortSignal.timeout(2000) so a slow
// probe never hangs the CLI. Secret env vars are checked for presence only --
// the value is never read or echoed.
import { PROVIDER_INSTALL } from "./provider.ts";
import { appendFileSync, writeFileSync, mkdirSync, accessSync, constants as fsConstants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, statfsSync } from "node:fs";
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { installRoot, REPO_ROOT } from "../util/paths.ts";
import { agentSdkHome, fetchAgentSdk, fetchedNodeModules, installedClaudeCode, npmOnPath } from "../runner/agent_fetch.ts";
import { commandExists, run } from "../util/shell.ts";
import { findPython3, runInline } from "../util/python.ts";
import { BOLD, CYAN, DIM, GREEN, NC, RED, YELLOW } from "../util/colors.ts";
import { firstRunOpen } from "../util/first_label.ts";
import type { FixResult } from "./doctor_fix.ts";
import { analyticsEnabled, emitFunnel } from "../util/funnel.ts";
import { readEvents } from "../engine10/events.ts";
import { eventsRelPath } from "../util/engine_origin.ts";
import { runOwnerAlive } from "../util/run_pid.ts";
import { getVersion } from "../version.ts";
import { classifyFailure } from "../runner/retry_class.ts";
import { withholdGithubTokens } from "../runner/github_token.ts";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { doctorLines } from "../util/repo_record.ts";
import { GATEWAY_LANE_LOSS, gatewayLaneLabel } from "../providers/model_routes.ts";
import { stripJsonc } from "../util/js_resolve.ts";
import { redactSecrets } from "../util/redact.ts";
import { ghHost } from "../util/code_host.ts";
import { hostOf, nameHost } from "../integrations/host_names.ts";
import { askHost, hostReady, OTHER_HOSTS, otherHostFor } from "../integrations/other_hosts.ts";
import { remoteParts } from "../integrations/git_plain.ts";
import { loopAdapter, loopModel } from "../runner/agent_loop.ts";
import { opencodeAdapter } from "../runner/provider_opencode.ts";
import { PROTOCOL_AGENTS, protocolAdapter } from "../runner/provider_acp.ts";
import { IMAGE_PROVIDERS, isProtocolProvider, LOOP_PROVIDER, loopTarget, PROTOCOL_KEYS, protocolKeyName, PROVIDERS, type ProviderName } from "../runner/types.ts";
import { containerRuntimeProblem } from "../runner/providers.ts";

// ---------- Setup requirements per execution path -----------------------------
// The table lives in autonomy/lib/setup-requirements.json (one source for doctor, loki setup,
// runtime errors and the generated block in docs/alternative-installations.md); this section
// loads and evaluates it. autonomy/provider-offer.sh evaluates the same table for the bash fallback.
export type ReqLevel = "required" | "optional";
export type ReqKind = "command" | "env_any" | "env_value" | "sdk_binary";

export interface Requirement {
  id: string;
  path: string;
  level: ReqLevel;
  kind: ReqKind;
  target: string | string[];
  min?: string;
  values?: string[];
  label: string;
  fix: string;
}
export interface ReqPath { id: string; title: string; summary: string }
export interface ReqTable {
  version: number;
  paths: ReqPath[];
  requirements: Requirement[];
  missing_optional: { dependency: string; effect: string }[];
}

export interface ReqStatus {
  id: string;
  label: string;
  level: ReqLevel;
  status: "present" | "missing";
  detail: string | null;
  fix: string;
}
export interface PathReport { id: string; title: string; ready: boolean; items: ReqStatus[] }
export interface RequirementsReport { paths: PathReport[] }

export const REQUIREMENTS_FILE = resolve(REPO_ROOT, "autonomy/lib/setup-requirements.json");

let cached: ReqTable | null = null;
export function loadRequirements(file: string = REQUIREMENTS_FILE): ReqTable {
  if (file === REQUIREMENTS_FILE && cached) return cached;
  const t = JSON.parse(readFileSync(file, "utf8")) as ReqTable;
  if (file === REQUIREMENTS_FILE) cached = t;
  return t;
}

export function requirementById(id: string): Requirement | null {
  return loadRequirements().requirements.find((r) => r.id === id) ?? null;
}

/** One-line fix for a requirement id (a provider name such as "claude" is an id). Null when unknown. */
export function requirementFix(id: string): string | null {
  return requirementById(id)?.fix ?? null;
}

/** Minimum version for a command requirement, e.g. requirementMin("node") is "20.0". */
export function requirementMin(id: string): string | null {
  return requirementById(id)?.min ?? null;
}

/** Shared dotted-version comparator: compares the first `depth` parts (default: the longer input, min 2); non-numeric parts count as 0. */
export function cmpVersion(a: string, b: string, depth?: number): number {
  const x = a.split(".").map((n) => parseInt(n, 10) || 0);
  const y = b.split(".").map((n) => parseInt(n, 10) || 0);
  const n = depth ?? Math.max(x.length, y.length, 2);
  for (let i = 0; i < n; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function versionAtLeast(version: string, min: string): boolean {
  return cmpVersion(version, min) >= 0;
}

/** Search roots for the Agent SDK platform binary; mirrors detect_bundled_sdk_provider in autonomy/provider-offer.sh. */
export function sdkSearchRoots(env: Record<string, string | undefined>, root: string = REPO_ROOT): string[] {
  const seam = env["LOKI_SDK_NODE_MODULES"];
  if (seam) return [seam];
  return [resolve(root, "node_modules"), resolve(root, "loki-ts/node_modules"), resolve(root, ".."), resolve(root, "../.."), ...(root === REPO_ROOT && installRoot() !== REPO_ROOT ? [resolve(installRoot(), "node_modules"), resolve(installRoot(), ".."), resolve(installRoot(), "../..")] : []), fetchedNodeModules(env, root)]; // the last: the copy fetched on first use (#901)
}

/** The first executable Agent SDK platform binary under the search roots, or null. */
export function sdkBinaryPath(env: Record<string, string | undefined>, root: string = REPO_ROOT): string | null {
  for (const nm of sdkSearchRoots(env, root)) {
    const scope = resolve(nm, "@anthropic-ai");
    if (!existsSync(scope)) continue;
    let names: string[] = [];
    try { names = readdirSync(scope); } catch { continue; }
    for (const n of names) {
      if (!n.startsWith("claude-agent-sdk-")) continue;
      const bin = resolve(scope, n, "claude");
      try { accessSync(bin, fsConstants.X_OK); return bin; } catch { /* keep looking */ }
    }
  }
  return null;
}

const sessionBinVersions = new Map<string, string | null>();
/** RETRY-WATCHDOG: the version the claude binary that will run a session answers to `--version`, read once per process (synchronous, 5 s, same pattern as defaultVersion).
 *  The SDK route asks the binary sdkBinaryPath names, the CLI route (LOKI_E10_INVOKER=cli) the claude CLI it spawns; null when there is no binary or no version token. Never inferred from a package number. */
export function sessionBinaryVersion(env: Record<string, string | undefined> = process.env): string | null {
  const cmd = env["LOKI_E10_INVOKER"] === "cli" ? (env["LOKI_CLAUDE_CLI"] || "claude") : sdkBinaryPath(env) ?? (env["LOKI_SDK_NODE_MODULES"] ? null : installedClaudeCode(env)?.bin ?? null); // the same order as agent_fetch.ts agentBinary
  if (!cmd) return null;
  if (sessionBinVersions.has(cmd)) return sessionBinVersions.get(cmd)!;
  let v: string | null = null;
  try {
    const r = spawnSync(cmd, ["--version"], { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    v = (r.stdout || r.stderr || "").match(/(\d+\.\d+(?:\.\d+)*)/)?.[1] ?? null;
  } catch { v = null; }
  sessionBinVersions.set(cmd, v);
  return v;
}

export function sdkBinaryPresent(env: Record<string, string | undefined>, root: string = REPO_ROOT): boolean {
  return sdkBinaryPath(env, root) !== null;
}
/** The API-key path can run: its binary is installed, or it is fetched on first use and npm is there to fetch it (#901). A test seam that names the node_modules folder is
 *  authoritative, so a fixture that holds no binary reads as not ready whatever the machine has. */
export function sdkPathUsable(env: Record<string, string | undefined>, root: string = REPO_ROOT): boolean {
  return sdkBinaryPresent(env, root) || (!env["LOKI_SDK_NODE_MODULES"] && (installedClaudeCode(env) !== null || npmOnPath(env)));
}

/**
 * L034: `loki "<goal>"` can run claude on the bundled Agent SDK with no claude CLI: the engine10 invoker
 * is the SDK unless LOKI_E10_INVOKER=cli (engine10/session.ts), so this needs only the credentials and the
 * platform binary of the api-key-sdk path in the requirements table. Preflight and doctor share it.
 */
export function claudeSdkReady(env: Record<string, string | undefined>, sdkBinary: () => boolean = () => sdkPathUsable(env)): boolean {
  if (env["LOKI_E10_INVOKER"] === "cli") return false;
  const creds = requirementById("sdk-credentials")?.target ?? [];
  return (Array.isArray(creds) ? creds : [creds]).some((k) => (env[k] ?? "").trim() !== "") && sdkBinary();
}

export interface EvalDeps {
  env?: Record<string, string | undefined>;
  commandPath?: (cmd: string) => Promise<string | null>;
  version?: (cmd: string) => Promise<VersionProbe>;
  sdkBinary?: () => boolean;
  table?: ReqTable;
}

export async function evaluateRequirement(r: Requirement, d: EvalDeps = {}): Promise<ReqStatus> {
  const env = d.env ?? (process.env as Record<string, string | undefined>);
  const base = { id: r.id, label: r.label, level: r.level, fix: r.fix };
  const missing = (detail: string): ReqStatus => ({ ...base, status: "missing", detail });
  const ok: ReqStatus = { ...base, status: "present", detail: null };
  const targets = Array.isArray(r.target) ? r.target : [r.target];
  switch (r.kind) {
    case "command": {
      const p = await (d.commandPath ?? commandExists)(targets[0]!);
      const self = targets[0] === "bun" && !d.commandPath ? process.versions.bun ?? null : null;
      if (!p && !self) return missing(`${targets[0]} not found on PATH`);
      let probe: VersionProbe = !p && self ? { version: self, problem: null } : await (d.version ?? probeVersion)(targets[0]!);
      if (probe.problem === "failed" && self) probe = { version: self, problem: null }; // loki runs on its bundled Bun when the one on PATH does not
      if (probe.problem === "failed") return { ...missing(`${targets[0]} did not answer --version`), fix: `${targets[0]} is on PATH but did not answer --version, so reinstall it (${r.fix})` };
      if (r.min && probe.version && !versionAtLeast(probe.version, r.min)) return missing(`${targets[0]} ${probe.version} is older than ${r.min}`);
      return probe.problem === "timeout" ? { ...ok, detail: `${targets[0]} did not answer --version in time; version unknown` } : ok;
    }
    case "env_any":
      return targets.some((n) => (env[n] ?? "").trim() !== "") ? ok : missing(`none of ${targets.join(", ")} is set`);
    case "env_value":
      return targets.some((n) => (r.values ?? []).includes((env[n] ?? "").trim().toLowerCase())) ? ok : missing(`${targets.join(", ")} is not set to ${(r.values ?? []).join(" or ")}`);
    case "sdk_binary":
      return (d.sdkBinary ? d.sdkBinary() : sdkPathUsable(env)) ? ok : missing("no SDK platform binary is installed and npm is not there to fetch it");
  }
}

/** A path is ready when every required item is present; a path with no required items needs any one item. */
export async function evaluateRequirements(d: EvalDeps = {}): Promise<RequirementsReport> {
  const table = d.table ?? loadRequirements();
  const paths: PathReport[] = [];
  for (const p of table.paths) {
    const items = await Promise.all(table.requirements.filter((r) => r.path === p.id).map((r) => evaluateRequirement(r, d)));
    const req = items.filter((i) => i.level === "required");
    const ready = req.length > 0 ? req.every((i) => i.status === "present") : items.some((i) => i.status === "present");
    paths.push({ id: p.id, title: p.title, ready, items });
  }
  return { paths };
}

/** Readiness of a first task: common requirements plus at least one ready execution path. */
export function firstTaskReady(rep: RequirementsReport): boolean {
  const common = rep.paths.find((p) => p.id === "common");
  return !!common && common.ready && rep.paths.some((p) => p.id !== "common" && p.ready);
}

export function renderRequirementsText(rep: RequirementsReport): string {
  const out: string[] = [];
  for (const p of rep.paths) {
    out.push(`${p.title}: ${p.ready ? "ready" : "not ready"}`);
    for (const i of p.items) {
      out.push(`  [${i.status === "present" ? " OK " : "MISS"}] ${i.level.padEnd(8)} ${i.label}${i.status === "missing" ? `. Fix: ${i.fix}` : ""}`);
    }
  }
  return out.join("\n");
}

// ---------- Types (mirror cmd_doctor_json shape) ------------------------------

export type Severity = "required" | "recommended" | "optional";
export type Status = "pass" | "fail" | "warn";

export type ToolCheck = {
  name: string;
  command: string;
  found: boolean;
  version: string | null;
  required: Severity;
  min_version: string | null;
  status: Status;
  path: string | null;
  /** Set only when the program is there and `--version` did not answer. */
  problem?: VersionProblem;
};

export type VersionProblem = "failed" | "timeout";
export type VersionProbe = { version: string | null; problem: VersionProblem | null };

export type DiskVolume = { name: "home" | "cwd" | "tmp"; path: string; available_gb: number };

// available_gb is the MINIMUM free GB across the home, cwd and tmp volumes.
// low_volume names the volume that produced it; volumes lists each readable one.
export type DiskCheck = {
  available_gb: number | null;
  status: Status;
  low_volume?: DiskVolume["name"] | null;
  volumes?: DiskVolume[];
};

// v7.5.15: sentrux architectural-drift gate state exposed in --json output.
// Sibling of checks/disk -- intentionally not counted in the summary tally
// to keep summary numbers backwards-compatible with v7.5.14 consumers.
export type AiProviderCheck = {
  found: boolean;
  status: Status;
  required: string;
  detail: string | null;
};

type SentruxCheck = {
  found: boolean;
  version: string | null;
  status: Status;
  required: "optional";
};

// Provider availability: install state of every provider in
// providers/loader.sh SUPPORTED_PROVIDERS, plus the one auto_detect_provider
// would choose. Produced by autonomy/provider-offer.sh (providers-json), the
// SAME helper autonomy/loki sources, so the two cannot drift. Not counted in the
// summary tally: it is informational, and a missing optional provider must
// never flip doctor exit code.
export type ProviderAvailability = {
  selected: string | null;
  providers: { name: string; installed: boolean }[];
};

// v7.7.17: memory subsystem health surface. Mirrors the bash side
// (autonomy/loki:cmd_doctor_json) which reports the latest entries from
// .loki/memory/.errors.log (rotated by memory/error_log.py). Sibling of
// checks/disk/sentrux; not counted in the summary tally to preserve
// backwards-compatible numbers.
export type MemoryHealth = {
  errors_log_path: string | null;
  recent_errors: string[];
  recent_error_count: number;
  status: Status;
};

export type DoctorJson = {
  // v7.6.1 B-9 fix: surface the active loki version so tools parsing this
  // JSON know which release produced the report. Mirrors the bash side
  // (autonomy/loki:cmd_doctor_json) which now sets LOKI_VERSION env.
  loki_mode_version: string;
  checks: ToolCheck[];
  // Which provider a build would actually auto-select, plus the install state
  // of every supported provider. Null when providers/loader.sh is unavailable,
  // so the section is omitted rather than erroring.
  provider_availability: ProviderAvailability | null;
  // Every agent Loki can drive, found or not; see agentRows.
  agents: AgentRow[];
  disk: DiskCheck;
  ai_provider: AiProviderCheck;
  // R100-001: true when an installed provider CLI is also logged in (or has an API key), so the first `loki start`
  // needs no `loki setup`. Computed by the same login probes the preflight uses; never a second detector.
  provider_autodetected: boolean;
  // CLAUDE_CODE_USE_* cloud rows; the same rows the text path prints and tallies.
  cloud_auth: CloudAuthRow[];
  // CW-14: advisory auth path per provider (names only); excluded from the summary tally.
  provider_auth: ProviderAuthRow[];
  // Skill-link integrity, counted in the summary tally. See buildDoctorJson.
  skills: SkillJson[];
  sentrux: SentruxCheck;
  memory: MemoryHealth;
  model_catalog: CatalogFreshness;
  agent_sdk: AgentSdkPinCheck;
  // Requirements grouped by execution path from the shared table (autonomy/lib/setup-requirements.json).
  requirements: RequirementsReport & { first_task_ready: boolean };
  /** Present only for an explicitly requested repair pass. */
  fixes?: FixResult;
  summary: {
    passed: number;
    failed: number;
    warnings: number;
    ok: boolean;
  };
};

// ---------- Tool check helpers ------------------------------------------------

const VERSION_NUMBER_RE = /(\d+\.\d+(?:\.\d+)*)/;

// Extract a version number using the same regex bash's python helper uses.
function extractVersion(text: string): string | null {
  const m = text.match(VERSION_NUMBER_RE);
  return m ? m[1]! : null;
}

// Run `<cmd> --version` (timeout 5s) and pull the first version-shaped token
// out of stdout/stderr. A nonzero exit is a program that does not run; a timeout says nothing either way.
async function probeVersion(cmd: string): Promise<VersionProbe> {
  try {
    const r = await run([cmd, "--version"], { timeoutMs: 5000 });
    if (r.timedOut) return { version: null, problem: "timeout" };
    if (r.exitCode !== 0) return { version: null, problem: "failed" };
    return { version: extractVersion((r.stdout || r.stderr || "").trim()), problem: null };
  } catch {
    return { version: null, problem: "failed" };
  }
}

export async function checkTool(
  name: string,
  cmd: string,
  required: Severity,
  minVersion: string | null = null,
): Promise<ToolCheck> {
  let path = await commandExists(cmd);
  let version: string | null = null;
  // An npm install carries Bun under node_modules, not on PATH: the process doing this check is that Bun.
  const runningBun = cmd === "bun" ? process.versions.bun ?? null : null;
  if (path === null && runningBun) {
    path = process.execPath;
    version = runningBun;
  }
  const found = path !== null;
  let problem: VersionProblem | null = null;
  if (found && version === null) ({ version, problem } = await probeVersion(cmd));
  if (problem === "failed" && runningBun) { path = process.execPath; version = runningBun; problem = null; } // loki runs on its bundled Bun when the one on PATH does not

  let status: Status = "pass";
  if (!found) {
    status = required === "required" ? "fail" : required === "optional" ? "pass" : "warn";
  } else if (problem) {
    status = problem === "failed" && required === "required" ? "fail" : "warn";
  } else if (minVersion && version) {
    if (cmpVersion(version, minVersion, 2) < 0) {
      status = required === "required" ? "fail" : "warn";
    }
  }

  return {
    name,
    command: cmd,
    found,
    version,
    required,
    min_version: minVersion,
    status,
    path,
    ...(problem ? { problem } : {}),
  };
}

// ---------- Orphan runs (TEN-STABILITY-17) -------------------------------------
/** Run ids under <repoDir>/.loki/runs whose event log has no run.completed and whose recorded owner process is gone. */
export function findOrphanRuns(repoDir: string, ownerAlive: (runDir: string) => boolean = runOwnerAlive): string[] {
  const root = join(repoDir, ".loki", "runs");
  let ids: string[] = [];
  try { ids = readdirSync(root); } catch { return []; }
  const out: string[] = [];
  for (const id of ids.sort()) {
    if (!/^e10-[A-Za-z0-9-]+$/.test(id)) continue;
    try {
      const events = readEvents(join(repoDir, eventsRelPath(id)));
      if (events.length === 0 || events.some((e) => e.type === "run.completed")) continue;
      if (ownerAlive(join(root, id))) continue;
      out.push(id);
    } catch { /* unreadable run dir: not reported */ }
  }
  return out;
}

// ---------- Disk check --------------------------------------------------------

// JSON form of disk check (bash cmd_doctor_json uses round(..., 1) -- 1 decimal).
export function lowestVolume(volumes: DiskVolume[]): { available_gb: number | null; low_volume: DiskVolume["name"] | null } {
  let available_gb: number | null = null;
  let low_volume: DiskVolume["name"] | null = null;
  for (const v of volumes) {
    if (available_gb === null || v.available_gb < available_gb) {
      available_gb = v.available_gb;
      low_volume = v.name;
    }
  }
  return { available_gb, low_volume };
}

export function checkDisk(
  targets: Array<{ name: DiskVolume["name"]; path: string }> = [
    { name: "home", path: homedir() },
    { name: "cwd", path: process.cwd() },
    { name: "tmp", path: tmpdir() },
  ],
): DiskCheck {
  const volumes: DiskVolume[] = [];
  for (const t of targets) {
    try {
      const stats = statfsSync(t.path);
      const bytes = Number(stats.bavail) * Number(stats.bsize);
      volumes.push({ name: t.name, path: t.path, available_gb: Math.round((bytes / (1024 ** 3)) * 10) / 10 });
    } catch {
      // unreadable volume is skipped
    }
  }

  return diskCheckFromVolumes(volumes);
}

export function diskCheckFromVolumes(volumes: DiskVolume[]): DiskCheck {
  const { available_gb, low_volume } = lowestVolume(volumes);

  let status: Status = "pass";
  if (available_gb !== null) {
    if (available_gb < 1) status = "fail";
    else if (available_gb < 5) status = "warn";
  }
  return { available_gb, status, low_volume, volumes };
}

// ---------- Network probes ----------------------------------------------------

// HTTP GET with hard 2s timeout. Returns true only on 2xx response.
export async function httpReachable(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- Python integration probes -----------------------------------------

// Returns true if `python3 -c "import <mod>"` exits 0. Uses runInline (which
// honors the python detection priority in src/util/python.ts).
//
// v7.4.2 fix (BUG-23): the previous 5s timeout was tighter than a cold
// sentence_transformers import (~3.3s) under parallel load, causing
// probabilistic divergence vs bash (which has no timeout). ML imports get
// 30s; non-ML imports keep 5s.
export async function pythonImportOk(module: string, useMlPython = false): Promise<boolean> {
  const source = `import ${module}`;
  const timeoutMs = useMlPython ? 30000 : 5000;
  if (!useMlPython) {
    const r = await runInline(source, { timeoutMs });
    return r.exitCode === 0;
  }
  // For numpy / sentence_transformers, prefer the ML python (3.12) since 3.14
  // is not yet compatible with chromadb/sentence-transformers.
  // findPython3() already prefers /opt/homebrew/bin/python3.12; runInline uses
  // findPython3(), so this is the same behavior. Keep the flag for clarity.
  const py = await findPython3();
  if (!py) return false;
  const r = await run([py, "-c", source], { timeoutMs });
  return r.exitCode === 0;
}

const LSP_BINS = [
  "pyright-langserver",
  "pylsp",
  "typescript-language-server",
  "gopls",
  "rust-analyzer",
  "jdtls",
];
export interface IntegrationProbes {
  numpyOk: boolean;
  stOk: boolean;
  lsp: string[];
  mirofishOk: boolean | null;
}

// Every Integration probe is independent, so run them all at once: the
// section takes the slowest probe, not the sum. Callers render in their own
// fixed order, so output is byte-identical to the sequential version.
export async function probeIntegrations(mfUrl: string | undefined): Promise<IntegrationProbes> {
  const [numpyOk, stOk, lspHits, mirofishOk] = await Promise.all([
    pythonImportOk("numpy", true),
    pythonImportOk("sentence_transformers", true),
    Promise.all(LSP_BINS.map(async (bin) => ((await commandExists(bin)) ? bin : null))),
    mfUrl ? httpReachable(`${mfUrl}/health`) : Promise.resolve<boolean | null>(null),
  ]);
  return {
    numpyOk,
    stOk,
    lsp: lspHits.filter((b): b is string => b !== null),
    mirofishOk,
  };
}

// ---------- Claude CLI compatibility (P12-24) ---------------------------------

export interface ClaudeCliRange {
  min_version?: string;
}
export type ClaudeCliCompat = "ok" | "below_min" | "unknown";

/** Read providers.claude.cli from the compat manifest (model_catalog.json). Null when absent. */
export function loadClaudeCliRange(root: string = REPO_ROOT): ClaudeCliRange | null {
  try {
    const cat = JSON.parse(readFileSync(resolve(root, "providers/model_catalog.json"), "utf8"));
    const cli = cat?.providers?.claude?.cli;
    return cli && typeof cli === "object" ? (cli as ClaudeCliRange) : null;
  } catch {
    return null;
  }
}

/** Pure: classify a probed claude CLI version against the minimum it must meet. A newer one is fine: no hand-kept pin to chase. */
export function evaluateClaudeCliCompat(version: string | null, range: ClaudeCliRange | null): ClaudeCliCompat {
  if (!version || !range) return "unknown";
  if (range.min_version && cmpVersion(version, range.min_version, 3) < 0) return "below_min";
  return "ok";
}

// ---------- Router advisor (ROUTER-1 R1-20) -----------------------------------

// Version of the Claude Code binary bundled with the Agent SDK. The SDK
// manifest records it; there is no other source in the tree.
export function bundledClaudeCodeVersion(): string | null {
  const rel = "node_modules/@anthropic-ai/claude-agent-sdk/manifest.json";
  for (const base of [resolve(REPO_ROOT, "loki-ts"), REPO_ROOT, agentSdkHome(process.env)]) {
    try {
      const v = JSON.parse(readFileSync(resolve(base, rel), "utf8"))?.version;
      if (typeof v === "string" && v !== "") return v;
    } catch {
      // Not installed under this root; try the next one.
    }
  }
  return null;
}

// ---------- Skills check ------------------------------------------------------

type SkillEntry = { name: string; dir: string; id: string };

const SKILL_ENTRIES: readonly SkillEntry[] = [
  { name: "Claude Code", dir: ".claude/skills/loki-mode", id: "claude" },
];

type SkillStatus = {
  name: string;
  path: string;
  status: Status;
  detail: string;
  // True only for a dangling link, on either severity arm. The text renderer
  // uses it to print the Fix line for a broken link but not for an absent one.
  dangling: boolean;
};

// TEN-STABILITY-47: every doctor helper child gets a hard timeout so one hung
// script cannot freeze the whole doctor. A timed-out child reports as skipped.
export const DOCTOR_HELPER_TIMEOUT_MS = 15000;
function helperTimeoutMs(): number {
  const n = Number(process.env["LOKI_DOCTOR_HELPER_TIMEOUT_MS"]);
  return Number.isInteger(n) && n > 0 ? n : DOCTOR_HELPER_TIMEOUT_MS;
}
function helperSpawn(cmd: string, args: string[], opts: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  return spawnSync(cmd, args, { env: tokenFreeEnv(), ...opts, timeout: helperTimeoutMs() });
}
function helperTimedOut(r: SpawnSyncReturns<unknown>): boolean {
  return (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

// The provider id a build would actually use. Read from provider-offer.sh --
// the SAME helper autonomy/loki sources -- rather than re-deriving the priority
// list here, which is how the provider lists in this repo have drifted before.
// Null when nothing resolves, which makes every dangling link non-blocking.
export function readEffectiveProvider(): string | null {
  const script = providerOfferScript();
  if (!script) return null;
  try {
    const r = helperSpawn("bash", [script, "effective-provider"], { encoding: "utf8" });
    if (r.status !== 0 || !r.stdout) return null;
    const id = r.stdout.toString().trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

export function checkSkills(selected?: string | null): SkillStatus[] {
  // Resolved once per call, not per entry: the accessor spawns bash.
  const effective = selected === undefined ? readEffectiveProvider() : selected;
  const home = homedir();
  return SKILL_ENTRIES.map(({ name, dir, id }) => {
    const sdir = resolve(home, dir);
    // Match the former bash cmd_doctor behavior (removed from autonomy/loki; doctor is Bun-only) under `set -euo pipefail`:
    // ${sdir/$HOME/~} does NOT substitute when set -e is active (bash quirk),
    // so the full path is shown. Mirror that.
    const shortPath = sdir;
    const skillFile = resolve(sdir, "SKILL.md");

    if (existsSync(skillFile)) {
      return { name, path: shortPath, status: "pass" as const, detail: "", dangling: false };
    }
    // Detect broken symlink: lstat succeeds but stat target is missing.
    try {
      const info = lstatSync(sdir);
      if (info.isSymbolicLink()) {
        // Initialize before the try so the catch arm leaves `target` defined.
        let target = "unknown";
        try {
          target = readlinkSync(sdir);
        } catch {
          // readlink can fail on race or permission error; keep "unknown".
        }
        return {
          name,
          path: shortPath,
          // Only the provider a build would launch blocks (A-123); a stale link
          // for any other provider is reported as a warning.
          status: effective !== null && effective === id ? ("fail" as const) : ("warn" as const),
          detail: `(broken symlink -> ${target})`,
          dangling: true,
        };
      }
    } catch {
      // Path does not exist at all -- fall through to warn.
    }
    return {
      name,
      path: shortPath,
      status: "warn" as const,
      detail: "(not linked yet: loki doctor --fix links it)",
      dangling: false,
    };
  });
}

// JSON projection of a SkillStatus, byte-matching the bash cmd_doctor_json
// `skills` entries. Kept next to checkSkills so text and JSON cannot drift.
export type SkillJson = {
  name: string;
  path: string;
  status: Status;
  detail: string | null;
  required: "required";
};

// Text mode renders `detail` with surrounding parens and a separate Fix line;
// JSON carries the bare sentence with the fix inlined, matching bash.
export function skillsForJson(): SkillJson[] {
  return checkSkills().map((s) => ({
    name: s.name,
    // JSON may be persisted or forwarded by automation. Preserve the useful
    // user-relative location without exposing a machine-specific home path.
    path: s.path.startsWith(`${homedir()}/`) ? `~/${s.path.slice(homedir().length + 1)}` : s.path,
    status: s.status,
    detail:
      s.status === "pass"
        ? null
        : s.dangling
          // The text view can show the target interactively, but persisted JSON
          // must not disclose an absolute run root or target-derived secret.
          ? "broken symlink. Fix: loki doctor --fix"
          : "not linked yet: loki doctor --fix links it",
    required: "required" as const,
  }));
}

// ---------- Tool list (single source of truth shared by text + JSON) ----------

// Display name (text mode, with min-version suffix per the former bash cmd_doctor, removed from autonomy/loki)
// vs JSON name (cmd_doctor_json bare name in the former bash route). They differ by design.
type ToolSpec = {
  displayName: string;
  jsonName: string;
  cmd: string;
  required: Severity;
  min?: string;
};

const NODE_MIN = (requirementMin("node") ?? "20.0").split(".")[0];
export const BUN_FIX = "npm install -g bun (or: curl -fsSL https://bun.sh/install | bash; Homebrew: brew install oven-sh/bun/bun; or reinstall Loki without --omit=optional)";
const TOOL_SPECS: readonly ToolSpec[] = [
  { displayName: `Node.js (>= ${NODE_MIN})`, jsonName: "Node.js", cmd: "node", required: "required", min: `${NODE_MIN}.0` },
  // L050: measured optional for loki "<goal>" (tests/min/newcomer-path.sh runs it with neither on PATH and gets the control outcome).
  { displayName: "Python 3 (>= 3.8, optional: deep scans, Python repos, group runs)", jsonName: "Python 3", cmd: "python3", required: "optional", min: "3.8" },
  { displayName: "jq (optional: loki status, bash fallback CLI)", jsonName: "jq", cmd: "jq", required: "optional" },
  { displayName: "git", jsonName: "git", cmd: "git", required: "required" },
  { displayName: "curl", jsonName: "curl", cmd: "curl", required: "required" },
  { displayName: "gh (GitHub CLI: issue refs and pull requests)", jsonName: "gh", cmd: "gh", required: "recommended" },
  { displayName: "bash", jsonName: "bash", cmd: "bash", required: "optional" },
  // Every loki start runs on Bun; without it the command exits 2.
  { displayName: "Bun (>= 1.3)", jsonName: "Bun", cmd: "bun", required: "required", min: "1.3" },
  { displayName: "Claude CLI", jsonName: "Claude CLI", cmd: "claude", required: "optional" },
  { displayName: "opencode CLI", jsonName: "opencode CLI", cmd: "opencode", required: "optional" },
];

// Internal record carries both names; callers pick which one to render.
type ToolRow = ToolCheck & { displayName: string };

async function runAllToolChecks(): Promise<ToolRow[]> {
  return Promise.all(
    TOOL_SPECS.map(async (spec) => {
      const c = await checkTool(spec.jsonName, spec.cmd, spec.required, spec.min ?? null);
      return { ...c, displayName: spec.displayName };
    }),
  );
}

// ---------- Provider availability bridge --------------------------------------

// Both of these shell out to autonomy/provider-offer.sh rather than reading
// providers/loader.sh from TypeScript. That is deliberate and load-bearing:
// doctor stdout used to be compared byte for byte between two routes; bun is now
// the only doctor, and the auto-selection priority order lives in ONE bash function. A TypeScript
// reimplementation would be a second copy of that order, free to drift.
//
// Both fail closed and silently: a missing script, a spawn error, or any
// non-zero status yields null / no output, and doctor carries on. That is the
// same graceful skip as when loader.sh cannot be sourced at all.
function providerOfferScript(): string | null {
  const p = resolve(REPO_ROOT, "autonomy/provider-offer.sh");
  return existsSync(p) ? p : null;
}

export function readProviderAvailability(): ProviderAvailability | null {
  const script = providerOfferScript();
  if (!script) return null;
  try {
    const r = helperSpawn("bash", [script, "providers-json"], { encoding: "utf8" });
    if (r.status !== 0 || !r.stdout) return null;
    const parsed = JSON.parse(r.stdout.toString()) as ProviderAvailability;
    if (!parsed || !Array.isArray(parsed.providers)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Returns the rendered section, or "" to print nothing.
//
// NOTE the capture-and-re-emit, rather than stdio "inherit". The install-offer
// call below can use "inherit" because it is gated on stdout being a TTY, so
// the parity capture never reaches it. This section is ALWAYS on: when stdout
// is a pipe, Bun buffers process.stdout.write while an inherited child writes
// straight to fd 1, which would let this section overtake the lines printed
// before it and break parity in a way that never reproduces on a terminal.
export function renderProviderAvailability(): string {
  const script = providerOfferScript();
  if (!script) return "";
  try {
    const r = helperSpawn("bash", [script, "providers"], { encoding: "utf8" });
    if (r.status !== 0 || !r.stdout) return "";
    return r.stdout.toString();
  } catch {
    return "";
  }
}

// ---------- JSON mode ---------------------------------------------------------

// v7.5.15: probe the sentrux binary for the JSON output. Mirrors the bash
// cmd_doctor_json sentrux block byte-for-byte (subject to the bun-parity
// matrix's jq -S key-sort + disk float normalization). Always returns a
// SentruxCheck record; the `found` field discriminates installed vs not.
async function checkSentrux(): Promise<SentruxCheck> {
  const path = await commandExists("sentrux");
  const found = path !== null;
  const probe = found ? await probeVersion("sentrux") : null;
  const version = probe?.version ?? null;
  const status: Status = found && !probe?.problem ? "pass" : "warn";
  return { found, version, status, required: "optional" };
}

// v7.7.17: read the memory subsystem error log surface for doctor --json.
// Resolves the log path via LOKI_DIR env (set by loki invocations) with a
// cwd-relative `.loki/memory/.errors.log` fallback. Never throws; returns
// an empty list on any read failure (matches bash side behaviour).
//
// v7.7.17 council fix (Opus 2):
//   (a) Tail-only read (last 64 KB) so an oversize log cannot OOM the
//       doctor command. Mirrors memory/error_log.py read_recent_errors.
//   (b) Path parity: emit RELATIVE path (join only, no resolve) to match
//       the bash side's os.path.join output exactly. Bash uses relative;
//       Bun was emitting absolute, breaking the parity matrix.
async function checkMemoryHealth(): Promise<MemoryHealth> {
  const { openSync, statSync, readSync, closeSync, existsSync } =
    await import("node:fs");
  const { join } = await import("node:path");
  const TAIL_BYTES = 64 * 1024;
  const lokiDir = process.env["LOKI_DIR"] ?? ".loki";
  const logPath = join(lokiDir, "memory", ".errors.log");
  let recent: string[] = [];
  let exists = false;
  let unreadable = false;
  try {
    if (existsSync(logPath)) {
      exists = true;
      const size = statSync(logPath).size;
      const offset = Math.max(0, size - TAIL_BYTES);
      const len = size - offset;
      const buf = Buffer.alloc(len);
      const fd = openSync(logPath, "r");
      try {
        readSync(fd, buf, 0, len, offset);
      } finally {
        closeSync(fd);
      }
      const text = buf.toString("utf-8");
      let lines = text.split("\n");
      if (offset > 0 && lines.length > 0) {
        lines = lines.slice(1); // drop possibly-partial first line
      }
      lines = lines.map((l) => l.trim()).filter((l) => l.length > 0);
      recent = lines.slice(-5);
    }
  } catch {
    recent = [];
    unreadable = true; // a log that could not be read is not a log with no errors
  }
  return {
    errors_log_path: exists ? logPath : null,
    recent_errors: recent,
    recent_error_count: recent.length,
    status: recent.length === 0 && !unreadable ? "pass" : "warn",
  };
}

export interface AgentSdkPinCheck {
  status: "pass" | "warn" | "unknown";
  pinned: string | null;
  installed: string | null;
  detail: string;
}

// Installed Agent SDK version against the exact pin in loki-ts/package.json.
// Local reads only. A missing install or unreadable pin is "unknown", never a
// pass: a drifted install changes the bundled Claude Code binary silently.
export function agentSdkFixText(root: string): string {
  // Repo checkout: loki-ts has bun.lock only. Packaged install: the package
  // lives under a node_modules directory (global when that is <prefix>/lib/node_modules).
  if (existsSync(resolve(root, "loki-ts/bun.lock"))) return "cd loki-ts && bun install";
  const parent = resolve(root, "..");
  if (basename(parent) === "node_modules") {
    return basename(resolve(parent, "..")) === "lib"
      ? "npm install -g loki-mode@latest"
      : "npm install loki-mode@latest";
  }
  return "reinstall loki-mode (npm install -g loki-mode@latest)";
}

export function checkAgentSdkPin(
  root: string = REPO_ROOT,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): AgentSdkPinCheck {
  const name = "@anthropic-ai/claude-agent-sdk";
  const readJson = (p: string): Record<string, unknown> | null => {
    try {
      return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const deps = readJson(resolve(root, "loki-ts/package.json"))?.["dependencies"] as Record<string, string> | undefined;
  const pinned = typeof deps?.[name] === "string" ? deps[name] : null;
  let installed: string | null = null;
  for (const nm of sdkSearchRoots(env, root)) {
    const v = readJson(resolve(nm, name, "package.json"))?.["version"];
    if (typeof v === "string" && v !== "") {
      installed = v;
      break;
    }
  }
  if (!pinned) return { status: "unknown", pinned, installed, detail: "Agent SDK pin not found in loki-ts/package.json" };
  if (!installed) return { status: "unknown", pinned, installed, detail: `Agent SDK not installed (pinned ${pinned})` };
  if (installed !== pinned) {
    return {
      status: "warn",
      pinned,
      installed,
      detail: `Agent SDK ${installed} installed but ${pinned} is pinned. Fix: ${agentSdkFixText(root)}`,
    };
  }
  return { status: "pass", pinned, installed, detail: `Agent SDK ${installed} matches the pin` };
}

// Days after which a hand-maintained catalog is called stale. The upstream
// probe workflow runs weekly, so a catalog untouched for a quarter means the
// probe PRs are going unread. Mirrored in autonomy/loki:cmd_doctor.
const CATALOG_STALE_DAYS = 90;

export interface CatalogFreshness {
  status: "pass" | "warn";
  updated: string | null;
  age_days: number | null;
  detail: string;
}

// Age of providers/model_catalog.json from its own "updated" field. Local read
// only -- no network, ever. Honours LOKI_MODEL_CATALOG so tests (and operators
// with a vendored catalog) can point it elsewhere, matching providers/models.sh.
export function describeCatalogFreshness(): CatalogFreshness {
  const path = process.env["LOKI_MODEL_CATALOG"] || resolve(REPO_ROOT, "providers/model_catalog.json");
  let updated: string;
  let ageDays: number;
  try {
    updated = JSON.parse(readFileSync(path, "utf-8"))["updated"];
    // Parse as UTC midnight on both sides so the day count never shifts with
    // the host timezone.
    const then = Date.parse(`${updated}T00:00:00Z`);
    const today = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(then)) throw new Error("bad date");
    ageDays = Math.round((today - then) / 86_400_000);
  } catch {
    return {
      status: "warn",
      updated: null,
      age_days: null,
      detail: 'Catalog unreadable or missing an ISO "updated" date -- cannot determine age',
    };
  }
  return ageDays > CATALOG_STALE_DAYS
    ? {
        status: "warn",
        updated,
        age_days: ageDays,
        detail: `Last updated ${updated} (${ageDays} days ago) -- may be missing newer models`,
      }
    : { status: "pass", updated, age_days: ageDays, detail: `Last updated ${updated} (${ageDays} days ago)` };
}

// Capability drift: the catalog's thinking types and effort levels against what
// the API reports for the same model (GET /v1/models/{id}, models.retrieve).
// Only the API-expressible thinking types are compared; the catalog also records
// loki-side states ("disabled", "between_tools") the API does not list.
const API_THINKING_TYPES = ["adaptive", "enabled"];

export interface ModelCapabilities {
  effort: string[];
  thinking: string[];
}

export interface CapabilityMismatch {
  id: string;
  detail: string;
}

export type ModelsRetrieve = (id: string, apiKey: string) => Promise<ModelCapabilities | null>;

function supportedKeys(group: unknown): string[] | null {
  if (!group || typeof group !== "object" || Array.isArray(group)) return null;
  const { supported, ...options } = group as Record<string, unknown>;
  if (supported === false) return [];
  const entries = Object.entries(options);
  if (!entries.length || entries.some(([, v]) => typeof (v as { supported?: unknown } | null)?.supported !== "boolean")) return null;
  return entries.filter(([, v]) => (v as { supported: boolean }).supported).map(([k]) => k);
}

/** Missing capability data cannot verify an empty catalog list. */
export function parseModelCapabilities(body: unknown): ModelCapabilities | null {
  const caps = (body as { capabilities?: Record<string, unknown> } | null)?.capabilities;
  if (!caps || typeof caps !== "object") return null;
  const effort = supportedKeys(caps["effort"]);
  const thinking = caps["thinking"] as { supported?: unknown; types?: unknown } | undefined;
  const types = thinking?.supported === false ? [] : supportedKeys(thinking?.types);
  return effort && types ? { effort, thinking: types } : null;
}

export async function fetchModelCapabilities(id: string, apiKey: string): Promise<ModelCapabilities | null> {
  const own = (process.env["ANTHROPIC_BASE_URL"] ?? "").trim().replace(/\/+$/, "");
  if (!own && process.env["LOKI_AIRGAP"] === "true") return null; // the key goes to the address the sessions use, and nowhere outside without a network
  const res = await fetch(`${own || "https://api.anthropic.com"}/v1/models/${encodeURIComponent(id)}`, {
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  return parseModelCapabilities(await res.json());
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** Pure comparison of one catalog entry against the API capabilities. Empty when they agree. */
export function compareModelCapabilities(
  entry: { id: string; thinking?: { types?: string[] }; effort?: { levels?: string[] } },
  api: ModelCapabilities,
): CapabilityMismatch[] {
  const out: CapabilityMismatch[] = [];
  const levels = entry.effort?.levels;
  if (Array.isArray(levels) && !sameSet(levels, api.effort)) {
    out.push({ id: entry.id, detail: `effort levels: catalog [${levels.join(", ")}], API [${api.effort.join(", ")}]` });
  }
  const types = entry.thinking?.types;
  if (Array.isArray(types)) {
    const cat = types.filter((t) => API_THINKING_TYPES.includes(t));
    const live = api.thinking.filter((t) => API_THINKING_TYPES.includes(t));
    if (!sameSet(cat, live)) {
      out.push({ id: entry.id, detail: `thinking types: catalog [${cat.join(", ")}], API [${live.join(", ")}]` });
    }
  }
  return out;
}

export interface CapabilityCheck {
  status: "pass" | "warn";
  /** A network comparison was attempted but no model could be compared. */
  unavailable?: boolean;
  detail: string;
  mismatches: CapabilityMismatch[];
}

/** Check every claude catalog id against models.retrieve. Never throws, never fails doctor: no key, offline or an error is a warn. */
export async function checkModelCapabilities(env: NodeJS.ProcessEnv = process.env, retrieve: ModelsRetrieve = fetchModelCapabilities): Promise<CapabilityCheck> {
  const apiKey = env["ANTHROPIC_API_KEY"]?.trim();
  if (!apiKey) return { status: "warn", detail: "Skipped model comparison because ANTHROPIC_API_KEY is unset", mismatches: [] };
  let models: Array<{ id: string; thinking?: { types?: string[] }; effort?: { levels?: string[] } }>;
  try {
    const path = env["LOKI_MODEL_CATALOG"] || resolve(REPO_ROOT, "providers/model_catalog.json");
    models = JSON.parse(readFileSync(path, "utf-8")).providers?.claude?.models;
    if (!Array.isArray(models)) throw new Error("no claude models");
    if (!models.length) return { status: "warn", detail: "Skipped model comparison because the Claude catalog is empty", mismatches: [] };
  } catch {
    return { status: "warn", detail: "Catalog unreadable, cannot compare capabilities", mismatches: [] };
  }
  const mismatches: CapabilityMismatch[] = [];
  let compared = 0, attempted = 0;
  await Promise.all(models.map(async (m) => {
    try {
      if (typeof m?.id !== "string" || !m.id.trim() || (!Array.isArray(m.effort?.levels) && !Array.isArray(m.thinking?.types))) return;
      attempted++;
      const api = await retrieve(m.id, apiKey);
      if (!api) return;
      mismatches.push(...compareModelCapabilities(m, api));
      compared++;
    } catch { /* An unavailable model contributes no comparison. */ }
  }));
  if (compared < models.length || mismatches.length) {
    const detail = [`Compared ${compared} of ${models.length} models.`];
    if (compared < models.length) detail.push(`Capability data unavailable for ${models.length - compared}.`);
    if (mismatches.length) detail.push(`Capability mismatch on ${new Set(mismatches.map((x) => x.id)).size} model(s).`);
    return { status: "warn", detail: detail.join(" "), mismatches, unavailable: attempted === models.length && compared === 0 };
  }
  return { status: "pass", detail: `Catalog matches models.retrieve for ${models.length} model(s)`, mismatches };
}

async function requirementsSection(): Promise<RequirementsReport & { first_task_ready: boolean }> {
  const rep = await evaluateRequirements();
  return { ...rep, first_task_ready: firstTaskReady(rep) };
}

/** What a run on the agent LOKI_PROVIDER names needs on this machine, when that agent is in the sandbox image and not on PATH: its API key, or
 *  for Loki's own loop a model it can reach. null for any other provider. The container itself is checked when a run starts. */
export function imageAgentCheck(env: NodeJS.ProcessEnv = process.env): { ok: boolean; detail: string } | null {
  const provider = env["LOKI_PROVIDER"] ?? "";
  if (provider === LOOP_PROVIDER) {
    const id = loopModel(env), to = loopTarget(id, env);
    if ("why" in to) return { ok: false, detail: `Loki's own loop has no model to run on: ${to.why}` };
    return { ok: true, detail: `Loki's own loop runs in Loki's sandbox image on ${id}, at ${URL.canParse(to.url) ? new URL(to.url).host : to.url}, ${to.keyName ? `with the key in ${to.keyName}` : "with no key"}` };
  }
  if (!isProtocolProvider(provider)) return null;
  const key = protocolKeyName(provider, env);
  return key ? { ok: true, detail: `${provider} runs in Loki's sandbox image, with the key in ${key}` } : { ok: false, detail: `No API key for ${provider}. Fix: export ${PROTOCOL_KEYS[provider][0]}` };
}

/** The "Container runtime" failure when the agent a run would use works only in a container and none can start here, else null. That agent is the one
 *  LOKI_PROVIDER names, or opencode when it is the only one found. */
export function containerRuntimeRow(rows: readonly ToolCheck[], env: NodeJS.ProcessEnv = process.env, problem: (e: NodeJS.ProcessEnv) => string | null = containerRuntimeProblem): string | null {
  const has = (cmd: string): boolean => rows.some((c) => c.command === cmd && c.found && c.problem !== "failed");
  const provider = env["LOKI_PROVIDER"] || (has("opencode") && !has("claude") && !claudeSdkReady(env) ? "opencode" : "claude");
  if (provider !== "opencode" && provider !== LOOP_PROVIDER && !isProtocolProvider(provider)) return null;
  const why = problem(env);
  return why === null ? null : `${provider} sessions run only in a container, but ${why}`;
}

/** The one check "Numbers agree": this machine's runs against the Hub's (loki-ts/src/drift/check.ts). Null when no Hub is set or reachable, so a person with no Hub sees no row. A difference is a warning, never a failure. */
export const NUMBERS_CAP_MS = 8000;
export async function numbersCheck(env: NodeJS.ProcessEnv = process.env, repoDir: string = process.cwd()): Promise<{ status: Status; say: string; report: import("../drift/check.ts").DriftReport } | null> {
  try {
    const d = await import("../drift/check.ts");
    const hub = await d.hubOf(env);
    if (!hub) return null;
    const report = await Promise.race([d.checkLocal(repoDir, hub, { env, kit: await d.loadKit() }), new Promise<null>((r) => setTimeout(() => r(null), NUMBERS_CAP_MS).unref())]);
    if (!report) return { status: "warn", say: "Not checked in time", report: { checked_at: new Date().toISOString(), compared: 0, not_compared: 1, differences: [], say: "Not checked in time" } };
    return { status: report.differences.length === 0 && report.say !== "Not compared" ? "pass" : "warn", say: report.say, report };
  } catch { return null; }
}

// ---------- The agents on this machine ----------------------------------------
/** One agent Loki can drive. Read from PATH and the adapter tables: no agent is started. Advisory, so it is in no tally. */
export type AgentRow = { name: string; program: string | null; on_path: boolean | null; chosen: string; cannot: string[] };

async function agentCannot(name: ProviderName): Promise<string[]> {
  // Claude Code is the full path; asking its command line for capabilities would start it.
  if (name === "claude") return [];
  const caps = isProtocolProvider(name) ? protocolAdapter(PROTOCOL_AGENTS[name]).capabilities() : name === "opencode" ? opencodeAdapter().capabilities() : loopAdapter().capabilities();
  const out = ["run outside a container"];
  if (!caps.mcp) out.push("use MCP servers");
  if (!caps.subagents) out.push("start subagents");
  if (!caps.structuredOutput) out.push("give structured output");
  if (isProtocolProvider(name)) {
    const def = PROTOCOL_AGENTS[name];
    out.push("use its own login (an API key only)");
    if (def.usageGap) out.push(`report all usage (${def.usageGap})`);
    if (def.keyInside) out.push("keep the key outside its session");
  }
  return out;
}

export async function agentRows(onPath: (cmd: string) => Promise<string | null> = commandExists): Promise<AgentRow[]> {
  return Promise.all(
    [...PROVIDERS, ...IMAGE_PROVIDERS].map(async (name) => {
      // Loki's own loop has no agent program, and `loki` on PATH is this command itself.
      const program = name === LOOP_PROVIDER ? null : isProtocolProvider(name) ? PROTOCOL_AGENTS[name].command("")[0]! : name;
      const chosen = name === "claude" ? "the default, or --provider claude"
        : name === "opencode" ? "--provider opencode, or picked when Claude Code is not on PATH"
        : name === LOOP_PROVIDER ? "only when named: --provider loki --model <id>; runs from the sandbox image"
        : `only when named: --provider ${name}; runs from the sandbox image, not from this machine's PATH`;
      return { name, program, on_path: program === null ? null : (await onPath(program)) !== null, chosen, cannot: await agentCannot(name) };
    }),
  );
}

export function renderAgentRows(rows: AgentRow[]): string {
  const lines = rows.map((r) => {
    const found = r.program === null ? "no program needed" : `${r.program} ${r.on_path ? "found" : "not found"} on PATH`;
    const cannot = r.cannot.length ? `\n          cannot: ${r.cannot.join("; ")}` : "";
    return `  ${DIM}  --  ${NC}  ${r.name}: ${found}\n          chosen: ${r.chosen}${cannot}`;
  });
  return `${CYAN}Agents Loki can drive:${NC}\n${lines.join("\n")}\n\n`;
}

// ---------- Checks both outputs count ------------------------------------------
// The text report and --json call these, so neither can pass what the other fails.

/** Claude Code's sign-in, asked only when no ANTHROPIC_API_KEY is set. One retry on an inconclusive answer, then an explicit unknown. */
function claudeLoginRow(env: NodeJS.ProcessEnv = process.env): ClaudeLoginResult {
  let ans = claudeAuthStatusAnswer();
  if (ans.loggedIn === "") ans = claudeAuthStatusAnswer();
  return evaluateClaudeLogin(ans.loggedIn, claudeSignInNote(ans, env));
}

/** No provider CLI that runs: says whether none is there or one is there and broken. */
function noProvider(rows: readonly ToolCheck[]): { line: string; install: string; blocker: string } {
  const broken = PROVIDERS.find((p) => rows.some((c) => c.command === p && c.problem === "failed"));
  const install = PROVIDER_INSTALL[broken ?? "claude"] ?? requirementFix("claude") ?? "npm install -g @anthropic-ai/claude-code";
  return broken
    ? { line: "No AI provider CLI answers --version -- at least one must run", install, blocker: `No AI provider CLI that runs. Fix: reinstall ${broken} (${install})` }
    : { line: "No AI provider CLI installed -- at least one is required", install, blocker: `No AI provider CLI. Fix: ${install}` };
}

/** A-123: an explicit LOKI_PROVIDER names the CLI a build will launch. null when that CLI is fine or none is named. */
async function selectedProviderProblem(rows: readonly ToolCheck[], sdkOnly: boolean): Promise<{ say: string; blocker: string } | null> {
  const id = process.env["LOKI_PROVIDER"] ?? "";
  if (id === "" || (id === "claude" && sdkOnly)) return null;
  const broken = rows.some((c) => c.command === id && c.problem === "failed");
  if (!broken && (await commandExists(id)) !== null) return null;
  const install = PROVIDER_INSTALL[id] ?? `install ${id}, or unset LOKI_PROVIDER`;
  const what = broken ? "CLI does not answer --version" : "CLI not found";
  return { say: `Selected provider '${id}' ${what}`, blocker: `Selected provider ${id} ${what}. Fix: ${broken ? `reinstall it (${install})` : install}` };
}

const QUALITY_DETECTORS = ["detect-test-mutations", "detect-mock-problems", "detect-semantic-test-problems", "detect-invariant-violations"];
function missingDetectors(): string[] {
  return QUALITY_DETECTORS.filter((det) => !existsSync(resolve(REPO_ROOT, "tests", `${det}.sh`))).map((det) => `${det}.sh`);
}

/** The loki installs on PATH: the one that runs and the others. Compared by realpath so two entries for one install do not count. null with no loki on PATH. */
function lokiInstalls(): { running: string; others: string[] } | null {
  const resolveReal = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const isExec = (p: string): boolean => {
    try {
      accessSync(p, fsConstants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const pathDirs = (process.env["PATH"] ?? "").split(":").filter((d) => d !== "");
  const firstOnPath = pathDirs.map((d) => `${d}/loki`).find(isExec);
  if (firstOnPath === undefined) return null;
  const running = resolveReal(firstOnPath);
  const seen = new Set<string>();
  const others: string[] = [];
  for (const d of pathDirs) {
    const cand = `${d}/loki`;
    if (!isExec(cand)) continue;
    const real = resolveReal(cand);
    if (seen.has(real)) continue;
    seen.add(real);
    if (real === running) continue;
    const pj = resolve(real, "..", "..", "package.json");
    let ver = "";
    try {
      ver = String((JSON.parse(readFileSync(pj, "utf8")) as { version?: unknown }).version ?? "");
    } catch {
      ver = "";
    }
    if (ver === "") continue;
    others.push(`${ver} at ${d}/loki`);
  }
  return { running, others };
}

export async function buildDoctorJson(fixes?: FixResult): Promise<DoctorJson> {
  const rows = await runAllToolChecks();
  // Strip the displayName field for JSON output -- bash JSON has bare names.
  const checks: ToolCheck[] = rows.map(({ displayName: _displayName, ...rest }) => rest);
  const numbers = await numbersCheck();
  if (numbers) checks.push({ name: "Numbers agree", command: "numbers", found: true, version: numbers.say, required: "optional", min_version: null, status: numbers.status, path: null });
  const disk = checkDisk();
  const [sentrux, memory, requirements] = await Promise.all([
    checkSentrux(),
    checkMemoryHealth(),
    requirementsSection(),
  ]);

  // AGGREGATE PROVIDER CHECK, mirroring autonomy/loki:cmd_doctor_json. Each
  // provider CLI is individually optional -- Claude or opencode
  // -- so none can be marked required on its own. Having NONE is a blocker,
  // and the text path on both routes reports it as one.
  //
  // Without this, --json reported zero failures and ok true on a host that
  // cannot run a build, disagreeing with the same command's own exit code.
  const anyProviderFound = PROVIDERS.some(
    (p) => checks.some((c) => c.command === p && c.found && c.problem !== "failed"),
  );
  const sdkReady = !anyProviderFound && claudeSdkReady(process.env); // L034: same pass the text path prints for the bundled SDK
  const inImage = imageAgentCheck();
  const aiProvider: AiProviderCheck = inImage ? { found: inImage.ok, status: inImage.ok ? "pass" : "fail", required: "required", detail: inImage.detail } : {
    found: anyProviderFound,
    status: anyProviderFound || sdkReady ? "pass" : "fail",
    required: "required",
    detail: anyProviderFound
      ? null
      : sdkReady
        ? 'Bundled Claude Agent SDK is usable: loki "<goal>" needs no separate CLI'
        : noProvider(checks).blocker,
  };

  // Rows the text path counts that are not tool rows. Each is listed in `checks` only when it fails or warns.
  const addRow = (name: string, command: string, status: Status, say: string | null, required: Severity = "required"): void => {
    checks.push({ name, command, found: say !== null, version: say, required, min_version: null, status, path: null });
  };
  const claudeRow = checks.find((c) => c.command === "claude");
  // CLAUDE CLI MINIMUM (P12-24): same single fail row the text path counts.
  const belowMin = !!claudeRow?.found && evaluateClaudeCliCompat(claudeRow.version, loadClaudeCliRange()) === "below_min";
  if (!belowMin && aiProvider.status !== "fail" && !checks.some((c) => c.status === "fail")) {
    const selected = inImage ? null : await selectedProviderProblem(checks, sdkReady);
    if (selected) addRow("Selected provider", "provider", "fail", selected.say);
  }
  if (claudeRow?.found && !process.env["ANTHROPIC_API_KEY"]) {
    const login = claudeLoginRow();
    if (login.status !== "pass") addRow("Claude sign-in", "claude-auth", login.status, login.line);
  }
  const noRuntime = containerRuntimeRow(checks);
  if (noRuntime) addRow("Container runtime", "docker", "fail", noRuntime);
  if (missingDetectors().length > 0) addRow("Quality-gate detectors", "detectors", "fail", null);
  const installs = lokiInstalls();
  if (installs && installs.others.length > 0) addRow("loki installs", "loki", "fail", `Multiple loki installs on PATH: ${installs.others.join(", ")}`);

  const statuses: Status[] = checks.map((c) => c.status);
  for (const _ of fixes?.failed ?? []) statuses.push("fail");
  if (belowMin) statuses.push("fail");
  statuses.push(disk.status);
  statuses.push(aiProvider.status);

  const cloudAuth = evaluateCloudAuth(process.env);
  for (const r of cloudAuth) statuses.push(r.status);

  // SKILL LINK INTEGRITY, mirroring autonomy/loki:cmd_doctor_json. The text
  // path on both routes fails closed on a broken skill symlink, but --json
  // omitted skills entirely -- so a host with a dangling ~/.claude/skills/
  // loki-mode had text exit 1 while --json reported failed 0 and ok true.
  // Counted per entry, exactly as the text path tallies them.
  const skills = skillsForJson();
  for (const s of skills) statuses.push(s.status);

  return {
    loki_mode_version: getVersion(),
    checks,
    provider_availability: readProviderAvailability(),
    agents: await agentRows(),
    disk,
    ai_provider: aiProvider,
    provider_autodetected: providerAutodetected(checks),
    cloud_auth: cloudAuth,
    provider_auth: providerAuthRows(),
    skills,
    sentrux,
    memory,
    // Advisory only: deliberately excluded from the passed/failed/warnings
    // tally and from `ok`, so a stale catalog can never flip the exit code.
    model_catalog: describeCatalogFreshness(),
    agent_sdk: checkAgentSdkPin(),
    requirements,
    ...(fixes ? { fixes } : {}),
    summary: summarizeStatuses(statuses),
  };
}

// ---------- Text mode rendering ----------------------------------------------

// P9 (TEN-P9-FIX, TEN-P9-FIX-F1): every doctor spawn of a provider CLI gets the env a provider session gets, built by the
// same withholdGithubTokens the session uses (never a hand-built copy), so a channel added there is withheld here too.
// The operator opt-out (LOKI_ALLOW_AGENT_GITHUB_TOKEN=1) keeps the env untouched, as it does for the session. Warnings are
// dropped: the session prints its own, and a probe must not add stderr lines to doctor output. Never mutates its argument.
export function providerProbeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  withholdGithubTokens(out, () => {});
  return out;
}

// TEN-ADOPTION-34: opencode login state for preflight. opencode keeps varied keys/files, so it only warns, except an
// openrouter/<vendor>/<model> id with no OpenRouter credential source at all: opencode then fails with "Provider not found:
// openrouter" (verified, opencode 1.18.9), so preflight refuses before any spend. A config that cannot be read never refuses.
const PROVIDER_API_KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY"];
export function providerLoginIssue(provider: string, cli: string, env: Record<string, string | undefined>, repoDir?: string): { fatal?: string; warn?: string } | null {
  const home = env.HOME || homedir(); const key = (k: string) => !!env[k]?.trim();
  const authFile = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json");
  const model = (env.LOKI_OPENCODE_MODEL ?? "").trim();
  if (provider === "opencode" && model.startsWith("openrouter/") && !key("OPENROUTER_API_KEY")) {
    const src = opencodeProviderSource(env, home, authFile, "openrouter", repoDir);
    if (src === "none") return { fatal: `opencode model ${model} needs OpenRouter credentials; run: export OPENROUTER_API_KEY=<your key> (or opencode auth login, then pick OpenRouter, or define provider.openrouter in opencode.json)` };
    if (src === "unreadable") return { warn: `could not read every opencode config to confirm OpenRouter credentials for ${model}; continuing` };
    return null; // found: a login or config names openrouter
  }
  if (PROVIDER_API_KEY_VARS.some(key) || (provider === "opencode" && existsSync(authFile))) return null;
  return provider === "opencode" ? { warn: "no opencode login or API key found (set a provider API key such as OPENROUTER_API_KEY or ANTHROPIC_API_KEY, or run: opencode auth login); continuing" } : null;
}
/** Whether any place opencode reads credentials from names `providerId`: auth.json (a map keyed by provider id), or a config
 *  (OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG, the global and project opencode.json/.jsonc) defining provider.<id>. Only that key's
 *  presence is checked; the parsed text is dropped at once and no value is kept or printed. "unreadable": no source found, and
 *  at least one config exists that could not be parsed. */
export function opencodeProviderSource(env: Record<string, string | undefined>, home: string, authFile: string, providerId: string, repoDir?: string): "found" | "none" | "unreadable" {
  let unreadable = false;
  const has = (text: string, inProvider: boolean): boolean => {
    try { const j = JSON.parse(stripJsonc(text)) as Record<string, unknown> | null; const m = inProvider ? (j?.["provider"] as Record<string, unknown> | undefined) : j; return !!m && typeof m === "object" && providerId in m; }
    catch { unreadable = true; return false; }
  };
  const file = (p: string, inProvider: boolean): boolean => { if (!existsSync(p)) return false; try { return has(readFileSync(p, "utf8"), inProvider); } catch { unreadable = true; return false; } };
  if (file(authFile, false)) return "found";
  if (env.OPENCODE_CONFIG_CONTENT?.trim() && has(env.OPENCODE_CONFIG_CONTENT, true)) return "found";
  const cfgDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const configs = [env.OPENCODE_CONFIG?.trim() || "", join(cfgDir, "opencode.json"), join(cfgDir, "opencode.jsonc"), join(cfgDir, "config.json"),
    ...(repoDir ? [join(repoDir, "opencode.json"), join(repoDir, "opencode.jsonc"), join(repoDir, ".opencode", "opencode.json"), join(repoDir, ".opencode", "opencode.jsonc")] : [])].filter(Boolean);
  for (const c of configs) if (file(c, true)) return "found";
  return unreadable ? "unreadable" : "none";
}

// CW-14: which credential a provider would use, by NAME only (never a value). Zero spawns, zero network.
export type ProviderAuthRow = { provider: string; auth_path: string };
export function providerAuthPath(provider: string, env: Record<string, string | undefined>): string {
  if (provider === LOOP_PROVIDER) { // its one key is the one of the server its model is on; another key that happens to be set is never used
    const to = loopTarget(loopModel(env), env);
    return "why" in to || !to.keyName ? "none" : `api_key:${to.keyName}`;
  }
  const home = env.HOME || homedir(); const set = (k: string) => !!env[k]?.trim();
  const own = provider === "claude" ? ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] : isProtocolProvider(provider) ? PROTOCOL_KEYS[provider] : PROVIDER_API_KEY_VARS;
  const v = own.find(set); if (v) return `${v === "CLAUDE_CODE_OAUTH_TOKEN" ? "oauth_token" : "api_key"}:${v}`;
  if (provider === "opencode" && existsSync(join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json"))) return "cli_login:opencode";
  return provider === "claude" ? "cli_login:claude" : "none";
}
export function providerAuthRows(env: Record<string, string | undefined> = process.env): ProviderAuthRow[] {
  return PROVIDERS.map((provider) => ({ provider, auth_path: providerAuthPath(provider, env) }));
}

// v7.104.2 parity with bash doctor: the durable login signal is `claude auth
// status` (local, zero-network, ~0.2s, JSON with "loggedIn"), which recognizes
// BOTH the file-based AND the native/macOS-Keychain login (the native install
// writes NO ~/.claude/.credentials.json, so the file-only check above misses a
// genuine Keychain login). Returns "yes" | "no" | "" (unknown: older CLI / no
// parseable output -> caller reports UNKNOWN (warn), never a false
// fail). Kept byte-faithful with autonomy/loki's inline `claude auth status`
// parse so the bash and Bun doctor routes render the identical login line.
export type ClaudeAuthAnswer = { loggedIn: "yes" | "no" | ""; method: string; expiresAt: string };
// One read of the answer: the login plus the two fields the sign-in notice needs (never the email or organisation).
export function claudeAuthStatusAnswer(cli = "claude", env: NodeJS.ProcessEnv = process.env): ClaudeAuthAnswer {
  const none: ClaudeAuthAnswer = { loggedIn: "", method: "", expiresAt: "" };
  try {
    const r = spawnSync(cli, ["auth", "status"], {
      env: providerProbeEnv(env),
      encoding: "utf8",
      timeout: 5000,
    });
    const out = (r.stdout || "").trim();
    if (!out) return none;
    const parsed = JSON.parse(out);
    const method = typeof parsed?.authMethod === "string" ? parsed.authMethod : "";
    const expiresAt = typeof parsed?.loginExpiresAt === "string" ? parsed.loginExpiresAt : "";
    if (parsed?.loggedIn === true) return { loggedIn: "yes", method, expiresAt };
    if (parsed?.loggedIn === false) return { loggedIn: "no", method, expiresAt };
    return none;
  } catch {
    return none;
  }
}
export function claudeAuthStatusLoggedIn(cli = "claude", env: NodeJS.ProcessEnv = process.env): "yes" | "no" | "" {
  return claudeAuthStatusAnswer(cli, env).loggedIn;
}

// RM6: one plain line when the stored claude.ai sign-in ends within 24 hours, so a long run is not stopped by it after
// money is spent. Only the stored claude.ai login counts (an API key or token reported as the method prints nothing);
// a missing, empty or unparsable time prints nothing; LOKI_SIGNIN_WARN=0 turns it off. Never blocks, never prints identity.
export const SIGNIN_WARN_WINDOW_MS = 24 * 60 * 60 * 1000;
export function claudeSignInNote(a: Pick<ClaudeAuthAnswer, "loggedIn" | "method" | "expiresAt">, env: NodeJS.ProcessEnv = process.env, now = Date.now()): string {
  if (env["LOKI_SIGNIN_WARN"] === "0" || a.loggedIn !== "yes" || a.method !== "claude.ai" || !a.expiresAt) return "";
  const at = Date.parse(a.expiresAt);
  if (!Number.isFinite(at)) return "";
  const left = at - now;
  if (left > SIGNIN_WARN_WINDOW_MS) return "";
  const tail = "this run may stop before it finishes (run: claude auth login)";
  if (left <= 0) return `your Claude sign-in has ended; ${tail}`;
  const hours = Math.floor(left / 3600000);
  const span = hours < 1 ? "less than an hour" : `${hours} hour${hours === 1 ? "" : "s"}`;
  return `your Claude sign-in ends in ${span}; ${tail}`;
}

// R100-001: one answer to "can the first `loki start` run with no setup?". A provider counts when its CLI is installed
// and its login is confirmed by the probe the preflight already uses: claude via `claude auth status` (or an API key),
// opencode via its auth file, and either via a provider API key.
// providerLoginIssue returns null only when a login or key was found, so a warn-only result is not a login. repoDir is the
// project whose opencode.json the preflight also reads (the doctor runs in it).
export function providerAutodetected(checks: { command: string; found: boolean; path: string | null; problem?: VersionProblem }[], env: NodeJS.ProcessEnv = process.env, repoDir: string = process.cwd()): boolean {
  return PROVIDERS.some((p) => {
    const c = checks.find((x) => x.command === p);
    if (!c?.found || c.problem === "failed") return false;
    const cli = c.path ?? p;
    if (p === "claude") return !providerAuthPath(p, env).startsWith("cli_login") || claudeAuthStatusLoggedIn(cli, env) === "yes"; // the preflight condition: only claude's own key or token counts, else a confirmed login
    return providerLoginIssue(p, cli, env, repoDir) === null;
  });
}

// TEN-SPEED-05: back-to-back `loki start` runs reuse a SUCCESSFUL login probe
// for 10 minutes. Only "yes" is stored; "no" and "" always re-probe, so a
// logged-out state is never hidden. Keyed on the CLI path; a missing or
// corrupt file means probe.
export const CLAUDE_LOGIN_TTL_MS = 10 * 60 * 1000;
// Same probe and 10-minute reuse; the cache also keeps the method and sign-in end time of the one answer (RM6), never an identity.
export function claudeLoginProbeDetailed(cli: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): ClaudeAuthAnswer {
  const file = join(env.HOME || homedir(), ".loki", "claude-login-ok.json");
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c?.cli === cli && typeof c.at === "number" && now - c.at >= 0 && now - c.at < CLAUDE_LOGIN_TTL_MS) return { loggedIn: "yes", method: typeof c.method === "string" ? c.method : "", expiresAt: typeof c.expires === "string" ? c.expires : "" };
  } catch { /* no usable cache */ }
  let a = claudeAuthStatusAnswer(cli, env); if (a.loggedIn === "") a = claudeAuthStatusAnswer(cli, env); // one retry, as doctor does
  if (a.loggedIn === "yes") { try { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ cli, at: now, method: a.method, expires: a.expiresAt })); } catch { /* best effort */ } }
  return a;
}

// TEN-SPEED-08: same 10-minute reuse for the PR-run `gh auth status` probe.
// Only a passing probe is stored; a failed one always re-probes. Keyed on the
// resolved gh path; a missing or corrupt file means probe.
export async function ghAuthProbeCached(env: NodeJS.ProcessEnv, probe: () => Promise<boolean>, now = Date.now()): Promise<boolean> {
  const bin = "gh"; const gh = Bun.which(bin, { PATH: env.PATH ?? process.env.PATH ?? "" }) ?? bin; // lookup only, never a spawn
  const host = (env.GH_HOST ?? "").trim().toLowerCase().replace(/[^a-z0-9.-]/g, "_"), file = join(env.HOME || homedir(), ".loki", host === "" || host === "github.com" ? "gh-auth-ok.json" : `gh-auth-ok-${host}.json`); // #996: one answer per server
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c?.gh === gh && typeof c.at === "number" && now - c.at >= 0 && now - c.at < CLAUDE_LOGIN_TTL_MS) return true;
  } catch { /* no usable cache */ }
  const ok = await probe();
  if (ok) { try { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ gh, at: now })); } catch { /* best effort */ } }
  return ok;
}

export type ClaudeLoginResult = {
  status: Status;
  line: string;
  fix: string | null;
  blocker: string | null;
};

// Pure mapping from the `claude auth status` answer to one counted row. An
// inconclusive probe ("") is UNKNOWN and always a warning, so a probe that
// times out can neither flip the failure count nor be hidden from it.
export function evaluateClaudeLogin(loggedIn: "yes" | "no" | "", signInNote = ""): ClaudeLoginResult {
  if (loggedIn === "yes" && signInNote) {
    return { status: "warn", line: `Claude CLI is logged in, but ${signInNote}`, fix: null, blocker: null };
  }
  if (loggedIn === "yes") {
    return { status: "pass", line: "Claude CLI is logged in (subscription/OAuth login)", fix: null, blocker: null };
  }
  if (loggedIn === "no") {
    return {
      status: "fail",
      line: "Claude CLI is NOT logged in -- a build would stall instead of running",
      fix: "Fix: claude auth login   (or set ANTHROPIC_API_KEY)",
      blocker: "Claude CLI is not logged in. Fix: claude auth login (or set ANTHROPIC_API_KEY)",
    };
  }
  return {
    status: "warn",
    line: "Claude login state UNKNOWN (claude auth status gave no answer); re-run to check",
    fix: null,
    blocker: null,
  };
}

export type CloudAuthRow = { platform: string; status: Status; line: string };

// Cloud-hosted Claude (CLAUDE_CODE_USE_*): one row per configured platform naming
// the region/credential/workspace vars it still lacks. Presence only; never echoes values.
const CLOUD_AUTH_PLATFORMS: Array<{ flag: string; platform: string; keyless: string; needs: Array<{ label: string; anyOf: string[] }> }> = [
  { flag: "CLAUDE_CODE_USE_BEDROCK", platform: "Bedrock", keyless: "an instance or task role, SSO or web identity", needs: [
    { label: "AWS_REGION", anyOf: ["AWS_REGION", "AWS_DEFAULT_REGION"] },
    { label: "AWS credentials (AWS_PROFILE, AWS_ACCESS_KEY_ID or AWS_BEARER_TOKEN_BEDROCK)", anyOf: ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"] },
  ] },
  { flag: "CLAUDE_CODE_USE_VERTEX", platform: "Vertex AI", keyless: "gcloud ADC or an attached service account", needs: [
    { label: "CLOUD_ML_REGION", anyOf: ["CLOUD_ML_REGION"] },
    { label: "ANTHROPIC_VERTEX_PROJECT_ID", anyOf: ["ANTHROPIC_VERTEX_PROJECT_ID"] },
    { label: "Google credentials (GOOGLE_APPLICATION_CREDENTIALS)", anyOf: ["GOOGLE_APPLICATION_CREDENTIALS"] },
  ] },
  { flag: "CLAUDE_CODE_USE_FOUNDRY", platform: "Foundry", keyless: "Entra ID", needs: [
    { label: "ANTHROPIC_FOUNDRY_RESOURCE", anyOf: ["ANTHROPIC_FOUNDRY_RESOURCE", "ANTHROPIC_FOUNDRY_BASE_URL"] },
    { label: "ANTHROPIC_FOUNDRY_API_KEY", anyOf: ["ANTHROPIC_FOUNDRY_API_KEY"] },
  ] },
];
export const CLOUD_KEY_HYGIENE = "Prefer a dedicated service-account key with an expiration date over a personal long-lived key; rotate it before it expires";

export function evaluateCloudAuth(env: NodeJS.ProcessEnv): CloudAuthRow[] {
  return CLOUD_AUTH_PLATFORMS.filter((p) => env[p.flag] === "1" || env[p.flag] === "true").map((p) => {
    const missing = p.needs.filter((n) => !n.anyOf.some((k) => env[k])).map((n) => n.label);
    return missing.length === 0
      ? { platform: p.platform, status: "pass" as Status, line: `${p.platform} (${p.flag}) region and credentials are set` }
      : { platform: p.platform, status: "warn" as Status, line: `${p.platform} (${p.flag}) is enabled but ${missing.join(", ")} not set (this check cannot see ${p.keyless}; ignore if you use that)` };
  });
}

function badge(status: Status): string {
  switch (status) {
    case "pass":
      return `${GREEN}PASS${NC}`;
    case "fail":
      return `${RED}FAIL${NC}`;
    case "warn":
      return `${YELLOW}WARN${NC}`;
  }
}

function formatToolLine(c: ToolRow): string {
  const ver = c.version ? ` (v${c.version})` : "";
  // Text-mode label uses the bash-style display name (with `(>= MIN)` suffix).
  const label = c.displayName;
  if (!c.found) {
    if (c.required === "optional") return `  ${DIM}  --  ${NC}  ${label} - not found (optional)`;
    return `  ${badge(c.status)}  ${label} - ${c.required === "required" ? "not found" : "not found (recommended)"}`;
  }
  if (c.problem === "timeout") return `  ${badge(c.status)}  ${label} - did not answer --version in time, version unknown`;
  if (c.problem) return `  ${badge(c.status)}  ${label} - found, but did not answer --version (broken install: reinstall it)`;
  if (c.min_version && c.version && cmpVersion(c.version, c.min_version, 2) < 0) {
    const tag = c.required === "required" ? "requires" : "recommended";
    return `  ${badge(c.status)}  ${label}${ver} - ${tag} >= ${c.min_version}`;
  }
  return `  ${badge(c.status)}  ${label}${ver}`;
}

// blockers carries WHY each required check failed, not just how many did.
// The former bash doctor named them; this route only counted, so its
// trailer could say "some prerequisites are missing" without saying which --
// the exact dead end a first-run user hits.
export type Tally = {
  results: Status[];
  blockers: string[];
  readonly pass: number;
  readonly fail: number;
  readonly warn: number;
};

// The ONE counting mechanism (FC-DOCTOR-COUNT): every summary, text or JSON,
// is derived from a list of per-check statuses. No counter is kept apart from
// the list, so a count cannot disagree with the rows that were recorded.
export function summarizeStatuses(list: readonly Status[]): {
  passed: number;
  failed: number;
  warnings: number;
  ok: boolean;
} {
  let passed = 0;
  let failed = 0;
  let warnings = 0;
  for (const s of list) {
    if (s === "pass") passed++;
    else if (s === "fail") failed++;
    else warnings++;
  }
  return { passed, failed, warnings, ok: failed === 0 };
}

export function makeTally(): Tally {
  const results: Status[] = [];
  return {
    results,
    blockers: [],
    get pass() {
      return summarizeStatuses(results).passed;
    },
    get fail() {
      return summarizeStatuses(results).failed;
    },
    get warn() {
      return summarizeStatuses(results).warnings;
    },
  };
}

export function bump(t: Tally, s: Status): void {
  t.results.push(s);
}

function printHelp(): void {
  process.stdout.write(`${BOLD}loki doctor${NC} - Check system prerequisites\n\n`);
  process.stdout.write(`Usage: loki doctor [--json] [--quiet] [--fix [--yes]] [--requirements] [--numbers] [--fetch-agent] [--airgap] [--cluster] [--repo [--round-trip] [--name-host <system>]] [--parts [<id> [--test | --off | --on]]] [--model <name or address> [--yes-stand-in]]\n\n`);
  process.stdout.write(`Options:\n`);
  process.stdout.write(`  --json    Output machine-readable JSON (includes requirements grouped by execution path)\n`);
  process.stdout.write(`  --quiet   Text mode: print only FAIL and WARN rows plus the Summary footer (also -q); exit code and --json unchanged\n`);
  process.stdout.write(`  --numbers Compare this machine's runs with the Hub's and list every difference (both values, both places, how to mend it)\n`);
  process.stdout.write(`  --requirements  Print requirements per execution path (required or optional, present or missing, one-line fix)\n`);
  process.stdout.write(`  --fetch-agent  Download the Claude Agent SDK and its platform binary now (about 400 MB, once; the API-key path otherwise does it on first use)\n`);
  process.stdout.write(`  --fix     Apply safe fixes (dirs, config defaults); on a TTY offer the claude install and login (y/N); print commands for the rest\n`);
  process.stdout.write(`  --yes     With --fix: run the claude install and login without asking (also -y)\n`);
  // --airgap never reaches this handler: bin/loki routes it to the bash audit.
  process.stdout.write(`  --repo    Print the repo profile (.loki/state/repo-profile.json): discovered\n`);
  process.stdout.write(`            test/lint/typecheck/build commands, the baseline test run and a\n`);
  process.stdout.write(`            readiness score. Builds the profile if absent; with --fix, refreshes it\n`);
  process.stdout.write(`  --round-trip  With --repo: make one tiny provider call (opt-in, may cost a few tokens) and\n`);
  process.stdout.write(`            record the result in .loki/state/readiness.jsonl. Off by default\n`);
  process.stdout.write(`  --name-host <system>  With --repo: say which system this repository's host runs (${OTHER_HOSTS.map((h) => h.system).join(" or ")}); kept in code-hosts.json under the Loki home\n`);
  process.stdout.write(`  --parts   List every replaceable part with what it may do, what it cannot, where its key lives and its mark.\n`);
  process.stdout.write(`            With an id: --test runs its checks, --off removes it, --on puts it back (add --json for JSON)\n`);
  process.stdout.write(`  --model <name or address>  Say what a model endpoint can do: what it serves, whether it makes a tool call, whether it reports use numbers\n`);
  process.stdout.write(`  --yes-stand-in             With --model: say yes (in the running Hub, else on this machine) to a stand-in model on that endpoint's host taking over when the model before it stops\n`);
  process.stdout.write(`  --airgap  Audit network egress: model inference, telemetry and the\n`);
  process.stdout.write(`            update check, REQUIRED or optional, and how to disable\n`);
  process.stdout.write(`            each. Exits non-zero while a required egress remains.\n\n`);
  process.stdout.write(`Checks: node, python3, jq, git, curl, bash version,\n`);
  process.stdout.write(`        claude/opencode CLIs, and disk space.\n`);
}

// Adoption signal: which CLASS of dependency stopped this first run. Mapped to a
// bounded enum here (never the blocker text, so no path or version can leak) and
// emitted through the shared bash helper (autonomy/telemetry.sh), which honors
// every opt-out. Detached and best-effort: it must never delay or fail doctor.
function emitFirstRunBlocked(blockers: string): void {
  let key = "other";
  if (blockers.includes("No AI provider CLI")) key = "no_provider";
  else if (blockers.includes(": node --version failed") || blockers.includes("Node.js is not installed") || blockers.includes("Node.js must be")) key = "node";
  else if (blockers.includes("git is not installed") || blockers.includes(": git --version failed")) key = "git";
  else if (blockers.includes("curl is not installed") || blockers.includes(": curl --version failed")) key = "curl";
  else if (blockers.includes("Free up disk")) key = "disk";
  else if (blockers.includes("broken symlink")) key = "skill_symlink";
  emitFunnel("first_run_blocked", key);
}

async function runText(fixes?: FixResult): Promise<number> {
  process.stdout.write(`${BOLD}Loki Mode Doctor${NC}\n\n`);
  process.stdout.write(`Checking system prerequisites...\n\n`);

  const tally: Tally = makeTally();
  const allChecks = await runAllToolChecks();
  const byCmd = new Map(allChecks.map((c) => [c.command, c]));

  // Required section
  process.stdout.write(`${CYAN}Required:${NC}\n`);
  for (const cmd of ["node", "git", "curl", "bun"]) {
    const c = byCmd.get(cmd)!;
    process.stdout.write(formatToolLine(c) + "\n");
    bump(tally, c.status);
    // Blocker wording is carried over from the former bash doctor's
    // _doctor_block calls (removed from autonomy/loki).
    if (c.status === "fail") {
      if (c.problem) {
        tally.blockers.push(`${c.name} does not run: ${cmd} --version failed. Fix: ${cmd === "bun" ? BUN_FIX : `reinstall ${cmd}`}`);
      } else if (!c.found) {
        tally.blockers.push(`${c.name} is not installed${cmd === "bun" ? `. Fix: ${BUN_FIX}` : ""}`);
      } else if (c.min_version) {
        tally.blockers.push(`${c.name} must be >= ${c.min_version}${cmd === "bun" ? `. Fix: ${BUN_FIX}` : ""}`);
      }
    }
  }
  process.stdout.write(`\n`);

  // AI Providers
  process.stdout.write(`${CYAN}AI Providers:${NC}\n`);
  const providerCmds = [...PROVIDERS];
  // Per-provider install hint, carried over from the former bash doctor's
  // doctor_provider_install_cmd (removed from autonomy/loki), which wrote it to
  // STDERR. It stays on STDERR here, so a stdout-only capture of doctor does
  // not change with the set of installed providers. The user still sees the
  // hint (stderr is shown on a real terminal).
  const providerInstall = PROVIDER_INSTALL;
  let anyProvider = false;
  let sdkOnly = false;
  for (const cmd of providerCmds) {
    const c = byCmd.get(cmd)!;
    process.stdout.write(formatToolLine(c) + "\n");
    if (!c.found && providerInstall[cmd]) {
      process.stderr.write(`         ${YELLOW}Install: ${providerInstall[cmd]}${NC}\n`);
    }
    if (c.problem === "failed" && providerInstall[cmd]) {
      process.stdout.write(`         ${YELLOW}Fix: reinstall it (${providerInstall[cmd]})${NC}\n`);
    }
    bump(tally, c.status);
    if (c.found && c.problem !== "failed") anyProvider = true;
    if (cmd === "claude" && c.found) {
      const range = loadClaudeCliRange();
      const ver = c.version;
      const compat = evaluateClaudeCliCompat(ver, range);
      if (compat === "below_min") {
        process.stdout.write(
          `  ${badge("fail")}  Claude CLI ${ver} is older than the minimum ${range?.min_version}\n`,
        );
        process.stdout.write(`         ${YELLOW}Fix: npm install -g @anthropic-ai/claude-code${NC}\n`);
        bump(tally, "fail");
        tally.blockers.push(`claude CLI must be >= ${range?.min_version} (found ${ver})`);
      }
    }
  }
  const inImage = imageAgentCheck();
  if (inImage) {
    process.stdout.write(`  ${badge(inImage.ok ? "pass" : "fail")}  ${inImage.detail}\n`);
    bump(tally, inImage.ok ? "pass" : "fail");
    if (!inImage.ok) tally.blockers.push(inImage.detail);
  }
  const noRuntime = containerRuntimeRow(allChecks);
  if (noRuntime) {
    process.stdout.write(`  ${badge("fail")}  ${noRuntime}\n`);
    bump(tally, "fail");
    tally.blockers.push(noRuntime);
  }
  if (!anyProvider && !inImage) {
    // The bundled Claude Agent SDK runs the main loop with no separate CLI, but
    // only when genuinely usable (binary extracted + credentials + SDK loop
    // active). Parity by construction: rather than reimplement that predicate in
    // TypeScript (a second copy would drift), shell out to the SAME shared
    // helper autonomy/loki sources. Fails closed: a missing helper, a
    // spawn error, or any non-zero status all keep today's blocker verbatim.
    let sdkUsable = claudeSdkReady(process.env); // L034: loki "<goal>" runs on the bundled SDK with only a key
    const sdkOfferScript = resolve(REPO_ROOT, "autonomy/provider-offer.sh");
    if (!sdkUsable && existsSync(sdkOfferScript)) {
      const probe = helperSpawn("bash", [sdkOfferScript, "detect-sdk"], { stdio: "ignore" });
      sdkUsable = probe.status === 0;
    }
    if (sdkUsable) {
      sdkOnly = true;
      process.stdout.write(
        `  ${badge("pass")}  Bundled Claude Agent SDK is usable -- loki "<goal>" needs no separate CLI\n`,
      );
      bump(tally, "pass");
    } else {
      const none = noProvider(allChecks);
      process.stdout.write(
        `  ${badge("fail")}  ${none.line}\n`,
      );
      process.stdout.write(
        `         ${YELLOW}Install: ${none.install}${NC}\n`,
      );
      bump(tally, "fail");
      tally.blockers.push(none.blocker);
      // v7.29.0: consent-gated install offer. Parity by construction: rather than
      // re-implementing the prompt copy in TypeScript (which would drift from the
      // bash callers of the same copy), invoke the single shared helper autonomy/provider-offer.sh
      // via child_process with inherited stdio. The helper's "report" mode is a
      // no-op on non-TTY/CI, so doctor's non-interactive and --json output stay
      // byte-identical (this is the only path; --json never reaches runText).
      // Guarded on stdout being a TTY so we never spawn bash in piped/CI doctor.
      if (process.stdout.isTTY) {
        const offerScript = resolve(REPO_ROOT, "autonomy/provider-offer.sh");
        if (existsSync(offerScript)) {
          spawnSync("bash", [offerScript, "report"], { env: tokenFreeEnv(), stdio: "inherit" });
        }
      }
    }
  }
  process.stdout.write(`\n`);

  // A-123: an EXPLICIT LOKI_PROVIDER names the CLI a build will launch, so that
  // CLI is required even when another provider is installed. Carried over from
  // the former bash cmd_doctor. Bundled-SDK claude stays allowed.
  const selected = !inImage && tally.fail === 0 ? await selectedProviderProblem(allChecks, sdkOnly) : null;
  if (selected) {
    process.stdout.write(`  ${badge("fail")}  ${selected.say}\n`);
    bump(tally, "fail");
    tally.blockers.push(selected.blocker);
  }

  // Provider Availability. Rendered by the shared bash helper
  // (autonomy/provider-offer.sh). Empty string when loader.sh is
  // unavailable, in which case nothing (not even the blank line) is printed.
  const availability = renderProviderAvailability();
  if (availability) {
    process.stdout.write(availability);
    process.stdout.write(`\n`);
  }

  process.stdout.write(renderAgentRows(await agentRows()));
  // API Keys (presence only -- never echo values)
  process.stdout.write(`${CYAN}API Keys:${NC}\n`);
  const claudeFound = byCmd.get("claude")?.found ?? false;
  const opencodeFound = byCmd.get("opencode")?.found ?? false;
  const env = process.env;
  if (env["ANTHROPIC_API_KEY"]) {
    process.stdout.write(`  ${badge("pass")}  ANTHROPIC_API_KEY is set\n`);
    bump(tally, "pass");
  } else if (claudeFound) {
    // Parity with bash doctor (autonomy/loki), v7.104.2: prefer the CLI's own
    // local auth-status (authoritative for both the file-based and the native/
    // Keychain login), then fall back to the file-expiry check for older CLIs.
    // This fixes the Bun route reporting "login EXPIRED" for a Keychain-logged-in
    // user (native install writes no .credentials.json). Zero-network, no refresh
    // attempt (that needs the network).
    // FC-DOCTOR-COUNT: the outcome depends only on what the probe said, never on the
    // clock (the old fallback failed whenever the cached access token happened
    // to be past expiry while the probe flaked).
    const login = claudeLoginRow(env);
    process.stdout.write(`  ${badge(login.status)}  ${login.line}\n`);
    if (login.fix) process.stdout.write(`         ${YELLOW}${login.fix}${NC}\n`);
    if (login.blocker) tally.blockers.push(login.blocker);
    bump(tally, login.status);
  }
  if (env["OPENROUTER_API_KEY"]) {
    process.stdout.write(`  ${badge("pass")}  OPENROUTER_API_KEY is set (opencode openrouter/<vendor>/<model> ids)\n`);
    bump(tally, "pass");
  } else if (opencodeFound) {
    process.stdout.write(
      `  ${DIM}  --  ${NC}  OPENROUTER_API_KEY not set (needed for opencode openrouter/ models, or run: opencode auth login)\n`,
    );
  }
  const cloudRows = evaluateCloudAuth(env);
  for (const row of cloudRows) {
    process.stdout.write(`  ${badge(row.status)}  ${row.line}\n`);
    bump(tally, row.status);
  }
  if (cloudRows.length > 0) process.stdout.write(`         ${DIM}${CLOUD_KEY_HYGIENE}${NC}\n`);
  // Phase I (v7.5.25): detect ANTHROPIC_BASE_URL alt-provider routing
  // (OpenRouter, Ollama, LiteLLM, self-hosted). Claude Code reads this env
  // var natively; Loki passes it through unchanged. Warn when the user sets
  // an alt endpoint without LOKI_MODEL_OVERRIDE -- the default opus/sonnet/
  // haiku aliases may not resolve on the alt-provider.
  if (env["ANTHROPIC_BASE_URL"]) {
    const url = env["ANTHROPIC_BASE_URL"];
    process.stdout.write(`  ${badge("pass")}  ANTHROPIC_BASE_URL: ${url}\n`);
    bump(tally, "pass");
    if (!env["LOKI_MODEL_OVERRIDE"]) {
      if (!/^https?:\/\/api\.anthropic\.com(\/|$)/.test(url)) {
        process.stdout.write(
          `  ${badge("warn")}  LOKI_MODEL_OVERRIDE not set -- opus/sonnet/haiku aliases may not resolve on alt-provider\n`,
        );
        bump(tally, "warn");
      }
    } else {
      process.stdout.write(
        `  ${badge("pass")}  LOKI_MODEL_OVERRIDE: ${env["LOKI_MODEL_OVERRIDE"]}\n`,
      );
      bump(tally, "pass");
    }
  }
  const lane = gatewayLaneLabel(env);
  if (lane) {
    process.stdout.write(`  ${badge("warn")}  ${lane}\n`);
    process.stdout.write(`         ${GATEWAY_LANE_LOSS}\n`);
    bump(tally, "warn");
  }
  process.stdout.write(`\n`);

  // Skills
  process.stdout.write(`${CYAN}Skills:${NC}\n`);
  for (const s of checkSkills()) {
    if (s.status === "pass") {
      process.stdout.write(`  ${badge("pass")}  ${s.name}  ${DIM}${s.path}${NC}\n`);
      bump(tally, "pass");
    } else if (s.status === "fail") {
      process.stdout.write(`  ${badge("fail")}  ${s.name}  ${DIM}${s.detail}${NC}\n`);
      process.stdout.write(`         ${YELLOW}Fix: loki doctor --fix${NC}\n`);
      bump(tally, "fail");
      tally.blockers.push(`${s.name} is a broken symlink. Fix: loki doctor --fix`);
    } else {
      // A skill that was never linked costs nothing on the default path; a quiet row, not a warning.
      process.stdout.write(`  ${DIM}  --  ${NC}  ${s.name}  ${DIM}${s.detail}${NC}\n`);
      if (s.dangling) process.stdout.write(`         ${YELLOW}Fix: loki doctor --fix${NC}\n`);
    }
  }
  process.stdout.write(`\n`);

  // Integrations
  process.stdout.write(`${CYAN}Integrations:${NC}\n`);
  // All Integration probes run concurrently (probeIntegrations); the section
  // is rendered below in the original fixed order.
  const mfUrl = process.env["LOKI_MIROFISH_URL"];
  const integ = await probeIntegrations(mfUrl);
  const { numpyOk, stOk } = integ;
  // Only what is on is shown: an integration that is absent is not a warning on a setup that never asked for it.
  const on = (ok: boolean, line: string): void => {
    if (!ok) return;
    process.stdout.write(`  ${badge("pass")}  ${line}\n`);
    bump(tally, "pass");
  };
  on(numpyOk, "numpy (vector search)");
  on(stOk, "sentence-transformers (embeddings)");
  on(integ.lsp.length > 0, `LSP servers detected (${integ.lsp.length}): ${integ.lsp.join(", ")}`);
  // MiroFish: only check if env var is set (we can't run docker inspect cheaply
  // without spawning docker; bash also gates on env var or docker inspect).
  if (mfUrl) {
    if (integ.mirofishOk) {
      process.stdout.write(`  ${badge("pass")}  MiroFish server (${mfUrl})\n`);
      bump(tally, "pass");
    } else {
      process.stdout.write(
        `  ${badge("warn")}  MiroFish - not running (loki start --mirofish-docker <image>)\n`,
      );
      bump(tally, "warn");
    }
  }
  const traces = await (await import("../trace/send.ts")).doctorTraceLine(join(process.cwd(), ".loki")); // sends what earlier runs kept, then says so
  if (traces.warn) {
    process.stdout.write(`  ${badge("warn")}  ${traces.text}\n`);
    bump(tally, "warn");
  } else on(traces.on, traces.text);
  // Receipt signing: Ed25519, auto-generated on first run. Byte-mirrors the
  // bash-route lines in cmd_doctor. WARN only, and only when something needs
  // the user's attention.
  if ((process.env["LOKI_PROOF_GPG_KEY"] ?? "").trim() !== "") {
    process.stdout.write(
      `  ${badge("warn")}  Receipt signing: LOKI_PROOF_GPG_KEY is no longer supported and is ignored; use LOKI_RECEIPT_SIGNING_KEY or LOKI_RECEIPT_SIGNING_KEY_FILE (docs/SIGNED-RECEIPTS.md)\n`,
    );
    bump(tally, "warn");
  }
  const cryptoProbe = byCmd.get("python3")?.found ? helperSpawn("python3", ["-c", "import cryptography"], { stdio: "ignore" }) : null; // L050: no python3 is its own optional row; engine receipts are signed by node:crypto
  if (!cryptoProbe) { /* nothing to add */ } else if (helperTimedOut(cryptoProbe)) {
    process.stdout.write(
      `  ${badge("warn")}  Receipt signing: python3 'cryptography' check timed out (skipped)\n`,
    );
    bump(tally, "warn");
  } else if (cryptoProbe.status !== 0) {
    process.stdout.write(
      `  ${badge("warn")}  Receipt signing: python3 'cryptography' package missing, receipts will be UNSIGNED (pip install cryptography)\n`,
    );
    bump(tally, "warn");
  }
  process.stdout.write(`\n`);

  // System
  process.stdout.write(`${CYAN}System:${NC}\n`);
  const bashCheck = byCmd.get("bash")!;
  process.stdout.write(formatToolLine(bashCheck) + "\n");
  bump(tally, bashCheck.status);

  for (const cmd of ["python3", "jq"]) { // L050: optional, a miss warns and never blocks
    const c = byCmd.get(cmd)!;
    process.stdout.write(formatToolLine(c) + "\n");
    bump(tally, c.status);
  }

  const disk = checkDisk();
  // Bash text uses `df -g` (integer GB, floored). JSON uses round(_, 1).
  // checkDisk() returns the JSON-friendly float; floor it here for text-mode parity.
  const diskTextGb = disk.available_gb === null ? null : Math.floor(disk.available_gb);
  const diskVol = disk.status !== "pass" && disk.low_volume ? ` on ${disk.low_volume} volume` : "";
  if (diskTextGb === null) {
    process.stdout.write(`  ${badge("warn")}  Disk space: unable to determine\n`);
    bump(tally, "warn");
  } else if (disk.status === "fail") {
    process.stdout.write(
      `  ${badge("fail")}  Disk space: ${diskTextGb}GB available${diskVol} (need >= 1GB)\n`,
    );
    bump(tally, "fail");
    tally.blockers.push(`Free up disk: ${diskTextGb}GB available${diskVol}, need >= 1GB`);
  } else if (disk.status === "warn") {
    process.stdout.write(
      `  ${badge("warn")}  Disk space: ${diskTextGb}GB available${diskVol} (low)\n`,
    );
    bump(tally, "warn");
  } else {
    process.stdout.write(
      `  ${badge("pass")}  Disk space: ${diskTextGb}GB available\n`,
    );
    bump(tally, "pass");
  }
  const numbers = await numbersCheck();
  if (numbers) {
    process.stdout.write(`  ${badge(numbers.status)}  Numbers agree: ${numbers.say}${numbers.report.differences.length > 0 ? " (loki doctor --numbers lists them)" : ""}\n`);
    bump(tally, numbers.status);
  }
  for (const id of findOrphanRuns(process.cwd()).slice(0, 5)) {
    process.stdout.write(`  ${badge("warn")}  Orphan run ${id}: owner process died before run.completed (resume: loki start --resume ${id}, or undo: loki undo ${id})\n`);
    bump(tally, "warn");
  }
  process.stdout.write(`\n`);

  // v7.5.1 fix B23: report which runtime route the user's `loki` invocation
  // is actually taking. Pre-v7.5.1 doctor only reported whether bun/bash were
  // installed, not which path was active -- users couldn't tell if their flag
  // overrides (LOKI_LEGACY_BASH=1, LOKI_TS_ENTRY=...) were taking effect.
  //
  // Informational only: this section does NOT contribute to the pass/fail/
  // warn tally so the bun-parity matrix can normalize it to nothing without
  // also having to reconcile the summary counts across routes.
  process.stdout.write(`${CYAN}Runtime route:${NC}\n`);
  const isBun = (process.versions as Record<string, string | undefined>)["bun"] !== undefined;
  const argv0 = process.argv[0] ?? "(unknown)";
  // doctor always runs here; LOKI_LEGACY_BASH moves only the commands bash still answers.
  const legacyBash = process.env["LOKI_LEGACY_BASH"] === "1" || process.env["LOKI_LEGACY_BASH"] === "true";
  const runtimeLabel = `${isBun ? "Bun" : "Node"} (${argv0})`;
  process.stdout.write(`  ${badge("pass")}  Active runtime: ${runtimeLabel}\n`);
  if (legacyBash) {
    process.stdout.write(`  ${badge("warn")}  LOKI_LEGACY_BASH set: commands that bash still answers run in autonomy/loki; the others, doctor included, run in TypeScript\n`);
  }
  if (process.env["LOKI_TS_ENTRY"]) {
    process.stdout.write(`  ${badge("pass")}  LOKI_TS_ENTRY override: ${process.env["LOKI_TS_ENTRY"]}\n`);
  }
  if (process.env["BUN_FROM_SOURCE"] === "1" || process.env["BUN_FROM_SOURCE"] === "true") {
    process.stdout.write(`  ${badge("pass")}  BUN_FROM_SOURCE set: shim prefers loki-ts/src/ over dist/\n`);
  }
  // v7.5.2 fix #33: chromadb + sentence-transformers require Python 3.12; the
  // generic "Python 3 (>= 3.8)" check above passes Python 3.13/3.14 and the
  // operator only finds out via cryptic chromadb errors at runtime. Probe
  // explicitly here.
  //
  // HONESTY (T1.2): 3.12 is needed only for the OPTIONAL vector-search /
  // embedding path (chromadb + sentence-transformers). Core memory (episodic /
  // semantic, file-based) and the rest of Loki run fine on Python 3.8+. So this
  // is a WARN that names the real, narrow impact -- never a FAIL. It stays
  // badge-only and does NOT touch the pass/fail/warn tally, so it can never flip
  // doctor's exit code and block a working user (fail-open), and it keeps the
  // summary counts unchanged.
  const py = await findPython3();
  if (py !== null) {
    const verRes = await run([py, "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')"], { timeoutMs: 5000 });
    const ver = verRes.stdout.trim();
    if (ver.startsWith("3.12")) {
      process.stdout.write(`  ${badge("pass")}  Python 3.12 (chromadb / sentence-transformers): ${ver} at ${py}\n`);
    }
  }
  process.stdout.write(`\n`);

  // The machine record of this folder's repository (util/repo_record.ts, ~/.loki/repos/<host>/<owner>/<name>/). Informational only: never
  // tallied, read only (doctor never creates a record), and printed only inside a git work tree.
  const recordLines = doctorLines(process.cwd());
  if (recordLines.length > 0) {
    process.stdout.write(`${CYAN}Repository record:${NC}\n`);
    for (const l of recordLines) process.stdout.write(`  ${l}\n`);
    process.stdout.write(`\n`);
  }

  // Model catalog freshness -- mirrors autonomy/loki:cmd_doctor byte for byte.
  // The bun-parity matrix diffs this section (it is NOT stripped by the
  // normalizer), so edit BOTH routes together.
  //
  // Reads ONLY the local file's "updated" field: zero network I/O, keeping
  // doctor air-gapped-safe. Informational only -- never touches the tally, so a
  // stale catalog can never change doctor's exit code.
  process.stdout.write(`${CYAN}Model catalog:${NC}\n`);
  const catalogAge = describeCatalogFreshness();
  if (catalogAge.status === "pass") {
    process.stdout.write(`  ${badge("pass")}  ${catalogAge.detail}\n`);
  } else {
    process.stdout.write(`  ${badge("warn")}  ${catalogAge.detail}\n`);
    process.stdout.write(
      `         ${YELLOW}Refresh: python3 tools/probe-model-catalog.py${NC} (reports new model IDs from provider docs; you verify and edit the catalog by hand -- never auto-applied)\n`,
    );
  }
  process.stdout.write(`\n`);

  // Agent SDK install vs pin. Advisory: never touches the tally.
  process.stdout.write(`${CYAN}Agent SDK:${NC}\n`);
  const sdkPin = checkAgentSdkPin();
  if (sdkPin.status === "unknown") process.stdout.write(`  ${DIM}INFO${NC}  ${sdkPin.detail}. The Claude CLI does not require the SDK.\n`);
  else process.stdout.write(`  ${badge(sdkPin.status)}  ${sdkPin.detail}\n`);
  process.stdout.write(`\n`);

  // Model capabilities: catalog vs models.retrieve. Informational only (never
  // touches the tally); the only network call here, and only with an API key.
  if (process.env["ANTHROPIC_API_KEY"]) {
    process.stdout.write(`${CYAN}Model capabilities:${NC}\n`);
    const capCheck = await checkModelCapabilities();
    // Offline setup can still be healthy. Keep the skipped comparison visible
    // without implying a match or hiding partial results and catalog errors.
    const level = capCheck.unavailable ? `${DIM}INFO${NC}` : badge(capCheck.status);
    process.stdout.write(`  ${level}  ${capCheck.detail}\n`);
    for (const mm of capCheck.mismatches) process.stdout.write(`         ${mm.id}: ${mm.detail}\n`);
    process.stdout.write(`\n`);
  }

  // Install integrity. The former bash doctor checked this since v8.38.0; the Bun
  // route -- the DEFAULT runtime -- did not, so the users most likely to hit
  // the failure were the ones who could not see it.
  //
  // Why it matters: these four detectors ship via package.json `files[]`. When
  // they were absent from the tarball, mutation-integrity failed closed on
  // EVERY iteration for EVERY npm user, making first-pass completion
  // impossible regardless of model output. Nothing in a git checkout can
  // reproduce that -- which is exactly why doctor must assert it on the
  // installed copy.
  process.stdout.write(`${BOLD}Install integrity:${NC}\n`);
  const missing = missingDetectors();
  for (let i = missing.length; i < QUALITY_DETECTORS.length; i++) bump(tally, "pass");
  if (missing.length === 0) {
    process.stdout.write(
      `  ${GREEN}OK${NC}    Quality-gate detectors present (${QUALITY_DETECTORS.length}/${QUALITY_DETECTORS.length})\n`,
    );
  } else {
    process.stdout.write(
      `  ${badge("fail")}  Quality-gate detectors MISSING: ${missing.join(" ")}\n`,
    );
    bump(tally, "fail");
    process.stdout.write(`${DIM}      These gates fail-closed, so every iteration will be blocked.${NC}\n`);
    tally.blockers.push(
      `Incomplete install: quality-gate detectors are missing. Reinstall: bun install -g loki-mode`,
    );
  }
  process.stdout.write(`\n`);

  // PATH shadowing: an older `loki` earlier on PATH defeats upgrading, because a
  // reinstall updates the copy that is NOT winning. A blocker, not a warning.
  const installs = lokiInstalls();
  if (installs) {
    if (installs.others.length > 0) {
      process.stdout.write(
        `  ${badge("fail")}  Multiple loki installs on PATH; you are running ${getVersion() || "unknown"}\n`,
      );
      process.stdout.write(`  ${DIM}      Running: ${installs.running}${NC}\n`);
      process.stdout.write(`  ${DIM}      Others:${NC}\n`);
      for (const o of installs.others) process.stdout.write(`  ${DIM}      ${o}${NC}\n`);
      process.stdout.write(`  ${DIM}      Reinstalling updates a copy that is not winning on PATH.${NC}\n`);
      bump(tally, "fail");
      tally.blockers.push(
        "Multiple loki installs on PATH. Run 'which -a loki', then remove or re-point every entry EARLIER than the one you want. Reinstalling alone will not fix this.",
      );
    } else {
      process.stdout.write(`  ${GREEN}OK${NC}    Single loki install on PATH\n`);
    }
    process.stdout.write(`\n`);
  }

  for (const problem of fixes?.failed ?? []) {
    bump(tally, "fail");
    tally.blockers.push(problem);
  }
  const limits = (await import("../ship/adapters/index.ts")).providerLimits(process.cwd());
  if (limits.length) process.stdout.write(`${CYAN}Deployment targets of this repository:${NC}\n${limits.map((l) => `  ${l}\n`).join("")}\n`);
  // Summary
  process.stdout.write(
    `${BOLD}Summary:${NC} ${GREEN}${tally.pass} passed${NC}, ${RED}${tally.fail} failed${NC}, ${YELLOW}${tally.warn} warnings${NC}\n\n`,
  );

  if (tally.fail > 0) {
    // Same wording as the former bash doctor (removed from autonomy/loki). This route
    // used to print "Some required prerequisites are missing / Install missing
    // dependencies", which names nothing and offers no way forward -- a
    // first-run user with no provider CLI hit a dead end. The bash doctor had
    // long named each blocker and pointed at `loki tour`, which needs no
    // provider, no key and no spend; that is the one path that turns a failed
    // first run into a result instead of an uninstall.
    process.stdout.write(
      `${RED}Blocking (${tally.fail}). Everything else above is optional.${NC}\n`,
    );
    // Leading blank line: the former bash doctor (removed from autonomy/loki)
    // accumulated blockers into a string that already began with "\n" and
    // printed it with printf '%b\n', so its output carried one. This route
    // keeps that blank line.
    process.stdout.write(`\n`);
    for (const b of tally.blockers) {
      process.stdout.write(`  - ${b}\n`);
    }
    process.stdout.write(`\n`);
    if (await analyticsEnabled()) emitFirstRunBlocked(tally.blockers.join("\n"));
    // On a first run cli.ts ends with the one next step, so the reason above is not said twice.
    if (!firstRunOpen()) {
      process.stdout.write(`Then re-run: loki doctor${fixes?.failed.length ? " --fix" : ""}\n`);
      process.stdout.write(
        `Meanwhile 'loki tour' works right now -- no provider, no key, no spend.\n`,
      );
      // A-123: the LAST line is the one blocking reason, exactly.
      process.stdout.write(`${tally.blockers[0]}\n`);
    }
    return 1;
  }
  if (tally.warn > 0) {
    process.stdout.write(`${YELLOW}All required checks passed with some warnings.${NC}\n`);
  } else {
    process.stdout.write(`${GREEN}All required checks passed.${NC}\n`);
  }
  // Setup verified (no required check failed): hand the user straight to a
  // first build with a copy-paste command, so they never dead-end here. The
  // fail branch returns above, so a failing setup is never told to build.
  process.stdout.write(`\n`);
  if (!firstRunOpen()) process.stdout.write(`Next: loki "<goal>" in your project folder  (or: loki start ./prd.md, loki start owner/repo#123)\n`);
  // A-123: the last stdout line. The key state is read WITHOUT creating a key, by the
  // same node:crypto signer the engine seals receipts with (L050: no python3 needed).
  const id = process.env["LOKI_PROVIDER"] || readEffectiveProvider() || "claude";
  const modelRun = helperSpawn(
    "bash",
    ["-c", 'source "$1" >/dev/null 2>&1; printf %s "${PROVIDER_MODEL_DEVELOPMENT:-}"', "_", resolve(REPO_ROOT, "providers", `${id}.sh`)],
    { encoding: "utf8" },
  );
  const model = (modelRun.stdout ?? "").toString().trim() || "default";
  const { createPublicKey } = await import("node:crypto");
  const signer = await import("../util/receipt_signer.ts");
  const key = signer.loadSigningKey(false);
  const keyState = key
    ? `receipts signed (kid ${signer.kidOf(createPublicKey(key)).slice(0, 8)})`
    : signer.signingKeyProblem()
      ? "receipts unsigned: signing key could not be loaded"
      : "receipts will be signed on first run";
  process.stdout.write(`Ready: ${id} (${model}), ${keyState}\n`);
  return 0;
}

// ---------- Public entry point -----------------------------------------------

export interface RoundTripResult { ok: boolean; detail: string }

// Default harmless round-trip: one tiny prompt through the active provider CLI.
const defaultRoundTrip = async (): Promise<RoundTripResult> => {
  const provider = process.env["LOKI_PROVIDER"] || "claude";
  const prompt = "Reply with the single word OK";
  const argv = (await import("../runner/providers.ts")).roundTripArgv(provider, prompt);
  if (!argv) return { ok: false, detail: `round-trip unsupported for provider ${provider}` };
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 60000, env: providerProbeEnv(), cwd: homedir() }); // #665: the probe checks the user's own sign-in, so it never runs inside a repository whose Claude Code settings would load
  // Masked before it is cut, so a cut cannot leave part of a key that the mask no longer knows.
  if (r.error) return { ok: false, detail: redactSecrets(String(r.error.message)).slice(0, 200) };
  return { ok: r.status === 0, detail: redactSecrets((r.status === 0 ? r.stdout : r.stderr || `exit ${r.status}`).trim()).slice(0, 200) };
};

// TEN-UX-18: --quiet keeps FAIL/WARN rows (with their indented fix lines) and
// everything from the Summary line on; every other line is dropped.
export function filterQuietDoctor(text: string): string {
  const ansi = /\x1b\[[0-9;]*m/g;
  const out: string[] = [];
  let inRow = false;
  let inFooter = false;
  for (const line of text.split("\n")) {
    const plain = line.replace(ansi, "");
    if (inFooter || /^Summary:/.test(plain)) { inFooter = true; out.push(line); continue; }
    if (/^\s+(FAIL|WARN)\b/.test(plain)) { inRow = true; out.push(line); continue; }
    if (inRow && /^ {9,}\S/.test(plain)) { out.push(line); continue; }
    inRow = false;
  }
  return out.join("\n");
}

async function runTextQuiet(fixes?: FixResult): Promise<number> {
  const orig = process.stdout.write.bind(process.stdout);
  let buf = "";
  (process.stdout as { write: unknown }).write = (chunk: string | Uint8Array): boolean => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  // TEN-UX-27: route "Install:" hints (stderr in full mode, for bun-parity) into
  // the same buffer so each hint stays directly under its row.
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (/^\s+(\x1b\[[0-9;]*m)*Install:/.test(text)) { buf += text; return true; }
    return (origErr as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  };
  let code: number;
  try {
    code = await runText(fixes);
  } finally {
    (process.stdout as { write: unknown }).write = orig;
    (process.stderr as { write: unknown }).write = origErr;
  }
  orig(filterQuietDoctor(buf));
  return code;
}

async function runPartsOrModel(argv: readonly string[]): Promise<number | null> {
  const json = argv.includes("--json");
  const odd = argv.find((a) => a.startsWith("-") && !["--json", "--model", "--parts", "--test", "--off", "--on", "--yes-stand-in"].includes(a));
  if (odd) { process.stderr.write(`loki doctor --parts and --model do not know the option ${odd}. Use: loki doctor --parts [<id> --test | --off | --on] [--json], or loki doctor --model <name or address> [--json]\n`); return 1; }
  const out = (v: unknown, text: string): void => { process.stdout.write(json ? JSON.stringify(v, null, 2) + "\n" : text.endsWith("\n") ? text : text + "\n"); };
  const mi = argv.indexOf("--model");
  if (mi >= 0) {
    const spec = argv[mi + 1];
    if (!spec || spec.startsWith("--")) { process.stderr.write("Usage: loki doctor --model <name or address> [--json]\n"); return 1; }
    const { modelTarget, probeModel } = await import("../providers/model_probe.ts");
    const to = modelTarget(spec);
    if (argv.includes("--yes-stand-in")) {
      // A person's yes for a machine with no Hub: a stand-in model on this host may be sent the code when the model before it stops.
      const { standInHost } = await import("../runner/providers.ts"), { providerHost } = await import("../runner/provider_failover.ts"), { PROVIDERS } = await import("../runner/types.ts");
      const agent = PROVIDERS.find((p) => p === spec.trim().toLowerCase()); // an agent that would take over with its own model
      const host = agent ? providerHost(agent, process.env) : to.base ? to.host : standInHost((process.env["LOKI_PROVIDER"] ?? "").trim() || "claude", spec);
      if (!host || host === "unknown") { process.stderr.write(`loki doctor: ${spec.trim().slice(0, 100)} names no host to say yes to; give a route name such as ollama/<model>, an agent such as opencode or an address such as http://localhost:11434.\n`); return 1; }
      const ce = await import("../util/company_endpoints.ts"), why = ce.noYesTo(host);
      if (why !== null) { process.stderr.write(`loki doctor: ${why}.\n`); return 1; }
      // A running Hub keeps the yes of its organisation, the one record its runs are held to and Needs you shows; this machine's own file is for a machine without one.
      const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts"), { hubHeaders } = await import("../util/credential_env.ts");
      const hub = await discoverControlUrl(process.env).catch(() => null);
      const r = hub ? await fetch(`${hub.replace(/\/+$/, "")}/v1/providers/stand-ins/yes`, { method: "POST", headers: { ...hubHeaders(process.env, hub), "content-type": "application/json" }, body: JSON.stringify({ host }), signal: AbortSignal.timeout(5000) }).catch(() => null) : null;
      if (r?.ok) { out({ host, yes: true, hub }, `Yes recorded in the Hub: a stand-in on ${host} may take over when the model before it stops. Taken back in the Hub, under Settings.`); return 0; }
      if (hub && r?.status !== 404) {
        const why = r ? ((await r.json().catch(() => null)) as { error?: unknown } | null)?.error : null;
        process.stderr.write(`loki doctor: the Hub did not take the yes (${typeof why === "string" ? why : r ? `HTTP ${r.status}` : "it did not answer"}), so nothing was recorded.\n`);
        return 1;
      }
      ce.sayYes(host);
      out({ host, yes: true }, `Yes recorded on this machine: a stand-in on ${host} may take over when the model before it stops. Taken back by removing the host from stand-in-yes.json under the Loki home.`);
      return 0;
    }
    if (!json && to.base) process.stderr.write(`Asking ${to.host} what it serves, then for one tool call${to.key ? `, with the key in ${to.keyFrom}` : ""}. A model that is not loaded yet can take a minute.\n`);
    const p = await probeModel(spec);
    out(p, `${p.endpoint}: ${p.verdict}\n  ${p.note}\n  Tool call: ${p.tool_call}. Use numbers: ${p.usage}.${p.model ? ` Model: ${p.model}.` : ""}`);
    return p.verdict === "can build" || p.verdict === "tests and small edits only" ? 0 : 1;
  }
  const pi = argv.indexOf("--parts");
  if (pi < 0) return null;
  const parts = await import("../util/parts.ts");
  const next = argv[pi + 1];
  const id = next && !next.startsWith("--") ? next : null;
  const wantTest = argv.includes("--test");
  const wantOff = argv.includes("--off");
  const wantOn = argv.includes("--on");
  if (wantOn && wantOff) { process.stderr.write("Say one of --off and --on\n"); return 1; }
  if (!id) {
    if (wantTest || wantOff || wantOn) { process.stderr.write("Say which part: loki doctor --parts <id> --test | --off | --on. The ids are listed by loki doctor --parts\n"); return 1; }
    const list = parts.listParts();
    out({ version: getVersion(), parts: list }, `${parts.renderParts(list)}Test one: loki doctor --parts <id> --test. Remove it or put it back: --off, --on.\n`);
    return 0;
  }
  if (wantOff || wantOn) {
    const r = parts.setPartOff(id, wantOff);
    out({ id, off: r.ok ? wantOff : parts.listParts().find((x) => x.id === id)?.off ?? false, ok: r.ok, note: r.note }, r.note);
    return r.ok ? 0 : 1;
  }
  if (wantTest) {
    const r = await parts.testPart(id, process.cwd());
    out(r, `${r.id}: ${r.called === false && r.ok ? "nothing is missing" : r.ok ? "passed" : "did not pass"}. ${r.note}`);
    return r.ok ? 0 : 1;
  }
  const one = parts.listParts().find((x) => x.id === id);
  if (!one) { process.stderr.write(`No part is called ${id}; run: loki doctor --parts\n`); return 1; }
  out(one, parts.renderParts([one]));
  return 0;
}

const originOf = (dir: string): string => { const r = spawnSync("git", ["-C", dir, "config", "--get", "remote.origin.url"], { encoding: "utf8" }); return r.status === 0 ? (r.stdout ?? "").trim() : ""; };
/** `loki doctor --repo --name-host <system>`: a person says which system the host of this repository runs. Exit 2 when it cannot be named. */
async function nameRepoHost(system: string | undefined): Promise<number> {
  const known = OTHER_HOSTS.map((h) => h.system), host = hostOf(originOf(process.cwd()));
  const no = (why: string): number => { process.stderr.write(`loki doctor: ${why}\n`); return 2; };
  if (!system || !known.includes(system.trim().toLowerCase())) return no(`--name-host needs one of: ${known.join(", ")}.`);
  if (!host) return no("this folder has no origin on a server, so there is no host to name.");
  try { nameHost(host, system); } catch (e) { return no((e as Error).message); }
  process.stdout.write(`${host} is named for ${system.trim().toLowerCase()} on this machine. Taken back by removing it from code-hosts.json under the Loki home.\n${await hostHint(originOf(process.cwd()))}`);
  return 0;
}
/** One line on the code host of this repository when it is not GitHub: whether the key set for it works there, or, for a host nobody named, which system it says
 *  it runs. Empty otherwise. Asks that host only, and sends it no key before it is named. */
async function hostHint(remote: string): Promise<string> {
  const host = hostOf(remote), base = remoteParts(remote)?.base;
  if (!host || !base || host === ghHost() || host === "github.com") return "";
  const known = otherHostFor(remote);
  if (known) { const no = await hostReady(process.cwd(), remote), title = known.title ?? known.system; return `Code host: ${title} at ${host}. ${no ? `Not ready: ${no.say}.` : `The key in ${known.secretNames?.[0] ?? "its setting"} works for this repository, so Loki opens pull requests there.`}\n`; }
  const system = await askHost(base);
  return system ? `Code host: ${host} answers as ${system}. To use it: loki doctor --repo --name-host ${system}\n` : "";
}

export async function runDoctor(argv: readonly string[]): Promise<number> {
  const nh = argv.indexOf("--name-host");
  if (nh >= 0) {
    const rest = argv.filter((a, i) => i !== nh && i !== nh + 1 && a !== "--repo");
    if (rest.length || !argv.includes("--repo")) { process.stderr.write("Usage: loki doctor --repo --name-host <system>\n"); return 2; }
    return nameRepoHost(argv[nh + 1]);
  }
  if (argv.includes("--parts") || argv.includes("--model")) { const c = await runPartsOrModel(argv); if (c !== null) return c; }
  let roundTrip = false;
  let json = false;
  let fix = false;
  let yes = false;
  let repo = false;
  let reqs = false;
  let quiet = false;
  let numbersFlag = false;
  for (const arg of argv) {
    if (arg === "--numbers") {
      numbersFlag = true;
    } else if (arg === "--repo") {
      repo = true;
    } else if (arg === "--round-trip") {
      roundTrip = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--fix") {
      fix = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--quiet" || arg === "-q") {
      quiet = true;
    } else if (arg === "--requirements") {
      reqs = true;
    } else if (arg === "--cluster") {
      const { clusterView, renderClusterView } = await import("../runner/box/cluster_view.ts");
      const v = await clusterView();
      process.stdout.write(argv.includes("--json") ? JSON.stringify(v, null, 2) + "\n" : renderClusterView(v));
      return 0;
    } else if (arg === "--fetch-agent") {
      try { await fetchAgentSdk(process.env); return 0; } catch (e) { process.stderr.write(`${(e as Error).message}\n`); return 1; }
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      return 0;
    } else {
      process.stderr.write(`${RED}Unknown option: ${arg}${NC}\n`);
      process.stderr.write(`Usage: loki doctor [--json] [--quiet] [--fix [--yes]] [--requirements] [--numbers] [--fetch-agent] [--airgap] [--cluster] [--repo [--round-trip] [--name-host <system>]] [--parts [<id> [--test | --off | --on]]] [--model <name or address> [--yes-stand-in]]\n`);
      return 1;
    }
  }

  if (numbersFlag) {
    const n = await numbersCheck();
    if (!n) { process.stdout.write("No Hub is set or reachable, so there is nothing to compare this machine's runs with.\n"); return 0; }
    process.stdout.write(json ? JSON.stringify(n.report, null, 2) + "\n" : (await import("../drift/check.ts")).renderReport(n.report) + "\n");
    return 0;
  }
  if (repo) { // REPOMEM: print .loki/state/repo-profile.json; an absent profile (or --fix) builds/refreshes it via ensureProfile, which reuses a fresh one and never throws
    const { loadProfile, ensureProfile, renderProfile, repoReadiness } = await import("../runner/repo_profile.ts");
    let p = loadProfile(process.cwd());
    if ((!p || fix) && process.env.LOKI_REPO_BASELINE !== "0") p = ensureProfile(process.cwd())?.profile ?? p;
    const rep = await evaluateRequirements();
    const ready = firstTaskReady(rep);
    const failing = rep.paths.flatMap((x) => x.items).find((i) => i.level === "required" && i.status !== "present");
    const host = { firstTaskReady: ready, fix: failing ? requirementFix(failing.id) : null };
    let verify: Awaited<ReturnType<typeof import("../project_model/package_suite.ts").verifyCommandRows>> = [];
    try { if (p && !p.commands.some((c) => c.kind === "test")) verify = (await import("../project_model/package_suite.ts")).verifyCommandRows(process.cwd(), (await import("../engine10/testmap.ts")).buildTestMap(process.cwd())); } catch { verify = []; } // FR05: what verify runs when the manifests name no test command
    const withReadiness = p ? { ...p, readiness: repoReadiness(p, host, verify), ...(verify.length ? { verify_commands: verify } : {}) } : p;
    let rt: RoundTripResult | null = null;
    if (roundTrip) {
      try { rt = await defaultRoundTrip(); } catch (e) { rt = { ok: false, detail: redactSecrets(String((e as Error)?.message ?? e)).slice(0, 200) }; }
    }
    try { // readiness history: one JSON line per run; never fails the command
      const dir = join(process.cwd(), ".loki", "state");
      mkdirSync(dir, { recursive: true });
      const checks = rep.paths.flatMap((x) => x.items).map((i) => ({ id: i.id, level: i.level, status: i.status }));
      appendFileSync(join(dir, "readiness.jsonl"), JSON.stringify({ ts: new Date().toISOString(), checks, pass: ready, score: withReadiness?.readiness?.score ?? null, roundTrip: rt }) + "\n");
    } catch { /* history is best effort */ }
    if (json) process.stdout.write(JSON.stringify(reqs ? { repo: withReadiness, requirements: rep } : withReadiness, null, 2) + "\n");
    else process.stdout.write(renderProfile(p, host, verify) + (rt ? `Round-trip: ${rt.ok ? "succeeded" : `failed: ${rt.detail.replace(/\s+/g, " ")}`}\n` : "") + (await import("../e10ext/repomemory.ts")).renderCardText(process.cwd()) + (reqs ? renderRequirementsText(rep) + "\n" : "") + (await hostHint(originOf(process.cwd())))); // the repo card: what earlier runs here verified (also `loki knowledge`)
    return 0;
  }
  if (reqs && !json) {
    process.stdout.write(renderRequirementsText(await evaluateRequirements()) + "\n");
    return 0;
  }
  // Diagnose the resulting state once. A successful repair removes the
  // old blocker. A failed repair must still count even if all tools pass.
  let fixes: FixResult | undefined;
  if (fix) {
    const { applyDoctorFixes, printDoctorFixes } = await import("./doctor_fix.ts");
    fixes = applyDoctorFixes(undefined, undefined, { yes, json });
    if (!json && !quiet) printDoctorFixes(fixes);
  }
  if (json) {
    const result = await buildDoctorJson(fixes);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result.summary.ok ? 0 : 1;
  }
  if (fix) return quiet ? runTextQuiet(fixes) : runText(fixes);
  // Hint goes to stderr so stdout stays byte-identical for the bun-parity gate.
  process.stderr.write(`Hint: loki doctor --fix applies safe fixes and prints commands for the rest.\n`);
  return quiet ? runTextQuiet() : runText();
}
