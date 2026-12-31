// The commands of the production release: `loki deploy environments | to | yes | approve | accept | holds | secrets | database | rollback | reconcile-data | history | incident` and
// `loki merge policy`. runDeploy in deploy.ts hands the deploy words here; autonomy/loki hands over `merge policy` (loki internal merge-policy),
// `journeys` and `deliver`.
import { usdText } from "../measures/compute.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ROLLBACK_ACTION, ROLLBACK_LIMITS } from "../cli/registry.ts";
import { originRepo } from "../integrations/delivery.ts";
import { sendShip } from "../trace/send.ts";
import { incidentTraces } from "./after_ship.ts";
import { traceText } from "./incident_traces.ts";
import { redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { openBrowser } from "../commands/control.ts";
import { judgeModel, judgeOff } from "../features/opus_consult.ts";
import { toolLessCall } from "../runner/sdk_invoker.ts";
import type { AfterDeploy } from "./after_deploy.ts";
import { claimPass, deliveryOf, fetched, headChecks, localDeps, targetJourneys, STILL_YOURS, stepRepo, undoStep, WILL, withAppAt, armByPerson, disarmAllByPerson, disarmByPerson } from "./deliver_local.ts";
import { deliveryReview, ended, needsCancellation, owesAnEnd, readRecords, step, UNREADABLE_DELIVERIES } from "./deliver.ts";
import { checkBuildJourneys, checkJourneys, confirmJourney, journeysState, NOT_PROPOSING, proposeJourneys, removeJourney } from "./journeys.ts";
import { CATEGORIES, changeOf, commitOf } from "./change.ts";
import { createDatabase, rebindDatabase } from "./database.ts";
import { healthUrl, installedUrl, liveUrl } from "./after_deploy.ts";
import { seriesOf, watchAvailability, watchNumbers, type AvailabilityResult, type NumberResult } from "./watched_numbers.ts";
import { completed, controllerEvidence, controllerObservation, imageEvidence, interruptedReversal, canObserveOwner, providerMatches, phaseRefusal, acceptHeld, actAt, atSetup, baseOf, databaseStatus, linesFor, moveTo, placeOf, prepare, targetMonitor, REHEARSAL_CHANGED, rehearsalMatches, limitedShare, noWayBack, openMove, unrecordedShare, reconcileRunCommand, reconcileReversal, reconcileWrite, reconcileWriteCommand, reconcileRun, readbackSay, servingNow, setRecovery, type WriteClose, type WritePreview, reviewedReversal, rollBack, signedReconciledAcceptance, signedReversal, UNPROVEN, verifiedReceipt, yesTo, type MoveResult, type Place, type WorkerReceipt } from "./environments.ts";
import { exposureWords, type LimitedRecord } from "./deploy.ts";
import { HOLD_CLASSES, holdsOf, holdStates, HOLD_NOTICE, HOLD_REVIEW_UNAVAILABLE, waitingFor, approversOf, type HoldClass } from "./holds.ts";
import { appendShip, ENVIRONMENTS, SHIP_ID, gitopsReadback, gitopsSource, isEnvironment, newShipId, personOf, privateReport, readShipJournal, sessionProblem, settled, standings, type Environment, type ReadLine } from "./ledger.ts";
import { allowAlone, aloneState, branchRule, deliverLine, deliverOff, deliverOn, decideRehearsal, rehearsalControl, EARN_BAR, PLANT_BAR, mergeAnswer, statusArgs, takeBackAlone } from "./merge_policy.ts";
import { containProgram, deployProgram, historicalProgramMeasurement, hostedPayments, intakeExpectation, monitorProgram, outcomeInbox, planProgram, programMeasurement, rollBackProgram, type ProgramMove } from "./program_deploy.ts";
import { repeatedName } from "../util/receipt_signer.ts";
import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import { recordDir, repoId } from "../util/repo_record.ts";
import { guardLines, guardsClear, guardWindow } from "./business_outcome.ts";
import { goalConditions } from "./cli_outcome.ts";
import { adapterRefusal, DEPLOY_ADAPTERS } from "./adapters/index.ts";
import { namedSecretValues } from "./secret_stores.ts";
import { isStep, lifetimeS, listSecrets, openForm, putSecret, removeSecret, runStep, secretsFor, stepSecrets, storeFile, STEPS, type Step } from "./secrets.ts";
import { productionPolicy, type TargetSpec } from "./targets.ts";

const HELP = `loki deploy: moving a proven build to production

  loki deploy environments [--json]                       What is in preview, staging and production of each target
  loki deploy to <environment> --target T [--commit C] [--by NAME]    Move a build there. Preview takes any build; staging needs it healthy on
                                                          preview; production needs VERIFIED, healthy on staging, a yes, and every hold answered
  loki deploy plan [environment] [--target T] [--commit C] [--json]     What a deploy would change, and nothing else: no record, no yes, nothing stored
  loki deploy yes --target T --environment E [--commit C] --by NAME [--sha256 DIGEST] [--via TEXT]     Say yes to the reviewed target and optional build. --via
                                                          says where it was said (for example slack:U123) and needs --by to be a named approver
  loki deploy yes --target T --environment preview --preview-writes --sha256 DIGEST --by NAME
                                                          Trust the exact local fixture and checks reviewed in the target configuration
  loki deploy yes --target T --environment E [--commit C] --by NAME --withdraw     Take back your own yes; without --commit, every yes of yours there
  loki deploy image sign METADATA --target T --commit FULL_SHA --sha256 RECEIPT_HASH    Sign Git-backed BuildKit metadata on the trusted builder
  loki deploy image import FILE --target T --commit FULL_SHA    Verify and pin a builder statement before preview
  loki deploy controller request --target T --environment E --expected-deploy ID
  loki deploy controller import FILE --target T --environment E --expected-deploy ID
      Bind a signed serving observation to one GitOps move. No cluster connection. Check controller_verified in the result.
  loki deploy payments FILE --sender T --receiver T --environment E --plan [--expected-outcomes-sha256 DIGEST] [--json]
  loki deploy payments FILE --sender T --receiver T --environment E --sha256 BOUNDARY [--expected-outcomes-sha256 DIGEST] [--json]
                                                          Compare signed reports. Production is compared only, never recorded. Supply the original intake digest
                                                          on both calls to reject an omitted or changed expected payment.
  loki deploy expectations FILE [--json]                  Compute the operation digest and, for version 2, the expected outcome digest
  loki deploy program <id> --plan --target T --environment E [--sha256 DIGEST] [--json]     Review signed order, owners and local holds offline.
                                                          Exit 0 means local checks passed only. Nothing moves or acquires authorization.
  loki deploy program <id> --target T --environment E [--by NAME] [--sha256 DIGEST] [--json]     A change across repositories: every step in its order. When one fails, the
                                                          ones that moved are taken back in reverse; when its new build is held, they stay
                                                          until a person accepts it (then run this again) or takes the change back
  loki deploy program <id> --rollback --target T --environment E --by NAME --reason TEXT [--sha256 DIGEST]     Try to restore each eligible build in reverse order. A failure can stop the rollback early.
  loki deploy program <id> --monitor MOVE --target T --environment E --by NAME --sha256 DIGEST [--samples N] [--interval SECONDS] [--auto-rollback] [--json]
                                                          Check a local phased rehearsal in preview or staging. Default: 5 samples, 30 seconds apart, observe only.
                                                          Monitoring customer effects requires signed outcome reports and forbids automatic rollback.
                                                          For all program commands, --sha256 pins the reviewed composite_sha256
                                                          --require-workspace-digest refuses a workspace without this pin
  Read current evidence by default. --history reads an exact archived goal after --fresh and cannot record a change.
  loki deploy outcome PROGRAM --move ID --target T --environment E --sha256 COMPOSITE [--history | --report FILE | --repair-ref REF --miss ID --by NAME [--allowed-by NAME] [--from-move SOURCE_MOVE] | --isolate --by NAME | --restore --by NAME] [--json]
    Read the current outcome, admit one signed observation or record a repair reference.
    Reporting a repair leaves promotion on hold until an independent window meets the target.
    --isolate and --restore run the command of that name in the target's command block. Loki does not read the traffic back.
    For a deployment, the guard numbers declared in the file LOKI_GUARD_NUMBERS names are read for the same window.
    A guard that is past its limit or unknown is raised to its owner, and --report then exits non-zero.
  loki deploy holds [--target T | --base B] [--commit C]  What a named person must answer for in a change
  loki deploy approve <class> [--commit C] --by NAME      Answer a hold, as the approver named for it
  loki deploy accept --target T --environment E --by NAME --reason TEXT --expected-deploy ID
      Review the held build first. For GitOps, check the applied revision and serving image in the controller,
      then include the full confirmed configuration commit in the reason.
  loki deploy secrets form|set|list|remove|run            Values a step needs, kept outside every agent session
  loki deploy database rebind --target T --environment E --id DB --commit FULL_SHA --sha256 DIGEST --by NAME
                                                          Confirm an existing local rehearsal database against a signed migration and healthy baseline
  loki deploy database create --target T --environment E --by NAME
  loki deploy rollback --target T --environment E --by NAME --reason TEXT --expected-deploy ID [--classification policy|defect|unknown]
      Review loki deploy environments --json first. Both decisions require the deployment ID you reviewed.
      ${ROLLBACK_ACTION}.
      ${ROLLBACK_LIMITS}
      Classification defaults to unknown.
  loki deploy reconcile-data --target T --environment E --expected-deploy ID --migration-deploy ID [--acceptance ID] --by NAME --reason TEXT [--dir PATH] [--json]
  loki deploy reconcile-data --target T --environment E --expected-deploy ID --automatic [--acceptance ID] --by NAME --reason TEXT [--dir PATH] [--json]
      Review the original deployment, migration and acceptance in deploy history. Use --acceptance for reversal during a held or interrupted acceptance.
      For an interrupted acceptance, reopen all signed migration step receipts. No database, health or controller checks run.
      Use --automatic with the held deployment ID when it is also the migration ID. Add --acceptance only for a separate interrupted acceptance named in history.
      Direct and automatic SQLite reviews compare the original pre-migration state. Neither form retries SQL or accepts the application.
  loki deploy reconcile-data --target T --environment E --intent ID [--preview-sha256 D --observed unchanged|complete|partial|repaired-applied|repaired-removed --by NAME --reason TEXT]
      A schema write with no recorded result. Without a digest it previews and changes nothing. With one, a named approver records what they saw. No SQL runs.
      On Postgres or Neon, a move that recorded its result as unknown is closed the same way: give the move ID as --intent.
      repaired-applied and repaired-removed are for a database repaired by hand, when the recorded facts can no longer tell.
  loki deploy serving --target T --environment E          Ask the target what serves real requests now. For a production target
      with numbers or availability, also read each once and keep the reading. Nothing is held or changed on the target
  loki deploy recovery --target T --environment E --on|--off --by NAME
      Automatic take-back for a local target, or a command target with a serving command. Off until a named approver turns it on.
      With a database, a take-back also reverses the release's applied migrations (down migration or snapshot restore) without asking again,
      and turning it on for production takes a production-data approver.
  loki deploy reconcile-data --target T --environment E --move ID [--observed deployed|not-deployed --by NAME --reason TEXT]\n      A pipeline or command with no recorded result. Reads the original run, then records what a person found. Nothing is run.\n  loki deploy incident --commit C --link URL --by NAME [--target T --deploy ID]    Record an incident and its exact deployment when known
  loki deploy history [--target T] [--json]               Every deploy, check and rollback
  loki deploy watch <target> [--on | --off]               Say what looking after this app is doing now, or turn it on or off (asks the Hub); --sha256 says yes to a job file you read

Targets, approvers and the allow list are in .loki/policies.json under "production" (docs/DEPLOYMENT.md).
${HOLD_NOTICE}
`;
const SECRETS_HELP = `loki deploy secrets: values kept outside every agent session

  form   --target T --environment E --name NAME... --step STEP... [--expires 8h] --by NAME    Opens a form on this machine
  set    --target T --environment E --name NAME --step STEP... [--expires 8h] --by NAME       Reads the value from standard input
  list   --target T --environment E [--json]                                                 Names, steps and end times; never a value. When the target reads keys from a Secret
                                                                                             it names, one more line gives that Secret and its key names
  remove --target T --environment E --name NAME
  run    --target T --environment E -- COMMAND...    Runs a command with the values stored for tests; its output is masked

Steps: ${STEPS.join(", ")}. A production secret needs --expires, at most 24h, and is never given to tests.
`;
const MERGE_HELP = `loki merge policy: which VERIFIED changes may merge without a reviewer

  loki merge policy [--json]                  Each kind, whether it may merge alone, and the record behind it
  loki merge policy allow KIND... --by NAME [--github-app-id N] [--queue-branch BRANCH --queue-check-app-id N --queue-public-key HEX [--queue-policy-source external|worker]]   Allow kinds (${CATEGORIES.join(", ")})
  loki merge policy take-back KIND --by NAME [--json]  That kind needs a reviewer again
  loki merge policy none --by NAME [--json]            Every kind needs a reviewer again
    ok reports the policy change. reach_complete reports whether all known requests were reached. Either failure exits 1.
    For GitHub queues, remove the exact entry on GitHub. An open PR needs signed removal evidence. Check again with loki deliver step.
  loki merge policy log [--json]              Who allowed or took back what, and why
  loki merge policy check [--base B] [--head H | --pr N] [--post]    Exit 0: may merge without a reviewer; 1: needs one, and why. --post reports it on the commit
  loki merge policy rule [--branch main] [--github-app-id N]       Preview the GitHub ruleset

The bar: of the newest ${EARN_BAR.window} settled changes of a kind by Loki here, ${EARN_BAR.kept} reviewed or checked and stood, none taken back,
and of at least ${PLANT_BAR.judged} wrong versions planted here (loki verify-pr --history planted), none passed.
Unattended delivery requires the same positive GitHub App ID on the signed allow and every matching active status rule.
The host enforces the sender. Use check --post only for a manual report with delivery off. ${HOLD_NOTICE}
`;

interface Args { words: string[]; get(name: string): string | null; all(name: string): string[]; has(name: string): boolean; rest: string[]; bad: string | null }
const SWITCHES = new Set(["--json", "--post", "--no-open", "--rollback", "--on", "--off", "--withdraw", "--help", "-h"]);
function argsOf(argv: readonly string[], known: readonly string[]): Args {
  const words: string[] = [];
  const flags = new Map<string, string[]>();
  let rest: string[] = [];
  let bad: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    if (!a.startsWith("-")) {
      words.push(a);
      continue;
    }
    const [name, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, null];
    const flag = name === "--history" || name === "--isolate" || name === "--restore" || name === "--plan" || name === "--preview-writes" || name === "--merge-only" || name === "--require-workspace-digest" || name === "--auto-rollback" || name === "--automatic";
    if (flag && known.includes(name) && inline === null) flags.set(name, ["1"]);
    else if (SWITCHES.has(name)) flags.set(name, ["1"]);
    else if (flag) bad ??= `unexpected option ${a}`;
    else if (!known.includes(name)) bad ??= `unknown option ${name}`;
    else {
      const v = inline ?? argv[++i];
      if (v === undefined || v === "") bad ??= `${name} needs a value`;
      else flags.set(name, [...(flags.get(name) ?? []), v]);
    }
  }
  return { words, rest, bad, get: (n) => flags.get(n)?.at(-1) ?? null, all: (n) => flags.get(n) ?? [], has: (n) => flags.has(n) };
}

const out = (s: string): void => void process.stdout.write(`${s.replace(UNSAFE_TERMINAL_CHARS_RE, (c) => (c === "\n" ? c : "?"))}\n`);
const err = (s: string): void => void process.stderr.write(`${s.replace(UNSAFE_TERMINAL_CHARS_RE, (c) => (c === "\n" ? c : "?"))}\n`);
const usage = (why: string, cmd = "deploy"): number => {
  err(`loki ${cmd}: ${why}`);
  return 2;
};

class Usage extends Error {}
const need = (v: string | null, what: string): string => {
  if (v === null) throw new Usage(`${what} is needed`);
  return v;
};
const environment = (v: string | null): Environment => {
  if (!isEnvironment(v)) throw new Usage(`the environment is one of ${ENVIRONMENTS.join(", ")}`);
  return v;
};
const commit = (p: Place, v: string | null): string => {
  const c = commitOf(p.repoDir, v ?? "HEAD");
  if (!c) throw new Usage(`${v ?? "HEAD"} is not a commit of this repository`);
  return c;
};
const person = (a: Args, env: NodeJS.ProcessEnv): string => {
  const who = personOf(a.get("--by"), env);
  if (who.startsWith("error:")) throw new Usage(who.slice(7));
  return who;
};
const byPerson = (env: NodeJS.ProcessEnv): void => {
  const why = sessionProblem(env);
  if (why) throw new Error(why);
};

export function printMove(what: string, r: MoveResult): number {
  if (r.refused.length) {
    err(`Not done: ${what}.`);
    for (const w of r.refused) err(`  - ${w}`);
    return 1;
  }
  out(`${what}: ${r.end}`);
  for (const s of r.say) out(`  ${s}`);
  out(`  statement: ${r.statement}`);
  return r.ok ? 0 : r.end === "rolled back" ? 4 : 1;
}

const short = (c: string | null): string => (c ? c.slice(0, 12) : "nothing");

function gitopsHere(p: Place) {
  const journal = readShipJournal(p.recordDir);
  const source = journal.wellFormed && JSON.stringify(journal.lines) === JSON.stringify(p.lines) ? gitopsSource(p.repoDir) : null;
  return gitopsReadback(p.lines, source);
}

function environmentsCmd(p: Place, a: Args): number {
  const now = standings(p.lines);
  const gitopsIds = new Set(p.lines.filter(l => l.trusted && l.data.provider === "gitops").map(l => l.id));
  let read: ReturnType<typeof gitopsHere> | undefined;
  const rows = p.policy.targets.flatMap((t) => t.environments.map((e) => {
    const last = now.find((s) => s.target === t.name && s.environment === e);
    const current = last?.commit ? atSetup(p.lines, t, last) : null;
    const gitops = last?.commit && !last.rehearsal && (t.provider === "gitops" || gitopsIds.has(last.deploy));
    const observation = gitops && last ? controllerObservation(p, t, last) : null;
    if (gitops && last && (!(read ??= gitopsHere(p)).current(last) || (last.state === "live" && !observation))) {
      return { ...last, state: "unknown", commit: null, healthy: false, verified: false, url: null, controller_verified: false,
        current_target: current, database_status: databaseStatus(p.lines, t, e),
        problem: "GitOps deployment unconfirmed. Review the original checkout, deployment history and controller before another action." };
    }
    const lost = t.provider === "rehearsal" && current !== false && last?.state !== "unknown" && !rehearsalMatches(p, { target: t.name, environment: e }, last, false);
    const limited = limitedShare(p.lines, t, last), open = openMove(linesFor(p.lines, t), t, e);
    const notes = [limited?.say, open && openSays(t, e, open)].filter((x): x is string => !!x);
    return { ...(limited ? { limited: { up_to_percent: limited.up_to_percent, commit: limited.commit, take_back: limited.take_back } } : {}),
      ...(last ?? { target: t.name, environment: e, commit: null, state: "empty", healthy: false, url: null, deploy: null, at: null, verified: false, rehearsal: t.provider === "rehearsal", database: null }),
      ...(lost ? { state: "unknown", healthy: false, problem: REHEARSAL_CHANGED } : {}),
      ...(gitops ? observation ?? { controller_verified: false } : {}),
      current_target: current, database_status: databaseStatus(p.lines, t, e), ...(notes.length ? { notes } : {}) };
  }));
  if (a.has("--json")) {
    out(JSON.stringify({ targets: rows, team: p.policy.team }));
    return 0;
  }
  if (!rows.length) out("No target is set up. List one under production.targets in .loki/policies.json (docs/DEPLOYMENT.md).");
  for (const r of rows) {
    const label = r.commit === null ? "" : r.verified ? ", VERIFIED build" : `, ${r.environment === "preview" ? UNPROVEN : "unproven build"}`;
    const state = r.current_target === false ? "historical record only, target changed or unknown" : `${r.state}${r.healthy ? ", answers" : ", not seen to answer"}`;
    const db = r.database_status ? `, database${r.database ? ` ${r.database}` : ""} (${r.database_status.replace("_", " ")})` : "";
    if (r.problem) {
      const where = r.rehearsal ? `last recorded ${short(r.commit)} (rehearsal)` : "unknown";
      out(`${r.target} ${r.environment}: ${where}${db}. ${r.problem}${!r.rehearsal && r.deploy ? "  deployment " + r.deploy : ""}`);
      for (const note of "notes" in r ? r.notes! : []) out(`  ${note}`);
      continue;
    }
    const deployment = r.commit && r.deploy ? `  deployment ${r.deploy}` : "";
    const bytes = !r.commit || r.rehearsal ? "" : "image_digest" in r && r.image_digest ? `, image ${r.image_digest}` : ", bytes not compared between environments";
    out(`${r.target} ${r.environment}: ${short(r.commit)}${r.commit ? ` ${state}${label} since ${r.at}` : ""}${r.rehearsal ? " (rehearsal)" : ""}${bytes}${db}${r.url ? ` ${r.url}` : ""}${deployment}`);
    for (const note of "notes" in r ? r.notes! : []) out(`  ${note}`);
  }
  return 0;
}

/** A move a person still has to know about: no result recorded, or one a named person recorded by hand. */
function openSays(t: TargetSpec, e: Environment, open: NonNullable<ReturnType<typeof openMove>>): string {
  const { move, closed, reconcile } = open;
  const next = closed ? `${closed.by} recorded ${closed.data.observed} on ${closed.at}.` : reconcile ? `Check ${e}, then confirm that move: ${reconcileRunCommand(t.name, e, move.id)}` : "Check the target.";
  return [`${move.kind} ${move.id} has no recorded result. ${next}`, unrecordedShare(move)].filter(Boolean).join(" ");
}

/** How a target gets its keys from a Secret, in words; null when it does not. */
const keysFrom = (t: TargetSpec): string | null => {
  const f = t.secrets_from;
  return f ? `the Kubernetes Secret ${f.kubernetes_secret}${f.namespace ? ` in ${f.namespace}` : ""}${f.context ? ` (context ${f.context})` : ""}, read for ${(f.steps ?? ["deploy"]).join(", ")}` : null;
};
/** blocked: what is missing before this build can go there, one sentence each; next: the step a person can take now; there: the build is there and runs. */
interface PlanRow { target: string; target_sha256: string; environment: string; provider: string; commit: string; ok: boolean; changes: string[]; note: string; unsupported?: true; unlisted?: true; keys_from: string | null; /** the declared exposure limit, and whether it can be enforced */ exposure?: string; blocked: string[]; next: "preview" | "staging" | "yes" | null; there?: true }

/** `loki deploy plan`: what each deploy would change, read only. No yes is asked, no line is written to the ship record, nothing is stored. */
async function planCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const only = a.words[1] ? environment(a.words[1]) : null;
  const named = a.get("--target");
  const c = commit(p, a.get("--commit"));
  const targets = p.policy.targets.filter((t) => !named || t.name === named);
  if (named && !targets.length) throw new Error(`no target ${named} is set up in .loki/policies.json`);
  const rows: PlanRow[] = [];
  for (const t of targets) {
    for (const e of t.environments.filter((x) => !only || x === only)) {
      const row = { target: t.name, target_sha256: yesTo(t).setup, environment: e, provider: t.provider, commit: c, keys_from: keysFrom(t), blocked: [] as string[], next: null,
        ...(e === "production" && t.exposure ? { exposure: [exposureWords(t, DEPLOY_ADAPTERS[t.provider])!, noWayBack(linesFor(p.lines, t), t, c)].filter(Boolean).join(" ") } : {}) };
      const no = (note: string, more: { unsupported?: true } = {}): void => void rows.push({ ...row, ok: false, changes: [], note, ...more });
      const refusal = adapterRefusal("deploy", t.provider, env);
      if (refusal) { no(refusal); continue; }
      const provider = DEPLOY_ADAPTERS[t.provider]!;
      if (!provider.plan) { no("this target cannot say what would change", { unsupported: true }); continue; }
      try {
        const pinned = t.kubernetes?.image_signer || t.gitops?.image_signer ? await prepare(p, { target: t.name, environment: e, commit: c }, { judge: false }) : null;
        if (pinned && !pinned.image_digest) { no(pinned.refused.join(" ")); continue; }
        const place = { recordDir: p.recordDir, target: t.name, environment: e };
        const secrets = t.secrets_from || existsSync(storeFile(place, env)) ? stepSecrets(place, t, "deploy", env, p.now()) : {};
        const now = standings(linesFor(p.lines, t)).find((s) => s.target === t.name && s.environment === e);
        const prior = t.provider === "kubernetes" && now?.commit && atSetup(p.lines, t, now)
          ? { commit: now.commit, deploy: now.provider_id ?? now.deploy,
            image_digest: now.image_digest, template_sha256: now.template_sha256 } : null;
        const got = await provider.plan({ id: prior?.commit === c ? prior.deploy : "plan", ...(prior ? { expectedDeployment: prior } : {}),
          image_digest: pinned?.image_digest, repoDir: p.repoDir, recordDir: p.recordDir, target: t, environment: e, commit: c, secrets, env });
        const there = now?.commit === c && now.state === "live" && now.healthy && atSetup(p.lines, t, now) && rehearsalMatches(p, row, now) &&
          (t.provider !== "gitops" || !!controllerObservation(p, t, now)) &&
          (!pinned || now.image_digest === pinned.image_digest) &&
          ((t.provider !== "kubernetes" && !pinned) || (got.ok && (!canObserveOwner(t) || await providerMatches(p, t, e, c, now.provider_id ?? now.deploy, now))));
        const gate = pinned ?? (there && !phaseRefusal(p, t, row, c) ? null : await prepare(p, { target: t.name, environment: e, commit: c }, { judge: false }));
        const lost = gate?.refused.includes(REHEARSAL_CHANGED);
        rows.push({ ...row, ok: got.ok, changes: lost ? [] : got.changes, note: lost ? REHEARSAL_CHANGED : got.note, ...(got.unsupported ? { unsupported: true as const } : {}), ...(got.unlisted ? { unlisted: true as const } : {}), blocked: gate?.refused ?? [], next: gate?.next ?? null, ...(there ? { there: true as const } : {}) });
      } catch (x) {
        no(`the plan could not be made: ${(x as Error).message.split("\n")[0]!.slice(0, 200)}`);
      }
    }
  }
  if (a.has("--json")) {
    out(JSON.stringify({ plans: rows }));
  } else if (!rows.length) out(targets.length ? `${named ? `Target ${named} has no` : "No target has a"} ${only} environment: ${targets.map((t) => `${t.name} has ${t.environments.join(", ")}`).join("; ")}.` : "No target is set up. List one under production.targets in .loki/policies.json (docs/DEPLOYMENT.md).");
  else {
    for (const r of rows) {
      out(`${r.target} ${r.environment} (${r.provider}), build ${short(r.commit)}:`);
      out(`  Target SHA-256 ${r.target_sha256}`);
      if (r.exposure) out(`  ${r.exposure}`);
      if (r.unsupported || r.unlisted) out(`  ${r.note}`);
      else if (!r.ok) out(`  no plan: ${r.note}`);
      else if (!r.blocked.includes(REHEARSAL_CHANGED)) {
        for (const ch of r.changes) out(`  would ${ch}`);
        out(r.changes.length ? `  ${r.note}` : `  nothing would change: ${r.note}`);
      }
      for (const b of r.blocked) out(`  cannot go there yet: ${b}`);
      if (r.keys_from) out(`  keys come from ${r.keys_from}; no value is shown`);
    }
    const theirs = rows.filter((r) => r.provider === "command" && !r.unsupported && !r.unlisted).length > 0;
    out(theirs ? "Loki changed, recorded and asked for nothing itself. The plan command is your own, and Loki does not know what it did." : "Nothing was changed, recorded or asked for.");
  }
  return rows.some((r) => !r.ok && !r.unsupported) ? 1 : 0;
}

function yesCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): number {
  byPerson(env);
  const target = need(a.get("--target"), "--target");
  const where = environment(a.get("--environment"));
  const by = person(a, env);
  const listed = p.policy.targets.find((t) => t.name === target && t.environments.includes(where));
  if (!listed) throw new Error(`${target} in ${where} is not on the allow list in .loki/policies.json`);
  const c = a.get("--commit") ? commit(p, a.get("--commit")) : null;
  const via = a.get("--via");
  const setup = yesTo(listed);
  const writes = a.has("--preview-writes");
  if (a.has("--withdraw")) {
    if (writes || a.get("--sha256") !== null) throw new Usage("--withdraw takes back a yes; it is not sent with --preview-writes or --sha256.");
    // Recorded even when no yes of theirs is found: a withdrawal can only hold a move, never open one. But only one that matches a yes says it took one back.
    const found = p.lines.some((l) => l.trusted && l.kind === "yes" && l.data["withdrawn"] !== true && l.by === by && l.target === target && l.environment === where && (c === null || l.commit === c));
    appendShip(p.recordDir, { id: newShipId(p.now()), kind: "yes", at: p.now().toISOString(), target, environment: where, commit: c, by, data: { withdrawn: true, ...(via !== null ? { via: redactSecrets(via).slice(0, 120) } : {}) } });
    const what = `${target} in ${where}${c ? ` for build ${short(c)}` : ", for every build"}`;
    if (!found) {
      out(`No yes from ${by} to ${what} was found, so none was taken back. A yes from someone else still counts. Check the name and --commit with loki deploy history.`);
      return 1;
    }
    out(`Recorded: ${by} withdrew their yes to ${what}. What is already there is not changed.`);
    return 0;
  }
  if (where === "production" && listed.exposure) out(exposureWords(listed, DEPLOY_ADAPTERS[listed.provider])!);
  if (writes && (where !== "preview" || !listed.preview_writes || c || via || !a.get("--sha256"))) throw new Usage("--preview-writes needs a preview target with approved check hashes and the --sha256 from its plan. It cannot approve a build or be sent via another service.");
  if (a.get("--sha256") !== null && a.get("--sha256") !== setup.setup) throw new Error("The target differs from the reviewed configuration. Read the plan again before approving.");
  if (via !== null && !p.policy.approvers.some((x) => x.name === by)) throw new Error(`${by} is not a named approver for ${target}, so no yes was recorded`);
  // The Hub may have read the card before a cancellation began. Recheck at the writer, also for direct CLI approvals.
  if (where === "production" && c) {
    const { hold } = deliveryReview(p.recordDir);
    if (hold) throw new Error(hold.say + " No production approval was recorded.");
  }
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "yes", at: p.now().toISOString(), target, environment: where, commit: c, by, data: { ...setup, ...(writes ? { preview_writes: true } : {}), ...(via !== null ? { via: redactSecrets(via).slice(0, 120) } : {}), ...actAt(p, c) } });
  // A build moves on the yes of a listed approver alone, so success is not told for any other.
  const nothing = !!c && !!listed.approvers && !listed.approvers.includes(by);
  out(writes ? `${by} approved the isolated preview fixture for ${target}.` : nothing ?
    `Recorded, but this yes opens nothing: ${by} is not one of the approvers of ${target} (${listed.approvers!.join(" or ")}).` :
    `Recorded: ${by} says yes to ${target} in ${where}${c ? ` for build ${short(c)}` : ""}.`);
  if (where === "production" && !c) out("This covers the target (for example its database). A production deploy also needs a yes for the build: add --commit.");
  return 0;
}

const STEP_WORDS: Record<string, string> = { accepted: "deployed", "rolled back": "taken back" };
function printEffects(rows: ProgramMove["reconciliation"]): void {
  if (!rows?.length) return;
  for (const r of rows) {
    out(`  ${r.environment} customer effects: ${r.reason}`);
    if (r.outcome_pinned) out(r.reports_verified ? "    Sender and receiver signatures verified. A wrong result counts as failed." :
      "    Signed sender and receiver reports must match the expected results fixed before rollout.");
    if (r.totals) out(`    At ${r.observed_at}: ${r.totals.settled} of ${r.totals.expected} settled, ${r.totals.pending} pending, ${r.totals.failed} failed, ${r.totals.duplicate} duplicate, ${r.totals.unknown} unknown.`);
    if (r.boundary_sha256 && r.receiver_file) out(`    Match ${r.boundary_sha256} after ${r.not_before} (maximum age ${r.max_age_s}s). Sender ~/${r.file}, receiver ~/${r.receiver_file}.`);
    else if (r.boundary_sha256) out(`    Report ${r.boundary_sha256} in ~/${r.file} after ${r.not_before} (maximum age ${r.max_age_s}s).`);
  }
  out(rows.some(r => r.outcome_pinned) ? "  Verify that the configured reporting sources are independently operated." :
    "  The application report is operator controlled. Loki cannot independently confirm external effects.");
}
function printProgram(m: ProgramMove, reverse: boolean): void {
  const rows = reverse ? m.rolled_back : m.moved;
  for (const r of m.refused) err(`  - ${r}`);
  out(`${reverse ? "Taking back" : "Deploying"} program ${m.program} to ${m.environment} of ${m.target}${m.rehearsal ? " (rehearsal)" : ""}: ${m.order.join(", then ")}`);
  if (m.composite_sha256) out(`  Program SHA-256 ${m.composite_sha256}`);
  if (m.move_id && m.rehearsal && m.ok && !reverse) out(`  Move ${m.move_id}`);
  for (const r of rows) out(`  ${r.step}: ${STEP_WORDS[r.end] ?? r.end}${r.commit ? ` at ${short(r.commit)}` : ""}${r.say[0] ? `; ${r.say[0]}` : ""}`);
  if (!reverse) for (const r of m.rolled_back) out(`  rollback ${r.step}: ${r.end}${r.say[0] ? "; " + r.say[0] : ""}`);
  for (const h of m.phase_health ?? []) {
    const customer = h.customer ? `  customer examples ${h.customer.status} (${h.customer.reads} reads)` : "";
    out(`  ${h.environment} group check  ${h.service}  ${short(h.commit)}  ${h.http === null ? "no response" : "HTTP " + h.http}${customer}`);
  }
  const untouched = m.refused.length && ![...m.moved, ...m.rolled_back].some((r) => r.ship_id);
  out(m.ok ? `Program ${m.program}: ${m.reconciliation ? "infrastructure move complete" : m.rehearsal ? "rehearsal complete" : reverse ? "each eligible build was restored" : "every step is deployed"}.` : `Program ${m.program}: not done.${untouched ? " Nothing moved." : ""}`);
  for (const row of m.rolled_back) {
    for (const note of row.say.slice(1)) if (note !== ROLLBACK_LIMITS) out(`  ${row.step}  ${note}`);
  }
  if (m.rolled_back.some((r) => r.ship_id)) out(ROLLBACK_LIMITS);
  printEffects(m.reconciliation);
  const at = m.moved.find((r) => r.step === m.waits);
  if (!at) return;
  if (at.end === "held" && at.ship_id) {
    out(`${at.step} is held. Check the deployment and serving build first. After acceptance, run the same program command again.`);
    out(`  loki deploy accept --dir "${at.repo_dir}" --target ${m.target} --environment ${m.environment} --expected-deploy ${at.ship_id} --by "<name>" --reason "<why>"`);
  } else out(`Nobody knows whether the new build of ${at.step} is there, so the steps before it stay. Look at it, then run the same command again.`);
  out("To take the change back instead:");
  out(`  loki deploy program ${m.program} --rollback --target ${m.target} --environment ${m.environment} --by "<name>" --reason "<why>"${m.composite_sha256 ? " --sha256 " + m.composite_sha256 : ""}`);
}

// Git can append traces inside a checkout and inherit a different repository from a hook.
// The policy reader also invokes git directly. Scope the guard to this one CLI operation.
async function localReview<T>(read: () => Promise<T>): Promise<T> {
  const guard: NodeJS.ProcessEnv = {
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "",
  };
  const saved: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL") {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    Object.assign(process.env, guard);
    return await read();
  } finally {
    for (const key of Object.keys(guard)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function showPlan(p: Awaited<ReturnType<typeof planProgram>>): void {
  out(`Local review of ${p.program} for ${p.target} / ${p.environment}. ${p.ok ? "Local checks passed." : "Held."} Nothing moved. This is not authorization.`);
  if (p.composite_sha256) out(`Signed ${p.signed_verdict}, current outcome ${p.outcome ?? "unknown"}. SHA256 ${p.composite_sha256}`);
  if (p.prerequisite) out(`Needs ${p.workspace ? "this signed program accepted" : "each build healthy"} in ${p.prerequisite} first.`);
  for (const [i, s] of p.steps.entries()) {
    const phase = s.proofs.map(r => r.phase).filter(Boolean).join(", ");
    out(`  ${i + 1}. ${s.service ?? s.step}${phase ? " (" + phase + ")" : ""} at ${s.commit} (${s.label})`);
    out(`     Owners: ${s.owners.join(", ") || "none recorded"}. ${s.checked ? "Inspected" : "Not inspected"} (${s.provider ?? "target unknown"}).`);
    if (s.approval_by) out(`     Recorded production approval by ${s.approval_by}.`);
    if (s.recorded?.state === "unknown") {
      if (s.recorded.pointer === "matches_unconfirmed_start") out("     The local preview file matches the signed start. Completion and health are unconfirmed.");
      else if (s.recorded.pointer) out("     The local preview file differs or cannot be read. Completion and health are unconfirmed.");
      else out("     Deployment state and health are unconfirmed.");
    } else if (s.recorded) out(`     Last recorded ${s.recorded.state} at ${s.recorded.commit ?? "unknown"} from ${s.recorded.deployment}.`);
    for (const h of s.holds) out(`     ${h.class}: ${h.approved_by ? "answered by " + h.approved_by : "needs " + (h.approvers.join(" or ") || "a named approver")}`);
  }
  printEffects(p.reconciliation);
  if (p.rollback_order.length) out(`Signed rollback order: ${p.rollback_order.join(" then ")}`);
  for (const why of p.refused) out(`Held: ${why}`);
  for (const what of p.checked) out(`Checked: ${what}`);
  for (const what of p.unchecked) out(`Not checked: ${what}`);
}

async function programCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  byPerson(env);
  const id = a.words[1];
  if (!id) throw new Usage("name the program: loki deploy program <id> --target T --environment E");
  const ask = { program: id, target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")),
    composite_sha256: a.get("--sha256") ?? undefined, require_workspace_digest: a.has("--require-workspace-digest") };
  if (a.has("--monitor")) {
    const number = (flag: string, fallback: string, max: number) => {
      const value = a.get(flag) ?? fallback;
      if (!/^[1-9][0-9]*$/.test(value) || Number(value) > max) throw new Usage(`${flag} must be a whole number from 1 to ${max}`);
      return Number(value);
    };
    const samples = number("--samples", "5", 120), interval_s = number("--interval", "30", 3600);
    const auto_rollback = a.has("--auto-rollback");
    if (auto_rollback && samples < 2) throw new Usage("--auto-rollback needs at least two samples");
    const result = await localReview(() => monitorProgram(dir, { ...ask, move: need(a.get("--monitor"), "--monitor"),
      by: person(a, env), samples, interval_s, auto_rollback }, env));
    if (a.has("--json")) out(JSON.stringify(result, (key, value) => key === "repo_dir" ? undefined : value));
    else {
      out(`Monitoring ${result.move} · ${result.state} after ${result.samples} of ${samples} checks. ${result.why}`);
      if (result.check) out(`  Latest check ${result.check}`);
      printEffects(result.reconciliation);
      if (result.rollback) printProgram(result.rollback, true);
    }
    return result.ok ? 0 : 1;
  }
  if (a.has("--plan")) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(ask.target)) throw new Usage("invalid program id or target");
    const plan = await localReview(() => planProgram(dir, ask, env));
    if (a.has("--json")) out(JSON.stringify(plan));
    else showPlan(plan);
    return plan.ok ? 0 : 1;
  }
  const reverse = a.has("--rollback");
  const by = reverse || a.get("--by") || env["LOKI_ACTOR"] ? person(a, env) : "program deploy";
  const m = reverse ? await rollBackProgram(dir, { ...ask, by, reason: redactSecrets(need(a.get("--reason"), "--reason")).slice(0, 300) }, env) : await deployProgram(dir, { ...ask, by }, env);
  if (a.has("--json")) out(JSON.stringify(m));
  else printProgram(m, reverse);
  return m.ok ? 0 : 1;
}

async function holdsCmd(p: Place, a: Args): Promise<number> {
  const head = commit(p, a.get("--commit"));
  const target = p.policy.targets.find((t) => t.name === a.get("--target"));
  const live = target ? baseOf(linesFor(p.lines, target), target, "production") : null;
  const base = a.get("--base") ? commit(p, a.get("--base")) : live;
  const r = await verifiedReceipt(p.repoDir, p.recordDir, head);
  const states = holdStates(holdsOf(changeOf(p.repoDir, base, head), "why" in r ? "" : r.asked), head, p.policy, p.lines);
  if (a.has("--json")) {
    out(JSON.stringify({ commit: head, base, holds: states }));
    return states.every((s) => s.approved_by) ? 0 : 1;
  }
  out(HOLD_NOTICE);
  if (!states.length) out(`Build ${short(head)} touches none of them.`);
  for (const s of states.filter((x) => x.approved_by)) out(`${s.class}: ${s.approved_by} answered at ${s.approved_at}`);
  const waiting = waitingFor(states, head, p.policy);
  for (const w of waiting) out(`Waits: ${w}`);
  return waiting.length ? 1 : 0;
}

function approveCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): number {
  byPerson(env);
  const c = a.words[1] as HoldClass;
  if (!HOLD_CLASSES.includes(c)) throw new Usage(`the class is one of ${HOLD_CLASSES.join(", ")}`);
  const by = person(a, env);
  const may = approversOf(p.policy, c);
  if (!may.includes(by)) throw new Error(may.length ? `${by} is not named for ${c}; ${may.join(" or ")} is` : `nobody is named for ${c}: add a person under production.approvers in .loki/policies.json`);
  const head = commit(p, a.get("--commit"));
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "approval", at: p.now().toISOString(), target: null, environment: null, commit: head, by, data: { class: c, note: (a.get("--note") ?? "").slice(0, 300), ...actAt(p, head) } });
  out(`Recorded: ${by} answers for ${c} in build ${short(head)}. It is signed by this machine's key; it shows who said it here, not that a second person looked.`);
  return 0;
}

async function secretsCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const verb = a.words[1] ?? "help";
  if (verb === "help" || a.has("--help") || a.has("-h")) {
    out(SECRETS_HELP);
    return 0;
  }
  byPerson(env);
  const place = { recordDir: p.recordDir, target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")) };
  if (!p.policy.targets.some((t) => t.name === place.target)) throw new Error(`no target ${place.target} is set up in .loki/policies.json`);
  if (verb === "list") {
    const all = listSecrets(place, env, p.now());
    const from = p.policy.targets.find((t) => t.name === place.target)?.secrets_from;
    let keys: string[] | null = null;
    let keysWhy = "";
    if (from) {
      try {
        keys = Object.keys(namedSecretValues({ name: from.kubernetes_secret, ...(from.namespace ? { namespace: from.namespace } : {}), ...(from.context ? { context: from.context } : {}) }, env)).sort();
      } catch (e) {
        keysWhy = (e as Error).message;
      }
    }
    const fromLine = from ? `Keys are also read from the Kubernetes Secret ${from.kubernetes_secret}${from.namespace ? ` in ${from.namespace}` : ""} for ${(from.steps ?? ["deploy"]).join(", ")}: ${keys ? (keys.length ? keys.join(", ") : "it holds no keys") : keysWhy}` : null;
    if (a.has("--json")) out(JSON.stringify(all)); // the shape stays a list; the Secret is named in the words only
    else {
      if (!all.length) out(`Nothing is stored for ${place.target} in ${place.environment}.`);
      else for (const s of all) out(`${s.name}  for ${s.steps.join(", ")}  set by ${s.by} ${s.set_at}${s.expires_at ? `, removed at ${s.expires_at}` : ""}`);
      if (fromLine) out(fromLine);
    }
    return 0;
  }
  if (verb === "remove") {
    const name = need(a.get("--name"), "--name");
    out(removeSecret(place, name, env, p.now()) ? `Removed ${name}.` : `${name} was not stored.`);
    return 0;
  }
  if (verb === "run") {
    if (!a.rest.length) throw new Usage("give the command after --");
    const r = await runStep(a.rest, { cwd: p.repoDir, secrets: secretsFor(place, "tests", env, p.now()), timeoutMs: 3_600_000, env });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return r.code;
  }
  if (verb !== "form" && verb !== "set") throw new Usage(`unknown: secrets ${verb}`);
  const names = a.all("--name");
  const steps = a.all("--step").flatMap((s) => s.split(","));
  const wrong = steps.find((s) => !isStep(s));
  if (!names.length) throw new Usage("--name is needed");
  if (wrong !== undefined) throw new Usage(`the steps are ${STEPS.join(", ")}`);
  const life = a.get("--expires");
  const lifetime_s = life === null ? null : lifetimeS(life);
  if (life !== null && lifetime_s === null) throw new Usage("--expires is a number and s, m, h or d, such as 8h");
  const by = person(a, env);
  if (verb === "set") {
    if (names.length !== 1) throw new Usage("set takes one --name");
    if (process.stdin.isTTY) throw new Error("the value is read from standard input, so it is never on a command line; to type it, use: loki deploy secrets form");
    putSecret(place, { name: names[0]!, value: readFileSync(0, "utf8").replace(/\r?\n$/, ""), steps: steps as Step[], by, lifetime_s }, env, p.now());
    out(`Stored ${names[0]} for ${steps.join(", ")}.`);
    return 0;
  }
  const form = openForm({ place, names, steps: steps as Step[], by, lifetime_s }, { env });
  out(`Open this page and fill it in (it works once, for ten minutes):\n${form.url}`);
  if (!a.has("--no-open")) openBrowser(form.url, env);
  const stored = await form.done;
  out(stored ? `Stored ${stored.join(", ")}.` : "Nobody filled the form in, so nothing was stored.");
  form.close();
  return stored ? 0 : 1;
}

/** What each check after a deploy found, in one line. */
const checksSay = (c: AfterDeploy): string => `health: ${c.health.note}; scripts: ${c.scripts.length ? c.scripts.map((s) => `${s.script} ${s.ok ? "passed" : s.note}`).join(", ") : "none listed"}; errors: ${c.errors.note}${c.lines ? `; app proof: ${c.lines.note} (${c.lines.observation ?? "unknown"})` : ""}${c.preview_writes ? `; ${c.preview_writes.note}` : ""}${[...(c.availability ? [c.availability] : []), ...(c.numbers ?? [])].map((n) => `; ${n.note}`).join("")}`;

const programSays = (d: Record<string, unknown>): string => {
  const count = (k: string, end?: string): number => Array.isArray(d[k]) ? d[k].filter((r) => !end || r?.end === end).length : 0;
  return `program ${String(d["program"])}: ${d["ok"] === false ? "did not finish" : d["rehearsal"] ? "rehearsal complete" : d["reverse"] ? "taken back" : "deployed"}; ${count("order")} steps, ${count("moved", "accepted")} accepted, ${count("rolled_back", "rolled back")} taken back`;
};
function gitopsHistorySay(l: ReadLine, read: ReturnType<typeof gitopsReadback>) {
  if (l.data.provider !== "gitops" || l.data.rehearsal === true ||
      (l.kind !== "deploy" && l.kind !== "rollback" && l.kind !== "accept")) return null;
  if (!read.matches(l)) return { say: "GitOps record source unconfirmed for this checkout", matched: false };
  if (l.kind === "accept") {
    if (l.data.end === "started")
      return { say: "GitOps acceptance unfinished. Reconcile pending migration reversals before taking further action.", matched: false };
    if (l.data.end === "held")
      return { say: "GitOps acceptance remains held. Review the database and application health.", matched: true };
    const commit = read.confirmation(l);
    if (commit) return { say: `operator reported applied configuration ${commit} and confirmed the serving image, without independent controller confirmation`, matched: true };
    return { say: "GitOps operator confirmation unconfirmed", matched: false };
  }
  const result = read.evidence(l);
  if (result?.state === "attempted")
    return { say: `GitOps push unconfirmed, attempted configuration commit ${result.commit}. Check the Git branch, controller revision and serving image`, matched: true };
  if (result?.state === "confirmed")
    return { say: `GitOps configuration commit ${result.commit} confirmed in Git. Applied configuration and serving image are unconfirmed by this move`, matched: true };
  return { say: "GitOps configuration revision unconfirmed", matched: false };
}

const agreedSay = (l: ReadLine): string => {
  const digest = (l.data["ids"] as { expectation?: unknown } | undefined)?.expectation;
  return typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) ? `agreed outcome ${digest.slice(0, 12)}` : "no agreed outcome recorded";
};

function historyCmd(place: Place, a: Args): number {
  const only = a.get("--target");
  const json = a.has("--json");
  const journal = place.lines.some(l => l.kind === "migration_review" || l.kind === "migration_effect" ||
    (l.kind === "accept" && l.data.application_hold === "reversal_reconciled"))
    ? readShipJournal(place.recordDir) : null;
  const p = journal ? { ...place, lines: journal.lines } : place;
  // Keep observations in journal order here, separate from the moves that establish ownership.
  const moves = new Set(settled(p.lines));
  const lines = p.lines.filter(l => (moves.has(l) || l.kind === "program_check" || l.kind === "migration_review" ||
    (l.kind === "journey" && l.data.act === "traffic_contain") || l.kind === "run_close" || (json && l.kind === "migration_effect")) && (!only || l.target === only));
  if (json) {
    out(JSON.stringify(lines));
    return 0;
  }
  const read = lines.some(l => l.data.provider === "gitops") ? gitopsHere(p) : null;
  if (!lines.length) out("Nothing has been deployed through Loki here.");
  for (const l of lines) {
    if (l.kind === "accept" && l.target && l.environment &&
        (l.data.end === "started" || l.data.application_hold === "reversal_reconciled")) {
      const target = p.policy.targets.find(t => t.name === l.target);
      if (l.data.application_hold === "reversal_reconciled") {
        const confirmed = target && journal?.complete && signedReconciledAcceptance(p.recordDir, p.lines, target, l);
        out(`${l.at}  accept  ${l.target} ${l.environment}  ${l.id}  ${confirmed
          ? "Signed migration step receipts confirmed. Current database, application health and controller state were not measured. Application acceptance remains held."
          : "The signed migration receipt readback could not be confirmed."}`);
        continue;
      }
      const pins = target && journal?.complete && interruptedReversal(p.recordDir, p.lines, target, l.environment);
      const source = target?.provider === "gitops" ? gitopsSource(p.repoDir) : undefined;
      if (pins && pins.acceptance === l.id && pins.deployment === l.data.accepts &&
          (target?.provider !== "gitops" || (source && source === l.data.gitops_source_sha256)) &&
          /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(l.target)) {
        out(`${l.at}  accept  ${l.target} ${l.environment}  ${l.id}  Interrupted after signed migration effects. From this checkout, the authorized reviewer can reopen the receipts without running SQL:`);
        const migration = pins.automatic ? "--automatic" : `--migration-deploy ${pins.migration}`;
        out(`loki deploy reconcile-data --target ${l.target} --environment ${l.environment} --expected-deploy ${pins.deployment} ${migration} --acceptance ${pins.acceptance} --by NAME --reason TEXT`);
        continue;
      }
    }
    if (l.kind === "migration_review") {
      const { acceptance, expected_deploy, migration_deploy } = l.data;
      const direct = acceptance === null;
      const ids = direct ? [expected_deploy, migration_deploy] : [expected_deploy, migration_deploy, acceptance];
      const automatic = l.data.automatic === true;
      const finish = direct ? expected_deploy : acceptance;
      const origin = typeof finish === "string" && completed(p.lines, finish);
      const linked = journal?.complete && ids.every(id => typeof id === "string" && SHIP_ID.test(id)) &&
        (automatic ? direct && expected_deploy === migration_deploy : new Set(ids).size === ids.length) &&
        origin && reviewedReversal(p.lines, origin) === l && signedReversal(p.recordDir, p.lines, origin);
      const observed = l.trusted && linked && l.data.observation === "matches_before" ?
        "Recorded a match to the pre-migration state. This review left the deployment held." : "Observation unconfirmed.";
      const scope = !linked ? "Review IDs unconfirmed" : automatic ? `automatic reversal of deployment ${expected_deploy}` : [`${direct ? "direct " : ""}rollback ${expected_deploy}`,
        ...(!direct ? [`acceptance ${acceptance}`] : []), `migration ${migration_deploy}`].join(", ");
      out(`${l.at}  migration_review  ${l.target} ${l.environment}  ${l.id}  ${scope}. ${observed}`);
      continue;
    }
    if (l.kind === "journey") {
      // A started line with no later done or unknown line means the command's result was never recorded.
      out(`${l.at}  traffic   ${l.target} ${l.environment}  ${short(l.commit)}  by ${l.by}  ${l.data.reason}${l.trusted ? "" : "  (untrusted record)"}`);
      continue;
    }
    if (l.kind === "run_close") {
      out(`${l.at}  run_close ${l.target} ${l.environment}  ${short(l.commit)}  by ${l.by}  recorded ${l.data.observed} for move ${l.data.move}: ${l.data.reason}${l.trusted ? "" : "  (untrusted record)"}`);
      continue;
    }
    if (l.kind === "program_check") {
      const { move, sample, samples, state, auto_rollback } = l.data;
      out(`${l.at}  program_check  ${l.target} ${l.environment}  ${l.id}  move ${move}  ${sample}/${samples} ${state}  by ${l.by}  automatic rollback ${auto_rollback === true ? "allowed" : "off"}${l.trusted ? "" : "  (untrusted record)"}`);
      continue;
    }
    const d = l.data as { end?: string; decision?: { reason?: string } | null; checks?: AfterDeploy | null; data?: { note?: string } | null; rolled_back?: { to?: string | null; unseen?: boolean; data?: { note?: string } } | null; data_back?: { note?: string }; reason?: string; class?: string; link?: string; id?: string; finding?: { plain?: string }; withdrawn?: boolean };
    const gitops = read && gitopsHistorySay(l, read);
    const said = gitops ? "" : [d.end === "started" ? "started and did not end: what is there is not known" : d.end, d.decision?.reason, d.checks && checksSay(d.checks), d.data?.note && `data: ${d.data.note}`, l.kind !== "program" && d.rolled_back && `${d.rolled_back.unseen ? `the files went back to ${short(d.rolled_back.to ?? null)}` : d.end === "rolled back" && d.rolled_back.to ? `went back to ${short(d.rolled_back.to)}` : "rollback incomplete. Check the running build"}. ${d.rolled_back.data?.note ?? ""}`, d.data_back?.note && `data: ${d.data_back.note}`, d.finding && `${d.withdrawn ? "no longer accepts" : "accepts"} the safety finding: ${d.finding.plain}`, d.reason, l.kind === "yes" && d.withdrawn && "withdrew their yes", l.kind === "rollback" ? `classification: ${l.data["classification"] ?? "unknown"}` : null, d.class, d.link, l.kind === "database" ? d.id : null, l.kind === "program" ? programSays(l.data) : null].filter(Boolean).join("; ");
    const target = p.policy.targets.find(t => t.name === l.target);
    const partial = l.kind === "deploy" ? l.data.limited as LimitedRecord | undefined : undefined;
    const still = partial?.partial && target && l.environment ? limitedShare(p.lines, target, standings(p.lines).find(s => s.target === l.target && s.environment === l.environment)) : null;
    const share = !partial?.partial ? "" : still && still.commit === l.commit ? `  ${still.say}` : `  Up to ${partial.limit_percent}% of users may have been on this build.`;
    const dataNote = gitops?.matched ? d.data_back?.note ?? d.rolled_back?.data?.note ?? d.data?.note : undefined;
    const detail = gitops ? [gitops.matched && l.id, gitops.say, dataNote && `data: ${dataNote}`].filter(Boolean).join("; ") : said;
    out(`${l.at}  ${l.kind.padEnd(8)}  ${[l.target, l.environment].filter(Boolean).join(" ") || "-"}  ${short(l.commit)}${l.by ? `  by ${l.by}` : ""}${detail ? `  ${detail}` : ""}${l.trusted ? "" : "  (NOT SIGNED by a key this machine knows: it opens nothing)"}${share}${l.kind === "deploy" ? `  ${agreedSay(l)}` : ""}`);
  }
  return 0;
}

async function incidentCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  byPerson(env);
  const link = need(a.get("--link"), "--link");
  if (!/^https?:\/\/[^\s@]{3,300}$/.test(link)) throw new Usage("--link is the address of the incident");
  const c = commit(p, a.get("--commit"));
  const id = a.get("--deploy"), target = a.get("--target");
  let ids = {}, liveAt: string | undefined;
  if (id) {
    const journal = readShipJournal(p.recordDir);
    const rows = journal.complete ? settled(journal.lines).filter(l => l.trusted &&
      l.commit === c && l.target === target && l.environment === "production" && l.data.rehearsal !== true) : [];
    const matches = rows.filter(l => l.id === id && l.kind === "deploy");
    // A held build that a person accepted later is live from that acceptance, and is still known by its deployment ID.
    const live = matches[0]?.data.end === "accepted" ? matches[0] : matches[0]?.data.end !== "held" ? undefined :
      rows.findLast(l => l.kind === "accept" && l.data.accepts === id && l.data.end === "accepted");
    if (!target || matches.length !== 1 || !live) throw new Usage("Name one recorded production deployment of this commit and target.");
    ids = { ids: matches[0]!.data.ids, trace_id: matches[0]!.data.trace_id };
    liveAt = live.at;
  }
  const by = person(a, env), at = p.now();
  const traces = await incidentTraces(p.repoDir, p.policy.targets.find((t) => t.name === target), liveAt, at.toISOString());
  appendShip(p.recordDir, { id: newShipId(at), kind: "incident", at: at.toISOString(), target, environment: "production", commit: c,
    by, data: { link, ...(id ? { deploy: id, ...ids } : {}), ...(traces ? { traces } : {}) } });
  out(id ? `Recorded: ${link} is linked to deployment ${id}.` : "Incident recorded. Its exact deployment is unknown.");
  out(traces ? traceText(traces) : "No traces read: no trace source is named for this incident's target.");
  return 0;
}

/** `loki deploy watch`: the sentences of GET /v1/ship/look-after, or the switch through POST. Where the Hub is comes from the same address the other Hub commands use. */
async function watchCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const target = a.words[1] ?? a.get("--target");
  if (!target) throw new Usage("name the target: loki deploy watch <target> [--on | --off]");
  if (a.has("--on") && a.has("--off")) throw new Usage("say one of --on and --off, not both");
  const url = hubUrl(env, env["LOKI_CONTROL_URL"] || `http://127.0.0.1:${env["LOKI_CONTROL_PORT"] || 47821}`);
  const repo = repoId(p.repoDir).key; // the whole name: a short one can stand for two repositories of this machine
  const headers = { ...hubHeaders(env, url), accept: "application/json" };
  try {
    const set = a.has("--on") || a.has("--off");
    if (set) byPerson(env); // the press of a person is the yes
    const r = set
      ? await fetch(`${url}/v1/ship/look-after`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ target, repo, on: a.has("--on"), ...(a.get("--sha256") ? { sha256: a.get("--sha256") } : {}) }), signal: AbortSignal.timeout(15_000) })
      : await fetch(`${url}/v1/ship/look-after?${new URLSearchParams({ target, repo })}`, { headers, signal: AbortSignal.timeout(15_000) });
    const d = (await r.json().catch(() => null)) as { say?: string; error?: string; shown?: { file: string; sha256: string; what: string; where: string; senders: string[]; leave: unknown } | null; problems?: { title: string; say: string }[] } | null;
    const show = (): void => { if (d?.shown) { const s = d.shown; for (const l of [`  file: ${s.file}`, `  what it does: ${s.what}`, `  where: ${s.where}`, `  senders: ${s.senders.join(", ")}`, `  may do by itself: ${JSON.stringify(s.leave)}`, `To say yes to exactly this file: loki deploy watch ${target} --on --sha256 ${s.sha256}`]) err(l.replace(/\s+/g, " ").trimEnd()); } };
    if (!r.ok || !d || typeof d.say !== "string") {
      err(`loki deploy watch: the Hub at ${url} answered ${r.status}${d?.error ? `: ${d.error}` : ""}`);
      show();
      return 1;
    }
    if (a.has("--json")) out(JSON.stringify(d));
    else {
      out(d.say);
      show();
      for (const x of d.problems ?? []) out(`  ${x.title}: ${x.say}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof Usage) throw e;
    err(`loki deploy watch: no Hub answered at ${url} (${(e as Error).message.split("\n")[0]}). Start it with: loki control serve`);
    return 1;
  }
}

const MONITOR_FLAGS = ["--monitor", "--samples", "--interval", "--auto-rollback"];
const FLAGS = [...MONITOR_FLAGS, "--plan", "--target", "--environment", "--commit", "--by", "--reason", "--name", "--step", "--expires", "--base", "--note", "--link", "--via", "--dir", "--sha256", "--require-workspace-digest", "--preview-writes", "--classification", "--id", "--deploy", "--expected-deploy"];
export const DEPLOY_WORDS = ["image", "controller", "expectations", "payments", "environments", "plan", "to", "yes", "holds", "approve", "accept", "secrets", "database", "rollback", "reconcile-data", "incident", "history", "program", "watch", "outcome", "serving", "recovery"] as const;

async function outcomeCmd(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (argv.length === 1 && ["-h", "--help"].includes(argv[0]!)) { out(HELP); return 0; }
  const program = argv[0], options = argv.slice(1);
  const flags = ["--move", "--target", "--environment", "--sha256", "--report", "--repair-ref", "--miss", "--by", "--allowed-by", "--from-move", "--history", "--isolate", "--restore"];
  const a = argsOf(options, flags), names = options.filter(x => x.startsWith("-")).map(x => x.split("=", 1)[0]!);
  const move = a.get("--move"), target = a.get("--target"), where = a.get("--environment"), composite_sha256 = a.get("--sha256");
  const reference = a.get("--repair-ref"), miss = a.get("--miss"), by = a.get("--by");
  const from = a.get("--from-move"), allowed_by = a.get("--allowed-by");
  const containing = a.has("--isolate") ? "isolate" as const : a.has("--restore") ? "restore" as const : null;
  const correcting = reference !== null || miss !== null || (by !== null && !containing) || allowed_by !== null || from !== null;
  const validId = (s: string | null | undefined): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s);
  if (a.bad || a.words.length || options.includes("--") || options.some(x => x.startsWith("--json=")) ||
      new Set(names).size !== names.length || names.some(n => ![...flags, "--json"].includes(n) || !a.has(n)) ||
      !validId(program) || !validId(move) || !validId(target) || !isEnvironment(where) ||
      (a.has("--history") && (correcting || a.has("--report"))) ||
      (from !== null && (from === move || !/^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(from))) ||
      (correcting && (a.has("--report") || !reference || !validId(miss) || !by || personOf(by, env) !== by)) ||
      (allowed_by !== null && personOf(allowed_by, env) !== allowed_by) ||
      (containing !== null && (correcting || a.has("--report") || a.has("--history") || !by || (a.has("--isolate") && a.has("--restore")))) ||
      !composite_sha256 || !/^[a-f0-9]{64}$/.test(composite_sha256))
    return usage("use outcome PROGRAM --move ID --target T --environment E --sha256 COMPOSITE [--history | --report FILE | --repair-ref REF --miss ID --by NAME [--allowed-by NAME] [--from-move SOURCE_MOVE] | --isolate --by NAME | --restore --by NAME] [--json]");
  const refused = sessionProblem(env);
  if (refused) return answerWith(a, false, refused);
  let report: unknown;
  const requestFile = a.get("--report");
  if (requestFile) {
    try {
      const path = resolve(requestFile);
      if (realpathSync(path) !== path) throw new Error("unsafe report path");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(privateReport(path, 64 * 1024));
      if (repeatedName(text) !== null) throw new Error("duplicate report field");
      report = JSON.parse(text) as unknown;
      if (!report || typeof report !== "object" || Array.isArray(report)) throw new Error("expected a report object");
    } catch {
      return answerWith(a, false, "Supply one private signed JSON report without duplicate fields (64 KiB maximum).");
    }
  }
  try {
    const ask = { program, move, target, environment: where, composite_sha256 };
    if (containing) {
      const done = await containProgram(process.cwd(), { ...ask, act: containing, by: by! }, env);
      return answerWith(a, done.ok, done.say, done);
    }
    if (a.has("--history")) {
      const archive = await historicalProgramMeasurement(process.cwd(), ask, env);
      const summary = [
        `Archived ${archive.boundary.scope} evidence for ${move}. Current health and promotion eligibility are unknown.`,
        ...archive.history.map(row => `${row.admitted_at}  ${row.state}  ${row.record}  ${row.sha256}`),
        ...archive.repairs.map(note => `${note.reported_at}  repair reported for ${note.miss}  ${note.reference}  ${note.record}`),
      ];
      return answerWith(a, true, summary.join("\n"), archive);
    }
    const view = await programMeasurement(process.cwd(), ask, env, report,
      reference && miss && by ? { reference, miss, by, ...(from ? { from_move: from } : {}), ...(allowed_by ? { allowed_by } : {}) } : undefined);
    const incident = view.measurement?.incident;
    const status = {
      pending: "No observation has been admitted for this deployment.",
      met: "The current measured window met the agreed target.",
      missed: "The measured window missed the agreed target.",
      stale: "The last observation has expired. Submit a fresh signed window.",
    }[view.observation];
    const detail = !incident ? "" : incident.state === "target_restored"
      ? " A later signed window met the target after miss " + incident.miss + "."
      : incident.repair
        ? " Repair " + incident.repair.reference + " was reported for " + incident.miss + ". Collect a fresh independent window."
        : " Review miss " + incident.miss + " with " + view.boundary.expectation.owner + ".";
    const prior = view.replacement;
    const replacement = prior ? `\nReplaced rehearsal ${prior.source.move}, miss ${prior.source.miss}. ` + ({
      awaiting_reference: `Report the repair with --repair-ref REF --miss ${prior.source.miss} --by NAME --from-move ${prior.source.move}.`,
      awaiting_observation: "Repair reported. Collect a fresh independent window on this installation.",
      missed_again: "The first replacement window also missed the target.",
      restored: "The first replacement window met the target.",
    }[prior.state]) : "";
    const times = view.measurement?.timing;
    const first = times?.first_met_at;
    const elapsed = (start: string, end: string) => `${(Date.parse(end) - Date.parse(start)) / 1000}s`;
    const timing = times && first ? [
      `\nFirst accepted target window on this ${view.boundary.environment} ${view.boundary.scope}: ${first}`,
      `\nFrom installation: ${elapsed(times.deployed_at, first)}`,
      times.goal_opened_at ? `\nFrom goal open: ${elapsed(times.goal_opened_at, first)}` : "",
      times.first_restored_at && incident ? `\nFrom last miss to first accepted recovery: ${elapsed(incident.opened_at, times.first_restored_at)}` : "",
    ].join("") : "";
    const guards = view.measurement
      ? await guardWindow(recordDir(repoId(process.cwd()), env), view.boundary, view.measurement, env) : null;
    const guardText = guards ? `\n${guardLines(guards).join("\n")}` : "";
    const conditions = goalConditions(process.cwd(), program, recordDir(repoId(process.cwd()), env), view.boundary, view.measurement, guards);
    const say = status + detail + guardText + conditions.text + (a.has("--json") ? "" : `${replacement}${timing}\nA Hub running on this machine at a loopback address collects the observer's next signed window from ${outcomeInbox(process.cwd(), program, env).path}\nWithout such a Hub, submit each window with --report.\nNext generation: ${view.next_generation}\n${JSON.stringify(view.boundary, null, 2)}`);
    return answerWith(a, requestFile === null || (view.observation === "met" && guardsClear(guards) && conditions.clear), say,
      { ...view, ...(guards ? { guards } : {}), ...conditions.view });
  } catch (e) {
    return answerWith(a, false, e instanceof Error ? redactSecrets(e.message.split("\n", 1)[0]!) : "The measurement boundary could not be confirmed.");
  }
}

/** What a person compares before closing: table names, row counts and whether schema and rows differ. No row is printed. */
function previewText(x: WritePreview, target: string, environment: Environment): string {
  const tables = [...new Set([...Object.keys(x.current), ...Object.keys(x.at_snapshot)])].sort().map(name => {
    const now = x.current[name], was = x.at_snapshot[name];
    return `  ${name}: ${now ? `${now.rows} rows now` : "not there now"}, ${was ? `${was.rows} in the snapshot` : "not in the snapshot"}${now && was ?
      `, schema ${now.schema === was.schema ? "same" : "differs"}, rows ${now.data === was.data ? "same" : "differ"}` : ""}`;
  });
  const match = x.current_matches === "before" ? "the recorded state before the forward write" : x.current_matches === "after" ? "the recorded state after the forward write" :
    x.current_matches === "both" ? "both recorded states, so they cannot tell the two apart" : "neither recorded state";
  return [`Schema write ${x.intent} of move ${x.move} (${x.direction}).`, `Migrations: ${x.migrations.join(", ")}`, `Snapshot: ${x.snapshot}`,
    ...tables, `The current facts match ${match}.`, ...(x.readback ? [readbackSay(x.readback)] : []), "Nothing was changed. To record what you observed:",
    `${reconcileWriteCommand(target, environment, x.intent)} --preview-sha256 ${x.preview_sha256} --observed unchanged|complete|partial --by NAME --reason TEXT`,
    "If you repaired the database by hand and neither state can match: --observed repaired-applied (it holds the migration) or repaired-removed (it does not). Loki will not reverse that data afterwards."].join("\n");
}

async function reconcileWriteCmd(options: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = ["--target", "--environment", "--intent", "--preview-sha256", "--observed", "--by", "--reason", "--dir"];
  const a = argsOf(options, flags);
  const names = options.filter(x => x.startsWith("-")).map(x => x.split("=", 1)[0]!);
  const target = a.get("--target"), where = a.get("--environment"), intent = a.get("--intent"), previewSha256 = a.get("--preview-sha256");
  const closing = ["--observed", "--by", "--reason"].map(f => a.get(f));
  if (a.bad || a.words.length || names.some(n => !a.has(n) || (n !== "--json" && !flags.includes(n))) || new Set(names).size !== names.length ||
      !target || !isEnvironment(where) || !intent || !SHIP_ID.test(intent) || (previewSha256 === null ? closing.some(v => v !== null) : closing.some(v => !v)))
    return usage("use reconcile-data --target T --environment E --intent ID to preview, then add --preview-sha256 DIGEST --observed unchanged|complete|partial|repaired-applied|repaired-removed --by NAME --reason TEXT");
  try {
    const repoDir = realpathSync(a.get("--dir") ?? process.cwd()), record = recordDir(repoId(repoDir), env);
    const p: Place = { repoDir, recordDir: record, policy: productionPolicy(repoDir), lines: readShipJournal(record).lines, env,
      now: () => new Date(), tell: () => undefined };
    const [observed, by, reason] = closing;
    const ask: WriteClose = { target, environment: where, intent, ...(previewSha256 === null ? {} :
      { previewSha256, observed: observed!, by: by!, reason: redactSecrets(reason!.trim()) }) };
    const got = await reconcileWrite(p, ask);
    if ("refused" in got) return answerWith(a, false, got.refused, { refused: [got.refused] });
    if ("preview" in got) return answerWith(a, true, previewText(got.preview, target, where), got.preview);
    return answerWith(a, true, got.hold === "kept" ? `Recorded ${got.id}: partial. The hold stays. Repair the database, then preview again.` :
      `Recorded ${got.id}: ${got.observed}. The hold is closed. No SQL ran and the environment is not marked healthy; the next deploy goes through every check.`,
      { id: got.id, observed: got.observed, hold: got.hold });
  } catch {
    return answerWith(a, false, "Could not confirm the review. Check the signed history before any further action.");
  }
}

async function reconcileRunCmd(options: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const flags = ["--target", "--environment", "--move", "--observed", "--by", "--reason", "--dir"];
  const a = argsOf(options, flags);
  const names = options.filter(x => x.startsWith("-")).map(x => x.split("=", 1)[0]!);
  const target = a.get("--target"), where = a.get("--environment"), move = a.get("--move");
  const [observed, by, reason] = ["--observed", "--by", "--reason"].map(f => a.get(f));
  if (a.bad || a.words.length || names.some(n => !a.has(n) || (n !== "--json" && !flags.includes(n))) || new Set(names).size !== names.length ||
      !target || !isEnvironment(where) || !move || !SHIP_ID.test(move) || (observed === null ? by !== null || reason !== null : !by || !reason))
    return usage("use reconcile-data --target T --environment E --move ID to read, then add --observed deployed|not-deployed --by NAME --reason TEXT");
  try {
    const repoDir = realpathSync(a.get("--dir") ?? process.cwd()), record = recordDir(repoId(repoDir), env);
    const got = await reconcileRun({ repoDir, recordDir: record, policy: productionPolicy(repoDir), lines: readShipJournal(record).lines, env, now: () => new Date(), tell: () => undefined },
      { target, environment: where, move, ...(observed === null ? {} : { observed: observed!, by: by!, reason: redactSecrets(reason!.trim()) }) });
    if ("refused" in got) return answerWith(a, false, got.refused, { refused: [got.refused] });
    return answerWith(a, true, got.say, { run: got.run, ...(got.id ? { id: got.id } : {}) });
  } catch {
    return answerWith(a, false, "Could not confirm the review. Check the signed history before any further action.");
  }
}

/** Each declared number read once and one health sample, kept in the series the deploys keep. A key that cannot be opened leaves that number unread. */
async function readBetween(p: Place, t: TargetSpec, live: string | null, env: NodeJS.ProcessEnv): Promise<{ numbers?: NumberResult[]; availability?: AvailabilityResult }> {
  let secrets: Record<string, string> = {};
  try { secrets = secretsFor({ recordDir: p.recordDir, target: t.name, environment: "production" }, "checks", env, p.now()); } catch { /* read with no token */ }
  const series = seriesOf(p.recordDir, t.name, live);
  const [numbers, availability] = await Promise.all([
    t.numbers ? watchNumbers(t.numbers.map((n) => ({ ...n, window_s: undefined })), { errors: t.errors, secrets, series, after: Promise.resolve() }) : undefined,
    t.availability ? watchAvailability(t.availability, { url: healthUrl(t, live), window_s: 0, series, env, once: true }) : undefined,
  ]);
  return { ...(numbers ? { numbers } : {}), ...(availability ? { availability } : {}) };
}

/** `serving` asks the adapter what answers real requests; `recovery` turns automatic take-back on or off. */
async function targetCmd(word: "serving" | "recovery", options: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (options.length === 1 && ["-h", "--help"].includes(options[0]!)) { out(HELP); return 0; }
  const flags = ["--target", "--environment", "--dir", ...(word === "recovery" ? ["--by"] : [])];
  const switches = ["--json", ...(word === "recovery" ? ["--on", "--off"] : [])];
  const on = options.includes("--on"), off = options.includes("--off");
  const a = argsOf(options.filter(x => x !== "--on" && x !== "--off"), flags);
  const names = options.filter(x => x.startsWith("-")).map(x => x.split("=", 1)[0]!);
  const target = a.get("--target"), where = a.get("--environment"), by = a.get("--by");
  if (a.bad || a.words.length || names.some(n => !flags.includes(n) && !switches.includes(n)) || new Set(names).size !== names.length ||
      !target || !isEnvironment(where) || (word === "recovery" && (on === off || !by)))
    return usage(word === "serving" ? "use serving --target T --environment E [--dir PATH] [--json]" : "use recovery --target T --environment E --on|--off --by NAME [--dir PATH] [--json]");
  try {
    byPerson(env);
    const p = placeOf(a.get("--dir") ?? process.cwd(), env);
    if (word === "recovery") {
      const got = setRecovery(p, { target, environment: where, on, by: by! });
      return "refused" in got ? answerWith(a, false, got.refused, { refused: [got.refused] }) : answerWith(a, true, got.say, { on });
    }
    const t = p.policy.targets.find(x => x.name === target && x.environments.includes(where));
    if (!t) return answerWith(a, false, `${target} in ${where} is not on the allow list in .loki/policies.json`);
    const now = standings(linesFor(p.lines, t)).find(s => s.target === t.name && s.environment === where);
    // the answer first, then the declared numbers: a reading changes neither the answer nor the exit code
    const answer = async (ok: boolean, say: string, more: object = {}): Promise<number> => {
      const got = where === "production" && (t.numbers || t.availability) ? await readBetween(p, t, liveUrl(t, where, installedUrl(t, now?.url ?? null)), env) : null;
      const code = answerWith(a, ok, say, { ...more, ...(got ?? {}) });
      if (got && !a.has("--json")) for (const x of [...(got.numbers ?? []), ...(got.availability ? [got.availability] : [])]) out(x.note);
      return code;
    };
    if (!now?.commit) return await answer(false, `nothing Loki put there is in ${where} of ${target}`);
    const read = await servingNow(p, t, where, now.commit, now.provider_id ?? now.deploy, now);
    if (!read) return await answer(false, `${t.provider} has no way to read what serves ${where} on this target`, { recorded: now.commit });
    return await answer(read.confirmed, `recorded build ${now.commit.slice(0, 12)}: ${read.note}`, { recorded: now.commit, ...read });
  } catch (e) {
    return answerWith(a, false, redactSecrets((e as Error).message.split("\n", 1)[0]!));
  }
}

async function reconcileDataCmd(options: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (options.length === 1 && ["-h", "--help"].includes(options[0]!)) { out(HELP); return 0; }
  if (options.some(x => x === "--intent" || x.startsWith("--intent="))) return reconcileWriteCmd(options, env);
  if (options.some(x => x === "--move" || x.startsWith("--move="))) return reconcileRunCmd(options, env);
  const flags = ["--target", "--environment", "--expected-deploy", "--acceptance", "--migration-deploy", "--automatic", "--by", "--reason", "--dir"];
  const a = argsOf(options, flags);
  const names = options.filter(x => x.startsWith("-")).map(x => x.split("=", 1)[0]!);
  const target = a.get("--target"), where = a.get("--environment"), by = a.get("--by"), reason = a.get("--reason")?.trim();
  const automatic = a.has("--automatic");
  const expectedDeploy = a.get("--expected-deploy"), acceptance = a.get("--acceptance"), migrationDeploy = automatic ? expectedDeploy : a.get("--migration-deploy");
  if (a.bad || a.words.length || options.some(x => x.startsWith("--json=")) ||
      names.some(n => !a.has(n) || (n !== "--json" && !flags.includes(n))) || new Set(names).size !== names.length ||
      !target || !isEnvironment(where) || !by || by.startsWith("error:") || personOf(by, env) !== by ||
      !reason || reason.length > 1000 || reason.replace(UNSAFE_TERMINAL_CHARS_RE, "") !== reason ||
      !expectedDeploy || !SHIP_ID.test(expectedDeploy) || !migrationDeploy || !SHIP_ID.test(migrationDeploy) ||
      (automatic ? a.has("--migration-deploy") : expectedDeploy === migrationDeploy) || (acceptance !== null &&
        (!SHIP_ID.test(acceptance) || acceptance === expectedDeploy || acceptance === migrationDeploy)))
    return usage("use reconcile-data --target T --environment E --expected-deploy ID (--automatic | --migration-deploy ID) [--acceptance ID] --by NAME --reason TEXT [--dir PATH] [--json]. The acceptance must have a distinct ID.");
  const denied = sessionProblem(env);
  if (denied) return answerWith(a, false, denied);
  try {
    // Opening a fresh repository record can register a checkout or ask a host
    // about its identity. Only the existing local journal is relevant here.
    const repoDir = realpathSync(a.get("--dir") ?? process.cwd()), record = recordDir(repoId(repoDir), env);
    const journal = readShipJournal(record);
    if (!journal.complete || !journal.lines.length)
      return answerWith(a, false, "The original signed deployment history is missing or incomplete.");
    const p: Place = { repoDir, recordDir: record, policy: productionPolicy(repoDir), lines: journal.lines, env,
      now: () => new Date(), tell: () => undefined };
    const result = await reconcileReversal(p,
      { target, environment: where, expectedDeploy, migrationDeploy, ...(automatic ? { automatic: true } : {}),
        ...(acceptance !== null ? { acceptance } : {}), by, reason: redactSecrets(reason) });
    if (!result.ok || result.end !== "held" || !result.id || !SHIP_ID.test(result.id) || result.refused.length) {
      const refused = result.refused.map(line => redactSecrets(line));
      return answerWith(a, false, refused.join("\n") || "Review unconfirmed. Check the original signed history before any further action.", { refused });
    }
    const reopened = acceptance === result.id;
    return answerWith(a, true, [reopened ? `Signed migration receipt readback for acceptance ${result.id}.` : `Local reversal review ${result.id}.`,
      ...result.say, reopened ? "No SQL, health probe, controller call or application acceptance was performed."
        : "No deployment, database change or acceptance was performed."].join("\n"),
      { id: result.id, end: result.end, refused: [] });
  } catch {
    return answerWith(a, false, "Could not confirm the local reversal review. Check the original signed history before any further action.");
  }
}

export async function runDeployCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv[0] === "reconcile-data") return await reconcileDataCmd(argv.slice(1), env);
  if (argv[0] === "outcome") return await outcomeCmd(argv.slice(1), env);
  if (argv[0] === "serving" || argv[0] === "recovery") return await targetCmd(argv[0], argv.slice(1), env);
  if (argv[0] === "controller") {
    if (argv.length === 2 && ["-h", "--help"].includes(argv[1]!)) { out(HELP); return 0; }
    const importing = argv[1] === "import", file = importing ? argv[2] : undefined;
    const flags = ["--target", "--environment", "--expected-deploy", "--dir"];
    const options = argv.slice(importing ? 3 : 2), args = argsOf(options, flags);
    const at = args.get("--environment"), id = args.get("--expected-deploy");
    if ((!importing && argv[1] !== "request") || (importing && (!file || file.startsWith("-"))) ||
        args.bad || args.words.length || options.includes("--") || flags.some(k => args.all(k).length > 1) ||
        !isEnvironment(at) || !args.get("--target") || !id || !SHIP_ID.test(id))
      return usage("use controller request or controller import FILE with --target, --environment and --expected-deploy");
    try {
      byPerson(env);
      const p = placeOf(args.get("--dir") ?? process.cwd(), env);
      const target = p.policy.targets.find(t => t.name === args.get("--target"));
      if (target?.provider !== "gitops" || !target.gitops?.controller_signer)
        return usage("choose a GitOps target with image_signer, controller_signer and controller_id");
      out(JSON.stringify(controllerEvidence(p, target, at, id, file)));
      return 0;
    } catch { err("loki deploy controller: could not confirm the original move or its signed controller observation. Review the move, keys, scope and timestamp."); return 1; }
  }
  if (argv[0] === "image") {
    if (argv.length === 2 && ["-h", "--help"].includes(argv[1]!)) { out(HELP); return 0; }
    const sign = argv[1] === "sign", file = argv[2];
    const flags = ["--dir", "--target", "--commit", ...(sign ? ["--sha256"] : [])];
    const opts = argv.slice(3), args = argsOf(opts, flags);
    if ((!sign && argv[1] !== "import") || !file || file.startsWith("-") || args.bad || args.words.length ||
        opts.includes("--") || opts.some(x => x.startsWith("-") && !flags.includes(x.split("=")[0]!)) ||
        flags.some(k => args.all(k).length > 1 || (k !== "--dir" && !args.get(k))) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(args.get("--commit") ?? ""))
      return usage("use image sign METADATA --target T --commit FULL_SHA --sha256 RECEIPT_HASH or image import FILE --target T --commit FULL_SHA");
    try {
      byPerson(env);
      const p = placeOf(args.get("--dir") ?? process.cwd(), env);
      const target = p.policy.targets.find(t => t.name === args.get("--target"));
      if (!target?.kubernetes?.image_signer && !target?.pipeline?.image_signer && !target?.gitops?.image_signer)
        return usage("choose a Kubernetes, pipeline or GitOps target with image_signer");
      out(JSON.stringify(await imageEvidence(p, target, args.get("--commit")!, file, sign ? args.get("--sha256")! : undefined)));
      return 0;
    } catch (e) { err("loki deploy image: " + (e as Error).message); return 1; }
  }
  if (argv[0] === "payments") {
    if (argv.length === 2 && ["-h", "--help"].includes(argv[1]!)) { out(HELP); return 0; }
    const file = argv[1], options = argv.slice(2);
    const flags = ["--dir", "--sender", "--receiver", "--environment", "--sha256", "--expected-outcomes-sha256", "--plan", "--json"];
    const a = argsOf(options, flags), e = a.get("--environment"), pin = a.get("--sha256");
    const from = a.get("--sender"), to = a.get("--receiver"), expected = a.get("--expected-outcomes-sha256");
    if (!file || file.startsWith("-") || a.bad || a.words.length || options.includes("--") ||
        options.some(x => x.startsWith("-") && !flags.includes(x.split("=")[0]!)) ||
        flags.some(k => a.all(k).length > 1) || options.some(x => /^--(?:json|plan)=/.test(x)) ||
        ["--plan", "--json"].some(k => options.filter(x => x === k).length > 1) ||
        (expected !== null && !/^[a-f0-9]{64}$/.test(expected)) || !from || !to || from === to ||
        !isEnvironment(e) || (a.has("--plan") ? pin !== null : !/^[a-f0-9]{64}$/.test(pin ?? "")))
      return usage("use payments FILE --sender T --receiver T --environment preview|staging|production with either --plan or --sha256 BOUNDARY");
    try {
      byPerson(env);
      const intake = intakeExpectation(file);
      if (!intake?.expected_outcomes_sha256) return answerWith(a, false, "A complete private version 2 intake file is required.");
      if (expected !== null && expected !== intake.expected_outcomes_sha256)
        return answerWith(a, false, "The selected payments differ from the supplied intake digest. Use the original approved intake.");
      const intakeScope = { intake_scope: expected === null ? "selected_file" : "supplied_digest",
        expected_outcomes_sha256: intake.expected_outcomes_sha256 };
      const repoDir = a.get("--dir") ?? process.cwd(), record = recordDir(repoId(repoDir), env);
      const journal = readShipJournal(record);
      if (!journal.complete) return answerWith(a, false, "The signed deployment history is incomplete.");
      const p: Place = { repoDir, recordDir: record, policy: productionPolicy(repoDir), lines: journal.lines, env,
        now: () => new Date(), tell: () => undefined };
      const monitor = (name: string) => {
        const target = p.policy.targets.find(t => t.name === name);
        return target && targetMonitor(p, target, e);
      };
      const sender = monitor(from), receiver = monitor(to);
      const pair = sender && receiver && hostedPayments(p.repoDir, sender, receiver, {
        expected_operations_sha256: intake.expected_operations_sha256,
        expected_outcomes_sha256: intake.expected_outcomes_sha256,
      }, env);
      if (!pair || !sender?.current() || !receiver?.current())
        return answerWith(a, false, "Choose two healthy hosted targets with distinct signed monitors and confirmed examples.");
      const request = { environment: e, sender: from, receiver: to, boundary_sha256: pair.boundary_sha256,
        not_before: pair.not_before, max_age_s: pair.max_age_s, sender_file: pair.file, receiver_file: pair.receiver_file,
        expected: intake.count, ...intakeScope };
      if (a.has("--plan")) return answerWith(a, true, JSON.stringify(request, null, 2), { request });
      if (pin !== pair.boundary_sha256) return answerWith(a, false, "The installation or intake changed. Review the payment plan again.");
      const result = pair.read();
      if (!result) {
        const orders = pair.differing();
        if (!orders.length) return answerWith(a, false, "Supply fresh, complete signed reports for this payment boundary.");
        return answerWith(a, false, `These orders differ from the intake: ${orders.join(", ")}. Reconcile them, then capture fresh reports.`,
          { boundary_sha256: pin, ...intakeScope, differing_orders: orders });
      }
      const ok = result.state === "observed_clear";
      const open = "outstanding_orders" in result ? result.outstanding_orders as string[] : [];
      const message = !ok ? "Reconcile the outstanding payments." + (open.length ? ` Orders not settled as approved: ${open.slice(0, 16).join(", ")}${open.length > 16 ? ` and ${open.length - 16} more` : ""}.` : "") : expected
        ? "Each payment in the supplied intake digest matched."
        : "Each payment in the selected file matched. Coverage beyond this file is unknown.";
      const kept = e === "production" ? " Nothing was recorded: production is compared only." : "";
      return answerWith(a, ok, message + kept + " " + JSON.stringify(result.totals), { boundary_sha256: pin, ...intakeScope, ...result });
    } catch { return answerWith(a, false, "The local payment reports or signed deployment history could not be verified."); }
  }
  if (argv[0] === "expectations") {
    if (argv.length === 2 && ["-h", "--help"].includes(argv[1]!)) { out(HELP); return 0; }
    if (!argv[1] || argv[1].startsWith("-") || !(argv.length === 2 || (argv.length === 3 && argv[2] === "--json")))
      return usage("use expectations FILE [--json] alone");
    const result = intakeExpectation(argv[1]);
    if (!result) { err("loki deploy: expected a private, complete intake file with 1 to 256 unique operation IDs (version 1) or IDs and expected result digests (version 2)"); return 1; }
    out(argv[2] ? JSON.stringify(result) : `Expected operations: ${result.count}\nexpected_operations_sha256: ${result.expected_operations_sha256}` +
      (result.expected_outcomes_sha256 ? `\nexpected_outcomes_sha256: ${result.expected_outcomes_sha256}` : "") + "\nNo policy changed.");
    return 0;
  }
  const a = argsOf(argv, FLAGS);
  const verb = a.words[0];
  // Help is answered before any flag rule or record: asking for it needs no --expected-deploy and writes nothing.
  if (a.has("--help")) { out(verb === "secrets" ? SECRETS_HELP : HELP); return 0; }
  // A missing value or a delimiter may hide --plan from the parser. Never let that fall through to an action.
  const nested = argv[0] === "secrets" && argv[1] === "run" && argv.includes("--");
  const own = nested ? argv.slice(0, argv.indexOf("--")) : argv;
  const names = own.filter(v => v.startsWith("-")).map(v => v.split("=", 1)[0]!);
  if (names.some(k => MONITOR_FLAGS.includes(k))) {
    const required = ["--monitor", "--by", "--target", "--environment", "--sha256"];
    const allowed = new Set([...required, ...MONITOR_FLAGS, "--dir", "--json", "--require-workspace-digest"]);
    if (a.bad || verb !== "program" || a.words.length !== 2 || required.some(k => !a.has(k)) ||
        names.some(k => !allowed.has(k) || !a.has(k)) || new Set(names).size !== names.length ||
        own.some(v => v.startsWith("--json=")))
      return usage("use program ID --monitor MOVE --by NAME --target T --environment E --sha256 DIGEST [--samples N] [--interval SECONDS] [--auto-rollback] [--json]");
  }
  const plans = own.filter(v => v === "--plan" || v.startsWith("--plan="));
  if (plans.length) {
    const allowed = new Set(["--plan", "--target", "--environment", "--sha256", "--require-workspace-digest", "--dir", "--json", "--help", "-h"]);
    if (a.bad || !a.has("--plan") || plans.length !== 1 || verb !== "program" || argv.includes("--") ||
        [...FLAGS, ...SWITCHES].some(k => a.has(k) && (!allowed.has(k) || a.all(k).length > 1)))
      return usage("use --plan alone with program ID, --target, --environment and optional --dir, --sha256, --require-workspace-digest or --json");
  }
  if (a.bad) return usage(a.bad);
  if (a.has("--preview-writes") && verb !== "yes") return usage("--preview-writes is only valid for a preview fixture approval");
  if (a.has("--withdraw") && verb !== "yes") return usage("--withdraw is only valid for yes");
  if (a.has("--require-workspace-digest") && verb !== "program") return usage("--require-workspace-digest is only valid for a program");
  const rebind = verb === "database" && a.words[1] === "rebind";
  if (!rebind && a.has("--id")) return usage("--id is only valid for database rebind");
  if (a.all("--sha256").length > 1) return usage("supply one reviewed --sha256 digest");
  if (!rebind && a.has("--sha256") && verb !== "yes" && verb !== "watch" && verb !== "program") return usage("--sha256 is only valid for a target, program or job approval");
  if (a.has("--deploy") && verb !== "incident") return usage("--deploy is only valid for incident");
  const expectedDeploy = a.get("--expected-deploy") ?? undefined;
  if (verb === "accept" || verb === "rollback") {
    if (a.all("--expected-deploy").length !== 1 || !expectedDeploy || !SHIP_ID.test(expectedDeploy))
      return usage("Review loki deploy environments --json first. Supply --expected-deploy with the exact deployment ID you reviewed.");
  } else if (a.has("--expected-deploy")) return usage("--expected-deploy is only valid for accept or rollback.");
  if (a.has("--classification") && verb !== "rollback") return usage("--classification is only valid for rollback");
  if (!verb || (a.has("--plan") && a.has("-h"))) {
    out(HELP);
    return 0;
  }
  try {
    if (verb === "program" && (a.words.length !== 2 || argv.includes("--"))) return usage("supply exactly one program id");
    if (a.has("--plan") || a.has("--monitor")) return await programCmd(a.get("--dir") ?? process.cwd(), a, env);
    const p: Place = { ...placeOf(a.get("--dir") ?? process.cwd(), env), tell: (line) => err(`  ${line}`) };
    const told = async (code: number): Promise<number> => (await sendShip([p.recordDir], env), code); // a yes, an answer and an incident are acts of the trace too; a move sends its own
    switch (verb) {
      case "environments": return environmentsCmd(p, a);
      case "history": return historyCmd(p, a);
      case "plan":
        byPerson(env); // a plan may run the team's own command with the deploy step's keys, and no key reaches an agent
        return await planCmd(p, a, env);
      case "yes": return await told(yesCmd(p, a, env));
      case "holds": return await holdsCmd(p, a);
      case "approve": return await told(approveCmd(p, a, env));
      case "secrets": return await secretsCmd(p, a, env);
      case "incident": return await told(await incidentCmd(p, a, env));
      case "program": return await programCmd(p.repoDir, a, env);
      case "watch": return await watchCmd(p, a, env);
      case "to": {
        byPerson(env);
        const where = environment(a.words[1] ?? null);
        const c = commit(p, a.get("--commit"));
        return printMove(`${short(c)} to ${where}`, await moveTo(p, { target: need(a.get("--target"), "--target"), environment: where, commit: c, by: a.get("--by") ? person(a, env) : null }));
      }
      case "accept": {
        byPerson(env);
        const where = environment(a.get("--environment"));
        const why = redactSecrets(need(a.get("--reason"), "--reason")).slice(0, 300);
        return printMove(`what is held in ${where}`, await acceptHeld(p, { target: need(a.get("--target"), "--target"),
          environment: where, by: person(a, env), reason: why, ...(expectedDeploy ? { expectedDeploy } : {}) }));
      }
      case "rollback": {
        byPerson(env);
        const where = environment(a.get("--environment"));
        const classification = a.get("--classification") ?? "unknown";
        if (classification !== "policy" && classification !== "defect" && classification !== "unknown") throw new Usage("--classification must be policy, defect or unknown");
        return printMove(`rollback of ${where}`, await rollBack(p, { target: need(a.get("--target"), "--target"), environment: where, by: person(a, env), classification, ...(expectedDeploy ? { expectedDeploy } : {}), reason: redactSecrets(need(a.get("--reason"), "--reason")).slice(0, 300) }));
      }
      case "database": {
        byPerson(env);
        if (rebind) {
          if (a.has("--via") || a.words.length !== 2) throw new Usage("A database rebind needs a local operator.");
          const id = need(a.get("--id"), "--id");
          const why = await rebindDatabase(p, { target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")), by: person(a, env),
            id, commit: need(a.get("--commit"), "--commit"), setup: need(a.get("--sha256"), "--sha256") });
          if (why) throw new Error(why);
          out(`Confirmed the existing rehearsal database ${id}. Deploy the same baseline before moving to another build.`);
          return 0;
        }
        if (a.words[1] !== "create") throw new Usage("use: loki deploy database create or rebind");
        const r = await createDatabase(p, { target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")), by: person(a, env) });
        if ("refused" in r) return printMove("the database", { ok: false, refused: r.refused, id: null, end: null, statement: null, say: [] });
        out(`Created ${r.id}. Its address is stored for the deploy as ${r.names.join(", ")}; no session and no record holds it.`);
        return 0;
      }
      default: return usage(`unknown: ${verb}`);
    }
  } catch (e) {
    if (e instanceof Usage) return usage(e.message);
    if (a.has("--plan")) err("loki deploy program: the local plan could not be checked");
    else err(`loki deploy ${verb}: ${(e as Error).message}`);
    return 1;
  }
}

function gh(args: string[], env: NodeJS.ProcessEnv): string {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 30_000, env });
  if (r.status !== 0) throw new Error(`gh could not do it: ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}`);
  return r.stdout;
}

export async function runMergePolicyCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const a = argsOf(argv, ["--base", "--head", "--pr", "--branch", "--dir", "--by", "--github-app-id", "--queue-branch", "--queue-public-key", "--queue-check-app-id", "--queue-policy-source"]);
  const verb = a.words[0] ?? "show";
  if (a.bad) return usage(a.bad, "merge policy");
  if (a.has("--help") || verb === "help") {
    out(MERGE_HELP);
    return 0;
  }
  const raw = a.get("--github-app-id");
  const app = raw === null ? undefined : Number(raw);
  if (raw !== null && (!(verb === "allow" || verb === "rule") || a.all("--github-app-id").length !== 1 || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(app)))
    return usage("supply one positive integer --github-app-id on allow or rule", "merge policy");
  const verifier = a.get("--queue-check-app-id");
  const source = a.get("--queue-policy-source");
  if (a.all("--queue-policy-source").length > 1 || (source !== null && source !== "external" && source !== "worker"))
    return usage("supply --queue-policy-source external or worker once", "merge policy");
  const queue = source !== null || a.has("--queue-branch") || a.has("--queue-public-key") || verifier !== null;
  if (queue && (verb !== "allow" || !app || !verifier || !/^[1-9][0-9]*$/.test(verifier) ||
      !Number.isSafeInteger(Number(verifier)) || a.all("--queue-check-app-id").length !== 1 || a.all("--queue-branch").length !== 1 || a.all("--queue-public-key").length !== 1))
    return usage("queue-only permission requires allow, --github-app-id, --queue-branch, --queue-check-app-id and --queue-public-key", "merge policy");
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (verb === "allow" || verb === "none" || verb === "take-back") {
      byPerson(env);
      const by = person(a, env);
      let kinds = a.words.slice(1);
      if (verb === "none") kinds = [...(await aloneState(dir, env)).kinds.filter((k) => k.allowed).map((k) => k.category as string), ...productionPolicy(dir).merge_without_review];
      else if (!kinds.length || (verb === "take-back" && kinds.length > 1)) return usage(`${verb} takes ${verb === "allow" ? "one or more kinds" : "one kind"} of change (${CATEGORIES.join(", ")})`, "merge policy");
      const unknown = kinds.filter((k) => !(CATEGORIES as readonly string[]).includes(k));
      if (verb !== "none" && unknown.length) throw new Error(`unknown kind of change: ${unknown.join(", ")} (there are: ${CATEGORIES.join(", ")})`);
      if (verb !== "allow") {
        const answers = [];
        for (const kind of new Set(kinds)) answers.push(await takeBackAlone(dir, kind, { by, why: "taken back by a person" }, env));
        const ok = answers.every((r) => r.ok);
        const warnings = answers.map((r) => r.say);
        let reach_complete = answers.every((r) => r.reach_complete === true);
        if (verb === "none") {
          // A retry may find no permitted categories even though the host still holds an earlier request.
          const rows = readRecords(placeOf(dir, env).recordDir);
          if (rows.unreadable || rows.some(needsCancellation)) {
            if (reach_complete) warnings.push(rows.unreadable ? UNREADABLE_DELIVERIES : "An automatic merge may still be pending. Check the open pull requests on the code host.");
            reach_complete = false;
          }
          if (ok && reach_complete) warnings.push("Every change needs a reviewer.");
        }
        if (a.has("--json")) out(JSON.stringify({ ok, reach_complete, say: warnings.join(" ") }));
        else for (const line of warnings) (ok && reach_complete ? out : err)(line);
        return ok && reach_complete ? 0 : 1;
      }
      let code = 0;
      for (const kind of new Set(kinds)) {
        const r = await allowAlone(dir, kind, by, env, app, queue ? { branch: a.get("--queue-branch")!, check_app_id: Number(verifier), policy_source: source ?? "external", public_key: a.get("--queue-public-key")! } : undefined);
        if (r.ok) out(r.say);
        else {
          err(`loki merge policy: ${r.say}`);
          code = 1;
        }
      }
      if (code === 0 && app && !queue) {
        const { safeGit } = await import("../util/safe_git.ts");
        let branch = "BRANCH";
        try { branch = safeGit(dir, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).trim().replace(/^origin\//, "") || branch; } catch { /* not known here: the person names it */ }
        out(`Preview the required branch rule with loki merge policy rule --branch ${branch} --github-app-id ${app}. This command does not configure GitHub.`);
      }
      return code;
    }
    if (verb === "rule") {
      out(JSON.stringify(branchRule(a.get("--branch") ?? "main", app), null, 2));
      err(app ? "Preview only. Verify the expected App ID and all existing protections with the repository owner." : "Unbound template only. Unattended delivery requires --github-app-id on the permit and matching ruleset.");
      return 0;
    }
    if (verb === "show" || verb === "log") {
      const state = await aloneState(dir, env);
      if (a.has("--json")) out(JSON.stringify(verb === "log" ? state.log : state));
      else if (verb === "show") out([state.say, ...state.kinds.map((k) => `  ${k.say}`)].join("\n"));
      else out(state.log.map((l) => `${l.at.slice(0, 16).replace("T", " ")}  ${l.act === "allow" ? "allowed" : "taken back"}  ${l.category}  by ${l.by ?? "Loki"}${l.github_app_id ? `  GitHub App ${l.github_app_id}` : ""}${l.why ? `: ${l.why}` : ""}${l.pr_url ? ` ${l.pr_url}` : ""}`).join("\n") || "Nothing was allowed or taken back here.");
      return 0;
    }
    if (verb !== "check") return usage(`unknown: ${verb}`, "merge policy");
    const p = placeOf(dir, env);
    const pr = a.get("--pr") ? (JSON.parse(gh(["pr", "view", a.get("--pr")!, "--json", "headRefOid,baseRefOid,number"], env)) as { headRefOid: string; baseRefOid: string; number?: number }) : null;
    const checks = pr ? await headChecks(dir, String(pr.number ?? a.get("--pr")), env) : null;
    if (checks && !checks.ok) throw new Error(checks.reason);
    // the pull request's commits may not be in this clone yet
    for (const oid of pr ? [pr.baseRefOid, pr.headRefOid] : []) if (!commitOf(p.repoDir, oid)) fetched(p.repoDir, oid);
    const answer = await mergeAnswer(p, commit(p, pr?.baseRefOid ?? a.get("--base") ?? "origin/HEAD"), commit(p, pr?.headRefOid ?? a.get("--head")), checks?.value);
    if (a.has("--json")) out(JSON.stringify(answer));
    else out(answer.may ? `May merge without a reviewer: a VERIFIED ${answer.category} change, and your policy allows it.` : `Needs a reviewer:\n${answer.reasons.map((r) => `  - ${r}`).join("\n")}`);
    if (!a.has("--json") && answer.hold_review_unavailable) out(HOLD_REVIEW_UNAVAILABLE);
    if (a.has("--post")) {
      const repo = originRepo(p.repoDir);
      if (!repo) throw new Error("this repository has no GitHub remote to report to");
      gh(statusArgs(repo, answer), env);
      out(`Reported on ${repo} at ${short(answer.head)}.`);
    }
    return answer.may ? 0 : 1;
  } catch (e) {
    if (e instanceof Usage) return usage(e.message, "merge policy");
    err(`loki merge policy: ${(e as Error).message}`);
    return 1;
  }
}

// ---------- journeys and delivery ----------

const JOURNEYS_HELP = `loki journeys: what a person says this app must do, checked before a change merges and while it is live

  loki journeys list [--json]
  loki journeys propose                               Not built yet: write the journey and its check by hand
  loki journeys confirm ID --by NAME                  Sign that journey as it is now
  loki journeys remove ID --by NAME
    Add --review HASH to confirm or remove only the version shown by list --json.
    Integer ranges require --review HASH to confirm. Run loki journeys list to inspect every expected response.
  loki journeys list --at live --target T [--environment ENV] --json
    Show the input order and report destination for the current signed deployment.
  loki journeys check [--at COMMIT|live] [--url ADDRESS] [--target T] [--json]
    A supplied --url is diagnostic only and cannot satisfy the delivery check.
  loki journeys check --at live --target T --environment preview [--json]
    Record this hosted preview's signed observation for its own payment incident.
    Automatic merge of runtime changes also needs signed coverage examples in .loki/journeys.json.
`;
const DELIVER_HELP = `loki deliver: take the pull requests Loki opened to merged, deployed and watched

  loki deliver on --by NAME [--target T [--sha256 DIGEST]]... [--until DATE] [--limit-usd N]
  loki deliver rehearsal --by NAME                     Review the current local target and permission
  loki deliver rehearsal --by NAME --on|--off --review HASH
      Change local rehearsals for future eligible changes on an existing delivery switch.
      Never turns delivery on or changes merge permission, spending or live production approval.
  loki deliver on --by NAME --merge-only              Require that this repository has no deployment targets
  loki deliver off --by NAME [--why TEXT]             Turn off delivery and request cancellation. Confirm queue removal on GitHub.
  loki deliver status [--json]
  loki deliver observe BRANCH [--json]                 Read GitHub queue rules without requesting a merge
  loki deliver observe BRANCH --enterprise-host HOST --repository-id ID [--pr NUMBER --head SHA] [--json]
      Inspect an exact Enterprise repository through read-only API calls. GH_HOST and the HTTPS origin must match.
  loki deliver step [--json]                          One pass: at most one act per change
  loki deliver arm NUMBER --head SHA --by NAME [--verified-target SHA:BRANCH]
        Request a merge for this commit. The Hub also supplies the target from the reviewed receipt.
  loki deliver disarm NUMBER --by NAME                Take that back, until it has merged
  loki deliver undo CHANGE N --by NAME                Undo step N of a change
  loki deliver wrong-call CHANGE --by NAME            Say Loki should not have done what it did
`;

/** One answer of a verb: with --json one object { ok, say, ... }, else the sentence. */
function answerWith(a: Args, ok: boolean, say: string, more: object = {}): number {
  if (a.has("--json")) out(JSON.stringify({ ...more, ok, say }));
  else (ok ? out : err)(say);
  return ok ? 0 : 1;
}

async function checkAt(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const at = a.get("--at") ?? "HEAD", url = a.get("--url");
  const p = placeOf(dir, env);
  const where = at === "live" ? "live" : commit(p, at);
  let got: Awaited<ReturnType<typeof checkJourneys>>;
  if (url) got = await checkJourneys(dir, { at: where, url, observeOnly: true, ...(a.get("--target") ? { target: a.get("--target")! } : {}) }, env);
  else if (where === "live") {
    const t = p.policy.targets.find((x) => !a.get("--target") || x.name === a.get("--target"));
    const preview = a.get("--environment") === "preview";
    if (preview && (!t?.environments.includes("preview") || !t.journey_monitor || t.provider === "rehearsal"))
      return answerWith(a, false, "Choose a configured hosted preview target with a signed journey monitor.");
    const e = preview ? "preview" : t?.environments.includes("production") ? "production" : "staging";
    const live = t && await targetJourneys(p, t, e);
    if (!live) return answerWith(a, false, "No live address is known: give --url ADDRESS.");
    got = live;
  } else {
    const ran = await checkBuildJourneys(dir, where, env);
    if (!ran.ok) return answerWith(a, false, `Cannot tell: ${ran.reason}.`);
    got = ran.value;
  }
  const say = got.may ? `Every confirmed journey passes (${got.passing} of ${got.confirmed}).` : got.reasons.join(" ");
  return answerWith(a, got.may, say, got);
}

async function propose(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  if (!journeysState(dir, env).can.includes("propose")) return answerWith(a, false, NOT_PROPOSING, { added: [] });
  const model = judgeOff(env) ? null : judgeModel(env);
  if (!model) return answerWith(a, false, "No model is set up to propose journeys.", { added: [] });
  const read = (f: string): string => {
    try {
      return readFileSync(`${dir}/${f}`, "utf8").slice(0, 8000);
    } catch {
      return "";
    }
  };
  const head = commit(placeOf(dir, env), "HEAD");
  const ran = await withAppAt(dir, head, env, (url) => proposeJourneys(dir, {
    url,
    brief: read("README.md") || read("package.json"),
    call: async (system, prompt) => {
      const r = await toolLessCall({ model, system, prompt, maxTokens: 4096, thinking: "low" });
      return { text: r.outcome.kind === "ok" ? r.outcome.value : null, usd: null, outcome: r.outcome.kind };
    },
  }, env));
  return ran.ok ? answerWith(a, ran.value.ok, ran.value.say, { added: ran.value.added }) : answerWith(a, false, `Cannot tell: ${ran.reason}.`, { added: [] });
}

export async function runJourneysCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const a = argsOf(argv, ["--by", "--at", "--url", "--target", "--dir", "--review", "--environment"]);
  const verb = a.words[0] ?? "list";
  if (a.bad) return usage(a.bad, "journeys");
  if (a.has("--help") || a.has("-h") || verb === "help") {
    out(JOURNEYS_HELP);
    return 0;
  }
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (a.has("--environment") && !(verb === "list" && a.get("--at") === "live")) {
      if (verb !== "check" || a.get("--environment") !== "preview" || a.all("--environment").length !== 1 ||
          a.get("--at") !== "live" || a.all("--at").length !== 1 || !a.get("--target") || a.all("--target").length !== 1 || a.has("--url"))
        return usage("For a hosted preview check, use journeys check --at live --target NAME --environment preview.", "journeys");
    }
    if (verb === "list" && a.get("--at") !== "live" && (a.has("--target") || a.has("--url") || a.has("--at")))
      return usage("Use journeys list --at live --target NAME to request monitor inputs.", "journeys");
    if (verb === "list" && a.get("--at") === "live") {
      byPerson(env);
      if (a.all("--target").length !== 1 || a.all("--environment").length > 1 || a.all("--at").length !== 1 || a.has("--url"))
        return usage("Choose one configured target and environment.", "journeys");
      const p = placeOf(dir, env), t = p.policy.targets.find(x => x.name === a.get("--target"));
      const e = a.get("--environment") ?? (t?.environments.includes("production") ? "production" : "staging");
      const monitor = t && (e === "preview" || e === "staging" || e === "production") && targetMonitor(p, t, e);
      if (!monitor) return answerWith(a, false, "A current healthy deployment, confirmed examples and a configured journey monitor are required.");
      return answerWith(a, true, a.has("--json") ? "Monitor request ready." : JSON.stringify(monitor.request, null, 2), { request: monitor.request });
    }
    if (verb === "list") {
      const s = journeysState(dir, env);
      if (a.has("--json")) return answerWith(a, true, s.say, s);
      const rows = s.journeys.flatMap(j => {
        const c = j.coverage, summary = `  ${j.id}: ${j.say}`;
        if (!c?.range) return [summary];
        const r = c.range;
        return [summary, `    GET ${c.path}  ${c.input} from ${r.min} through ${r.max}  (${c.cases.length * 2} reads)`,
          `    Files ${JSON.stringify(c.files)}`, `    Rule ${JSON.stringify(r)}  limit ${c.limit}`,
          ...c.cases.map(row => `    ${c.input}=${row.value}  HTTP ${row.status}  ${JSON.stringify(row.body)}`),
          j.review ? `    --review ${j.review}` : "    Review unavailable"];
      });
      return answerWith(a, true, [s.say, ...rows].join("\n"), s);
    }
    byPerson(env); // the others run the team's app or sign for a person
    if (verb === "check") return await checkAt(dir, a, env);
    if (verb === "propose") return await propose(dir, a, env);
    if (verb !== "confirm" && verb !== "remove") return usage(`unknown: journeys ${verb}`, "journeys");
    const id = need(a.words[1] ?? null, "the journey id");
    const review = a.get("--review");
    if (review !== null && (a.all("--review").length !== 1 || !/^[a-f0-9]{64}$/.test(review))) return usage("Use one review hash from journeys list --json.", "journeys");
    const r = await (verb === "confirm" ? confirmJourney : removeJourney)(dir, id, person(a, env), env, review ?? undefined);
    return answerWith(a, r.ok, r.say);
  } catch (e) {
    if (e instanceof Usage) return usage(e.message, "journeys");
    return answerWith(a, false, `loki journeys ${verb}: ${(e as Error).message}`);
  }
}

async function deliverOnCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const by = person(a, env);
  const names = a.all("--target"), pins = a.all("--sha256");
  if (new Set(names).size !== names.length || (pins.length && pins.length !== names.length) || (a.has("--merge-only") && names.length))
    throw new Usage("Choose distinct targets with one optional digest per target in the same order, or --merge-only with no targets.");
  const limit = a.get("--limit-usd") === null ? null : Number(a.get("--limit-usd"));
  if (limit !== null && !(Number.isFinite(limit) && limit >= 0)) throw new Usage("--limit-usd is a number of dollars");
  const view = await deliveryOf(dir, env);
  if (view.unreadable) return answerWith(a, false, UNREADABLE_DELIVERIES);
  if (!view.available_targets) return answerWith(a, false, "Review the unreadable delivery targets in the policy before enabling delivery.");
  if (a.has("--merge-only") && view.available_targets.length) return answerWith(a, false, "This repository has deployment targets. Review them before enabling delivery.");
  const targets = names.length ? names : view.available_targets.map((t) => t.name);
  const target_sha256 = pins.length ? pins : targets.map((n) => view.available_targets!.find((t) => t.name === n)?.target_sha256 ?? "");
  const limit_say = limit === null ? "not set" : usdText(Number(limit));
  if (!a.has("--json")) {
    out(["Loki will:", ...WILL.map((w) => `  - ${w}`), "Still yours:", ...STILL_YOURS.map((w) => `  - ${w}`), `Price: ${view.price.say}`, `Money limit: ${limit_say}`].join("\n"));
  }
  const r = await deliverOn(dir, { by, targets, target_sha256, until: a.get("--until"), limit_usd: limit }, env);
  return answerWith(a, r.ok, r.say, { will: WILL, still_yours: STILL_YOURS, price: view.price, limit_say });
}

async function deliverOffCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const by = person(a, env);
  const off = deliverOff(dir, { by, why: redactSecrets(a.get("--why") ?? "turned off by a person").slice(0, 300), act: "off" }, env);
  if (!off.ok && !off.unwritten) return answerWith(a, false, off.say);
  // An authorized stop must still cancel known requests if the local write fails.
  // Even a concurrent new switch must not turn this cancellation pass into a normal pass.
  const deps = localDeps(dir, env), state = deps.state;
  deps.state = () => ({ ...state(), on: false });
  const record = placeOf(dir, env).recordDir, records = readRecords(record);
  const failed: string[] = [];
  for (const r of records.filter(needsCancellation)) {
    try {
      const after = await step(r, deps); // off: its first rule disarms
      if (!ended(after)) failed.push(`${r.pr_url} is not fully cancelled: ${after.waits ?? "the code host gave no reason"}`);
    } catch (e) {
      failed.push(`${r.pr_url} is not fully cancelled: ${(e as Error).message}`);
    }
  }
  failed.push(...(await disarmAllByPerson(dir, by, env)));
  // Cancellation is urgent. Resolving a deployment from its ledger must wait for its writer.
  const unfinished = (r: (typeof records)[number]) => !needsCancellation(r) && owesAnEnd(r);
  if (records.some(unfinished)) {
    const leave = claimPass(record);
    if (!leave) failed.push("A delivery action is still running. Check the result before restarting.");
    else try {
      for (const r of readRecords(record).filter(unfinished)) {
        const after = await step(r, deps);
        if (after.intent) failed.push(after.waits ?? "A delivery action has an unconfirmed outcome.");
      }
    } finally { leave(); }
  }
  const unreadable = records.unreadable || readRecords(record).unreadable;
  if (unreadable) failed.push(UNREADABLE_DELIVERIES);
  return answerWith(a, off.ok && failed.length === 0, [off.say, ...failed].join(" "), unreadable ? { unreadable } : {});
}

async function deliverUndoCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const by = person(a, env);
  const change = need(a.words[1] ?? null, "the change");
  const got = await undoStep(dir, env, { change, n: Number(need(a.words[2] ?? null, "the step number")), by });
  if (!got.record) return answerWith(a, false, got.say);
  await sendShip([placeOf(dir, env).recordDir], env);
  return answerWith(a, got.ok, got.say, { ...got.record.ids, trace_id: got.record.trace_id });
}

/** One Hub pass only. Read through EOF before starting any delivery. Ineligible runs have a hold with no worker identifiers. */
async function readWorkerReceipts(repo: string): Promise<WorkerReceipt[] | null> {
  const input = process.stdin;
  if (input.isTTY || input.destroyed) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => input.destroy(new Error("Worker evidence timed out.")), 5_000);
  try {
    for await (const chunk of input) {
      size += chunk.length;
      if (size > 1 << 20) return null;
      chunks.push(chunk);
    }
    const rows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (!Array.isArray(rows) || !rows.length) return null;
    const runs = new Set<string>();
    const named = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !v.includes("\0");
    for (const w of rows) {
      if (!w || Object.keys(w).length !== 9 || w.repo !== repo || !named(w.run) || !/^e10-[a-zA-Z0-9_-]{1,90}$/.test(w.run) ||
          runs.has(w.run) || !named(w.head) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(w.head)) return null;
      runs.add(w.run);
      if (w.dir === null && w.digest === null && [w.source, w.trace, w.work, w.item].every(x => x === "")) continue;
      if (!named(w.dir) || !isAbsolute(w.dir) || !named(w.source) || !named(w.work) || !named(w.item) ||
          !named(w.trace) || !/^[a-f0-9]{32}$/.test(w.trace) || (w.digest !== null && (!named(w.digest) || !/^[a-f0-9]{64}$/.test(w.digest)))) return null;
    }
    return rows;
  } catch { return null; } // never echo the input or parser diagnostics
  finally { clearTimeout(timer); }
}

export async function runDeliverCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const piped = argv.some(arg => arg === "--receipts-stdin" || arg.startsWith("--receipts-stdin="));
  if (piped) {
    if (argv[0] !== "step" || argv.at(-1) !== "--receipts-stdin" || argv.at(-2) !== "--json" ||
        !(argv.length === 3 || (argv.length === 5 && argv[1] === "--expected-repo" && !argv[2]!.startsWith("-"))))
      return usage("Worker evidence is only accepted for a Hub delivery step.", "deliver");
    argv = argv.slice(0, -1);
  }
  const a = argsOf(argv, ["--by", "--target", "--sha256", "--merge-only", "--review", "--expected-repo", "--until", "--limit-usd", "--why", "--head", "--verified-target", "--dir", "--enterprise-host", "--repository-id", "--pr"]);
  const verb = a.words[0] ?? "status";
  if (a.bad) return usage(a.bad, "deliver");
  const enterpriseFlags = ["--enterprise-host", "--repository-id", "--pr"];
  const enterprise = enterpriseFlags.some(flag => a.has(flag));
  if (enterprise && verb !== "observe") return usage("Enterprise queue inspection options only apply to deliver observe.", "deliver");
  if ((a.has("--merge-only") || a.has("--sha256")) && verb !== "on") return usage("--merge-only and --sha256 apply only to deliver on.", "deliver");
  const pair = /^([a-f0-9]{40}):(.+)$/.exec(a.get("--verified-target") ?? "");
  const target = pair && (await import("../util/sealed_head.ts")).mergeTarget(pair[2], pair[1]);
  if (a.has("--verified-target") && (verb !== "arm" || !target || a.all("--verified-target").length !== 1))
    return usage("Use one --verified-target SHA:BRANCH with deliver arm.", "deliver");
  if (verb !== "rehearsal" && (a.has("--review") || a.has("--on") || a.has("--off"))) return usage("Use deliver rehearsal to change local rehearsal settings.", "deliver");
  if (a.has("--expected-repo") && (!["step", "off"].includes(verb) || a.all("--expected-repo").length !== 1))
    return usage("Use one --expected-repo with deliver step or off.", "deliver");
  if (a.has("--help") || a.has("-h") || verb === "help") {
    out(DELIVER_HELP);
    return 0;
  }
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (verb === "observe") {
      const branch = a.words[1];
      const enterpriseUsage = "Use deliver observe BRANCH --enterprise-host HOST --repository-id ID [--pr NUMBER --head SHA] [--json].";
      if (!branch || a.words.length !== 2 || a.rest.length || (enterprise && (argv[0] !== "observe" || argv[1] !== branch)))
        return usage(enterprise ? enterpriseUsage : "Use deliver observe BRANCH [--json].", "deliver");
      const enterpriseHost = a.get("--enterprise-host"), repositoryId = a.get("--repository-id"), pr = a.get("--pr"), head = a.get("--head");
      if (enterprise) {
        const options = argv.slice(2);
        const seen = new Set<string>();
        for (let i = 0; i < options.length; i++) {
          const option = options[i]!;
          if (seen.has(option)) return usage(enterpriseUsage, "deliver");
          seen.add(option);
          if (option === "--json") continue;
          if (![...enterpriseFlags, "--head"].includes(option) || !options[i + 1] || options[i + 1]!.startsWith("-"))
            return usage(enterpriseUsage, "deliver");
          i++;
        }
        if (!enterpriseHost || !repositoryId || !/^[1-9][0-9]{0,15}$/.test(repositoryId) || !Number.isSafeInteger(Number(repositoryId)) ||
            ((pr === null) !== (head === null)) || (pr && !/^[1-9][0-9]{0,8}$/.test(pr)) ||
            (head && !/^(?!0+$)[a-f0-9]{40}$/.test(head))) return usage(enterpriseUsage, "deliver");
      }
      const { safeGit } = await import("../util/safe_git.ts");
      const { githubAdapter, observeEnterpriseMergeQueue, observeMergeQueue } = await import("../integrations/github.ts");
      const { STATUS_NAME } = await import("./merge_policy.ts");
      let pinnedOrigin = "";
      try { pinnedOrigin = safeGit(dir, ["config", "--get", "remote.origin.url"]).trim(); } catch { /* unavailable */ }
      if (!pinnedOrigin) return answerWith(a, false, "No local GitHub origin was found.", { observation_only: true, may_merge: false, state: "unknown" });
      const ask = { repoDir: dir, pinnedOrigin, env, branch };
      const enterpriseReport = enterprise && enterpriseHost
        ? await observeEnterpriseMergeQueue({ ...ask, host: enterpriseHost, repositoryId: Number(repositoryId),
            ...(pr && head ? { pr: { change: pr, head } } : {}) }, STATUS_NAME)
        : undefined;
      const report = enterpriseReport ?? await observeMergeQueue(githubAdapter(), ask, STATUS_NAME);
      const pull = enterpriseReport && "pull" in enterpriseReport ? enterpriseReport.pull : undefined;
      const say = pull ? `${report.say}\nPR #${pull.number} is ${pull.state} at ${pull.head}. Queue entry ${pull.entryState ?? "absent"}.` : report.say;
      return answerWith(a, report.state !== "unknown", say, report);
    }
    if (verb === "status") {
      const v = await deliveryOf(dir, env);
      const say = a.has("--json") ? v.say : [v.say, ...(v.hold && !v.say.includes(v.hold.say) ? [v.hold.say] : []), `Money limit: ${v.limit_say}`, v.journeys.say, v.host.say, ...v.changes.flatMap((c) => [`  ${c.pr_url}: ${c.say}`,
        ...c.steps.filter((s) => s.can_undo).map((s) => `    take back step ${s.n}: loki deliver undo ${c.change} ${s.n} --by NAME`)])].join("\n");
      return answerWith(a, !v.unreadable, say, v);
    }
    byPerson(env); // a pass acts with the person's sign-in, and the rest are a person's acts
    if (a.has("--expected-repo") && repoId(dir).key !== a.get("--expected-repo"))
      return answerWith(a, false, "The checkout now belongs to another repository. Refresh before continuing.");
    if (verb === "rehearsal") {
      const by = person(a, env), changing = a.has("--on") || a.has("--off");
      if (a.words.length !== 1 || a.rest.length || a.all("--by").length > 1 || a.all("--dir").length > 1 ||
          argv.some(arg => /^--(on|off)=/.test(arg)) || argv.filter(arg => arg === "--on" || arg === "--off").length > 1 ||
          ["--post", "--no-open", "--rollback", "--target", "--until", "--limit-usd", "--why", "--head"].some(flag => a.has(flag)) ||
          a.all("--review").length !== (changing ? 1 : 0) || (changing && !/^[a-f0-9]{64}$/.test(a.get("--review")!)))
        return usage("Review with deliver rehearsal --by NAME, then use one of --on or --off and --review HASH.", "deliver");
      if (!changing) {
        const control = rehearsalControl(dir, by, env);
        if (!control) return answerWith(a, false, "No rehearsal change is available. Check active delivery, local target, approver, holds and offline judge settings.");
        return answerWith(a, true, [
          `Local rehearsal for ${repoId(dir).key}, target ${control.target} (${control.target_sha256}) is ${control.enabled ? "on" : "off"}.`,
          "Only future eligible changes qualify. No change to host merging or live production approval.",
          `Review hash: ${control.review}`,
        ].join("\n"), { rehearsal_control: control });
      }
      const r = decideRehearsal(dir, by, a.has("--on"), a.get("--review")!, env);
      return answerWith(a, r.ok, r.say);
    }
    if (verb === "step") {
      const receipts = piped ? await readWorkerReceipts(repoId(dir).key) : [];
      if (!receipts) return answerWith(a, false, "The Hub worker evidence list is unreadable.");
      if (piped && repoId(dir).key !== receipts[0]!.repo) return answerWith(a, false, "The checkout changed while receiving worker evidence.");
      const r = await stepRepo(dir, env, undefined, receipts);
      return answerWith(a, r.ok, a.has("--json") ? r.say : [r.say, ...r.steps.map((s) => `  ${s.pr_url}: ${s.say}`)].join("\n"), { steps: r.steps });
    }
    if (verb === "on") return await deliverOnCmd(dir, a, env);
    if (verb === "off") return await deliverOffCmd(dir, a, env);
    if (verb === "undo") return await deliverUndoCmd(dir, a, env);
    if (verb === "arm" || verb === "disarm") {
      need(a.get("--by"), "--by");
      const by = person(a, env);
      const change = need(a.words[1] ?? null, "the change");
      const got = verb === "arm" ? await armByPerson(dir, change, need(a.get("--head"), "--head"), by, env, target ?? undefined) : await disarmByPerson(dir, change, by, env);
      if (got.ok) await sendShip([placeOf(dir, env).recordDir], env);
      return answerWith(a, got.ok, got.say);
    }
    if (verb !== "wrong-call") return usage(`unknown: deliver ${verb}`, "deliver");
    const by = person(a, env);
    const change = need(a.words[1] ?? null, "the change");
    const r = readRecords(placeOf(dir, env).recordDir).find((x) => x.change === change);
    if (!r) return answerWith(a, false, `There is no delivery of change ${change} here.`);
    deliverLine(dir, by, { act: "wrong_call", change, head: r.head, ids: r.ids, trace_id: r.trace_id }, env);
    return answerWith(a, true, `Recorded: ${by} says the call on change ${change} was wrong.`, { ...r.ids, trace_id: r.trace_id });
  } catch (e) {
    if (e instanceof Usage) return usage(e.message, "deliver");
    return answerWith(a, false, `loki deliver ${verb}: ${(e as Error).message}`);
  }
}
