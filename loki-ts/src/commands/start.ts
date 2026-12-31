// `loki start` on the Bun route. Parses the start flag surface and runs the Loki 10 engine:
// one engine10 run, N attempts (--attempts), a spec run (--spec / --spec-first) or a preview
// (--dry-run). bin/loki sends a start here only for --attempts 2..5, --spec, --dry-run, and the
// calls autonomy/route.sh leaves to this command (--help, the --workspace/--deploy front end);
// every other start is routed straight to engine10 by route.sh. --workspace and --deploy run in
// ship/front.ts: the build first, the workspace run, and the deploy as its own step after both.

import { inOwnFolder } from "../runner/providers.ts";
import { parseDurationS, TIME_FLAGS } from "../util/run_cap.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { accessSync, constants as fsConstants, existsSync as pathExists, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import type { ProviderName, SessionTier } from "../runner/types.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { cleanHost } from "../util/code_host.ts";
import { tokenFreeEnv, safeGitRun } from "../util/safe_git.ts";
import { hasFrontFlag } from "../ship/front.ts";
import { SPEC_INLINE_MAX, loadSpecFile, specTaskText, type LoadedSpec } from "../util/spec_file.ts";
import { policyPreview } from "../runner/router/policy.ts";
import { GENERIC_TIERS, ROLE_FLAG_ENV, rolePreview, roleSettings, VALID_TIERS } from "../util/claude_model.ts";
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

// Settings that went with their routes. Environment names are stored without their LOKI_ prefix.
const PICK_MODEL = "Pass --session-model haiku, or list the build models weakest first under model_policy in loki.yaml.";
const SPEND_LINE = "A spend line is --max-cost; the build models are model_policy in loki.yaml.";
const FULL_SESSION = "Every build session is the full one.";
const ROUTE_GONE = "This route was deleted; the build session, Loki's own proof and the fix loop do the job.";
export const REMOVED_SETTINGS: ReadonlyArray<{ name: string; now: string }> = [
  ...["--haiku", "--cost-first", "ROUTER", "ROUTER_EXECUTOR", "IMPLEMENT_HAIKU_FIRST"].map((name) => ({ name, now: PICK_MODEL })),
  ...["--cost", "COST_PROFILE"].map((name) => ({ name, now: SPEND_LINE })),
  ...["--session", "SESSION"].map((name) => ({ name, now: FULL_SESSION })),
  ...["E10_PATCH", "E10_EXEC_SPEC", "E10_TOURNAMENT", "E10_NRD", "E10_RANKED_REMEDY", "E10_TASK_MEMORY"].map((name) => ({ name, now: ROUTE_GONE })),
  { name: "E10_NAMED_SITES", now: "A site the task names is always checked." },
];
/** loki.yaml cost.profile went with --cost: the line for a repository that still sets it, or null. */
export function removedYamlLine(dir: string): string | null {
  return lokiYamlTexts(dir).some((t) => yamlKey(t, "cost", "profile") !== null) ? `loki: cost.profile in loki.yaml was removed and is ignored. ${SPEND_LINE}` : null;
}
/** One sentence per removed flag in `args` and per removed variable set in `env`. A variable is deleted from `env`, so no child says it again. */
export function removedSettingLines(args: readonly string[], env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  const end = args.indexOf("--"), flags = end < 0 ? args : args.slice(0, end);
  for (const { name, now } of REMOVED_SETTINGS) {
    if (!name.startsWith("--")) {
      const key = `LOKI_${name}`;
      if (env[key]) out.push(`loki: ${key} was removed and is ignored. ${now}`);
      delete env[key];
      continue;
    }
    const i = flags.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i < 0) continue;
    if (name !== "--session") { out.push(`loki: ${name} was removed. ${now}`); continue; }
    const v = flags[i]!.includes("=") ? flags[i]!.slice(name.length + 1) : (flags[i + 1] ?? "");
    if (v !== "full") out.push(`loki: ${name}${v ? ` ${v}` : ""} was removed. ${now}`);
  }
  return out;
}

// ROLE-MODELS: one model per role (util/claude_model.ts roleSettings), exported for engine10; validated below, a bad value exits 2.
const ROLE_FLAGS = ROLE_FLAG_ENV;
// RUNNER value-flags: consume the next token, map to a ParsedStartOpts field.
const VALUE_FLAGS = new Set([
  ...ROLE_FLAGS.keys(),
  "--budget-limit",
  "--budget", // alias of --budget-limit (bash uses --budget); closes the divergence
  "--max-cost", // the shown name; --budget and --budget-limit still answer
  "--provider",
  "--session-model",
  "--session", // only `--session full` still passes (removedSettingLines refuses any other value)
  "--prd", // explicit spec path (overrides positional)
  "--brief", // one-liner spec text
  "--max-time", // NO-DEFAULT-BUDGET: the user's outer time limit (LOKI_RUN_DEADLINE_S)
  "--host", // #996: the GitHub server owner/repo#N means, exported as GH_HOST
  "--verify-max-time", // NO-DEFAULT-BUDGET: the user's verify time limit (LOKI_E10_VERIFY_MAX_S)
]);

// TEN-STABILITY-33: free-text value flags. A missing, empty or dash-leading value is an error (use --flag=-x for a dash-leading value).
// TEN-UX-48: --provider, --session-model, --cost and --spec take a required value too.
const TEXT_VALUE_FLAGS = new Set(["--prd", "--brief", "--provider", "--session-model", "--session", "--spec", "--host", ...ROLE_FLAGS.keys()]);

// Boolean env-mapping flags: no value token; each sets an env var engine10 reads. The legacy loop's
// --simple, --complex, --skip-memory and --allow-haiku are not here: autonomy/route.sh refuses them on a plain start.
const BOOL_ENV_FLAGS = new Map<string, [string, string]>([
  ["--fresh", ["LOKI_NO_RESUME", "1"]], // SB-12: skip the interrupted-run offer; engine10 reads LOKI_NO_RESUME
  ["--allow-unpinned-agent", ["LOKI_ALLOW_UNPINNED_AGENT", "1"]], // #945: run on an agent other than the one its adapter was tested with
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
  "--max-cost",
  "--provider",
  "--session-model",
  "--session",
  "--prd",
  "--brief",
  "--attempts", // N independent attempts in separate worktrees (1-5)
  "--host",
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
  budgetLimit?: number;
  sessionModel?: SessionTier;
  attempts?: number; // set only by --attempts; selects the engine10 attempts path
  specPath?: string; // SPEC-FIRST-INTENT: --spec FILE, forwarded to engine10
  specFirst?: boolean; // --spec-first: write the spec for editing and stop
  dryRun?: boolean; // TEN-UX-45: validate, preflight, print provider/model/cap, exit 0 without a run
  json?: boolean; // --dry-run --json: the same dry run as one JSON object (commands/dry_run_contract.ts); --json is refused without --dry-run
  noPr?: boolean; // --attempts / --spec only: forwarded to engine10; absent = normal PR behavior
}

export const START_USAGE =
  "usage: loki start <spec> [--max-cost USD] [--max-time DUR] [--verify-max-time DUR]\n" +
  "                        [--provider claude|opencode|codex|gemini|loki] [--session-model small|medium|high|opus|sonnet|haiku]\n" +
  "                        [--prd FILE | --brief TEXT] [--host HOST]\n" +
  "                        [--spec FILE | --spec-first] [--dry-run]\n" +
  "                        [--plan-model M] [--dev-model M] [--test-model M] [--review-model M] [--advisor-model M]\n" +
  "                        [--helper-model M] [--escalate-model M] [--models plan=M,dev=M,...]\n" +
  "                        [--workspace NAME | --deploy [--health-url URL [--health-match STR]] [--auto-rollback]\n" +
  "                                  [--destination preview|staging|production] [--canary] [--env-file FILE] [--domain HOST] [--github]]\n" +
  "  <spec> = a PRD path, an issue ref, or a one-line brief. Every spec runs on the Loki 10\n" +
  "  engine; --workspace and --deploy can be combined: the deploy runs as its own step after the build, with its credentials held back from it.\n" +
  "  --workspace NAME  run the loki.yaml workspace NAME for the brief; --deploy then deploys the finished change, every repository in its order (--target NAME, or --destination preview)\n" +
  "  Proof            A change to code is not VERIFIED when its own tests also pass on the old code. Tool logs are trimmed before the next turn; LOKI_E10_TRIM=0 turns that off\n" +
  "  --plan-model M ... --models plan=M,dev=M,test=M,review=M,advisor=M,helper=M,escalate=M\n" +
  "                pick the model per role (M = haiku|sonnet|opus|fable or a model id; an opencode id on opencode). Roles: plan (the plan session),\n" +
  "                dev (implement, fix, extra attempts), test (the proof and the tests written without seeing the change), review (cross-review, acceptance check, attempt pick,\n" +
  "                referee), advisor (consult and the router advisor), helper (intake checks), escalate (where work that stalls moves).\n" +
  "                Also LOKI_ROLE_<ROLE> or LOKI_MODELS. A set role is exact: never capped, downgraded or climbed; a dev pin moves only to\n" +
  "                --escalate-model. Unset roles keep Loki's choice; loki.yaml model_policy names the allowed models for good. The model that proves the change does\n" +
  "                not follow the one that builds it: --test-model and --review-model set it, and the statement then says so. Older per-call variables (LOKI_E10_WALL_TIER, LOKI_E10_CONSULT_MODEL, ...) still win\n" +
  "                --advisor-model picks the advisor's model only; it does not turn the advisor on. Turn it on with LOKI_E10_OPUS_CONSULT=1 (the consult)\n" +
  "                or LOKI_ADVISOR=1 (the advisor tool alone)\n" +
  "  --host HOST   owner/repo#N is on your own GitHub Enterprise Server at HOST (also GH_HOST); its token is GH_ENTERPRISE_TOKEN or gh's login there. See docs/server-hosted-github.md\n" +
  "  --no-follow   end when the run ends. At a terminal, a start that opened a GitHub pull request follows it (failed checks, review comments, conflicts; each fix is another paid run) until it is merged or closed, for up to 7 days; pr.follow: false in loki.yaml turns that off\n" +
  "  --fresh       skip the offer to resume an interrupted or cancelled run (also LOKI_NO_RESUME=1); without it, loki start offers to resume or start fresh itself; on an issue whose open Loki draft a rerun would continue, it starts over and the new pull request names the one it replaces\n" +
  "  --allow-unpinned-agent  run on the agent you have installed when it is not the version Loki was tested with; the statement says unpinned agent\n" +
  "  --base-current  build on the branch you are on and open the pull request into that branch (also LOKI_BASE_CURRENT=1); without it, a run started on a branch that is not in the pull request's target starts from the target, so the pull request holds only this change\n" +
  "  --dry-run     validate every flag, run the preflight and print the provider, model and cost cap this run would use, then exit 0 without spending a token\n" +
  "  --spec-first  write the acceptance criteria to .loki/specs/<slug>.md and stop, so you can edit them\n" +
  "  --spec FILE   run Loki 10 against an edited spec as the authoritative intent (a spec that does not parse exits 2 with the line)\n" +
  "  --max-cost USD      per-run spend cap, also --budget or --budget-limit (default: none, with an API key or on a subscription; see docs/cost-controls.md)\n" +
  "  --max-time DUR      outer time limit the run finishes inside, sealing what is done (LOKI_RUN_DEADLINE_S): seconds, or 90m / 2h.\n" +
  "  --verify-max-time DUR  time limit for one verify stage (LOKI_E10_VERIFY_MAX_S): seconds, or 90m / 2h. Default: none.\n" +
  "                      Default: none. With no limit the run stops when it is done or makes no progress, with a draft PR of what is done.\n" +
  "       loki start <spec> --attempts N [--no-pr] [--provider P] [--max-cost USD] [--session-model T]\n" +
  "  --attempts N  run N (1-5) independent Loki 10 engine attempts in separate git worktrees; the one with\n" +
  "                the most executed passing checks is applied and every loser is recorded on the attempts\n" +
  "                receipt. The winner is applied to your working tree; each attempt's change is kept as a patch under .loki/attempts/.\n" +
  "                Without --no-pr the winner alone is pushed and opened as a draft PR. Runner-only flags are refused with --attempts.\n" +
  "\nExamples:\n" +
  "  loki start \"build a todo app\"      # brief\n" +
  "  loki start ./prd.md                 # PRD file\n" +
  "  loki start owner/repo#123           # GitHub issue ref\n" +
  "  loki start --host ghe.example.com owner/repo#123   # the same on your own GitHub server\n";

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
          err("Runner and orchestration flags were only honored by the removed legacy loop; remove them or drop --attempts.\n");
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
  if (specFlag === "") { err("start: --spec needs a file\n"); return 2; }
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
  if (resolvedSpec === undefined) {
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
  // providers/models.sh.
  const tierRaw = GENERIC_TIERS[argVal(args, "--session-model") ?? ""]
    ?? argVal(args, "--session-model");
  if (tierRaw && !VALID_TIERS.has(tierRaw)) {
    err(
      `start: unknown --session-model '${tierRaw}' ` +
        `(small|medium|high, planning|development|fast, or opus|sonnet|haiku|fable)\n`,
    );
    return 2;
  }
  // Export the pin translated (e.g. high -> planning), as the former run.sh did, so
  // the provider's opus pin and every child process read the same value.
  if (tierRaw) applyEnv("LOKI_SESSION_MODEL", tierRaw);
  const host = argVal(args, "--host");
  if (host !== undefined) {
    const clean = cleanHost(host);
    if (clean === null) {
      err("start: --host needs the host name of your GitHub server, such as ghe.example.com, with an optional port: no scheme, user or path\n");
      return 2;
    }
    applyEnv("GH_HOST", clean);
  }
  // ROLE-MODELS: --plan-model, --dev-model, --test-model, --review-model, --advisor-model, --helper-model, --escalate-model and --models.
  const roleEnv: Record<string, string> = {};
  for (const [flag, key] of ROLE_FLAGS) { const v = argVal(args, flag); if (v !== undefined) roleEnv[key] = v; }
  try { roleSettings({ ...process.env, ...roleEnv }); } catch (e) { err(`start: ${(e as Error).message}\n`); return 2; }
  for (const [k, v] of Object.entries(roleEnv)) applyEnv(k, v);

  // TEN-COST-36: a present numeric flag with a missing, non-numeric, zero or negative value is an error, not a silent default.
  const BUDGET_FLAGS = ["--max-cost", "--budget", "--budget-limit"];
  for (const f of BUDGET_FLAGS) {
    if (!accepted.has(f) || !args.some((a) => a === f || a.startsWith(`${f}=`))) continue;
    const v = argVal(args, f);
    if (posNum(v) === undefined) {
      err(`start: ${f} must be a positive number, got '${v ?? ""}'\n`);
      return 2;
    }
  }

  // --budget and --budget-limit are other spellings of --max-cost.
  // TEN-COST-43: two spellings with different values is an error, never first-wins.
  const caps = BUDGET_FLAGS.map((f) => [f, argVal(args, f)] as const).filter((c): c is readonly [string, string] => c[1] !== undefined);
  if (new Set(caps.map(([, v]) => posNum(v))).size > 1) {
    err(`start: conflicting budget flags, pick one: ${caps.map(([f, v]) => `${f} ${v}`).join(", ")}\n`);
    return 2;
  }
  const budget = posNum(caps[0]?.[1]);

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
    budgetLimit: budget,
    sessionModel: tierRaw as SessionTier | undefined,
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
  const { existsSync, readFileSync, realpathSync, statSync } = await import("node:fs");
  const spec = o.prdPath, isFile = !o.brief && spec !== "" && existsSync(spec) && statSync(spec).isFile();
  const big = isFile && statSync(spec).size > SPEC_INLINE_MAX; // BIG-SPEC: a spec of any size runs; a big one goes to engine10 as its file (--prd), never as one argv string
  const task = big ? (o.specFirst ? specTaskText(realpathSync(spec), readFileSync(spec, "utf8")) : "") : isFile ? readFileSync(spec, "utf8") : spec; // `plan --spec` takes the task as words: the bounded pointer form
  if (o.brief !== true) env = writebackEnv(task, env); // #765: a --brief value that reads "jira:X-1" is words, never a tracker ref to write back to
  const argv = engineArgv(o, task, forceNoPr);
  if (big && !o.specFirst) argv.push("--prd", realpathSync(spec));
  return await spawnEngine(cwd, argv, env, !forceNoPr && !o.specFirst); // one run, not a parallel attempt: a person at the terminal can answer what a start check offers to fix
}

async function spawnEngine(cwd: string, argv: string[], env: NodeJS.ProcessEnv, answers: boolean): Promise<number> {
  const { spawn } = await import("node:child_process");
  return await new Promise<number>((resolveExit) => {
    const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, ...argv], { cwd, env, stdio: [answers && process.stdin.isTTY ? "inherit" : "ignore", "inherit", "inherit"] });
    child.on("error", () => resolveExit(1));
    child.on("close", (code) => resolveExit(code ?? 1));
  });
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

/** TEN-UX-45: what `loki start --dry-run` prints; runs the real preflight (read-only: an uninitialised folder is reported, never git-initialised) and spends nothing. Returns the exit code. */
export async function dryRunStart(o: ParsedStartOpts, repoDir: string, env: NodeJS.ProcessEnv, out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s), onSpec?: (spec: LoadedSpec) => void): Promise<number> {
  // Validate the same bytes the JSON preview uses, before preflight or issue lookup.
  let spec: LoadedSpec | undefined;
  if (o.specPath !== undefined) {
    if (env.LOKI_E10_ISSUE_JSON) { err("start: cannot combine --spec with issue intake\n"); return 2; }
    try { spec = loadSpecFile(resolve(repoDir, o.specPath)); }
    catch (e) { err(`start: ${(e as Error).message}\n`); return 2; }
  }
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
  out(`dry-run: provider ${provider}, model ${o.sessionModel ?? "default tier routing"}, ${capNote(cap.usd, cap.source)}, spec ${JSON.stringify(o.prdPath || o.specPath || "")}\n`);
  // ROLE-MODELS: refused as the real start refuses (the provider is resolved here, the saved choice included), then the real start's models line and
  // one line per role; rolePreview is also what `loki internal role-preview` prints for an issue reference (autonomy/route.sh), so both forms agree.
  const rp2 = rolePreview(env as NodeJS.ProcessEnv, provider);
  if ("error" in rp2) { err(`start: ${rp2.error}\n`); return 2; }
  const pp = policyPreview({ ...env, ...(o.sessionModel ? { LOKI_SESSION_MODEL: o.sessionModel } : {}) }, provider, repoDir);
  if ("error" in pp) { err(`start: ${pp.error}\n`); return 2; }
  for (const l of [...rp2.lines, ...pp.lines]) out(`${l}\n`);
  if (spec && onSpec) onSpec(spec);
  else if (spec) {
    out(`Edited spec ${JSON.stringify(o.specPath)} (SHA-256 ${spec.sha256})\n`);
    spec.criteria.forEach((line, i) => out(`${i + 1}. ${JSON.stringify(line)}\n`));
  }
  out("dry-run: flags valid, preflight passed, nothing was run and no tokens were spent\n");
  return 0;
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
  const follow = (await import("./issues_watch.ts")).followStart(args); // --spec, --attempts and the bare resume; every other start is followed from engine10/cli.ts
  const rc = await startOnce(follow.args);
  await follow.after(rc);
  return rc;
}
async function startOnce(args: readonly string[]): Promise<number> {
  const gone = removedSettingLines(args, process.env);
  for (const l of gone) process.stderr.write(`${l}\n`);
  if (gone.some((l) => !l.includes(" and is ignored."))) return 2; // a removed flag: nothing starts
  { // A github.com PR URL anywhere in the args is sealed by the existing verify-pr path (mirrors _route_pr_mode in autonomy/route.sh): no plan, no implement, nothing pushed.
    const { parsePrRef, runVerifyPr } = await import("./verify_pr.ts");
    const pr = prStartArgs(args, parsePrRef);
    if (pr !== null) {
      if ("error" in pr) { process.stderr.write(`${pr.error}\n`); return 2; }
      if (pr.explain !== null) { process.stdout.write(pr.explain); return 0; }
      return runVerifyPr(pr.argv);
    }
  }
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (hasFrontFlag(flags) && !hasAttemptsFlag(flags) && !hasSpecFlag(flags) && !flags.includes("--help") && !flags.includes("-h")) {
    // --workspace and --deploy: the build, the workspace run and the deploy as its own step (ship/front.ts)
    if (flags.includes("--dry-run")) {
      process.stderr.write("start: --dry-run is not supported with --workspace or --deploy\n");
      return 2;
    }
    const deployErr = deployFlagError(flags);
    if (deployErr) {
      process.stderr.write(deployErr);
      return 2;
    }
    return (await import("../ship/front.ts")).runFront(args);
  }
  { // a bare `loki start` (no spec) goes on with the newest stopped run before it asks for a spec
    const errs: string[] = [], probe = parseStartArgs(args, (e) => { errs.push(e); }, () => {}, () => {});
    if (probe === 2 && errs.some((e) => e.startsWith("start: a spec source")) && process.env["LOKI_NO_RESUME"] !== "1" && !args.includes("--fresh")) {
      let repoDir = ""; try { repoDir = (await import("../util/safe_git.ts")).safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { /* not a repo: the missing-spec message below */ }
      const rc = repoDir ? await (await import("./issues_run.ts")).goOnWithNewest(repoDir, args.includes("--no-pr")) : null; if (typeof rc === "number") return rc; if (rc !== null) args = [...args, rc]; // an issue: started as if it was named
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
  if (parsed.dryRun) return parsed.json ? (await import("./dry_run_contract.ts")).dryRunContract(parsed, process.cwd(), process.env) : dryRunStart(parsed, process.cwd(), process.env);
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
      const env = tokenFreeEnv({ ...process.env, LOKI_DIR: `${wt}/.loki`, LOKI_KEEP_RUN_BRANCH: "1", LOKI_NO_RESUME: "1" }); // each attempt is a new run; the attempts runner removes each attempt's worktree and branch itself
      delete env["LOKI_RUN_TMP"];
      return runEngine10(wt, attemptOpts, { ...env, LOKI_ISOLATION: inOwnFolder(env) }, true);
    },
    { noPr: runnerOpts.noPr === true },
  );
  try { return await runAttempts(attempts ?? 1, deps); } finally { stopKeeping(); }
}
