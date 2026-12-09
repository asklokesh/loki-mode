// `loki start` on the Bun route. Parses the start flag surface and runs the Loki 10 engine:
// one engine10 run, N attempts (--attempts), a spec run (--spec / --spec-first) or a preview
// (--dry-run). bin/loki sends a start here only for --attempts 2..5, --spec, --dry-run, and the
// calls autonomy/route.sh leaves to this command (--help, the --workspace/--deploy front end);
// every other start is routed straight to engine10 by route.sh. --workspace and --deploy are
// handed to the bash front end (autonomy/loki) unchanged.

import { parseDurationS, TIME_FLAGS } from "../util/run_cap.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { accessSync, constants as fsConstants, existsSync as pathExists, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import type { ProviderName, SessionTier } from "../runner/types.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { tokenFreeEnv, safeGitRun } from "../util/safe_git.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { GENERIC_TIERS, ROLE_FLAG_ENV, rolePreview, roleSettings, VALID_TIERS } from "../util/claude_model.ts";
import { applyCostProfile, COST_PROFILES, routerKeptNote } from "../util/cost_profile.ts";
import { lokiYamlTexts, yamlKey } from "../util/yaml_key.ts";
import { suggestWord } from "../cli/registry.ts";
import { VALID_PROVIDERS, unsupportedProviderMessage } from "../runner/types.ts";

function argVal(args: readonly string[], flag: string): string | undefined {
  // First occurrence wins; both "--flag value" and "--flag=value" forms (TEN-COST-35).
  const eq = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === flag) return i + 1 < args.length ? args[i + 1] : undefined;
    if (a.startsWith(eq)) return a.slice(eq.length);
  }
  return undefined;
}

// ROLE-MODELS: one model per role (util/claude_model.ts roleSettings), exported for engine10; validated below, a bad value exits 2.
const ROLE_FLAGS = ROLE_FLAG_ENV;
// RUNNER value-flags: consume the next token, map to a ParsedStartOpts field.
const VALUE_FLAGS = new Set([
  ...ROLE_FLAGS.keys(),
  "--max-iterations",
  "--max-retries",
  "--budget-limit",
  "--budget", // alias of --budget-limit (bash uses --budget); closes the divergence
  "--provider",
  "--session-model",
  "--session", // BARE-SESSION: the build-session mode (full|bare|auto), exported as LOKI_SESSION; engine10's supervisor validates it
  "--completion-promise",
  "--base-wait",
  "--max-wait",
  "--prd", // explicit spec path (overrides positional)
  "--brief", // one-liner spec text
  "--cost", // TEN-COST-01: cost profile (lean|off); also LOKI_COST_PROFILE
  "--max-time", // NO-DEFAULT-BUDGET: the user's outer time limit (LOKI_RUN_DEADLINE_S)
  "--verify-max-time", // NO-DEFAULT-BUDGET: the user's verify time limit (LOKI_E10_VERIFY_MAX_S)
]);

// TEN-STABILITY-33: free-text value flags. A missing, empty or dash-leading value is an error (use --flag=-x for a dash-leading value).
// TEN-UX-48: --provider, --session-model, --cost and --spec take a required value too.
const TEXT_VALUE_FLAGS = new Set(["--prd", "--brief", "--completion-promise", "--provider", "--session-model", "--session", "--cost", "--spec", ...ROLE_FLAGS.keys()]);

// RUNNER boolean env-mapping flags: no value token; set an env var the runner
// already reads (or, for --skip-memory, now reads -- see build_prompt/runner).
const BOOL_ENV_FLAGS = new Map<string, [string, string]>([
  ["--allow-haiku", ["LOKI_ALLOW_HAIKU", "true"]],
  ["--simple", ["LOKI_COMPLEXITY", "simple"]],
  ["--complex", ["LOKI_COMPLEXITY", "complex"]],
  ["--regen-prd", ["LOKI_PRD_REGEN", "1"]],
  ["--regenerate-prd", ["LOKI_PRD_REGEN", "1"]],
  ["--regen", ["LOKI_PRD_REGEN", "1"]],
  ["--fresh-prd", ["LOKI_PRD_REGEN", "1"]],
  ["--skip-memory", ["LOKI_SKIP_MEMORY", "true"]],
  ["--fresh", ["LOKI_NO_RESUME", "1"]], // SB-12: skip the interrupted-run offer; engine10 reads LOKI_NO_RESUME
  ["--base-current", ["LOKI_BASE_CURRENT", "1"]], // PR-BASE: build on the current branch; the pull request targets that branch (util/base_guard.ts prBasePlan)
]);

// Accept-and-ignore no-op booleans (documented no-op on the non-interactive Bun
// route). Accepted so scripts passing them do not hard-fail; they take no action.
const NOOP_BOOL_FLAGS = new Set(["--yes", "-y", "--no-plan", "--no-mirofish", "--no-dashboard"]);

// FC-38, scoped to `start --attempts` (CTO ruling A): attempts run only engine10, so a flag is accepted
// there only if engine10 honors it: --provider / --budget(-limit) / --no-pr are forwarded as child argv,
// --session-model reaches the child through LOKI_SESSION_MODEL, --attempts drives the attempts runner,
// --prd / --brief pick the spec. Every other runner flag is refused with exit 2, never dropped.
// Without --attempts the 11.3.0 surface above applies unchanged.
const ATTEMPTS_VALUE_FLAGS = new Set([
  ...ROLE_FLAGS.keys(), // ROLE-MODELS: engine10 honors them, so attempts and --spec runs accept them
  "--budget-limit",
  "--budget",
  "--provider",
  "--session-model",
  "--session",
  "--prd",
  "--brief",
  "--cost",
  "--attempts", // N independent attempts in separate worktrees (1-5)
  "--max-time",
  "--verify-max-time",
]);
const ATTEMPTS_NOOP_BOOL_FLAGS = new Set(["--yes", "-y", "--no-plan", "--no-mirofish", "--no-dashboard", "--no-pr"]);

function hasAttemptsFlag(args: readonly string[]): boolean {
  return args.some((a) => a === "--attempts" || a.startsWith("--attempts="));
}

// SPEC-FIRST-INTENT: `start --spec FILE` / `--spec-first` run engine10 only, so a flag is accepted there
// only if engine10 honors it (the attempts set minus --attempts, plus the spec flags). Others are refused with exit 2.
const SPEC_VALUE_FLAGS = new Set([...ATTEMPTS_VALUE_FLAGS].filter((f) => f !== "--attempts").concat(["--spec"]));
const SPEC_NOOP_BOOL_FLAGS = new Set([...ATTEMPTS_NOOP_BOOL_FLAGS, "--spec-first"]);

function hasSpecFlag(args: readonly string[]): boolean {
  return args.some((a) => a === "--spec" || a.startsWith("--spec=") || a === "--spec-first");
}

// The full set of flag names this route ACCEPTS (value + bool-env + no-op).
// Anything else is rejected loudly (fail-closed: no silent capability loss).
function acceptedFlags(attemptsMode: boolean, specMode = false): Set<string> {
  const engineOnly = attemptsMode || specMode;
  const s = new Set<string>(specMode ? SPEC_VALUE_FLAGS : attemptsMode ? ATTEMPTS_VALUE_FLAGS : VALUE_FLAGS);
  if (!engineOnly) for (const k of BOOL_ENV_FLAGS.keys()) s.add(k);
  for (const k of specMode ? SPEC_NOOP_BOOL_FLAGS : attemptsMode ? ATTEMPTS_NOOP_BOOL_FLAGS : NOOP_BOOL_FLAGS) s.add(k);
  s.add("--help");
  s.add("-h");
  s.add("--dry-run");
  if (!engineOnly) s.add("--haiku");
  return s;
}

function posNum(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface ParsedStartOpts {
  prdPath: string;
  /** #759: prdPath came from --brief, so it is the words: never read as a file, whatever it names. */
  brief?: true;
  /** --fresh: no resume offer (LOKI_NO_RESUME), and an issue with an open Loki draft starts over; its pull request names the one it replaces. */
  fresh?: boolean;
  provider?: ProviderName;
  maxIterations?: number;
  maxRetries?: number;
  budgetLimit?: number;
  sessionModel?: SessionTier;
  completionPromise?: string;
  baseWaitSeconds?: number;
  maxWaitSeconds?: number;
  attempts?: number; // set only by --attempts; selects the engine10 attempts path
  specPath?: string; // SPEC-FIRST-INTENT: --spec FILE, forwarded to engine10
  specFirst?: boolean; // --spec-first: write the spec for editing and stop
  dryRun?: boolean; // TEN-UX-45: validate, preflight, print provider/model/cap, exit 0 without a run
  json?: boolean; // --dry-run --json: the same dry run as one JSON object (commands/dry_run_contract.ts); --json is refused without --dry-run
  noPr?: boolean; // --attempts / --spec only: forwarded to engine10; absent = normal PR behavior
}

export const START_USAGE =
  "usage: loki start <spec> [--max-iterations N] [--max-retries N] [--budget-limit USD] [--max-time DUR] [--verify-max-time DUR]\n" +
  "                        [--provider claude|opencode] [--session-model small|medium|high|opus|sonnet|haiku] [--session full|bare|auto]\n" +
  "                        [--completion-promise TEXT] [--base-wait S] [--max-wait S]\n" +
  "                        [--prd FILE | --brief TEXT] [--simple|--complex] [--allow-haiku]\n" +
  "                        [--regen-prd] [--skip-memory] [--cost lean|off] [--haiku]\n" +
  "                        [--spec FILE | --spec-first] [--dry-run]\n" +
  "                        [--plan-model M] [--dev-model M] [--test-model M] [--review-model M] [--advisor-model M]\n" +
  "                        [--helper-model M] [--escalate-model M] [--models plan=M,dev=M,...]\n" +
  "                        [--workspace NAME | --deploy [--health-url URL [--health-match STR]] [--auto-rollback]\n" +
  "                                  [--destination preview|staging|production] [--canary] [--env-file FILE] [--domain HOST] [--github]]\n" +
  "  <spec> = a PRD path, or a one-line brief. (Issue refs / --github / --parallel /\n" +
  "  --sandbox, opencode, and other shell-adapter paths run on the bash route automatically.)\n" +
  "  --workspace NAME  run the loki.yaml workspace NAME for the brief; --deploy deploys after the run through the gated loki deploy --execute\n" +
  "  --cost lean|off   opt-in cost profile (also LOKI_COST_PROFILE=lean): sets LOKI_ROUTER=auto, LOKI_E10_TRIM=1, LOKI_E10_SMALL_NO_RUNNER=1 and LOKI_E10_SMALL_MAX_CHARS=1200 unless already set; recorded in .loki/cost-profile.json\n" +
  "  --haiku          opt in to Haiku for implement and fix (LOKI_ROUTER=auto, the lean levers, plus LOKI_COST_FIRST=1). A failed check climbs to Sonnet. Without it the model is the provider default, same as a raw session\n" +
  "  Proof            loki start sets LOKI_MUTATION_STRICT=1 and LOKI_E10_TRIM=1 unless you set them. A change to code is not VERIFIED when its own tests also pass on the old code. Tool logs are trimmed before the next turn. Opt out with either var set to 0\n" +
  "  --plan-model M ... --models plan=M,dev=M,test=M,review=M,advisor=M,helper=M,escalate=M\n" +
  "                pick the model per role (M = haiku|sonnet|opus|fable or a model id; an opencode id on opencode). Roles: plan (the plan session),\n" +
  "                dev (implement, fix, extra attempts), test (Wall tests, exec spec, prove), review (cross-review, acceptance check, attempt pick,\n" +
  "                referee), advisor (consult and the router advisor), helper (intake checks), escalate (a fix round after a repeated failure).\n" +
  "                Also LOKI_ROLE_<ROLE> or LOKI_MODELS. A set role is exact: never capped, downgraded or climbed; a dev pin escalates only to\n" +
  "                --escalate-model. Unset roles keep Loki's choice. Older per-call variables (LOKI_E10_WALL_TIER, LOKI_E10_CONSULT_MODEL, ...) still win\n" +
  "                --advisor-model picks the advisor's model only; it does not turn the advisor on. Turn it on with LOKI_E10_OPUS_CONSULT=1 (the consult)\n" +
  "                or LOKI_ADVISOR=1 (the advisor tool alone; LOKI_ROUTER=1 or auto also attaches it)\n" +
  "  --fresh       skip the offer to resume an interrupted or cancelled run (also LOKI_NO_RESUME=1); without it, loki start offers to resume or start fresh itself; on an issue whose open Loki draft a rerun would continue, it starts over and the new pull request names the one it replaces\n" +
  "  --base-current  build on the branch you are on and open the pull request into that branch (also LOKI_BASE_CURRENT=1); without it, a run started on a branch that is not in the pull request's target starts from the target, so the pull request holds only this change\n" +
  "  --dry-run     validate every flag, run the preflight and print the provider, model and cost cap this run would use, then exit 0 without spending a token\n" +
  "  --spec-first  write the acceptance criteria to .loki/specs/<slug>.md and stop, so you can edit them\n" +
  "  --spec FILE   run Loki 10 against an edited spec as the authoritative intent (a spec that does not parse exits 2 with the line)\n" +
  "  --budget-limit USD  per-run spend cap (default: none, with an API key or on a subscription; see docs/cost-controls.md)\n" +
  "  --max-time DUR      outer time limit the run finishes inside, sealing what is done (LOKI_RUN_DEADLINE_S): seconds, or 90m / 2h.\n" +
  "  --verify-max-time DUR  time limit for one verify stage (LOKI_E10_VERIFY_MAX_S): seconds, or 90m / 2h. Default: none.\n" +
  "                      Default: none. With no limit the run stops when it is done or makes no progress, with a draft PR of what is done.\n" +
  "       loki start <spec> --attempts N [--no-pr] [--provider P] [--budget USD] [--session-model T]\n" +
  "  --attempts N  run N (1-5) independent Loki 10 engine attempts in separate git worktrees; the one with\n" +
  "                the most executed passing checks is applied and every loser is recorded on the attempts\n" +
  "                receipt. Without --no-pr the winner alone is pushed and opened as a draft PR. Runner-only flags are refused with --attempts.\n" +
  "\nExamples:\n" +
  "  loki start \"build a todo app\"      # brief\n" +
  "  loki start ./prd.md                 # PRD file\n" +
  "  loki start owner/repo#123           # GitHub issue ref\n";

// Parse the reconciled flag surface into RunnerOpts (+ apply env-mapping flags to
// process.env), or return an error/terminal exit code. Value 0 = handled+exit
// (e.g. --help). Exported for a pure unit test. `applyEnv` lets the test capture
// env writes instead of mutating process.env.
export function parseStartArgs(
  args: readonly string[],
  err: (s: string) => void = (s) => process.stderr.write(s),
  out: (s: string) => void = (s) => process.stdout.write(s),
  applyEnv: (k: string, v: string) => void = (k, v) => {
    process.env[k] = v;
  },
): ParsedStartOpts | number {
  // --help / -h: print usage and exit 0 (terminal pre-loop arg).
  if (args.includes("--help") || args.includes("-h")) {
    out(START_USAGE);
    return 0;
  }

  const attemptsMode = hasAttemptsFlag(args);
  const specMode = hasSpecFlag(args);
  if (attemptsMode && specMode) {
    err("start: --spec / --spec-first cannot be combined with --attempts\n");
    return 2;
  }
  const accepted = acceptedFlags(attemptsMode, specMode);

  // Single pass: validate flag names, collect the spec, apply bool/env flags.
  // `--` ends options: the next token is the spec regardless of leading dashes.
  let spec: string | undefined;
  let endOfOpts = false;
  const seenValueFlags = new Set<string>();
  let jsonDry = false;
  const valueFlagSet = specMode ? SPEC_VALUE_FLAGS : attemptsMode ? ATTEMPTS_VALUE_FLAGS : VALUE_FLAGS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (endOfOpts) {
      if (spec === undefined) spec = a;
      continue;
    }
    if (a === "--") {
      endOfOpts = true;
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (a === "--json" && args.includes("--dry-run")) { jsonDry = true; continue; } // the dry run's JSON form; any other use of --json is refused below as before
      if (!accepted.has(name)) {
        if (attemptsMode || specMode) {
          err(`start: flag ${name} is not supported by loki start ${attemptsMode ? "--attempts" : "--spec"} (attempts run only the Loki 10 engine).\n`);
          err("Runner and orchestration flags were only honored by the legacy loop; remove them or drop --attempts.\n");
          return 2;
        }
        const near = suggestWord(name, [...accepted].filter((f) => f.startsWith("--")));
        err(`start: flag ${name} is not supported by loki start.${near ? ` Did you mean ${near}?` : ""}\n`);
        err("Run 'loki start --help' to see the supported flags.\n");
        return 2;
      }
      // TEN-UX-56: a repeated single-value flag is refused, never silently first-wins.
      if (valueFlagSet.has(name)) {
        if (seenValueFlags.has(name)) {
          err(`start: ${name} was given more than once; pass it a single time\n`);
          return 2;
        }
        seenValueFlags.add(name);
      }
      const boolEnv = BOOL_ENV_FLAGS.get(name);
      if (name === "--haiku") { // the lean profile's levers plus LOKI_COST_FIRST; explicit env wins
        const kept = routerKeptNote("--haiku", process.env); if (kept) err(kept + "\n");
        for (const [k, v] of Object.entries({ ...COST_PROFILES.lean, LOKI_COST_FIRST: "1" })) {
          if (process.env[k] === undefined || process.env[k] === "") applyEnv(k, v);
        }
        continue;
      }
      if (boolEnv) {
        applyEnv(boolEnv[0], boolEnv[1]);
        continue;
      }
      if ((specMode ? SPEC_NOOP_BOOL_FLAGS : attemptsMode ? ATTEMPTS_NOOP_BOOL_FLAGS : NOOP_BOOL_FLAGS).has(name)) continue;
      if (TIME_FLAGS[name]) { // NO-DEFAULT-BUDGET: no time limit is set by default; these set the user's own
        const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1], sec = parseDurationS(v);
        if (sec === null) { err(`start: ${name} needs a duration (seconds, or 90m / 2h), got '${v ?? ""}'\n`); return 2; }
        applyEnv(TIME_FLAGS[name]!, String(sec)); if (!a.includes("=")) i++; continue;
      }
      if (TEXT_VALUE_FLAGS.has(name)) {
        const inline = a.includes("=");
        const v = inline ? a.slice(a.indexOf("=") + 1) : args[i + 1];
        if (v === undefined || v === "" || (!inline && v.startsWith("-"))) {
          err(`start: ${name} needs a value, got ${v === undefined ? "nothing" : v === "" ? "an empty value" : `'${v}'`} (use ${name}=VALUE for a dash-leading value)\n`);
          return 2;
        }
      }
      // value-flag: skip its value token (unless inline --flag=value)
      if ((specMode ? SPEC_VALUE_FLAGS : attemptsMode ? ATTEMPTS_VALUE_FLAGS : VALUE_FLAGS).has(name) && !a.includes("=")) i++;
      continue;
    }
    // bare token: the spec (first one wins)
    if (spec === undefined) spec = a;
  }

  // --prd / --brief override the positional spec.
  const prdFlag = argVal(args, "--prd");
  const briefFlag = argVal(args, "--brief");
  const specFlag = argVal(args, "--spec");
  const specFirst = args.includes("--spec-first");
  if (specFlag !== undefined && specFirst) {
    err("start: --spec and --spec-first cannot be combined\n");
    return 2;
  }
  // TEN-UX-32: two or more different spec sources are refused, never silently dropped.
  const sources: Array<[string, string]> = [];
  if (spec !== undefined) sources.push(["positional spec", spec]);
  if (prdFlag !== undefined) sources.push(["--prd", prdFlag]);
  if (briefFlag !== undefined) sources.push(["--brief", briefFlag]);
  if (new Set(sources.map(([, v]) => v)).size > 1) {
    err(`start: conflicting spec sources, pick one: ${sources.map(([n, v]) => `${n} ${JSON.stringify(v)}`).join(", ")}\n`);
    return 2;
  }
  const resolvedSpec = prdFlag ?? briefFlag ?? spec ?? (specFlag !== undefined ? "" : undefined);
  if (resolvedSpec === undefined || (resolvedSpec === "" && specFlag === "")) {
    err("start: a spec source (PRD path, --prd FILE, --brief TEXT, or issue ref) is required\n");
    err(START_USAGE);
    return 2;
  }

  const providerRaw = argVal(args, "--provider");
  if (providerRaw && !VALID_PROVIDERS.has(providerRaw)) {
    err(unsupportedProviderMessage("start", "--provider", providerRaw));
    return 2;
  }
  // Generic capability vocabulary (small|medium|high) is translated onto the
  // canonical tier names before validation. Mirrors loki_tier_alias() in
  // providers/models.sh and run.sh's entry-point case.
  const tierRaw = GENERIC_TIERS[argVal(args, "--session-model") ?? ""]
    ?? argVal(args, "--session-model");
  if (tierRaw && !VALID_TIERS.has(tierRaw)) {
    err(
      `start: unknown --session-model '${tierRaw}' ` +
        `(small|medium|high, planning|development|fast, or opus|sonnet|haiku|fable)\n`,
    );
    return 2;
  }
  // Export the pin the way run.sh does (translated, e.g. high -> planning), so
  // the provider's opus pin and every child process read the same value.
  if (tierRaw) applyEnv("LOKI_SESSION_MODEL", tierRaw);
  const sessionMode = argVal(args, "--session"); if (sessionMode !== undefined) applyEnv("LOKI_SESSION", sessionMode); // BARE-SESSION: validated in one place, engine10/supervisor.ts
  // ROLE-MODELS: --plan-model, --dev-model, --test-model, --review-model, --advisor-model, --helper-model, --escalate-model and --models.
  const roleEnv: Record<string, string> = {};
  for (const [flag, key] of ROLE_FLAGS) { const v = argVal(args, flag); if (v !== undefined) roleEnv[key] = v; }
  try { roleSettings({ ...process.env, ...roleEnv }); } catch (e) { err(`start: ${(e as Error).message}\n`); return 2; }
  for (const [k, v] of Object.entries(roleEnv)) applyEnv(k, v);

  // TEN-COST-01: opt-in cost profile; fills only unset levers, records them, names them on one line.
  // TEN-COST-27: loki.yaml cost.profile is the team default; --cost and LOKI_COST_PROFILE win. An invalid yaml value warns and falls back.
  let costRaw = args.find((a) => a.startsWith("--cost="))?.slice("--cost=".length) ?? argVal(args, "--cost") ?? process.env["LOKI_COST_PROFILE"];
  if (costRaw === undefined) {
    for (const t of lokiYamlTexts(process.cwd())) {
      const v = yamlKey(t, "cost", "profile");
      if (v === null) continue;
      if (Object.hasOwn(COST_PROFILES, v.trim().toLowerCase())) costRaw = v;
      else err(`start: ignoring loki.yaml cost.profile '${v}' (expected lean or off)\n`);
      break;
    }
  }
  try {
    const kept = (costRaw ?? "").trim().toLowerCase() === "lean" && !args.includes("--haiku") ? routerKeptNote("--cost lean", process.env) : ""; if (kept) err(kept + "\n");
    const note = applyCostProfile(costRaw, process.env, applyEnv, process.env["LOKI_DIR"] ?? ".loki");
    if (note) out(note + "\n");
  } catch (e) {
    err(`start: ${(e as Error).message}\n`);
    return 2;
  }

  // TEN-COST-36: a present numeric flag with a missing, non-numeric, zero or negative value is an error, not a silent default.
  for (const f of ["--max-iterations", "--max-retries", "--budget-limit", "--budget", "--base-wait", "--max-wait"]) {
    if (!accepted.has(f) || !args.some((a) => a === f || a.startsWith(`${f}=`))) continue;
    const v = argVal(args, f);
    if (posNum(v) === undefined) {
      err(`start: ${f} must be a positive number, got '${v ?? ""}'\n`);
      return 2;
    }
  }

  // --budget is an alias of --budget-limit (bash divergence closed).
  // TEN-COST-43: both spellings with different values is an error, never first-wins.
  const bl = argVal(args, "--budget-limit");
  const bb = argVal(args, "--budget");
  if (bl !== undefined && bb !== undefined && posNum(bl) !== posNum(bb)) {
    err(`start: conflicting budget flags, pick one: --budget-limit ${bl}, --budget ${bb}\n`);
    return 2;
  }
  const budget = posNum(bl ?? bb);

  let attempts: number | undefined;
  if (attemptsMode) {
    const attemptsRaw = argVal(args, "--attempts") ?? args.find((a) => a.startsWith("--attempts="))?.slice("--attempts=".length);
    if (attemptsRaw === undefined || !/^[1-5]$/.test(attemptsRaw)) {
      err(`start: --attempts must be an integer from 1 to 5, got '${attemptsRaw ?? ""}'\n`);
      return 2;
    }
    attempts = Number(attemptsRaw);
  }

  return {
    ...(attempts !== undefined ? { attempts } : {}),
    ...((attemptsMode || specMode) && args.includes("--no-pr") ? { noPr: true } : {}),
    ...(args.includes("--dry-run") ? { dryRun: true } : {}),
    ...(jsonDry ? { json: true } : {}),
    ...(args.includes("--fresh") ? { fresh: true } : {}), // #687: the engine also needs it, to start an issue over instead of continuing its open draft
    ...(specFlag ? { specPath: specFlag } : {}),
    ...(specFirst ? { specFirst: true } : {}),
    prdPath: resolvedSpec,
    ...(prdFlag === undefined && briefFlag !== undefined ? { brief: true as const } : {}),
    provider: providerRaw as ProviderName | undefined,
    maxIterations: posNum(argVal(args, "--max-iterations")),
    maxRetries: posNum(argVal(args, "--max-retries")),
    budgetLimit: budget,
    sessionModel: tierRaw as SessionTier | undefined,
    completionPromise: argVal(args, "--completion-promise"),
    baseWaitSeconds: posNum(argVal(args, "--base-wait")),
    maxWaitSeconds: posNum(argVal(args, "--max-wait")),
  };
}

/** TEN-STABILITY-30: a path-shaped spec (or any --prd value) that does not exist is an error, never a paid run on the path string as an inline brief. Issue refs, URLs and multi-word briefs are not path-shaped. Returns the message, or null. */
export function missingPrdMessage(args: readonly string[], spec: string, exists: (p: string) => boolean = pathExists): string | null {
  if (spec === "") return null;
  const fromFlag = argVal(args, "--prd") !== undefined || args.some((a) => a.startsWith("--prd="));
  if (!fromFlag) {
    if (argVal(args, "--brief") !== undefined || args.some((a) => a.startsWith("--brief="))) return null;
    const noRef = !/#|^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec);
    const spacedPath = /\s/.test(spec) && !/[\r\n]/.test(spec) && spec.includes("/") && /\.(md|txt|pdf|docx|ya?ml|json)$/i.test(spec); // TEN-UX-50: "My Docs/prd.md"
    const pathShaped = noRef && (spacedPath || (!/\s/.test(spec) && (spec.includes("/") || /\.(md|txt|pdf|docx|ya?ml|json)$/i.test(spec))));
    if (!pathShaped) return null;
  }
  return exists(spec) ? null : `PRD file not found: ${spec}\n`;
}

export const SPEC_MAX_BYTES = 32 * 1024 * 1024;
// stdlib-only docx reader: the last-resort extractor when neither pandoc nor textutil is on PATH.
const DOCX_PY = "import sys,zipfile,re,html\nx=zipfile.ZipFile(sys.argv[1]).read('word/document.xml').decode('utf8')\nx=re.sub(r'</w:p>','\\n',x)\nx=re.sub(r'<w:tab/>','\\t',x)\nprint(html.unescape(re.sub(r'<[^>]+>','',x)))";

/** FC-BINARY-SPEC-READ-AS-UTF8: a .pdf or .docx spec is converted to text before any reader sees it. Returns the text, or an error message (missing extractor naming the install, encrypted, over 32 MB, or no text layer). Never returns binary bytes. */
export interface SpecAnchor { page?: number; line?: number; paragraph?: number; text: string; ocr?: true }
const OCR_HINT = "install ocrmypdf (brew install ocrmypdf, or apt install ocrmypdf) or tesseract (brew install tesseract, or apt install tesseract-ocr)";

/** Page and line anchors for a PDF: pages split on form feed, line numbers count every line on the page (blank ones too) so they match a viewer of the .txt page. Blank lines emit no anchor. */
export function pdfAnchors(pages: readonly string[], ocrPages: ReadonlySet<number> = new Set()): SpecAnchor[] {
  const out: SpecAnchor[] = [];
  pages.forEach((pg, pi) => pg.split("\n").forEach((t, li) => { if (t.trim() !== "") out.push({ page: pi + 1, line: li + 1, text: t, ...(ocrPages.has(pi + 1) ? { ocr: true as const } : {}) }); }));
  return out;
}

/** Paragraph anchors for a DOCX: pandoc wraps a paragraph over several lines, so its paragraphs are the blank-line separated blocks; textutil and the stdlib reader emit one paragraph per line. */
export function docxAnchors(text: string, byBlock: boolean): SpecAnchor[] {
  const parts = byBlock ? text.split(/\n[ \t]*\n/) : text.split("\n");
  const out: SpecAnchor[] = [];
  for (const raw of parts) { const t = byBlock ? raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ") : raw; if (t.trim() !== "") out.push({ paragraph: out.length + 1, text: t }); }
  return out;
}

/** OCR one PDF page (1-based) with ocrmypdf (preferred) or pdftoppm+tesseract, when installed. Returns null when no OCR tool works. */
function ocrPage(path: string, n: number, env: NodeJS.ProcessEnv): string | null {
  const dir = mkdtempSync(join(tmpdir(), "spec-ocr-"));
  const sp = (cmd: string, argv: string[]) => spawnSync(cmd, argv, { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 300_000 });
  try {
    const o = join(dir, "ocr.pdf");
    if ((sp("ocrmypdf", ["--force-ocr", "--pages", String(n), path, o]).status ?? 1) === 0) {
      const t = sp("pdftotext", ["-f", String(n), "-l", String(n), "-layout", o, "-"]);
      if (t.status === 0) return t.stdout;
    }
    if ((sp("pdftoppm", ["-f", String(n), "-l", String(n), "-r", "300", "-png", path, join(dir, "pg")]).status ?? 1) === 0) {
      const img = readdirSync(dir).find((f) => f.endsWith(".png"));
      if (img) { const t = sp("tesseract", [join(dir, img), "stdout"]); if (t.status === 0) return t.stdout; }
    }
    return null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function extractSpecText(path: string, env: NodeJS.ProcessEnv = process.env): { text: string; anchors: SpecAnchor[]; warnings: string[] } | { error: string } {
  const ext = /\.(pdf|docx)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext) return { error: `start: not a binary spec: ${path}\n` };
  if (statSync(path).size > SPEC_MAX_BYTES) return { error: `start: ${path} is over the 32 MB spec limit\n` };
  const run = (cmd: string, argv: string[]): { ok: boolean; missing: boolean; out: string; err: string } => {
    const r = spawnSync(cmd, argv, { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
    return { ok: r.status === 0, missing: (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT", out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  let text = "", anchors: SpecAnchor[] = [], byBlock = false;
  const warnings: string[] = [];
  if (ext === "pdf") {
    const info = run("pdfinfo", [path]);
    if (/^Encrypted:\s+yes/im.test(info.out)) return { error: `start: ${path} is an encrypted PDF; remove the encryption and retry\n` };
    const r = run("pdftotext", ["-layout", path, "-"]);
    if (r.missing) return { error: "start: reading a PDF spec needs pdftotext (install poppler: brew install poppler, or apt install poppler-utils)\n" };
    if (!r.ok) return { error: /password|encrypt/i.test(r.err) ? `start: ${path} is an encrypted PDF; remove the encryption and retry\n` : `start: pdftotext failed on ${path}: ${r.err.trim().split("\n")[0] ?? ""}\n` };
    text = r.out;
    const pages = text.split("\f");
    if (pages.length > 1 && pages[pages.length - 1]!.trim() === "") pages.pop();
    const blank = pages.flatMap((pg, i) => (pg.trim() === "" ? [i + 1] : []));
    const ocrd = new Set<number>(), missed: number[] = [];
    for (const n of blank) { const o = ocrPage(path, n, env); if (o !== null && o.trim() !== "") { pages[n - 1] = o; ocrd.add(n); } else missed.push(n); }
    if (ocrd.size > 0) text = pages.join("\f") + (r.out.endsWith("\f") ? "\f" : "");
    if (missed.length > 0 && missed.length < pages.length) warnings.push(`start: ${path}: page${missed.length > 1 ? "s" : ""} ${missed.join(", ")} had no text layer and were not read; ${OCR_HINT}\n`);
    anchors = pdfAnchors(pages, ocrd);
  } else {
    const tries: [string, string[]][] = [["pandoc", ["-t", "plain", path]], ["textutil", ["-convert", "txt", "-stdout", path]], ["python3", ["-c", DOCX_PY, path]]];
    let last: ReturnType<typeof run> | null = null;
    for (const [cmd, argv] of tries) { const r = run(cmd, argv); if (r.missing) continue; last = r; if (r.ok) { text = r.out; byBlock = cmd === "pandoc"; break; } }
    if (last === null) return { error: "start: reading a DOCX spec needs pandoc (brew install pandoc, or apt install pandoc)\n" };
    if (!last.ok) return { error: `start: could not read ${path} as DOCX: ${last.err.trim().split("\n")[0] ?? ""}\n` };
  }
  if (text.replace(/\s/g, "") === "") return { error: `start: ${path} has no extractable text (a scanned document needs OCR first; ${OCR_HINT})\n` };
  if (ext === "docx") anchors = docxAnchors(text, byBlock);
  return { text, anchors, warnings };
}

/** Extracts a .pdf/.docx spec to <cwd>/.loki/spec-extracted/<name>.txt so every downstream reader sees text; returns the new path, null for a non-binary or absent spec, or an error. */
export function textSpecPath(spec: string, cwd: string, env: NodeJS.ProcessEnv = process.env): { path: string } | { error: string } | null {
  if (!/\.(pdf|docx)$/i.test(spec) || !pathExists(spec) || !statSync(spec).isFile()) return null;
  const r = extractSpecText(spec, env);
  if ("error" in r) return r;
  const dir = join(cwd, ".loki", "spec-extracted"), out = join(dir, `${basename(spec)}.txt`);
  mkdirSync(dir, { recursive: true }); writeFileSync(out, r.text);
  writeFileSync(join(dir, `${basename(spec)}.anchors.json`), JSON.stringify(r.anchors, null, 1) + "\n");
  for (const w of r.warnings) process.stderr.write(w);
  return { path: resolve(out) };
}

/** FC-BINARY-SPEC-READ-AS-UTF8: the bash-diverted start (--workspace/--deploy) takes its spec as a positional arg; every .pdf/.docx arg is swapped for its extracted text path, so autonomy/run.sh never reads binary bytes. */
export function textifyBashArgs(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): { args: string[] } | { error: string } {
  const out: string[] = [];
  for (const a of args) {
    const t = a.startsWith("-") ? null : textSpecPath(a, cwd, env);
    if (t && "error" in t) return t;
    out.push(t ? t.path : a);
  }
  return { args: out };
}

/** `loki internal spec-text <path>`: prints the text path for a .pdf/.docx (or the path itself for any other file), so non-TS readers (the MCP server) share this one extractor. Exit 2 with the error on stderr when it cannot be read as text. */
export function runInternalSpecText(args: readonly string[], cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): number {
  const spec = args[0];
  if (!spec) { process.stderr.write("spec-text: usage: loki internal spec-text <path>\n"); return 2; }
  const t = textSpecPath(spec, cwd, env);
  if (t && "error" in t) { process.stderr.write(t.error); return 2; }
  process.stdout.write(`${t ? t.path : spec}\n`);
  return 0;
}

/** Which engine10 path a parsed start takes: a spec run, else N attempts (N=1, the default, is one plain engine10 run). */
export function startEngine(o: ParsedStartOpts): "attempts" | "spec" {
  return o.specPath !== undefined || o.specFirst ? "spec" : "attempts";
}

/** A jira:/linear: ref exports LOKI_WRITEBACK_ISSUE and LOKI_WRITEBACK_KIND so tracker writeback keys off the intake ref (returns a copy when set). */
export function writebackEnv(task: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const m = /^(jira|linear):([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(task.trim());
  return m ? { ...env, LOKI_WRITEBACK_ISSUE: m[2]!.toUpperCase(), LOKI_WRITEBACK_KIND: m[1]! } : env;
}

/** The largest PRD engine10 takes (mirrors _ROUTE_PRD_MAX in autonomy/route.sh): it carries the task in single strings, capped at 128 KiB on Linux. */
export const PRD_MAX = 100000;

/** The engine10 argv for one start (pure; the cap flag reaches the plan route too). */
export function engineArgv(o: ParsedStartOpts, task: string, forceNoPr: boolean): string[] {
  // #759 (as autonomy/route.sh): a --brief value, a spec file's content or a dash-leading task goes last, after `--`, so it is never read as a flag or an engine10 command word
  const sep = !o.specFirst && task !== "" && (o.brief === true || task !== o.prdPath || task.startsWith("-"));
  const argv = o.specFirst ? [process.argv[1] ?? "", "engine10", "plan", task, "--spec"] : [process.argv[1] ?? "", "engine10", ...(task && !sep ? [task] : [])];
  if (o.specPath) argv.push("--spec", o.specPath);
  if (o.specFirst) { if (o.provider) argv.push("--provider", o.provider); if (o.budgetLimit !== undefined) argv.push("--max-cost", String(o.budgetLimit)); return argv; }
  if (forceNoPr || o.noPr) argv.push("--no-pr");
  if (o.fresh) argv.push("--fresh");
  if (o.provider) argv.push("--provider", o.provider);
  if (o.budgetLimit !== undefined) argv.push("--max-cost", String(o.budgetLimit)); // FC-37: per-run cap, never dropped
  if (sep) argv.push(...(o.brief === true ? ["--words"] : []), "--", task); // #765: a --brief value is marked as words for the engine too (engine10/supervisor.ts WORDS_FLAG)
  return argv;
}
/** One engine10 run (FC-38: the only engine `start --attempts` may reach; it seals a receipt). */
async function runEngine10(cwd: string, o: ParsedStartOpts, env: NodeJS.ProcessEnv, forceNoPr: boolean): Promise<number> {
  const { existsSync, readFileSync, statSync } = await import("node:fs");
  const spec = o.prdPath;
  const task = !o.brief && spec !== "" && existsSync(spec) && statSync(spec).isFile() ? readFileSync(spec, "utf8") : spec;
  if (o.brief !== true) env = writebackEnv(task, env); // #765: a --brief value that reads "jira:X-1" is words, never a tracker ref to write back to
  return await spawnEngine(cwd, engineArgv(o, task, forceNoPr), env);
}

async function spawnEngine(cwd: string, argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { spawn } = await import("node:child_process");
  return await new Promise<number>((resolveExit) => {
    const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, ...argv], { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", () => resolveExit(1));
    child.on("close", (code) => resolveExit(code ?? 1));
  });
}

/** PATH slice: --workspace / --deploy (and their --health-url / --auto-rollback modifiers) are bash-route orchestration. Alone they divert to autonomy/loki; with --attempts or --spec they fall through and are refused loudly. */
export function isBashOnlyStart(args: readonly string[]): boolean {
  if (hasAttemptsFlag(args) || hasSpecFlag(args)) return false;
  return args.some((a) => a === "--workspace" || a.startsWith("--workspace=") || a === "--deploy");
}

/** TEN-DEPLOY-19: --health-url must be http(s) with a host and --domain a bare hostname; null when valid or absent (a missing value is left to the bash parser). */
export function deployFlagError(args: readonly string[]): string | null {
  const val = (name: string): string | undefined => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? "";
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      if (a === name) {
        const n = args[i + 1];
        return n !== undefined && !n.startsWith("-") ? n : undefined;
      }
    }
    return undefined;
  };
  // TEN-DEPLOY-26: a value flag with no value is named here, before the paid build
  for (const f of ["--health-url", "--domain", "--destination", "--env-file"]) {
    const i = args.indexOf(f);
    if (i >= 0 && (args[i + 1] === undefined || args[i + 1]!.startsWith("-"))) return `start: ${f} requires a value\n`;
  }
  const health = val("--health-url");
  if (health !== undefined) {
    let ok = false;
    try {
      const u = new URL(health);
      ok = (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
    } catch {
      ok = false;
    }
    if (!ok) return `start: --health-url must be an http or https URL with a host, got '${health}'\n`;
  }
  const domain = val("--domain");
  if (domain !== undefined && !/^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(domain)) {
    return `start: --domain must be a bare hostname (no scheme, path or port), got '${domain}'\n`;
  }
  const envFile = val("--env-file"); // TEN-DEPLOY-20: fail before the build, not after
  if (envFile !== undefined) {
    let ok = false;
    try {
      accessSync(envFile, fsConstants.R_OK);
      ok = statSync(envFile).isFile();
    } catch {
      ok = false;
    }
    if (!ok) return `start: --env-file '${envFile}' does not exist or is not a readable file\n`;
  }
  // TEN-DEPLOY-21: mirror loki deploy's destination enum, health-url requirement and canary rule before the paid build
  const dest = val("--destination");
  if (dest !== undefined && !["preview", "staging", "production"].includes(dest)) return `start: --destination must be one of: preview, staging, production, got '${dest}'\n`;
  if (args.includes("--auto-rollback") && health === undefined) return "start: --auto-rollback requires --health-url (no health signal, no rollback)\n";
  if (val("--health-match") !== undefined && health === undefined) return "start: --health-match requires --health-url\n";
  if (args.includes("--canary") && dest !== undefined && dest !== "production") return "start: --canary only applies to --destination production\n";
  return null;
}

const START_ENV_NAMES = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG", "TZ", "CI", "NO_COLOR", "SSH_AUTH_SOCK", "LOKI_RUN_TMP"]);
const START_ENV_PREFIXES = ["LOKI_", "LC_", "XDG_", "NODE_", "BUN_", "ANTHROPIC_", "CLAUDE_", "OPENAI_", "GEMINI_", "GOOGLE_", "OPENROUTER_", "OLLAMA_", "AWS_", "AZURE_", "GH_", "GITHUB_"];
/** Scoped child env for the bash divert: an explicit allowlist (plan section 3), never the whole env plus unrelated secrets. */
export function scopedStartEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (START_ENV_NAMES.has(k) || START_ENV_PREFIXES.some((p) => k.startsWith(p)))) out[k] = v;
  }
  return out;
}

/** TEN-UX-45: what `loki start --dry-run` prints; runs the real preflight (read-only: an uninitialised folder is reported, never git-initialised) and spends nothing. Returns the exit code. */
export async function dryRunStart(o: ParsedStartOpts, repoDir: string, env: NodeJS.ProcessEnv, out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s)): Promise<number> {
  const rp = resolveRunProvider(o.provider, env, repoDir), provider = rp.provider; // the saved project choice counts here too, so the preview names the provider the run would use
  if (rp.refusal) { err(rp.refusal); return 2; }
  if (!VALID_PROVIDERS.has(provider)) { err(unsupportedProviderMessage("start", "LOKI_PROVIDER", provider)); return 2; }
  const { resolveCap, capNote } = await import("../e10ext/budget_cap.ts");
  const cap = resolveCap(o.budgetLimit !== undefined ? String(o.budgetLimit) : null, repoDir, env);
  if ("error" in cap) { err(`start: ${cap.error}\n`); return 2; }
  const inRepo = (await safeGitRun(repoDir, ["rev-parse", "--is-inside-work-tree"], { env: env as Record<string, string>, timeoutMs: 10000 })).stdout.trim() === "true";
  if (inRepo) {
    const { checkPreflight } = await import("../engine10/preflight.ts");
    const pf = await checkPreflight({ repoDir, provider, pr: o.noPr !== true, env });
    for (const w of pf.warnings) err(`${w}\n`);
    if (pf.fatal) { err(`start: dry-run preflight failed: ${pf.fatal}\n`); return 2; }
  } else {
    out("preflight: this folder is not a git repository; loki start would set one up if the folder is empty\n");
  }
  out(`dry-run: provider ${provider}, model ${o.sessionModel ?? "default tier routing"}, ${capNote(cap.usd, cap.source).replace("(--max-cost)", "(--budget-limit)")}, spec ${JSON.stringify(o.prdPath || o.specPath || "")}\n`);
  // ROLE-MODELS: refused as the real start refuses (the provider is resolved here, the saved choice included), then the real start's models line and
  // one line per role; rolePreview is also what `loki internal role-preview` prints for an issue reference (autonomy/route.sh), so both forms agree.
  const rp2 = rolePreview(env as NodeJS.ProcessEnv, provider);
  if ("error" in rp2) { err(`start: ${rp2.error}\n`); return 2; }
  for (const l of rp2.lines) out(`${l}\n`);
  out("dry-run: flags valid, preflight passed, nothing was run and no tokens were spent\n");
  return 0;
}

/** SB-12: test seam for the offer's tty and reader (production leaves it empty). */
export const startRecoveryHooks: { deps?: import("../util/run_outputs.ts").ResumeDeps; afterOffer?: () => number; verifyPr?: (args: readonly string[]) => Promise<number> } = {};

/** SB-12: the one resume offer for `loki start <spec>`, made here while the parent owns the terminal (the engine child gets stdin "ignore").
 *  Returns an exit code when the user resumed, else null; on null it sets LOKI_NO_RESUME=1 so no engine child (or attempt) offers a second time.
 *  --attempts never offers Resume (noPr), since N fresh runs are being asked for. */
export async function offerInterruptedRun(o: ParsedStartOpts, cwd: string): Promise<number | null> {
  if (process.env["LOKI_NO_RESUME"] === "1") return null;
  try {
    const { existsSync, readFileSync, statSync } = await import("node:fs"), { safeGit } = await import("../util/safe_git.ts"), { startRecovery } = await import("../util/run_outputs.ts");
    const spec = o.prdPath, task = !o.brief && spec !== "" && existsSync(spec) && statSync(spec).isFile() ? readFileSync(spec, "utf8") : spec;
    const rec = await startRecovery(safeGit(cwd, ["rev-parse", "--show-toplevel"]).trim(), task, o.noPr === true || o.attempts !== undefined, startRecoveryHooks.deps ?? {});
    if (rec !== null) return rec;
  } catch { /* not a repo: nothing to offer */ }
  process.env["LOKI_NO_RESUME"] = "1";
  return null;
}

/** A github.com pull request URL (host case-insensitive, optional www., http or https) as the canonical https URL, else null. */
export function canonicalPrUrl(a: string): string | null {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(a);
  return m ? `https://github.com/${m[1]!}/pull/${m[2]!}` : null;
}

/** The route `loki start <PR url> --explain-route` prints; the text mirrors loki_route_print in autonomy/route.sh. */
export function prRouteText(url: string, json: boolean): string {
  const reason = "pull request URL: verify-pr seals it; no plan or implement stage, nothing is pushed";
  if (json) return `${JSON.stringify({ engine: "verify-pr", adapter: "verify-pr", provider: "n/a", model: "n/a (no model call)", input_type: "pr", input: url.length > 72 ? `${url.slice(0, 69)}...` : url, reason, capability_differences: [], run_cap_s: null })}\n`;
  const shown = url.length > 72 ? `${url.slice(0, 69)}...` : url;
  return `engine:   verify-pr\nadapter:  verify-pr\nprovider: n/a\nmodel:    n/a (no model call)\ninput:    pr (${shown})\nreason:   ${reason}\n`;
}

/** The verify-pr argv for `loki start` args holding a PR URL (null when none does). Only --json, --out and --no-pr are honored; any other flag, a second input or a PR-shaped URL parsePrRef rejects is refused, never dropped. --explain-route prints the route instead of running. */
export function prStartArgs(args: readonly string[], parsePrRef: (s: string) => unknown): { argv: string[]; explain: string | null } | { error: string } | null {
  let url: string | null = null, bad = "", badRef = "", extra = "", explain = false, json = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") return null;
    if (a === "--explain-route") explain = true;
    else if (a === "--json") { rest.push(a); json = true; }
    else if (a === "--no-pr") continue;
    else if (a === "--out") { rest.push(a, args[i + 1] ?? ""); i++; }
    else if (a.startsWith("--out=")) rest.push("--out", a.slice(6));
    else if (a.startsWith("-")) bad ||= a.split("=")[0]!;
    else {
      const u = canonicalPrUrl(a);
      if (u !== null && parsePrRef(u) === null) badRef ||= a;
      if (u !== null && url === null) url = u; else extra += `${extra ? " " : ""}${a}`;
    }
  }
  if (url === null) return null;
  if (badRef) return { error: `loki start <PR url>: not a valid pull request URL: ${badRef}` };
  if (bad) return { error: `loki start <PR url>: flag ${bad} is not supported (verify-pr takes --out DIR, --json and --no-pr)` };
  if (extra) return { error: `loki start <PR url> takes one input; also got: ${extra}` };
  return { argv: [url, ...rest], explain: explain ? prRouteText(url, json) : null };
}

export async function runStart(args: readonly string[]): Promise<number> {
  { // A github.com PR URL anywhere in the args is sealed by the existing verify-pr path (mirrors _route_pr_mode in autonomy/route.sh): no plan, no implement, nothing pushed.
    const { parsePrRef, runVerifyPr } = await import("./verify_pr.ts");
    const pr = prStartArgs(args, parsePrRef);
    if (pr !== null) {
      if ("error" in pr) { process.stderr.write(`${pr.error}\n`); return 2; }
      if (pr.explain !== null) { process.stdout.write(pr.explain); return 0; }
      return (startRecoveryHooks.verifyPr ?? runVerifyPr)(pr.argv);
    }
  }
  if (isBashOnlyStart(args)) {
    if (args.includes("--dry-run")) {
      process.stderr.write("start: --dry-run is not supported with --workspace or --deploy\n");
      return 2;
    }
    const deployErr = deployFlagError(args);
    if (deployErr) {
      process.stderr.write(deployErr);
      return 2;
    }
    const textual = textifyBashArgs(args, process.cwd(), process.env);
    if ("error" in textual) { process.stderr.write(textual.error); return 2; }
    const { spawn } = await import("node:child_process");
    return await new Promise<number>((resolveExit) => {
      const child = spawn("bash", [`${REPO_ROOT}/autonomy/loki`, "start", ...textual.args], { env: scopedStartEnv(process.env), stdio: "inherit" });
      child.on("error", () => resolveExit(1));
      child.on("close", (code) => resolveExit(code ?? 1));
    });
  }
  { // SB-12: a bare `loki start` (no spec) offers or resumes an interrupted run before it asks for a spec
    const errs: string[] = [], probe = parseStartArgs(args, (e) => { errs.push(e); }, () => {}, () => {});
    if (probe === 2 && errs.some((e) => e.startsWith("start: a spec source")) && process.env["LOKI_NO_RESUME"] !== "1" && !args.includes("--fresh")) {
      try {
        const { startRecovery } = await import("../util/run_outputs.ts"), { safeGit } = await import("../util/safe_git.ts"), rec = await startRecovery(safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(), "", args.includes("--no-pr"));
        if (rec !== null) return rec;
      } catch { /* not a repo: the missing-spec message below */ }
    }
  }
  const parsed = parseStartArgs(args);
  if (typeof parsed === "number") return parsed;
  const missing = missingPrdMessage(args, parsed.prdPath);
  if (missing) {
    process.stderr.write(missing);
    return 2;
  }
  for (const k of ["prdPath", "specPath"] as const) { // FC-BINARY-SPEC-READ-AS-UTF8
    const v = k === "prdPath" && parsed.brief ? "" : parsed[k]; // #759: a --brief value is the words, never a file
    const t = v ? textSpecPath(v, process.cwd(), process.env) : null;
    if (t && "error" in t) { process.stderr.write(t.error); return 2; }
    if (t) parsed[k] = t.path;
  }
  { // PRD_MAX: this command runs only engine10 (attempts, --spec, or the --dry-run preview of one), which cannot carry a bigger PRD.
    const p = parsed.brief ? "" : parsed.prdPath, sz = p !== "" && pathExists(p) && statSync(p).isFile() ? statSync(p).size : 0;
    if (sz > PRD_MAX) {
      const how = parsed.attempts !== undefined || parsed.specPath !== undefined || parsed.specFirst
        ? "trim it below 100 KB, or run it without --attempts or --spec (the legacy engine takes it)"
        : "a run without --dry-run takes it on the legacy engine (refused under LOKI_SDK_MODE=full with claude), or trim it below 100 KB";
      process.stderr.write(`start: this PRD is ${sz} bytes, over the ${PRD_MAX}-byte limit of the Loki 10 engine; ${how}\n`);
      return 2;
    }
  }
  if (parsed.dryRun) return parsed.json ? (await import("./dry_run_contract.ts")).dryRunContract(parsed, process.cwd(), process.env) : dryRunStart(parsed, process.cwd(), process.env);
  { const rec = await offerInterruptedRun(parsed, process.cwd()); if (rec !== null) return rec; }
  if (startRecoveryHooks.afterOffer) return startRecoveryHooks.afterOffer(); // test seam: stop before any engine dispatch
  if (startEngine(parsed) === "spec") return runEngine10(process.cwd(), parsed, process.env, false);
  const { attempts, ...runnerOpts } = parsed;
  const { runAttempts, productionDeps } = await import("../runner/attempts.ts");
  const { perAttemptCap, resolveCap, capNote } = await import("../e10ext/budget_cap.ts");
  // One total for N attempts: each child run gets total/N, so --attempts 3 cannot triple the spend.
  const total = resolveCap(runnerOpts.budgetLimit !== undefined ? String(runnerOpts.budgetLimit) : null, process.cwd(), process.env);
  const share = "error" in total ? undefined : perAttemptCap(total.usd, attempts ?? 1);
  const attemptOpts = share !== undefined && (attempts ?? 1) > 1 ? { ...runnerOpts, budgetLimit: share } : runnerOpts;
  if (share !== undefined && "usd" in total && (attempts ?? 1) > 1) process.stdout.write(`${capNote(total.usd, total.source)} shared by ${attempts} attempts: $${share.toFixed(2)} each\n`);
  // #743: the attempts run in temp worktrees, where the automatic dashboard start is refused, so this parent (in the person's repository) keeps it up
  const stopKeeping = (attempts ?? 1) > 1 ? (await import("./control.ts")).startKeeping(process.env, process.cwd()) : () => {};
  const deps = productionDeps(
    process.cwd(),
    () => runEngine10(process.cwd(), runnerOpts, process.env, false),
    async (_id, wt) => {
      // Each attempt is one engine10 run in its own worktree: only engine10 seals the receipt the scorer reads.
      // Attempts never open PRs themselves; the winner alone is pushed and opened as a draft PR (see productionDeps.openPr).
      // Token-free: attempts never push (forced --no-pr; only push-pr after all attempts has credentials), so no attempt process needs GH_TOKEN or SSH_AUTH_SOCK.
      const env = tokenFreeEnv({ ...process.env, LOKI_DIR: `${wt}/.loki`, LOKI_KEEP_RUN_BRANCH: "1" }); // the attempts runner removes each attempt's worktree and branch itself
      delete env["LOKI_RUN_TMP"];
      return runEngine10(wt, attemptOpts, env, true);
    },
    { noPr: runnerOpts.noPr === true },
  );
  try { return await runAttempts(attempts ?? 1, deps); } finally { stopKeeping(); }
}
