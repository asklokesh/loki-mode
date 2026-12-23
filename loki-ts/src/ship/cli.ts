// The commands of the production release: `loki deploy environments | to | yes | approve | accept | holds | secrets | database | rollback | history | incident` and
// `loki merge policy`. runDeploy in deploy.ts hands the deploy words here; autonomy/loki hands over `merge policy` (loki internal merge-policy),
// `journeys` and `deliver`.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { originRepo } from "../integrations/delivery.ts";
import { sendShip } from "../trace/send.ts";
import { redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { openBrowser } from "../commands/control.ts";
import { judgeModel, judgeOff } from "../features/opus_consult.ts";
import { toolLessCall } from "../runner/sdk_invoker.ts";
import { liveUrl, type AfterDeploy } from "./after_deploy.ts";
import { deliveryOf, localDeps, passRuns, revertPull, STILL_YOURS, stepRepo, takeBackBuild, WILL, withAppAt } from "./deliver_local.ts";
import { ended, mayBeArmed, readRecords, step, undoOf, writeRecord, type DeliverStep, type DeliveryRecord } from "./deliver.ts";
import { checkJourneys, confirmJourney, journeysState, NOT_PROPOSING, proposeJourneys, removeJourney } from "./journeys.ts";
import { CATEGORIES, changeOf, commitOf } from "./change.ts";
import { createDatabase } from "./database.ts";
import { acceptHeld, actAt, baseOf, linesFor, moveTo, placeOf, prepare, rollBack, UNPROVEN, verifiedReceipt, yesTo, type MoveResult, type Place } from "./environments.ts";
import { HOLD_CLASSES, holdsOf, holdStates, NO_ENGINEERS, waitingFor, approversOf, type HoldClass } from "./holds.ts";
import { appendShip, ENVIRONMENTS, isEnvironment, newShipId, personOf, sessionProblem, settled, standings, type Environment } from "./ledger.ts";
import { allowAlone, aloneState, branchRule, deliverLine, deliverOff, deliverOn, EARN_BAR, mergeAnswer, statusArgs, takeBackAlone } from "./merge_policy.ts";
import { deployProgram, rollBackProgram, type ProgramMove } from "./program_deploy.ts";
import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import { repoId } from "../util/repo_record.ts";
import { adapterRefusal, DEPLOY_ADAPTERS } from "./adapters/index.ts";
import { namedSecretValues } from "./secret_stores.ts";
import { isStep, lifetimeS, listSecrets, openForm, putSecret, removeSecret, runStep, secretsFor, stepSecrets, storeFile, STEPS, type Step } from "./secrets.ts";
import { productionPolicy, type TargetSpec } from "./targets.ts";

const HELP = `loki deploy: moving a proven build to production

  loki deploy environments [--json]                       What is in preview, staging and production of each target
  loki deploy to <environment> --target T [--commit C] [--by NAME]    Move a build there. Preview takes any build; staging needs it healthy on
                                                          preview; production needs VERIFIED, healthy on staging, a yes, and every hold answered
  loki deploy plan [environment] [--target T] [--commit C] [--json]     What a deploy would change, and nothing else: no record, no yes, nothing stored
  loki deploy yes --target T --environment E [--commit C] --by NAME [--via TEXT]     Say yes to a target (production: to one build); --via
                                                          says where it was said (for example slack:U123) and needs --by to be a named approver
  loki deploy program <id> --target T --environment E [--by NAME] [--json]     A change across repositories: every step in its order. When one fails, the
                                                          ones that moved are taken back in reverse; when its new build is held, they stay
                                                          until a person accepts it (then run this again) or takes the change back
  loki deploy program <id> --rollback --target T --environment E --by NAME --reason TEXT     Take back every step that is there, in reverse order
  loki deploy holds [--target T | --base B] [--commit C]  What a named person must answer for in a change
  loki deploy approve <class> [--commit C] --by NAME      Answer a hold, as the approver named for it
  loki deploy accept --target T --environment E --by NAME --reason TEXT     Take a build that is held there, when it answers
  loki deploy secrets form|set|list|remove|run            Values a step needs, kept outside every agent session
  loki deploy database create --target T --environment E --by NAME
  loki deploy rollback --target T --environment E --by NAME --reason TEXT     Take the last deploy back, code and data
  loki deploy incident --commit C --link URL --by NAME    Link an incident to the build that caused it
  loki deploy history [--target T] [--json]               Every deploy, check and rollback
  loki deploy watch <target> [--on | --off]               Say what looking after this app is doing now, or turn it on or off (asks the Hub); --sha256 says yes to a job file you read

Targets, approvers and the allow list are in .loki/policies.json under "production" (docs/DEPLOYMENT.md).
${NO_ENGINEERS}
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
  loki merge policy allow KIND... --by NAME   Allow kinds (${CATEGORIES.join(", ")})
  loki merge policy take-back KIND --by NAME  That kind needs a reviewer again
  loki merge policy none --by NAME            Every kind needs a reviewer again
  loki merge policy log [--json]              Who allowed or took back what, and why
  loki merge policy check [--base B] [--head H | --pr N] [--post]    Exit 0: may merge without a reviewer; 1: needs one, and why. --post reports it on the commit
  loki merge policy rule [--branch main]      The GitHub branch rule that makes the code host enforce it

The bar: of the newest ${EARN_BAR.window} settled changes of a kind by Loki here, ${EARN_BAR.kept} merged as delivered and stayed and none taken back.
Loki does not merge: your branch rule does. With delivery on (loki deliver on), Loki reports the status on its pull requests itself; check --post is for a repository with delivery off. ${NO_ENGINEERS}
`;

interface Args { words: string[]; get(name: string): string | null; all(name: string): string[]; has(name: string): boolean; rest: string[]; bad: string | null }
const SWITCHES = new Set(["--json", "--post", "--no-open", "--rollback", "--on", "--off", "--help", "-h"]);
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
    if (SWITCHES.has(name)) flags.set(name, ["1"]);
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

function environmentsCmd(p: Place, a: Args): number {
  const now = standings(p.lines);
  const rows = p.policy.targets.flatMap((t) => t.environments.map((e) => now.find((s) => s.target === t.name && s.environment === e) ?? { target: t.name, environment: e, commit: null, state: "empty", healthy: false, url: null, deploy: null, at: null, verified: false, rehearsal: t.provider === "rehearsal", database: null }));
  if (a.has("--json")) {
    out(JSON.stringify({ targets: rows, team: p.policy.team }));
    return 0;
  }
  if (!rows.length) out("No target is set up. List one under production.targets in .loki/policies.json (docs/DEPLOYMENT.md).");
  for (const r of rows) {
    const label = r.commit === null ? "" : r.verified ? ", VERIFIED build" : `, ${r.environment === "preview" ? UNPROVEN : "unproven build"}`;
    out(`${r.target} ${r.environment}: ${short(r.commit)}${r.commit ? ` ${r.state}${r.healthy ? ", answers" : ", not seen to answer"}${label} since ${r.at}` : ""}${r.rehearsal ? " (rehearsal: nothing leaves this machine)" : ""}${r.database ? `, database ${r.database}` : ""}${r.url ? ` ${r.url}` : ""}`);
  }
  return 0;
}

/** How a target gets its keys from a Secret, in words; null when it does not. */
const keysFrom = (t: TargetSpec): string | null => {
  const f = t.secrets_from;
  return f ? `the Kubernetes Secret ${f.kubernetes_secret}${f.namespace ? ` in ${f.namespace}` : ""}${f.context ? ` (context ${f.context})` : ""}, read for ${(f.steps ?? ["deploy"]).join(", ")}` : null;
};
/** blocked: what is missing before this build can go there, one sentence each; next: the step a person can take now; there: the build is there and runs. */
interface PlanRow { target: string; environment: string; provider: string; commit: string; ok: boolean; changes: string[]; note: string; unsupported?: true; unlisted?: true; keys_from: string | null; blocked: string[]; next: "preview" | "staging" | "yes" | null; there?: true }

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
      const row = { target: t.name, environment: e, provider: t.provider, commit: c, keys_from: keysFrom(t), blocked: [] as string[], next: null };
      const no = (note: string, more: { unsupported?: true } = {}): void => void rows.push({ ...row, ok: false, changes: [], note, ...more });
      const refusal = adapterRefusal("deploy", t.provider, env);
      if (refusal) { no(refusal); continue; }
      const provider = DEPLOY_ADAPTERS[t.provider]!;
      if (!provider.plan) { no("this target cannot say what would change", { unsupported: true }); continue; }
      try {
        const place = { recordDir: p.recordDir, target: t.name, environment: e };
        const secrets = t.secrets_from || existsSync(storeFile(place, env)) ? stepSecrets(place, t, "deploy", env, p.now()) : {};
        const got = await provider.plan({ id: "plan", repoDir: p.repoDir, recordDir: p.recordDir, target: t, environment: e, commit: c, secrets, env });
        const now = standings(linesFor(p.lines, t)).find((s) => s.target === t.name && s.environment === e), there = now?.commit === c && now.state === "live";
        const gate = there ? null : await prepare(p, { target: t.name, environment: e, commit: c }, { judge: false });
        rows.push({ ...row, ok: got.ok, changes: got.changes, note: got.note, ...(got.unsupported ? { unsupported: true as const } : {}), ...(got.unlisted ? { unlisted: true as const } : {}), blocked: gate?.refused ?? [], next: gate?.next ?? null, ...(there ? { there: true as const } : {}) });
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
      if (r.unsupported || r.unlisted) out(`  ${r.note}`);
      else if (!r.ok) out(`  no plan: ${r.note}`);
      else {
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
  if (via !== null && !p.policy.approvers.some((x) => x.name === by)) throw new Error(`${by} is not a named approver for ${target}, so no yes was recorded`);
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "yes", at: p.now().toISOString(), target, environment: where, commit: c, by, data: { ...yesTo(listed), ...(via !== null ? { via: redactSecrets(via).slice(0, 120) } : {}), ...actAt(p, c) } });
  out(`Recorded: ${by} says yes to ${target} in ${where}${c ? ` for build ${short(c)}` : ""}.`);
  if (where === "production" && !c) out("This covers the target (for example its database). A production deploy also needs a yes for the build: add --commit.");
  return 0;
}

const STEP_WORDS: Record<string, string> = { accepted: "deployed", "rolled back": "taken back" };
function printProgram(m: ProgramMove, reverse: boolean): void {
  const rows = reverse ? m.rolled_back : m.moved;
  for (const r of m.refused) err(`  - ${r}`);
  out(`${reverse ? "Taking back" : "Deploying"} program ${m.program} to ${m.environment} of ${m.target}${m.rehearsal ? " (rehearsal: nothing leaves this machine)" : ""}: ${m.order.join(", then ")}`);
  for (const r of rows) out(`  ${r.step}: ${STEP_WORDS[r.end] ?? r.end}${r.commit ? ` at ${short(r.commit)}` : ""}${r.say[0] ? `; ${r.say[0]}` : ""}`);
  if (!reverse && m.rolled_back.length) for (const r of m.rolled_back) out(`  taken back ${r.step}: ${r.end}`);
  out(m.ok ? `Program ${m.program}: ${reverse ? "every step is back" : "every step is deployed"}.` : `Program ${m.program}: not done.${m.refused.length ? " Nothing moved." : ""}`);
  const at = m.moved.find((r) => r.step === m.waits);
  if (!at) return;
  if (at.end === "held") {
    out(`${at.step} is held and its new build is there, so the steps before it stay. When a person accepts it, run the same command again and it goes on with the rest:`);
    out(`  loki deploy accept --dir "${at.repo_dir}" --target ${m.target} --environment ${m.environment} --by "<name>" --reason "<why>"`);
  } else out(`Nobody knows whether the new build of ${at.step} is there, so the steps before it stay. Look at it, then run the same command again.`);
  out("To take the change back instead:");
  out(`  loki deploy program ${m.program} --rollback --target ${m.target} --environment ${m.environment} --by "<name>" --reason "<why>"`);
}

async function programCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  byPerson(env);
  const id = a.words[1];
  if (!id) throw new Usage("name the program: loki deploy program <id> --target T --environment E");
  const ask = { program: id, target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")) };
  const reverse = a.has("--rollback");
  const by = reverse || a.get("--by") || env["LOKI_ACTOR"] ? person(a, env) : "program deploy";
  const m = reverse ? await rollBackProgram(p.repoDir, { ...ask, by, reason: redactSecrets(need(a.get("--reason"), "--reason")).slice(0, 300) }, env) : await deployProgram(p.repoDir, { ...ask, by }, env);
  if (a.has("--json")) out(JSON.stringify(m));
  else printProgram(m, reverse);
  return m.ok ? 0 : 1;
}

async function holdsCmd(p: Place, a: Args): Promise<number> {
  const head = commit(p, a.get("--commit"));
  const target = p.policy.targets.find((t) => t.name === a.get("--target"));
  const live = target ? baseOf(linesFor(p.lines, target), target.name, "production") : null;
  const base = a.get("--base") ? commit(p, a.get("--base")) : live;
  const r = await verifiedReceipt(p.repoDir, p.recordDir, head);
  const states = holdStates(holdsOf(changeOf(p.repoDir, base, head), "why" in r ? "" : r.asked), head, p.policy, p.lines);
  if (a.has("--json")) {
    out(JSON.stringify({ commit: head, base, holds: states }));
    return states.every((s) => s.approved_by) ? 0 : 1;
  }
  out(NO_ENGINEERS);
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
const checksSay = (c: AfterDeploy): string => `health: ${c.health.note}; scripts: ${c.scripts.length ? c.scripts.map((s) => `${s.script} ${s.ok ? "passed" : s.note}`).join(", ") : "none listed"}; errors: ${c.errors.note}${c.lines ? `; app proof: ${c.lines.note}` : ""}`;

const programSays = (d: Record<string, unknown>): string => {
  const n = (k: string): number => (Array.isArray(d[k]) ? (d[k] as unknown[]).length : 0);
  return `program ${String(d["program"])}: ${d["ok"] === false ? "did not finish" : d["reverse"] ? "taken back" : "deployed"}; ${n("order")} steps, ${n("moved")} moved, ${n("rolled_back")} taken back`;
};
function historyCmd(p: Place, a: Args): number {
  const only = a.get("--target");
  const lines = settled(p.lines).filter((l) => !only || l.target === only);
  if (a.has("--json")) {
    out(JSON.stringify(lines));
    return 0;
  }
  if (!lines.length) out("Nothing has been deployed through Loki here.");
  for (const l of lines) {
    const d = l.data as { end?: string; decision?: { reason?: string } | null; checks?: AfterDeploy | null; data?: { note?: string } | null; rolled_back?: { to?: string | null; unseen?: boolean; data?: { note?: string } } | null; data_back?: { note?: string }; reason?: string; class?: string; link?: string; id?: string; finding?: { plain?: string }; withdrawn?: boolean };
    const said = [d.end === "started" ? "started and did not end: what is there is not known" : d.end, d.decision?.reason, d.checks && checksSay(d.checks), d.data?.note && `data: ${d.data.note}`, l.kind !== "program" && d.rolled_back && `${d.rolled_back.unseen ? "the files went back to" : "went back to"} ${short(d.rolled_back.to ?? null)}; ${d.rolled_back.data?.note ?? ""}`, d.data_back?.note && `data: ${d.data_back.note}`, d.finding && `${d.withdrawn ? "no longer accepts" : "accepts"} the safety finding: ${d.finding.plain}`, d.reason, d.class, d.link, l.kind === "database" ? d.id : null, l.kind === "program" ? programSays(l.data) : null].filter(Boolean).join("; ");
    out(`${l.at}  ${l.kind.padEnd(8)}  ${[l.target, l.environment].filter(Boolean).join(" ") || "-"}  ${short(l.commit)}${l.by ? `  by ${l.by}` : ""}${said ? `  ${said}` : ""}${l.trusted ? "" : "  (NOT SIGNED by a key this machine knows: it opens nothing)"}`);
  }
  return 0;
}

function incidentCmd(p: Place, a: Args, env: NodeJS.ProcessEnv): number {
  byPerson(env);
  const link = need(a.get("--link"), "--link");
  if (!/^https?:\/\/[^\s@]{3,300}$/.test(link)) throw new Usage("--link is the address of the incident");
  const c = commit(p, a.get("--commit"));
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "incident", at: p.now().toISOString(), target: a.get("--target"), environment: "production", commit: c, by: person(a, env), data: { link, ...actAt(p, c) } });
  out(`Recorded: ${link} is linked to build ${short(c)}. The outcome reader counts it.`);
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

const FLAGS = ["--target", "--environment", "--commit", "--by", "--reason", "--name", "--step", "--expires", "--base", "--note", "--link", "--via", "--dir", "--sha256"];
export const DEPLOY_WORDS = ["environments", "plan", "to", "yes", "holds", "approve", "accept", "secrets", "database", "rollback", "incident", "history", "program", "watch"] as const;

export async function runDeployCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const a = argsOf(argv, FLAGS);
  const verb = a.words[0];
  if (a.bad) return usage(a.bad);
  if (!verb || (a.has("--help") && verb !== "secrets")) {
    out(HELP);
    return 0;
  }
  try {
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
      case "incident": return await told(incidentCmd(p, a, env));
      case "program": return await programCmd(p, a, env);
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
        return printMove(`what is held in ${where}`, await acceptHeld(p, { target: need(a.get("--target"), "--target"), environment: where, by: person(a, env), reason: why }));
      }
      case "rollback": {
        byPerson(env);
        const where = environment(a.get("--environment"));
        return printMove(`rollback of ${where}`, await rollBack(p, { target: need(a.get("--target"), "--target"), environment: where, by: person(a, env), reason: need(a.get("--reason"), "--reason").slice(0, 300) }));
      }
      case "database": {
        byPerson(env);
        if (a.words[1] !== "create") throw new Usage("use: loki deploy database create");
        const r = await createDatabase(p, { target: need(a.get("--target"), "--target"), environment: environment(a.get("--environment")), by: person(a, env) });
        if ("refused" in r) return printMove("the database", { ok: false, refused: r.refused, id: null, end: null, statement: null, say: [] });
        out(`Created ${r.id}. Its address is stored for the deploy as ${r.names.join(", ")}; no session and no record holds it.`);
        return 0;
      }
      default: return usage(`unknown: ${verb}`);
    }
  } catch (e) {
    if (e instanceof Usage) return usage(e.message);
    err(`loki deploy ${verb}: ${(e as Error).message}`);
    return 1;
  }
}

function gh(args: string[], env: NodeJS.ProcessEnv): string {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 30_000, env });
  if (r.status !== 0) throw new Error(`gh could not do it: ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}`);
  return r.stdout;
}

export async function runMergePolicyCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const a = argsOf(argv, ["--base", "--head", "--pr", "--branch", "--dir", "--by"]);
  const verb = a.words[0] ?? "show";
  if (a.bad) return usage(a.bad);
  if (a.has("--help") || verb === "help") {
    out(MERGE_HELP);
    return 0;
  }
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (verb === "allow" || verb === "none" || verb === "take-back") {
      byPerson(env);
      const by = person(a, env);
      let kinds = a.words.slice(1);
      if (verb === "none") kinds = [...(await aloneState(dir, env)).kinds.filter((k) => k.allowed).map((k) => k.category as string), ...productionPolicy(dir).merge_without_review];
      else if (!kinds.length || (verb === "take-back" && kinds.length > 1)) return usage(`merge policy ${verb} takes ${verb === "allow" ? "one or more kinds" : "one kind"} of change (${CATEGORIES.join(", ")})`);
      const unknown = kinds.filter((k) => !(CATEGORIES as readonly string[]).includes(k));
      if (verb !== "none" && unknown.length) throw new Error(`unknown kind of change: ${unknown.join(", ")} (there are: ${CATEGORIES.join(", ")})`);
      let code = 0;
      for (const kind of new Set(kinds)) {
        const r = verb === "allow" ? await allowAlone(dir, kind, by, env) : await takeBackAlone(dir, kind, { by, why: "taken back by a person" }, env);
        if (r.ok) out(r.say);
        else {
          err(`loki merge policy: ${r.say}`);
          code = 1;
        }
      }
      if (verb === "none" && code === 0) out("Every change needs a reviewer.");
      if (verb === "allow" && code === 0) out("Nothing merges until your branch rule asks for it: loki merge policy rule. With delivery on, Loki reports that status on its pull requests itself.");
      return code;
    }
    if (verb === "rule") {
      out(JSON.stringify(branchRule(a.get("--branch") ?? "main"), null, 2));
      err("Save it to a file and add it with: gh api --method POST repos/OWNER/NAME/rulesets --input FILE. Then turn on auto-merge in the repository. With delivery on (loki deliver on), Loki reports the required status itself.");
      return 0;
    }
    if (verb === "show" || verb === "log") {
      const state = await aloneState(dir, env);
      if (a.has("--json")) out(JSON.stringify(verb === "log" ? state.log : state));
      else if (verb === "show") out([state.say, ...state.kinds.map((k) => `  ${k.say}`)].join("\n"));
      else out(state.log.map((l) => `${l.at.slice(0, 16).replace("T", " ")}  ${l.act === "allow" ? "allowed" : "taken back"}  ${l.category}  by ${l.by ?? "Loki"}${l.why ? `: ${l.why}` : ""}${l.pr_url ? ` ${l.pr_url}` : ""}`).join("\n") || "Nothing was allowed or taken back here.");
      return 0;
    }
    if (verb !== "check") return usage(`unknown: merge policy ${verb}`);
    const p = placeOf(dir, env);
    const pr = a.get("--pr") ? (JSON.parse(gh(["pr", "view", a.get("--pr")!, "--json", "headRefOid,baseRefOid"], env)) as { headRefOid: string; baseRefOid: string }) : null;
    const answer = await mergeAnswer(p, commit(p, pr?.baseRefOid ?? a.get("--base") ?? "origin/HEAD"), commit(p, pr?.headRefOid ?? a.get("--head")));
    if (a.has("--json")) out(JSON.stringify(answer));
    else out(answer.may ? `May merge without a reviewer: a VERIFIED ${answer.category} change, and your policy allows it.` : `Needs a reviewer:\n${answer.reasons.map((r) => `  - ${r}`).join("\n")}`);
    if (a.has("--post")) {
      const repo = originRepo(p.repoDir);
      if (!repo) throw new Error("this repository has no GitHub remote to report to");
      gh(statusArgs(repo, answer), env);
      out(`Reported on ${repo} at ${short(answer.head)}.`);
    }
    return answer.may ? 0 : 1;
  } catch (e) {
    if (e instanceof Usage) return usage(e.message);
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
  loki journeys check [--at COMMIT|live] [--url ADDRESS] [--target T] [--json]
`;
const DELIVER_HELP = `loki deliver: take the pull requests Loki opened to merged, deployed and watched

  loki deliver on --by NAME [--target T]... [--until DATE] [--limit-usd N]
  loki deliver off --by NAME [--why TEXT]             Turns it off and disarms every armed merge
  loki deliver status [--json]
  loki deliver step [--json]                          One pass: at most one act per change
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
  if (url) got = await checkJourneys(dir, { at: where, url, prove: where !== "live", ...(a.get("--target") ? { target: a.get("--target")! } : {}) }, env);
  else if (where === "live") {
    const t = p.policy.targets.find((x) => !a.get("--target") || x.name === a.get("--target"));
    const e = t?.environments.includes("production") ? "production" : "staging";
    const live = t ? liveUrl(t, e, standings(p.lines).find((s) => s.target === t.name && s.environment === e)?.url ?? null) : null;
    if (!t || !live) return answerWith(a, false, "No live address is known: give --url ADDRESS.");
    got = await checkJourneys(dir, { at: "live", url: live, target: t.name }, env);
  } else {
    const ran = await withAppAt(dir, where, env, (u) => checkJourneys(dir, { at: where, url: u, prove: true }, env));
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
  const a = argsOf(argv, ["--by", "--at", "--url", "--target", "--dir"]);
  const verb = a.words[0] ?? "list";
  if (a.bad) return usage(a.bad, "journeys");
  if (a.has("--help") || a.has("-h") || verb === "help") {
    out(JOURNEYS_HELP);
    return 0;
  }
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (verb === "list") {
      const s = journeysState(dir, env);
      return answerWith(a, true, a.has("--json") ? s.say : [s.say, ...s.journeys.map((j) => `  ${j.id}: ${j.say}`)].join("\n"), s);
    }
    byPerson(env); // the others run the team's app or sign for a person
    if (verb === "check") return await checkAt(dir, a, env);
    if (verb === "propose") return await propose(dir, a, env);
    if (verb !== "confirm" && verb !== "remove") return usage(`unknown: journeys ${verb}`, "journeys");
    const id = need(a.words[1] ?? null, "the journey id");
    const r = await (verb === "confirm" ? confirmJourney : removeJourney)(dir, id, person(a, env), env);
    return answerWith(a, r.ok, r.say);
  } catch (e) {
    if (e instanceof Usage) return usage(e.message, "journeys");
    return answerWith(a, false, `loki journeys ${verb}: ${(e as Error).message}`);
  }
}

async function deliverOnCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const by = person(a, env);
  const limit = a.get("--limit-usd") === null ? null : Number(a.get("--limit-usd"));
  if (limit !== null && !(Number.isFinite(limit) && limit >= 0)) throw new Usage("--limit-usd is a number of dollars");
  const view = await deliveryOf(dir, env);
  const limit_say = limit === null ? "not set" : `${limit} USD`;
  if (!a.has("--json")) {
    out(["Loki will:", ...WILL.map((w) => `  - ${w}`), "Still yours:", ...STILL_YOURS.map((w) => `  - ${w}`), `Price: ${view.price.say}`, `Money limit: ${limit_say}`].join("\n"));
  }
  const targets = a.all("--target");
  const r = await deliverOn(dir, { by, ...(targets.length ? { targets } : {}), until: a.get("--until"), limit_usd: limit }, env);
  return answerWith(a, r.ok, r.say, { will: WILL, still_yours: STILL_YOURS, price: view.price, limit_say });
}

async function deliverOffCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const off = deliverOff(dir, { by: person(a, env), why: redactSecrets(a.get("--why") ?? "turned off by a person").slice(0, 300), act: "off" }, env);
  if (!off.ok) return answerWith(a, false, off.say);
  const deps = localDeps(dir, env);
  const failed: string[] = [];
  for (const r of readRecords(placeOf(dir, env).recordDir).filter(mayBeArmed)) {
    try {
      const after = await step(r, deps); // off: its first rule disarms
      if (!ended(after)) failed.push(`${r.pr_url} could not be disarmed: ${after.waits ?? "the code host gave no reason"}`);
    } catch (e) {
      failed.push(`${r.pr_url} could not be disarmed: ${(e as Error).message}`);
    }
  }
  return answerWith(a, failed.length === 0, [off.say, ...failed].join(" "));
}

/** A person's own undo of one step. It only takes back, so it also works while delivery is off. */
async function deliverUndoCmd(dir: string, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const by = person(a, env);
  const change = need(a.words[1] ?? null, "the change");
  const n = Number(need(a.words[2] ?? null, "the step number"));
  const p = placeOf(dir, env);
  const r = readRecords(p.recordDir).find((x) => x.change === change);
  if (!r) return answerWith(a, false, `There is no delivery of change ${change} here.`);
  const undo = undoOf(r, n);
  const target = r.steps.find((s) => s.n === n);
  if (!undo || !target || target.undone) return answerWith(a, false, `Step ${n} of change ${change} cannot be undone.`);
  if (r.intent !== null && passRuns(p.recordDir)) return answerWith(a, false, `Loki is in the middle of an act on change ${change} (${r.intent.act.replace(/_/g, " ")}). Try again when it has ended, or turn delivery off first.`);
  const deps = localDeps(dir, env);
  let ok = true, say = "";
  let state: DeliveryRecord["state"] = "stopped";
  let act: DeliverStep["act"] = "take_back";
  if (undo === "disarm") {
    act = "disarm";
    const got = await deps.disarm(r);
    ok = got.ok;
    say = got.ok ? `${by} disarmed the merge.` : got.reason;
  } else if (undo === "revert") {
    act = "revert";
    const got = await revertPull(dir, r, env);
    ok = got.ok;
    say = got.ok ? `${by} opened a revert pull request: ${got.value.pr_url}` : got.reason;
  } else {
    const where = environment(undo.slice("take_back_".length));
    const commit = r.merge_commit;
    if (commit === null) return answerWith(a, false, `The merged commit of change ${change} is not known, so nothing was moved.`);
    if (where === "production") state = "taken_back";
    const said: string[] = [];
    for (const t of r.targets.filter((x) => r.done.includes(`deploy_${where}:${x}:${commit}`) && !r.done.includes(`no_${where}:${x}`))) {
      const m = await takeBackBuild(dir, env, { target: t, environment: where, commit, by, reason: "undone by a person" });
      ok &&= m.ok;
      said.push(m.ok ? m.value.say : m.reason);
    }
    say = `${ok ? `${by} took ${where} back.` : `${where} could not be taken back.`} ${said.join("; ")}`;
  }
  const step_: DeliverStep = { n: r.steps.length + 1, at: new Date().toISOString(), state: ok ? state : r.state, act, by, say, ok, undo: null, undone: false, ids: r.ids, trace_id: r.trace_id };
  r.steps.push(step_);
  if (ok) {
    target.undone = true;
    r.state = state;
    r.waits = say;
    r.armed_head = null;
    r.ended_at = step_.at;
  }
  writeRecord(p.recordDir, r);
  deps.emit(r, step_);
  await sendShip([p.recordDir], env);
  return answerWith(a, ok, say, { ...r.ids, trace_id: r.trace_id });
}

export async function runDeliverCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const a = argsOf(argv, ["--by", "--target", "--until", "--limit-usd", "--why", "--dir"]);
  const verb = a.words[0] ?? "status";
  if (a.bad) return usage(a.bad, "deliver");
  if (a.has("--help") || a.has("-h") || verb === "help") {
    out(DELIVER_HELP);
    return 0;
  }
  try {
    const dir = a.get("--dir") ?? process.cwd();
    if (verb === "status") {
      const v = await deliveryOf(dir, env);
      const say = a.has("--json") ? v.say : [v.say, `Money limit: ${v.limit_say}`, v.journeys.say, v.host.say, ...v.changes.map((c) => `  ${c.pr_url}: ${c.say}`)].join("\n");
      return answerWith(a, true, say, v);
    }
    byPerson(env); // a pass acts with the person's sign-in, and the rest are a person's acts
    if (verb === "step") {
      const r = await stepRepo(dir, env);
      return answerWith(a, r.ok, a.has("--json") ? r.say : [r.say, ...r.steps.map((s) => `  ${s.pr_url}: ${s.say}`)].join("\n"), { steps: r.steps });
    }
    if (verb === "on") return await deliverOnCmd(dir, a, env);
    if (verb === "off") return await deliverOffCmd(dir, a, env);
    if (verb === "undo") return await deliverUndoCmd(dir, a, env);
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
