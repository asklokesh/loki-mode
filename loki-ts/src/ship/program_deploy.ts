// A change across several repositories, deployed in its order and taken back in reverse (the delivery release).
// New file: environments.ts moves one repository to one environment; nothing owned moving several of them under one signed order.
// The order, the builds and the labels come from the program's signed composite statement (plan/driver.ts programStatement, util/composite_seal.ts), the
// folders from the goal record. Every step is checked before the first one moves. When a step fails, those that moved are taken back. When a step stops with its new
// build there (held for a person, or nobody knows), the steps before it stay: taken back, that build would run against an older one. The same command goes on later.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readEvents } from "../engine10/events.ts";
import { contractOf, HOME_REPO } from "../knowledge/change_order.ts";
import type { ProgramRecord } from "../plan/record.ts";
import { traceIdOfLog } from "../trace/ids.ts";
import { sendShip } from "../trace/send.ts";
import { PROGRAM_COMPOSITE_SCHEMA, compatibilityPath, programHolds, workspaceHold, type ProgramComposite, type ProgramStep } from "../util/composite_seal.ts";
import { RECEIPT_SIGNER_BASENAME, repeatedName, signedRecordProblem } from "../util/receipt_signer.ts";
import { redactSecrets, UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { windowOpen, productionPolicy, simpleRehearsal, loopbackRehearsal, type ReportKeys, type TargetSpec } from "./targets.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { healthUrl, probeHealth } from "./after_deploy.ts";
import { paymentFinding } from "./after_ship.ts";
import { admitReport, readJourneyReport, type JourneyMonitor, type CustomerCheck, type CustomerSample } from "./journeys.ts";
import { commitOf } from "./change.ts";
import { programMergeTurn, type ProgramPull } from "./deliver.ts";
import { ensureSub, recordDir, repoId, withGate, writeAtomic } from "../util/repo_record.ts";
import { inspectBuild, startPointerMatches, NEEDS, type Prepared, atSetup, busyReason, completed, goesBackTo, installedInRehearsal, linesFor, moveJournal, moveTo, placeOf, prepare, REHEARSAL_CHANGED, rehearsalMatches, rollBack, running, yesLine, yesTo, type MoveEnd, type Place } from "./environments.ts";
import { actOf, alive, appendShip, effectBytes, isMove, newShipId, nowOf, personOf, privateReport, readShip, readShipJournal, sessionProblem, settled, shipFile, shipRecordDir, standings, type Environment, type ReadLine } from "./ledger.ts";

export interface ProgramStepMove { step: string; repo_dir: string; commit: string; ship_id: string | null; end: MoveEnd | "refused" | "not reached" | "not there" /* a take-back found this build was not there */; say: string[] }
interface PhaseHealth {
  environment: Environment; service: string; commit: string; deploy: string;
  customer?: CustomerSample;
  status: "healthy" | "FAILED_HEALTH"; http: number | null; at: string; attempts: number;
}
export interface ProgramMove { ok: boolean; phase_health?: PhaseHealth[]; reconciliation?: Observation[]; program: string; move_id?: string; composite_sha256?: string; target: string; environment: Environment; order: string[]; moved: ProgramStepMove[]; rolled_back: ProgramStepMove[]; refused: string[]; rehearsal: boolean; /** the step whose new build is, or may be, there and was not accepted: the steps before it stay until a person decides */ waits: string | null }
interface Ask { program: string; composite_sha256?: string; require_workspace_digest?: boolean; target: string; environment: Environment; by: string }
interface Phases {
  ordinary: boolean;
  maxAge?: number;
  matchOperations?: boolean;
  expectedOperations?: string;
  outcomePolicy?: { digest: string; keys: ReportKeys };
  previous?: ReadLine;
  complete?: boolean;
  observations?: Observation[];
  health?: PhaseHealth[];
  path: NonNullable<ReturnType<typeof compatibilityPath>>;
  initial: Map<string, Place>;
  builds: Map<string, NonNullable<Place["phaseBuild"]>>;
}
interface Review { target: string; outcome?: string; inspected: Map<string, Prepared> }
interface Walk { checkouts?: string; review?: Review; phases?: Phases; statement: ProgramComposite; currentButHeld?: true; merged?: { release: string; steps: ProgramStep[]; customers: ReadonlyMap<string, CustomerCheck> }; digest?: string; dirs: Map<string, string>; places: Map<string, Place>; refused: string[]; rehearsal: boolean; /** the run that built each step, by the goal record */ runs: Map<string, string>; /** the trace of those runs: every act of the change stands in it */ trace: string | null; workspace?: { sequence?: Phases; digest: string; hold: () => string | null } }

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
// Merged steps carry the tested merge commits. Never index them in the original PR array.
const programSteps = (walk: Walk) => walk.merged?.steps ?? walk.statement.steps;
const words = (s: ProgramStep): string => s.title || s.name;

/** The folder of a step: the home checkout for ".", the repository's contract step is the folder of that repository. */
function folderOf(home: string, rec: { repos?: Record<string, { path?: string }> }, name: string): string | null {
  const repo = contractOf(name) ?? name;
  if (repo === HOME_REPO) return home;
  const path = rec.repos?.[repo]?.path;
  return path ? (isAbsolute(path) ? path : resolve(home, path)) : null;
}

/** A base may since have received this exact change. An unrelated merge or additional change needs fresh joint checks. */
function sameBase(dir: string, tip: string, base: string, head: string): boolean {
  if (tip === base || tip === head) return true;
  return safeGitSpawn(dir, ["merge-base", "--is-ancestor", head, tip]).status === 0 &&
    safeGit(dir, ["rev-parse", tip + "^{tree}"]) === safeGit(dir, ["rev-parse", head + "^{tree}"]);
}

// Ordinary deployment registers the checkout and can look up its remote. A review only reads its local record.
const programRecord = (dir: string, env: NodeJS.ProcessEnv, walk: Walk) =>
  walk.review ? recordDir(repoId(dir), env) : shipRecordDir(dir, env);

function programPlace(dir: string, env: NodeJS.ProcessEnv, walk: Walk): Place {
  if (!walk.review) return placeOf(dir, env);
  const record = programRecord(dir, env, walk);
  const lines = moveJournal(record, walk.review.target, true);
  if (!lines) walk.refused.push("A deployment journal is incomplete or untrusted. Review the local history first.");
  return { repoDir: dir, recordDir: record, lines: lines ?? [], policy: productionPolicy(dir), env, now: () => new Date(), tell: () => undefined };
}

// A review cannot confirm the life of a worker. Do not probe its PID or authorize recovery.
function busyAt(walk: Walk, lines: readonly ReadLine[], a: Ask) {
  return walk.review ? settled(lines).findLast(l => l.target === a.target && l.environment === a.environment && l.data["end"] === "started")
    : running(lines, a.target, a.environment);
}

/** The statement, checked: its signature and rows by `loki verify`'s own reader, and the folders of its steps. Every problem is a sentence in refused. */
export async function readProgramBuilds(home: string, a: Pick<Ask, "program" | "composite_sha256" | "require_workspace_digest">, env: NodeJS.ProcessEnv, review?: Review): Promise<Walk> {
  const walk: Walk = { review, statement: null as unknown as ProgramComposite, dirs: new Map(), places: new Map(), refused: [], rehearsal: false, runs: new Map(), trace: null };
  const no = (why: string): Walk => (walk.refused.push(why), walk);
  if (!ID.test(a.program)) return no(`${a.program} is not a program id`);
  const file = join(home, ".loki", "milestones", `${a.program}.composite`, "composite.json");
  if (!existsSync(file)) return no(`program ${a.program} has no signed statement here (${file.replace(home, ".")}); it is written when the program is built`);
  const { verifyReceipt } = await import("../engine10/verify_cmd.ts");
  let bytes: string;
  try { bytes = readFileSync(file, "utf8"); } catch { return no("the program statement could not be read"); }
  const v = await verifyReceipt(file, { read: (p) => p === file ? bytes : readFileSync(p, "utf8") });
  if (v.verdict !== "VERIFIED") return no(`the statement of program ${a.program} is ${v.verdict === "UNSIGNED" ? "not signed" : v.verdict === "TAMPERED" ? "changed after it was signed" : "not checked"}${!review && v.reasons[0] ? `: ${v.reasons[0]}` : ""}`);
  const statement = JSON.parse(bytes) as ProgramComposite;
  if (statement.schema !== PROGRAM_COMPOSITE_SCHEMA || !v.receiptSha256) return no("the signed file is not a program statement");
  if (a.require_workspace_digest && statement.workspace && !a.composite_sha256) return no("review the signed workspace and supply its composite_sha256 before proceeding");
  if (a.composite_sha256 !== undefined && a.composite_sha256 !== v.receiptSha256) return no("the signed program differs from the reviewed statement. Review the current order and commits");
  if (statement.run_id !== a.program && statement.run_id !== `prog-${a.program}`) return no(`the statement kept for program ${a.program} is about another one (${statement.run_id})`); // a good signature on somebody else's order
  walk.statement = statement;
  walk.digest = v.receiptSha256;
  if (review) {
    review.outcome = v.programOutcome;
    if (!statement.steps.every(s => typeof s.name === "string" && s.name && typeof s.head === "string" &&
        /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(s.head) && s.owners.every(o => typeof o === "string")))
      return no("each planned step needs a name, a full commit id and a readable owner list");
  }
  const record = join(home, ".loki", "milestones", `${a.program}.json`);
  let rec: Partial<ProgramRecord> = {}, saved = "";
  try { saved = readFileSync(record, "utf8"); rec = JSON.parse(saved) ?? {}; } catch { rec = {}; }
  if (rec.spec_sha256 && statement.goal_sha256 !== rec.spec_sha256) return no("the signed statement names another goal");
  const roots = new Map<string, string>();
  if (statement.workspace || rec.workspace || rec.workspace_result) {
    try {
      const w = statement.workspace, { workspaceOf } = await import("../plan/orders.ts");
      const { programKey, partLanded } = await import("../plan/record.ts");
      // verifyReceipt checks integrity. A held or incomplete program can have a perfectly good signature.
      if (!w || !rec.workspace || rec.workspace.name !== w.name || rec.workspace.revision !== w.revision || !isDeepStrictEqual(w, rec.workspace_result))
        return no("the signed workspace and the goal record disagree");
      if (rec.complete !== true || !rec.goal || rec.spec_sha256 !== programKey(rec.goal) || rec.spec_sha256.slice(0, 16) !== a.program)
        return no("the workspace goal is incomplete or differs from the signed goal");
      const now = workspaceOf(home, env, w.name);
      if (!now || now.revision !== w.revision || now.missing.length || now.outside.length) return no("the workspace configuration, origin or checkout has changed");
      const { workspacePolicyHold } = await import("../plan/integrate.ts");
      const hold = workspacePolicyHold(home, now.config, w);
      if (hold) return no(hold);
      // A rerun can have a new, correctly signed order. The operator's dependencies still govern changed services.
      const position = new Map(statement.steps.map((s, i) => [s.name, i]));
      for (const r of [{ name: HOME_REPO, after: now.after }, ...now.repos]) {
        const at = position.get(r.name);
        if (at !== undefined && r.after.some((other) => (position.get(other) ?? -1) > at))
          return no(`${r.name}: the signed steps conflict with the configured workspace order`);
      }
      roots.set(".", realpathSync(home));
      for (const m of now.repos) roots.set(m.name, realpathSync(m.dir));
      if (rec.workspace.home !== now.home || !isDeepStrictEqual(rec.workspace.members, Object.fromEntries(now.repos.map((m) => [m.name, m.id]))))
        return no("the saved workspace members differ from the current checkouts");
      if (w.members.length !== roots.size) return no("the signed observation is missing a workspace member");
      for (const m of w.members) {
        const id = m.key === "." ? now.home : now.repos.find((r) => r.name === m.key)?.id;
        const dir = roots.get(m.key);
        if (m.id !== id || !dir) return no("the signed workspace member names differ from the checkout");
      }
      // The signature covers each receipt. Its commit must actually have landed in the corresponding repository and branch.
      const parts = new Map((rec.waves ?? []).flatMap((wave) => Object.entries(wave.parts)));
      const builds: Phases["builds"] = new Map();
      const refs = statement.steps.map((s) => {
        const name = contractOf(s.name) ?? s.name, m = w.members.find((item) => item.key === name)!, dir = roots.get(name)!;
        const r = s.name === "." ? rec : rec.repos?.[s.name], base = name === s.name ? m.base : m.expanded;
        if (!r || !base || !s.branch || !s.base || r.branch !== s.branch || r.base_branch !== s.base || r.label_on?.tree !== s.head || r.label_on.base !== base ||
            (s.name !== "." && realpathSync(resolve(home, rec.repos![s.name]!.path)) !== dir) ||
            safeGitSpawn(dir, ["merge-base", "--is-ancestor", base, s.head]).status !== 0) return null;
        for (const p of s.proofs) {
          const part = parts.get(p.part), child = readFileSync(join(dirname(file), p.receipt));
          if (createHash("sha256").update(child).digest("hex") !== p.receipt_sha256) return null;
          const own = JSON.parse(child.toString("utf8")) as { head_sha?: string; tree?: string; run_id?: string; receipt_sha256?: string };
          if (part?.state !== "done" || (part.repo ?? ".") !== s.name || part.result?.verdict !== "VERIFIED" ||
              (own.run_id && own.run_id !== part.run_id) || !own.head_sha || part.result.head_sha !== own.head_sha ||
              !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(own.head_sha) || !partLanded(dir, own.head_sha, s.head)) return null;
          // The program integrates a worker with a merge commit. The sealed worker
          // must be an ancestor (above), and its entire tested tree must survive.
          if (w.compatibility && own.run_id && own.receipt_sha256 && /^[a-f0-9]{64}$/.test(own.receipt_sha256) && own.tree &&
              own.tree === safeGit(dir, ["rev-parse", own.head_sha + "^{tree}"]).trim() &&
              own.tree === safeGit(dir, ["rev-parse", s.head + "^{tree}"]).trim())
            builds.set(s.name, { commit: s.head, run: own.run_id, receipt_sha256: own.receipt_sha256 });
        }
        return { dir, base, s };
      });
      if (refs.includes(null)) return no("a workspace branch, base, checkout, proof or labelled commit differs from its signed step");
      const current = (): string | null => {
        try {
          if (readFileSync(file, "utf8") !== bytes || readFileSync(record, "utf8") !== saved || workspaceOf(home, env, w.name)?.revision !== w.revision)
            return "the verified workspace, statement or configuration changed";
          for (const m of w.members) if (m.head === m.base && commitOf(roots.get(m.key)!, "HEAD") !== m.head)
            return `${m.id}: an unchanged service moved since the workspace was checked`;
          for (const ref of refs) {
            const { dir, base, s } = ref!;
            const tip = (name: string) => safeGit(dir, ["show-ref", "--verify", "--hash", "refs/heads/" + name]).trim();
            if (tip(s.branch) !== s.head || !sameBase(dir, tip(s.base!), base, s.head)) return `${s.name}: the workspace branch or base moved since verification`;
            for (const p of s.proofs) if (createHash("sha256").update(readFileSync(join(dirname(file), p.receipt))).digest("hex") !== p.receipt_sha256)
              return `${s.name}: a workspace proof changed since verification`;
          }
          return null;
        } catch { return "the verified workspace, refs or receipts could not be confirmed"; }
      };
      const stale = current();
      if (stale) return no(stale);
      // Show a signed hold only after checking its current goal, receipts and branches.
      // A held walk still refuses every move and never acquires a deployment context.
      const issue = programHolds(statement)[0];
      if (issue || statement.verdict !== "VERIFIED" || w.goal_verdict !== "VERIFIED") {
        walk.currentButHeld = true;
        return no("workspace delivery needs a VERIFIED goal and joint checks: " + (issue || "rerun the goal with the current verification rules"));
      }
      const workspace: NonNullable<Walk["workspace"]> = { digest: v.receiptSha256, hold: current };
      if (w.compatibility) {
        const path = compatibilityPath(w.members, w.compatibility.order);
        if (!path) return no("the signed deployment sequence could not be confirmed");
        // Keep every receiving deployment, including services that have no change of their own.
        const ordinary = !w.members.some(m => m.expanded);
        if (!ordinary && builds.size !== statement.steps.length)
          return no("each phased step needs a verification receipt for its exact commit");
        const sequence = { ordinary, path, builds, initial: new Map([...roots].map(([key, dir]) => [key, programPlace(dir, env, walk)])) };
        // Expansion and retirement require a local rehearsal. A one-pass order
        // also has tested intermediate states, but can have a hosted destination.
        if (ordinary) workspace.sequence = sequence;
        else walk.phases = sequence;
      }
      walk.workspace = workspace;
    } catch { return no("the workspace checkouts could not be confirmed"); }
  }
  for (const s of statement.steps) {
    if (walk.dirs.has(s.name)) return no("the statement contains a duplicate repository step");
    const dir = folderOf(home, rec, s.name);
    if (!dir || !existsSync(dir)) { walk.refused.push(`${words(s)}: its checkout is not known here`); continue; }
    if (roots.size && roots.get(contractOf(s.name) ?? s.name) !== realpathSync(dir)) return no(`${words(s)}: the checkout differs from its workspace member`);
    walk.dirs.set(s.name, dir);
    const part = (rec.waves ?? []).map((w) => w.parts?.[s.proofs.at(-1)?.part ?? ""]).find((x) => x?.run_id);
    if (!review && part?.run_id) {
      walk.runs.set(s.name, part.run_id);
      const at = part.result?.receipt ? dirname(resolve(home, part.result.receipt)) : join(home, ".loki", "runs", part.run_id);
      walk.trace ??= traceIdOfLog(readEvents(join(at, "events.jsonl")));
    }
    walk.places.set(s.name, programPlace(dir, env, walk));
  }
  return walk;
}

/** Source-only dry run. A trusted local driver supplies the host view and test/build commands.
 * The signed program remains about the PR tips. The separate signed record below covers the
 * merge commits, the checks actually repeated there and the exact artifacts served in this run. */
export interface LocalHost {
  /** Kept only in the local record folder, never in the release or Hub history. */
  workerDirs?: readonly string[];
  observe(): Promise<ProgramPull[]>;
  snapshot(): string; // synchronous digest of pinned host refs, rules, approvals and worker records
}
type LocalChecks = LocalHost & ({ resume: { release: string; stage: string } } | {
  run: import("../plan/integrate.ts").RunCheck;
  build(dir: string): Promise<{ command: string; exit: number; output: string; bytes: Uint8Array }>;
});
const sha256 = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const rehearsalTarget = (p: Place, name: string, phased = false): string | null => {
  const t = p.policy.targets.find((x) => x.name === name);
  return loopbackRehearsal(t, phased) ? yesTo(t).setup : null;
};
const rehearsalChanged = (s: ProgramStep) => `${words(s)}: the local deployment or its signed record changed. Reconcile this rehearsal before moving the program.`;

/** A worker handoff is valid only for one complete signed staging operation and its exact children. */
function stagedOnce(home: string, a: Pick<Ask, "target" | "program">, walk: Walk, env: NodeJS.ProcessEnv, id: string): boolean {
  const parent = moveJournal(shipRecordDir(home, env), a.target, true), { release, steps } = walk.merged!;
  if (!parent) return false;
  const stage = completed(parent, id), moved = stage?.data["moved"];
  if (!stage || stage.kind !== "program" || stage.environment !== "staging" || stage.target !== a.target || stage.data["reverse"] !== false ||
      stage.data["program"] !== a.program || stage.data["composite_sha256"] !== walk.workspace?.digest ||
      stage.data["rehearsal"] !== true || stage.data["release_sha256"] !== release || stage.data["ok"] !== true ||
      !isDeepStrictEqual(stage.data["order"], steps.map((s) => s.name)) || !Array.isArray(moved) || moved.length !== steps.length ||
      parent.some((l) => l.kind === "program" && l.data["release_sha256"] === release &&
        (l.environment === "production" || (l.environment === "staging" && l.id !== id))) ||
      promotionHold(home, { ...a, environment: "production", by: "" }, walk, env)) return false;
  return steps.every((s, i) => completed(walk.places.get(s.name)!.lines, moved[i]?.ship)?.data["program_move"] === id);
}

export async function verifyMergedRehearsal(home: string, ask: Pick<Ask, "program" | "composite_sha256" | "target">, local: LocalChecks, env: NodeJS.ProcessEnv) {
  const result = await mergedEvidence(home, ask, local, env);
  if (result.ok && "watching" in result) throw new Error("Unexpected monitoring handoff.");
  return result;
}

type LocalMonitor = LocalHost & { monitor: string; current(): boolean };
async function mergedEvidence(home: string, ask: Pick<Ask, "program" | "composite_sha256" | "target">, local: LocalChecks | LocalMonitor, env: NodeJS.ProcessEnv) {
  const { verifyWorkspace } = await import("../plan/integrate.ts"), { workspaceOf } = await import("../plan/orders.ts");
  const { signDeployRecord } = await import("../util/receipt_signer.ts");
  const no = (why: string) => ({ ok: false as const, why });
  const a = { ...ask }, digest = a.composite_sha256;
  if (!digest || env["LOKI_TRACE_ENDPOINT"] || env["LOKI_OTEL_ENDPOINT"]) return no("A pinned workspace and offline checks are required.");
  env = { ...env, LOKI_CONTROL: "0", LOKI_JUDGE: "off" };
  const walk = await readProgramBuilds(home, a, env);
  if (walk.refused.length || !walk.workspace) return no(walk.refused[0] || "No signed workspace.");
  const source = walk.statement, w = source.workspace!, ws = workspaceOf(home, env, w.name);
  if (walk.phases) return no("A phased release needs a fresh verified head and a separate merge decision for retirement.");
  if (!ws || !w.proof || !source.steps.every((s) => w.members.some((m) => m.key === s.name && w.proof!.essential.includes(m.id))))
    return no("The joint assertion must cover every changed service.");
  const original = walk.workspace.hold;
  const snapshot = local.snapshot(), pulls = await local.observe();
  const turn = programMergeTurn(walk, digest, walk.workspace.hold(), pulls);
  if (turn.kind !== "complete") return no(turn.kind === "held" ? turn.why : "Every verified pull request must merge first.");
  if (!/^[a-f0-9]{64}$/.test(snapshot) || !pulls.every((p) => isAbsolute(p.origin))) return no("The host is not a pinned local fixture.");
  const steps = source.steps.map((s, i) => ({ ...s, head: turn.commits[i]! }));
  const { approvedCustomer } = await import("./merge_policy.ts");
  const customers = new Map<string, CustomerCheck>();
  for (const [i, step] of steps.entries()) {
    const dir = walk.dirs.get(step.name)!, p = pulls[i]!;
    const record = p.records[0]!, worker = local.workerDirs?.[i];
    if (!worker || !isAbsolute(worker) || !record.customer_base || record.customer_base !== p.parents[0])
      return no("The original worker and approved customer base are required.");
    const proof = approvedCustomer(worker, record.customer_base, p.head!, record.customer_pin, env);
    if (proof.why) return no(proof.why);
    if (proof.observe) customers.set(step.name, proof.observe);
    if (safeGit(dir, ["rev-list", "--parents", "-n1", step.head]).trim() !== [step.head, ...p.parents].join(" ") ||
        safeGit(dir, ["rev-parse", step.head + "^{tree}", p.head! + "^{tree}"]).trim() !== p.tree + "\n" + p.tree)
      return no("The local merge parents or files differ from the observed pull request.");
  }
  const members = w.members.map((m) => ({ ...m, head: steps.find((s) => s.name === m.key)?.head ?? m.head,
    dir: m.key === HOME_REPO ? home : ws.repos.find((r) => r.name === m.key)!.dir }));
  const targets = steps.map((s) => rehearsalTarget(walk.places.get(s.name)!, a.target));
  if (targets.includes(null)) return no("Only loopback rehearsal targets without external integrations are supported.");
  const fresh = () => {
    try {
      return !original() && (!("monitor" in local) || local.current()) && local.snapshot() === snapshot && steps.every((s, i) => {
        const dir = walk.dirs.get(s.name)!;
        return commitOf(dir, "refs/heads/" + s.base) === s.head && rehearsalTarget(placeOf(dir, env), a.target) === targets[i];
      });
    } catch { return false; }
  };
  if (!fresh()) return no("The merged revisions, host or targets changed.");
  const root = ensureSub(shipRecordDir(home, env), "merged-rehearsal"), built = new Map<string, { sha256: string; command: string; output_sha256: string }>();
  const literal = (id: string, ext: string) => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid digest");
    const path = join(root, id + ext);
    if (!lstatSync(path).isFile()) throw new Error("No regular file");
    return readFileSync(path);
  };
  let evidence: import("../util/composite_seal.ts").WorkspaceEvidence;
  let recovered: Record<string, unknown> | undefined;
  if ("resume" in local || "monitor" in local) {
    const id = "monitor" in local ? local.monitor : local.resume.release;
    try {
      const raw = literal(id, ".json"), doc = JSON.parse(raw.toString("utf8"));
      if (sha256(raw) !== id || signedRecordProblem(doc, "merged rehearsal")) return no("The saved release signature or digest changed.");
      evidence = doc.joint;
      if (workspaceHold(evidence) || evidence.name !== w.name || evidence.revision !== w.revision || !isDeepStrictEqual(evidence.proof, w.proof) ||
          !isDeepStrictEqual(evidence.members, members.map(({ dir: _, ...m }) => m))) return no("These joint checks belong to different commits.");
      for (const { name, sha256, command, output_sha256 } of doc.artifacts) {
        if (!command || !/^[a-f0-9]{64}$/.test(output_sha256)) return no("A merged test result is missing.");
        built.set(name, { sha256, command, output_sha256 });
      }
      recovered = doc;
    } catch { return no("The saved rehearsal is incomplete or unreadable."); }
  } else {
    const joint = await verifyWorkspace(ws, members, root, local.run, async (tree, dir) => {
      const s = steps.find((s) => walk.dirs.get(s.name) === dir);
      if (!s || built.has(s.name) || commitOf(tree, "HEAD") !== s.head) return;
      const test = await local.build(tree);
      if (test.exit !== 0 || !test.command || !test.output || !test.bytes.length) throw new Error("The merged test or bundle failed.");
      const id = sha256(test.bytes);
      writeAtomic(join(root, id + ".mjs"), Buffer.from(test.bytes));
      built.set(s.name, { sha256: id, command: test.command, output_sha256: sha256(test.output) });
    }, steps.map(s => s.name));
    if (joint.check?.exitCode !== 0 || joint.evidence.held || built.size !== steps.length || !fresh())
      return no(joint.evidence.held || "The merged checks, builds and current host could not be confirmed.");
    evidence = joint.evidence;
  }
  if (evidence.command_sha256 !== w.command_sha256 || !isDeepStrictEqual(evidence.compatibility, w.compatibility) ||
      !isDeepStrictEqual(evidence.proof, w.proof)) return no("The merged checks differ from the signed workspace policy.");

  // A PR's head and its merge can have identical files and different parents.
  // Only the jointly tested merge commits can authorize these transitions.
  // A single changed member has no intermediate combination. The joint
  // proof already names the base and final states needed for its live check.
  const order = evidence.compatibility?.order ?? (customers.size && steps.length === 1 ? [steps[0]!.name] : null);
  const path = order && compatibilityPath(evidence.members, order);
  if ((w.compatibility || customers.size) && !path) return no("The merged release needs its own complete compatibility checks.");
  const artifacts = steps.map((s, i) => {
    const p = pulls[i]!, proof = source.steps[i]!.proofs[0]!;
    const original = JSON.parse(readFileSync(join(home, ".loki", "milestones", a.program + ".composite", proof.receipt), "utf8"));
    return { name: s.name, commit: s.head, parents: p.parents, tree: p.tree, pr_head: p.head!, run: walk.runs.get(s.name)!,
      arm: p.arms[0]!.id, github_app_id: p.pin.app, target_sha256: targets[i]!, receipt_file_sha256: proof.receipt_sha256,
      receipt_sha256: original.receipt_sha256 as string, original_head: original.head_sha as string, ...built.get(s.name)! };
  });
  if (artifacts.some((x) => !/^[a-f0-9]{64}$/.test(x.receipt_sha256))) return no("Missing engine receipt digest.");
  // Local worker paths must stay private. The release signs their digest so a
  // restarted observer can authenticate the lookup before using any path.
  const locations = local.workerDirs && (!recovered || recovered["workers_sha256"] !== undefined)
    ? JSON.stringify(pulls.map((p, i) => ({ pin: p.pin, dir: local.workerDirs![i] }))) : null;
  const body = { schema: "loki.merged-rehearsal/1", at: recovered?.["at"] ?? new Date().toISOString(), composite_sha256: digest,
    host_sha256: snapshot, ...(locations ? { workers_sha256: sha256(locations) } : {}), target: a.target, artifacts, rollback_order: source.rollback_order, joint: evidence };
  const signed = recovered ?? signDeployRecord(body);
  if (!signed) return no("The merged rehearsal could not be signed.");
  if (recovered && !isDeepStrictEqual(recovered, { ...body, signature: recovered["signature"] }))
    return no("The saved release names a different host, order, receipt, artifact or destination.");
  const bytes = JSON.stringify(signed), release = sha256(bytes), file = join(root, release + ".json");
  if (!recovered) {
    if (locations) writeAtomic(join(root, release + ".workers"), locations);
    writeAtomic(file, bytes);
  }
  const bind = (current: Walk) => {
    if (current.workspace && path && !current.workspace.sequence && steps.length === 1) {
      current.workspace.sequence = { ordinary: true, path, builds: new Map(),
        initial: new Map(members.map(m => [m.key, programPlace(m.dir, env, current)])) };
    }
    const sequence = current.workspace?.sequence;
    if (sequence && path) {
      sequence.path = path;
      sequence.builds = new Map(artifacts.map(x => [x.name, { commit: x.commit, run: x.run, receipt_sha256: x.receipt_sha256 }]));
    }
    current.merged = { release, steps, customers };
    for (const x of artifacts) current.places.get(x.name)!.merged = { release_sha256: release, artifact_sha256: x.sha256,
      commit: x.commit, pr_head: x.pr_head, receipt_sha256: x.receipt_sha256, run: x.run };
  };
  if ("resume" in local) {
    bind(walk);
    if (!stagedOnce(home, a, walk, env, local.resume.stage)) return no("The staging handoff was interrupted, stale, used already or ambiguous.");
  }

  const holds = () => {
    try {
      const raw = literal(release, ".json").toString("utf8");
      return !fresh() || sha256(raw) !== release || signedRecordProblem(JSON.parse(raw), "merged rehearsal") ||
        artifacts.some((x) => sha256(literal(x.sha256, ".mjs")) !== x.sha256)
        ? "The merged rehearsal, artifact, host or targets changed. Check the merged builds again." : null;
    } catch { return "The merged rehearsal evidence is unavailable."; }
  };
  const issue = holds();
  if (issue) return no(issue);
  if ("monitor" in local) {
    // This path never returns a deployment handle or consumes a staging grant.
    bind(walk);
    walk.workspace.hold = holds;
    return { ok: true as const, watching: walk };
  }
  const move = async (request: Ask & { reason?: string }): Promise<ProgramMove> => {
    const current = await readProgramBuilds(home, request, env);
    const refuse = (why: string) => { current.refused.push(why); return result(request, current, { ok: false }); };
    if (request.program !== a.program || request.target !== a.target || request.composite_sha256 !== digest || !current.workspace)
      return refuse("This request names a different workspace or target.");
    const state = programMergeTurn(current, digest, current.workspace.hold(), await local.observe());
    const problem = holds();
    if (problem || state.kind !== "complete" || !isDeepStrictEqual(state.commits, turn.commits)) return refuse(problem || "The merge order or commits changed.");
    current.workspace.hold = holds;
    bind(current);
    if ("resume" in local && (request.environment !== "production" ||
        (!request.reason && !stagedOnce(home, a, current, env, local.resume.stage))))
      return refuse("This worker can only promote the exact pending staging result once.");
    return request.reason === undefined ? forward(home, request, env, current) : reverse(home, { ...request, reason: request.reason }, env, current);
  };
  return { ok: true as const, file, release, move, artifacts: artifacts.map((x) => ({ ...x, path: join(root, x.sha256 + ".mjs") })) };
}


const stepMove = (s: ProgramStep, walk: Walk, end: ProgramStepMove["end"], r: { id?: string | null; say?: string[] } = {}): ProgramStepMove =>
  ({ step: s.name, repo_dir: walk.dirs.get(s.name) ?? "", commit: s.head, ship_id: r.id ?? null, end, say: r.say ?? [] });

function result(a: Ask, walk: Walk, parts: Partial<ProgramMove> & { ok: boolean }): ProgramMove {
  return { program: a.program, ...(walk.phases?.health ? { phase_health: walk.phases.health } : {}), ...(walk.phases?.observations ? { reconciliation: walk.phases.observations } : {}), ...(walk.digest ? { composite_sha256: walk.digest } : {}), target: a.target, environment: a.environment, order: walk.statement?.steps.map((s) => s.name) ?? [], moved: [], rolled_back: [], refused: walk.refused, rehearsal: walk.rehearsal, waits: null, ...parts };
}

/** The folder of a step read again, as the move finds it, with what the move belongs to: this goal, the run that built the step, and the trace of the goal. */
const placeIn = (s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): Place =>
  walk.review ? programPlace(walk.dirs.get(s.name)!, env, walk) :
  ({ ...placeOf(walk.dirs.get(s.name)!, env), ...(walk.merged ? { merged: walk.places.get(s.name)!.merged! } : {}), act: { goal: a.program, work: `program-${a.program}`, ...(walk.runs.has(s.name) ? { run: walk.runs.get(s.name)! } : {}), trace_id: actOfProgram(a, walk, env).trace_id } });
const actOfProgram = (a: Ask, walk: Walk, env: NodeJS.ProcessEnv): ReturnType<typeof actOf> => actOf([], null, env, { goal: a.program, work: `program-${a.program}`, run: `prog-${a.program}`, trace_id: walk.trace });

interface MonitorRecovery { id: string; current: (lines: ReadLine[]) => boolean }
interface ParentMove { id: string; owned: () => boolean }
/** The one move of the program in the ship record of the home repository: written before the first step, again after each one, and when it ended, so a move that is
 *  cut off leaves how far it got. busy: another move of the same place is running, and nothing was written. */
function begin(home: string, a: Ask, walk: Walk, order: string[], reverse: boolean, env: NodeJS.ProcessEnv, monitor?: MonitorRecovery): { busy: string } | (ParentMove & { busy: null; write: (m: ProgramMove, going: boolean) => ProgramMove | null; done: (m: ProgramMove) => Promise<ProgramMove> }) {
  const p = placeOf(home, env), id = newShipId(p.now());
  const row = (x: ProgramStepMove): { step: string; ship: string | null; end: string } => ({ step: x.step, ship: x.ship_id, end: x.end });
  // The coordinator can be a third repository. Each child must still belong to the exact
  // sequence this attempt wrote, even when another attempt of this release was interrupted.
  const written: ReadLine[] = [];
  const owned = () => {
    if (!walk.rehearsal) return true;
    const lines = moveJournal(p.recordDir, a.target, true);
    return !!lines && lines.findLast((l) => l.kind === "program" && l.target === a.target && l.environment === a.environment)?.id === id &&
      isDeepStrictEqual(lines.filter((l) => l.id === id), written);
  };
  const write = (m: ProgramMove, going: boolean): ProgramMove | null => {
    if (written.length && !owned()) return { ...m, ok: false, move_id: id, refused: [...m.refused, REHEARSAL_CHANGED] };
    const saved = appendShip(p.recordDir, { id, kind: "program", at: p.now().toISOString(), target: a.target, environment: a.environment, commit: null, by: a.by,
      data: { program: a.program, ...(walk.merged ? { release_sha256: walk.merged.release } : {}), composite_sha256: walk.digest, ...(walk.checkouts ? { checkouts_sha256: walk.checkouts } : {}), ...(walk.phases?.maxAge ? { observations: walk.phases.observations ?? [] } : {}), ...(monitor ? { monitor: monitor.id } : {}), ...(m.phase_health ? { phase_health: m.phase_health.slice() } : {}), order: m.order, moved: m.moved.map(row), rolled_back: m.rolled_back.map(row), reverse, rehearsal: m.rehearsal, ok: m.ok, waits: m.waits, ...(going ? { end: "started", pid: process.pid } : {}), ...actOfProgram(a, walk, env) } });
    if (walk.rehearsal) written.push({ ...saved, trusted: true });
    return null;
  };
  const other = withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const latest = moveJournal(p.recordDir, a.target, walk.rehearsal);
    if (!latest || (monitor && !monitor.current(latest))) return REHEARSAL_CHANGED;
    const changed = checkoutHold(latest, a, walk);
    if (changed) return changed;
    const now = running(latest, a.target, a.environment);
    if (now) return busyReason(now);
    // Another coordinator could have finished between the preflight and this lock.
    if (!reverse && walk.merged && walk.merged.steps.some((s) => !current(s, a, walk, env, new Map()))) return REHEARSAL_CHANGED;
    if (!reverse && walk.phases?.observations && !isDeepStrictEqual(walk.phases.observations, observations(home, a, walk, env)))
      return "The application observation changed before the move. Review the current boundary again.";
    write(result(a, walk, { ok: false, order }), true);
    return null;
  });
  if (other) return { busy: other };
  return { busy: null, id, owned, write, done: async (m) => {
    const hold = write(m, false);
    if (hold) return hold;
    await sendShip([p.recordDir], env);
    if (walk.phases?.maxAge) {
      // The infrastructure result is already signed. A subsequent application observation
      // has to identify this new attempt, including failed or reversed moves.
      const due = effectsAt(home, a, walk, env, true);
      const preview = m.reconciliation?.some(o => o.environment !== a.environment)
        ? effectsAt(home, { ...a, environment: "preview" }, walk, env) : null;
      m.reconciliation = [...(preview ? [preview] : []), ...(due ? [due] : [])];
    }
    return m;
  } };
}

/** A contract step changes the same repository as its expansion. */
const repoOf = (s: ProgramStep): string => { const r = contractOf(s.name) ?? s.name; return r === "home" ? HOME_REPO : r; };

/** Calling a mixed rollout a rehearsal could hide real deployments. Check every step before moving any of them. */
function checkMode(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): void {
  const targets = [...walk.places.values()].flatMap((p) => p.policy.targets.filter((t) => t.name === a.target));
  walk.rehearsal = targets.length > 0 && targets.every((t) => t.provider === "rehearsal");
  if (!walk.workspace && !walk.refused.length) {
    try {
      walk.checkouts = checkoutDigest(walk);
      const changed = checkoutHold(readShip(programRecord(home, env, walk)), a, walk);
      if (changed) walk.refused.push(changed);
    } catch { walk.refused.push("The program checkouts could not be confirmed."); }
  }
  if (walk.rehearsal && walk.workspace?.sequence) {
    walk.phases = walk.workspace.sequence;
    if (walk.phases.builds.size !== walk.statement.steps.length)
      walk.refused.push("Each compatibility step needs a verification receipt for its exact commit.");
  }
  if (!walk.phases && targets.some(t => t.phase_effects)) walk.refused.push("Application observations require a signed phased rehearsal.");
  if (walk.phases) {
    const places = [...walk.phases.initial.values()];
    const declared = places.map(p => p.policy.targets.find(t => t.name === a.target)?.phase_effects);
    if (declared.some(Boolean)) {
      if (!declared[0] || declared.some(e => !isDeepStrictEqual(e, declared[0]))) walk.refused.push("Every service must use the same local observation policy.");
      else {
        walk.phases.maxAge = declared[0].max_age_s;
        walk.phases.matchOperations = declared[0].match_operations === true;
        walk.phases.expectedOperations = declared[0].expected_operations_sha256;
        const { expected_outcomes_sha256: digest, report_keys: keys } = declared[0];
        if (digest !== undefined || keys !== undefined) {
          if (!digest || !keys || !walk.phases.matchOperations || !walk.phases.expectedOperations || keys.sender === keys.receiver)
            walk.refused.push("Signed outcomes require two distinct reporting keys and both intake digests.");
          else walk.phases.outcomePolicy = { digest, keys };
        }
      }
    }
    if (!walk.rehearsal || (a.environment === "production" && (!walk.phases.ordinary || declared.some(Boolean))) || !walk.workspace || walk.workspace.digest !== a.composite_sha256 ||
        places.some((p) => !rehearsalTarget(p, a.target, true) || p.env["LOKI_TRACE_ENDPOINT"] || p.env["LOKI_OTEL_ENDPOINT"]))
      walk.refused.push(walk.phases.ordinary && !declared.some(Boolean)
        ? "Review the workspace digest and configure a distinct local rehearsal target for every service, including unchanged receivers."
        : "Phased delivery requires the reviewed workspace digest and local rehearsal targets for preview or staging only.");
    else {
      // A shared health URL could make one service answer for a different build.
      const probes = new Set<string>();
      try {
        for (const p of places) {
          const t = p.policy.targets.find((x) => x.name === a.target)!;
          for (const e of t.environments) {
            const url = new URL(healthUrl(t, t.url![e]!)!);
            if (url.port === "0" || probes.has(url.href)) throw new Error();
            probes.add(url.href);
          }
        }
      } catch { walk.refused.push("Each phased service and environment needs its own valid loopback health URL."); }
    }
  }
  if (!walk.rehearsal && targets.some((t) => t.provider === "rehearsal")) walk.refused.push("A program cannot mix rehearsal and non-rehearsal targets.");
}

function heldAt(p: Place, a: Ask) {
  const t = p.policy.targets.find((x) => x.name === a.target);
  const lines = t ? linesFor(p.lines, t) : p.lines;
  const now = standings(lines).find((x) => x.target === a.target && x.environment === a.environment);
  return { now, matches: !!(t && now && atSetup(lines, t, now)), lines };
}

/** The application, under the operator's control, reports an observation after a whole
 * local move. This never runs a check or grants a service any authority. */
interface Observation {
  outcome_pinned?: true; reports_verified?: true; payment_observed_through?: string;
  environment: Environment; file: string; receiver_file?: string; expected_operations_sha256?: string; source: "operator_report" | "operation_pair"; state: "waiting" | "outstanding" | "observed_clear"; reason: string;
  move_id?: string; boundary_sha256?: string; not_before?: string; max_age_s: number;
  sha256?: string; generation?: number; observed_at?: string;
  totals?: Record<"expected" | "settled" | "pending" | "failed" | "duplicate" | "unknown", number>;
}
const PAIR_BYTES = 65536, SIGNED_RECEIVER_BYTES = 131072;
const EFFECT_KEYS = ["expected", "settled", "pending", "failed", "duplicate", "unknown"] as const;
const REPORT_FIELDS = ["version", "boundary_sha256", "observed_at", "generation", "complete"];
const OBSERVATION_KEYS = new Set([...REPORT_FIELDS, ...EFFECT_KEYS]);
const PAIR_KEYS = new Set([...REPORT_FIELDS, "role", "operations"]);
const SIGNED_KEYS = new Set([...PAIR_KEYS, "signature"]);

// Keep raw rows out of reasons, signed moves and API responses. A null result
// denotes the original identity-only contract, never a wildcard in version 2.
const digestField = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
function operationSet(sent: unknown, outcomes: boolean): Map<string, string | null> | undefined {
  if (!Array.isArray(sent) || !sent.length || sent.length > 256) return;
  const expected = new Map<string, string | null>();
  for (const row of sent) {
    if (outcomes && (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2 ||
        !digestField(row.outcome_sha256))) return;
    const id = outcomes ? row.id : row;
    if (!digestField(id) || expected.has(id)) return;
    expected.set(id, outcomes ? row.outcome_sha256 : null);
  }
  return expected;
}
function operationDigest(expected: Map<string, string | null>, outcomes = false): string {
  const ids = [...expected.keys()].sort();
  return sha256(ids.map(id => outcomes ? id + " " + expected.get(id) : id).join("\n") + "\n");
}

/** Derive a fixed cohort from an intake export before either service supplies its report. */
export function intakeExpectation(file: string) {
  try {
    const path = resolve(file);
    if (realpathSync(path) !== path) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(privateReport(path, PAIR_BYTES));
    const v = JSON.parse(text);
    if (repeatedName(text) !== null || (v?.version !== 1 && v?.version !== 2) || v.role !== "intake" || v.complete !== true || Object.keys(v).length !== 4) return null;
    const ids = operationSet(v.operations, v.version === 2);
    return ids ? { authorized: false, count: ids.size, expected_operations_sha256: operationDigest(ids),
      ...(v.version === 2 ? { expected_outcomes_sha256: operationDigest(ids, true) } : {}) } : null;
  } catch { return null; }
}

function matchEffects(expected: Map<string, string | null>, received: unknown, affected?: string[]): Observation["totals"] {
  if (!Array.isArray(received) || received.length > 512) return;
  type State = "settled" | "pending" | "failed" | "unknown" | "duplicate";
  const effects = new Map<string, State>();
  for (const row of received) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        !Object.hasOwn(row, "id") || !Object.hasOwn(row, "status") || !expected.has(row.id) ||
        !["settled", "pending", "failed", "unknown"].includes(row.status)) return;
    const result = expected.get(row.id);
    const needsResult = result !== null && row.status === "settled";
    if (Object.keys(row).length !== (needsResult ? 3 : 2) || (needsResult && !digestField(row.outcome_sha256))) return;
    const status = needsResult && row.outcome_sha256 !== result ? "failed" : row.status;
    effects.set(row.id, effects.has(row.id) ? "duplicate" : status);
  }
  const counts = { expected: expected.size, settled: 0, pending: 0, failed: 0, duplicate: 0, unknown: 0 };
  for (const id of expected.keys()) {
    const state = effects.get(id) ?? "unknown";
    counts[state]++;
    if (state !== "settled") affected?.push(id);
  }
  return counts;
}

// Hosted v3 signs the same ordered tuples as v2 under a separate domain.
// Each outcome commits to one event and its exact monetary value in minor units.
function paymentRows(rows: unknown, receiver: boolean) {
  if (!Array.isArray(rows) || rows.length > 256) return;
  const events = new Set<string>();
  const result = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== (receiver ? 5 : 4) ||
        !digestField(row.id) || !digestField(row.event_id) || events.has(row.event_id) ||
        typeof row.currency !== "string" || !/^[A-Z]{3}$/.test(row.currency) ||
        !Number.isSafeInteger(row.amount_minor) || row.amount_minor < 1 || (receiver && row.status !== "settled")) return;
    events.add(row.event_id);
    result.push({ id: row.id, ...(receiver ? { status: row.status } : {}),
      outcome_sha256: sha256(JSON.stringify([row.event_id, row.currency, row.amount_minor])) });
  }
  return result;
}

/** Observation only. Both target monitors must still describe the active hosted releases at admission. */
export function hostedPayments(repoDir: string, sender: JourneyMonitor, receiver: JourneyMonitor,
    intake: { expected_operations_sha256: string; expected_outcomes_sha256: string }, env: NodeJS.ProcessEnv = process.env) {
  const a = sender.request, b = receiver.request, keys = { sender: sender.public_key, receiver: receiver.public_key };
  const { expected_operations_sha256: orders, expected_outcomes_sha256: digest } = intake;
  if (!["preview", "staging"].includes(a.environment) || a.environment !== b.environment || a.rehearsal || b.rehearsal ||
      a.repo !== sha256(repoId(repoDir).key) || a.repo !== b.repo || a.target === b.target ||
      keys.sender === keys.receiver || a.boundary_sha256 === b.boundary_sha256 ||
      ![orders, digest, keys.sender, keys.receiver, a.boundary_sha256, b.boundary_sha256].every(digestField) ||
      ![a, b].every(r => Number.isSafeInteger(r.max_age_s) && r.max_age_s > 0 && Number.isFinite(Date.parse(r.not_before)))) return null;
  const boundary_sha256 = sha256(JSON.stringify(["loki-payments-v3", a.boundary_sha256, b.boundary_sha256, orders, digest]));
  const max_age_s = Math.min(a.max_age_s, b.max_age_s);
  const not_before = new Date(Math.max(Date.parse(a.not_before), Date.parse(b.not_before))).toISOString();
  const home = resolve(env.HOME || homedir()), root = recordDir(repoId(repoDir), env);
  const prefix = relative(home, join(root, "journeys", "reports", boundary_sha256));
  const file = prefix + ".sender.json", receiver_file = prefix + ".receiver.json";
  const current = () => sender.current() && receiver.current();
  return { boundary_sha256, file, receiver_file, not_before, max_age_s, read() {
    const affected: string[] = [];
    const read = (affected?: string[]) => readEffects(home, { environment: a.environment, source: "operation_pair", state: "waiting", reason: "",
      file, receiver_file, boundary_sha256, not_before, max_age_s, expected_operations_sha256: orders, outcome_pinned: true },
      [], { digest, keys }, true, affected);
    const report = read(affected);
    const { generation, observed_at, payment_observed_through, sha256: hash, totals, state } = report;
    if (!report.reports_verified || !generation || !observed_at || !payment_observed_through || !hash || !totals) return null;
    let team: string | null = null;
    try { team = productionPolicy(repoDir).team; } catch { /* No accountable team configured. */ }
    const stillCurrent = () => current() && read().sha256 === hash && current();
    const admitted = admitReport(root, { request: { ...a, boundary_sha256, max_age_s }, current: stillCurrent }, { boundary_sha256, generation, observed_at, payment_observed_through, sha256: hash },
      true, { state, totals }, paymentFinding(boundary_sha256, team, affected));
    if (admitted && team && state === "observed_clear") {
      // A cleared payment report is not itself a successful customer check. Resolve only the
      // latest failure on this installation after both independently watched services pass.
      withGate(shipFile(root) + ".gate", () => {
        const journal = readShipJournal(root);
        if (!journal.complete || !current() || productionPolicy(repoDir).team !== team || a.repo !== b.repo) return;
        const history = journal.lines.filter(l => l.kind === "journey" && l.by === null && l.data.boundary_sha256 === boundary_sha256);
        const last = history.at(-1), failure = history.findLast(l => l.data.payment_failure);
        if (!failure || history.some(l => l.data.act === "payment_recovered" && l.data.failure === failure.id) ||
            last?.data.act !== "reported" || last.data.sha256 !== hash ||
            (failure.data.payment_failure as { team: string }).team !== team ||
            !(Date.parse(observed_at) > Date.parse(String(failure.data.payment_observed_through)))) return;
        const checks: string[] = [], watches: string[][] = [];
        for (const monitor of [sender, receiver]) {
          const site = monitor.request;
          const report = readJourneyReport(repoDir, monitor, env);
          if (!report || !site.checks.length || Date.parse(report.pin.observed_at) < Date.parse(payment_observed_through)) return;
          const ids: string[] = [];
          for (const c of site.checks) {
            const watched = journal.lines.findLast(l => l.kind === "journey" && l.by === null && l.data.act === "watched" &&
              l.target === site.target && l.environment === site.environment && l.commit === site.commit && l.data.deploy === site.deploy &&
              l.data.setup === site.setup && l.data.id === c.id && l.data.confirmation === c.confirmation);
            if (watched?.data.ok !== true || (watched.data.report as { sha256?: string } | undefined)?.sha256 !== report.pin.sha256) return;
            ids.push(watched.id);
          }
          watches.push(ids);
          checks.push(report.pin.sha256);
        }
        // Recheck both customer files and both signed effects under the same journal gate.
        if (![sender, receiver].every((m, i) => readJourneyReport(repoDir, m, env)?.pin.sha256 === checks[i]) ||
            !current() || productionPolicy(repoDir).team !== team || read().sha256 !== hash) return;
        const now = new Date();
        appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), target: a.target,
          environment: a.environment, commit: a.commit, by: null,
          data: { act: "payment_recovered", boundary_sha256, team, checks, watches, sha256: hash, failure: failure.id } });
      });
    }
    return admitted;
  } };
}

// Only called after exact field and row validation. The signed message fixes
// the role, rollout, freshness, completeness and ordered operation contents.
function signedOutcome(report: { version: number; role: string; boundary_sha256: string; generation: number; observed_at: string; complete: boolean;
    operations: { id: string; status?: string; outcome_sha256?: string }[]; signature: unknown }, publicHex: string): boolean {
  if (!digestField(publicHex) || typeof report.signature !== "string" || !/^[a-f0-9]{128}$/.test(report.signature)) return false;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicHex, "hex").toString("base64url") }, format: "jwk" });
  const inputs = report.operations.map(op => [op.id, op.status ?? null, op.outcome_sha256 ?? null]);
  const message = JSON.stringify([report.version === 3 ? "loki-payments-v3" : "loki-outcomes-v2", report.role, report.boundary_sha256, report.generation, report.observed_at, report.complete, inputs]);
  return verify(null, Buffer.from(message), key, Buffer.from(report.signature, "hex"));
}

function readEffects(root: string, bound: Observation, journal: readonly ReadLine[], policy: Phases["outcomePolicy"], payments = false, affected?: string[]): Observation {
  const { environment, file, receiver_file, max_age_s, boundary_sha256, not_before, source } = bound;
  const paired = source === "operation_pair";
  const pin = bound.expected_operations_sha256;
  const b = { environment, file, ...(paired ? { receiver_file } : {}), ...(pin ? { expected_operations_sha256: pin } : {}),
    ...(policy ? { outcome_pinned: true as const } : {}), max_age_s, move_id: bound.move_id, boundary_sha256, not_before, source, state: "waiting" as const };
  const invalid = { ...b, reason: paired ? "Check the two reports for this rollout. Use unique sender IDs, only expected receiver IDs and the same generation." :
    "The application observation is invalid or incomplete. Report all expected effects exactly once." };
  if (!not_before || !boundary_sha256 || !Number.isFinite(Date.parse(not_before)) ||
      !!policy !== !!bound.outcome_pinned || (policy && (!pin || !paired))) return invalid;
  const receiverLimit = policy ? SIGNED_RECEIVER_BYTES : PAIR_BYTES;
  let bytes: Buffer, receiver: Buffer | undefined;
  try {
    if (paired) {
      if (!receiver_file) return invalid;
      bytes = effectBytes(root, file, PAIR_BYTES);
      receiver = effectBytes(root, receiver_file, receiverLimit);
      // The snapshots can be replaced independently. Require a stable pair before admission.
      if (!bytes.equals(effectBytes(root, file, PAIR_BYTES)) || !receiver.equals(effectBytes(root, receiver_file, receiverLimit))) return invalid;
    } else bytes = effectBytes(root, file);
  } catch {
    return { ...b, reason: policy ? "Supply private signed reports for this move (sender up to 65536 bytes, receiver up to 131072 bytes)." :
      paired ? "Supply both private sender and receiver reports for this move (at most 65536 bytes each)." :
      "Supply the application's private, regular observation file for this boundary (at most 4096 bytes)." };
  }
  try {
    const keys = policy ? SIGNED_KEYS : paired ? PAIR_KEYS : OBSERVATION_KEYS;
    const reports = receiver ? [bytes, receiver] : [bytes];
    const parsed = [];
    const now = Date.now();
    let oldest = now;
    for (const raw of reports) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      const v = JSON.parse(text);
      if (!v || typeof v !== "object" || repeatedName(text) !== null || Object.keys(v).length !== keys.size || Object.keys(v).some(k => !keys.has(k)) ||
          v.version !== (payments ? 3 : policy ? 2 : 1) || v.complete !== true || typeof v.observed_at !== "string" || !Number.isSafeInteger(v.generation) || v.generation < 1) return invalid;
      if (v.boundary_sha256 !== boundary_sha256)
        return { ...b, reason: "This observation covers a different rollout. Observe this boundary again." };
      const at = Date.parse(v.observed_at);
      if (new Date(at).toISOString() !== v.observed_at || at > now || at < Date.parse(not_before) || now - at >= max_age_s * 1000)
        return { ...b, reason: "The observation is too old, from the future or predates this move. Capture a fresh observation." };
      oldest = Math.min(oldest, at);
      parsed.push(v);
    }
    const [v, other] = parsed;
    let totals: Observation["totals"];
    if (paired) {
      if (v.role !== "sender" || other.role !== "receiver" || other.generation !== v.generation) return invalid;
      if (!Array.isArray(v.operations) || !v.operations.length) return { ...b, reason: "Report at least one expected operation before moving forward." };
      if (payments) {
        v.operations = paymentRows(v.operations, false);
        other.operations = paymentRows(other.operations, true);
      }
      const ids = operationSet(v.operations, !!policy);
      if (!ids) return invalid;
      if (pin !== undefined && operationDigest(ids) !== pin)
        return { ...b, reason: "The sender report differs from the operations fixed before rollout. Check for omitted or unexpected orders." };
      totals = matchEffects(ids, other.operations, affected);
      if (!totals) return invalid;
      if (policy) {
        if (!signedOutcome(v, policy.keys.sender) || !signedOutcome(other, policy.keys.receiver))
          return { ...b, reason: "Both reports must be signed by their configured sources for this move." };
        if (operationDigest(ids, true) !== policy.digest)
          return { ...b, reason: "The sender report differs from the results fixed before rollout." };
      }
    } else {
      if (EFFECT_KEYS.some(k => !Number.isSafeInteger(v[k]) || v[k] < 0) ||
          v.expected !== v.settled + v.pending + v.failed + v.duplicate + v.unknown) return invalid;
      totals = { expected: v.expected, settled: v.settled, pending: v.pending, failed: v.failed, duplicate: v.duplicate, unknown: v.unknown };
    }
    const digest = receiver ? sha256(JSON.stringify(["operation_pair", sha256(bytes), sha256(receiver)])) : sha256(bytes);
    for (const l of journal) {
      const prior = l.data["observations"];
      if ((l.kind === "program" || l.kind === "program_check") && l.trusted && Array.isArray(prior) && prior.some(o => o?.boundary_sha256 === b.boundary_sha256 &&
          (o.generation > v.generation || (o.generation === v.generation && o.sha256 !== digest))))
        return { ...b, reason: "A different or newer observation was already used. Increase the generation after a fresh check." };
    }
    const clear = totals.settled === totals.expected;
    const success = policy ? "Both signatures verified. Each expected operation has one settled result matching intake." :
      paired ? "Each expected operation has one settled effect in the receiver report." : "The operator's application reported all expected effects settled.";
    // The older observation determines expiry. Both customer checks must follow the newer observation.
    return { ...b, ...(payments ? { payment_observed_through: new Date(Math.max(Date.parse(v.observed_at), Date.parse(other.observed_at))).toISOString() } : {}),
      ...(policy ? { reports_verified: true as const } : {}), sha256: digest, generation: v.generation, observed_at: new Date(oldest).toISOString(), totals,
      state: clear ? "observed_clear" : "outstanding", reason: clear ? success :
        "Reconcile outstanding effects with the receiver and observe again. No message was retried." };
  } catch { return invalid; }
}

/** A restored commit can be identical to its original baseline. The latest parent
 * attempt and the individual serving IDs make its observation a separate one. */
function effectsAt(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv, justFinished = false): Observation | null {
  const root = resolve(env.HOME || homedir()), max_age_s = walk.phases!.maxAge!;
  const paired = walk.phases!.matchOperations;
  const pin = walk.phases!.expectedOperations;
  const policy = walk.phases!.outcomePolicy;
  const waiting: Observation = { environment: a.environment, file: "", ...(pin ? { expected_operations_sha256: pin } : {}),
    ...(policy ? { outcome_pinned: true } : {}), max_age_s, source: paired ? "operation_pair" : "operator_report", state: "waiting",
    reason: "The last move or its serving identities cannot be confirmed. Review the local history before reporting effects." };
  try {
    const dir = recordDir(repoId(home), env);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.target) || (a.environment !== "preview" && a.environment !== "staging") ||
        programRecord(home, env, walk) !== dir) return waiting;
    const prefix = relative(root, join(dir, "rehearsal", "effects", a.target + "." + a.environment));
    waiting.file = prefix + (paired ? ".sender.json" : ".json");
    if (paired) waiting.receiver_file = prefix + ".receiver.json";
    const journal = moveJournal(dir, a.target, true);
    if (!journal) return waiting;
    const last = journal.findLast(l => l.kind === "program" && l.target === a.target && l.environment === a.environment);
    if (last && (last.data["end"] === "started" || !last.trusted || !ID.test(last.id) || !Number.isFinite(Date.parse(last.at)))) return waiting;
    const services = [];
    let when = last ? Date.parse(last.at) : 0;
    for (const m of walk.statement.workspace!.members) {
      const p = walk.phases!.initial.get(m.key)!, lines = moveJournal(p.recordDir, a.target, true);
      if (!lines) return waiting;
      const place = { ...p, lines }, { now, matches } = heldAt(place, a);
      if (!matches || !now?.commit || !rehearsalMatches(place, a, now) || !Number.isFinite(Date.parse(now.at))) return waiting;
      // A missing parent may not turn a prior program installation into a first deployment.
      if (!last && lines.some(l => l.environment === a.environment && l.target === a.target && isMove(l) && l.data["program_move"])) return waiting;
      when = Math.max(when, Date.parse(now.at));
      services.push([m.id, rehearsalTarget(p, a.target, true), now.commit, now.deploy]);
    }
    if (!last) return null;
    if (a.environment === "preview" && walk.phases!.previous && !isDeepStrictEqual(last, walk.phases!.previous)) return waiting;
    const boundary_sha256 = sha256(JSON.stringify({ version: 1, program: a.program, composite: walk.workspace!.digest,
      target: a.target, environment: a.environment, last, services }));
    const bound = { ...waiting, move_id: last.id, boundary_sha256, not_before: new Date(when).toISOString(),
      reason: "This move needs a new application observation, including any deliveries pending after recovery." };
    return justFinished ? bound : readEffects(root, bound, journal, policy);
  } catch { return waiting; }
}

function observations(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): Observation[] {
  const before = a.environment === "staging" ? effectsAt(home, { ...a, environment: "preview" }, walk, env) : null;
  const here = effectsAt(home, a, walk, env);
  return [before, here].filter((o): o is Observation => !!o);
}

/** Older single-program preview rehearsals recorded this same digest under
 * preview_sha256. No other unsigned or unbound history establishes ownership. */
function sameStatement(l: ReadLine, walk: Walk): boolean {
  if (!walk.digest || l.data["release_sha256"] !== walk.merged?.release) return false;
  if (l.data["composite_sha256"] !== undefined) return l.data["composite_sha256"] === walk.digest;
  return !walk.workspace && walk.rehearsal && l.data["rehearsal"] === true && l.environment === "preview" &&
    l.data["reverse"] === false && l.data["preview_sha256"] === walk.digest;
}

/** A non-workspace record can redirect a step even to a clone sharing its
 * journal. Pin the ordered locations and repository identities before the first
 * write, including the child a stopped coordinator has not reported yet. */
function checkoutDigest(walk: Walk): string {
  return sha256(JSON.stringify(walk.statement.steps.map(({ name }) => {
    const dir = realpathSync(walk.dirs.get(name)!);
    return [name, dir, repoId(dir).key];
  })));
}

function checkoutHold(lines: readonly ReadLine[], a: Ask, walk: Walk): string | null {
  if (!walk.checkouts || walk.refused.length) return null;
  const changed = "The program checkouts changed. Restore the original service locations and review their deployment history.";
  try {
    if (checkoutDigest(walk) !== walk.checkouts) return changed;
  } catch { return changed; }
  const attempts = settled(lines).filter(l => l.trusted && l.kind === "program" && l.data["program"] === a.program &&
    l.target === a.target && l.environment === a.environment && l.data["reverse"] === false);
  const latest = attempts.at(-1);
  const conflict = "A different signed order owns this deployment. Review the original program before continuing.";
  if (latest?.data["end"] === "started" && !sameStatement(latest, walk)) return conflict;
  const prior = attempts.findLast(l => sameStatement(l, walk));
  if (prior?.data["checkouts_sha256"] !== undefined && prior.data["checkouts_sha256"] !== walk.checkouts) return changed;
  // Ordinary independent builds may be reused. A live child of this goal
  // cannot be adopted by a different order just because the commit matches.
  const foreign = new Set(attempts.filter(l => !sameStatement(l, walk)).map(l => l.id));
  if (foreign.size) for (const step of walk.statement.steps) {
    const { now, lines: service } = heldAt(walk.places.get(step.name)!, a);
    if (now?.commit === step.head && service.some(l => l.trusted && l.id === now.deploy && foreign.has(String(l.data["program_move"])))) return conflict;
  }
  return null;
}

/** A goal can be rerun under the same id. Its old deployments do not establish the new statement's readiness or ownership. */
function runsOf(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv) {
  return settled(readShip(programRecord(home, env, walk))).filter((l) => l.trusted && l.kind === "program" && l.data["program"] === a.program &&
    l.data["reverse"] === false && l.target === a.target && l.environment === a.environment &&
    sameStatement(l, walk));
}

/** A signed last line alone does not establish that the new worker saw a whole rehearsal.
 * Check the start, each prefix written by begin(), and the end in file order. A local
 * deployment with a data step has one additional start after applying its migration. */
function completeHandoff(lines: readonly ReadLine[], expected: ReadLine, reverseHeld = false): boolean {
  const rows = lines.filter(l => l.id === expected.id), first = rows[0], data = expected.data;
  if (!first || rows.length < 2 || !isDeepStrictEqual(rows.at(-1), expected) ||
      !Number.isSafeInteger(first.data["pid"]) || data["rehearsal"] !== true) return false;
  const pending = rows.slice(0, -1);
  if (!pending.every(l => l.trusted && l.kind === expected.kind && l.target === expected.target &&
      l.environment === expected.environment && l.commit === expected.commit && l.by === expected.by &&
      l.data["end"] === "started" && l.data["pid"] === first.data["pid"] && l.data["rehearsal"] === true &&
      l.data["phased"] === data["phased"] && l.data["phase_effects"] === data["phase_effects"])) return false;
  if (expected.kind === "rollback") return data["end"] === "rolled back" && pending.length === 1 &&
    first.data["program_move"] === data["program_move"] && first.data["rolled_back_deploy"] === data["rolled_back_deploy"] &&
    first.data["target_sha256"] === data["target_sha256"];
  if (expected.kind === "deploy") {
    return data["end"] === "accepted" && !first.data["data"] &&
      (data["data"] ? pending.length === 2 && isDeepStrictEqual(pending[1]?.data["data"], data["data"]) : pending.length === 1) &&
      pending.every(l => l.data["program_move"] === data["program_move"] && l.data["target_sha256"] === data["target_sha256"] &&
        isDeepStrictEqual(l.data["merged"], data["merged"]));
  }
  const moved = data["moved"];
  // Only an explicit reversal may use an installation held at the final
  // customer check. phaseRun still requires every accepted child and owner.
  const held = reverseHeld && data["ok"] === false && data["end"] === undefined &&
    Array.isArray(moved) && data["waits"] === moved.at(-1)?.step && isDeepStrictEqual(data["rolled_back"], []) &&
    Array.isArray(data["phase_health"]) && data["phase_health"].some(h => h?.environment === expected.environment &&
      h.status === "healthy" && (h.customer?.status === "failed" || h.customer?.status === "unknown"));
  return expected.kind === "program" && data["reverse"] === false && (data["ok"] === true || held) &&
    Array.isArray(moved) && pending.length === moved.length + 1 && pending.every((l, i) =>
      l.data["program"] === data["program"] && l.data["composite_sha256"] === data["composite_sha256"] &&
      l.data["release_sha256"] === data["release_sha256"] && l.data["reverse"] === false && l.data["ok"] === false &&
      isDeepStrictEqual(l.data["observations"], data["observations"]) &&
      isDeepStrictEqual(l.data["order"], data["order"]) && isDeepStrictEqual(l.data["moved"], moved.slice(0, i)));
}

/** Every member, including an unchanged one, has to be at the exact tested point.
 * During a provider write the current member has its own reservation and site guard.
 * Everyone else must still have the expected owner, setup and healthy installation. */
function phaseHold(a: Ask, walk: Walk, env: NodeJS.ProcessEnv, count: number, own: ReadonlyMap<string, string>, reserved?: string): string | null {
  if (!walk.phases) return null;
  const failure = "The local services must match the signed starting versions and every tested step. Review the deployments before continuing.";
  try {
    const due = walk.phases.path[count]?.commits;
    if (!due || count > walk.statement.steps.length) return failure;
    for (const m of walk.statement.workspace!.members) {
      if (reserved === m.key) continue;
      const initial = walk.phases.initial.get(m.key)!;
      const p = programPlace(initial.repoDir, env, walk), lines = moveJournal(p.recordDir, a.target, true);
      if (!lines || initial.recordDir !== p.recordDir || !isDeepStrictEqual(initial.policy, p.policy) ||
          !rehearsalTarget(p, a.target, true)) return failure;
      p.lines = lines;
      const { now, matches } = heldAt(p, a);
      const owner = own.get(m.key) ?? heldAt(initial, a).now?.deploy;
      if (!owner || !matches || !now || now.deploy !== owner || now.commit !== due[m.id] || !now.healthy ||
          now.state !== "live" || !now.rehearsal || !rehearsalMatches(p, a, now)) return `${m.id}: ${failure}`;
    }
    return null;
  } catch { return failure; }
}

/** The latest serving build alone cannot distinguish a stopped reversal from
 * someone independently moving the same commit. Verify every signed prefix of
 * this attempt up to the requested child, including its empty reservation. */
function reversePrefix(journal: readonly ReadLine[], a: Ask, walk: Walk, child: ReadLine, step: number): boolean {
  const lines = journal.filter((l) => l.id === child.data["program_move"]);
  const order = [...walk.statement.rollback_order], at = order.length - step - 1;
  let prior: unknown[] = [], found = false;
  if (!lines.length || !Number.isSafeInteger(lines[0]!.data["pid"])) return false;
  for (const [i, l] of lines.entries()) {
    const d = l.data, back = d["rolled_back"];
    if (!l.trusted || l.kind !== "program" || l.target !== a.target || l.environment !== a.environment ||
        l.by !== lines[0]!.by || l.commit !== null || d["program"] !== a.program || d["reverse"] !== true ||
        d["composite_sha256"] !== walk.workspace!.digest || d["release_sha256"] !== walk.merged?.release || d["rehearsal"] !== true || !isDeepStrictEqual(d["order"], order) ||
        !isDeepStrictEqual(d["moved"], []) || !Array.isArray(back) || back.length > order.length) return false;
    if (d["end"] !== "started") {
      if (i !== lines.length - 1 || d["ok"] !== false || !isDeepStrictEqual(back, prior)) return false;
      break;
    }
    if (d["pid"] !== lines[0]!.data["pid"] || d["ok"] !== false || (i === 0 && back.length !== 0) ||
        (i > 0 && back.length <= prior.length) || !isDeepStrictEqual(back.slice(0, prior.length), prior)) return false;
    for (let k = prior.length; k < back.length; k++) {
      const r = back[k];
      if (r.step !== order[k]) return false;
      if (k !== back.length - 1 && (prior.length !== 0 || r.end !== "not there" || r.ship !== null)) return false;
      if (k === at && r.ship === child.id && r.end === "rolled back") found = true;
    }
    prior = back;
  }
  return found;
}

/** A completed preview may no longer serve the expansion. Prove it was actually
 * installed before retirement by following the parent and every signed child.
 * A retry may rely on an exact suffix of this program's reversals, never a redeploy. */
function phaseRun(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv, count = walk.statement.steps.length, action?: ParentMove | "reverse") {
  const writing = action === "reverse" ? undefined : action;
  if (!walk.phases) return null;
  try {
    const parent = runsOf(home, a, walk, env).at(-1), journal = moveJournal(programRecord(home, env, walk), a.target, true);
    const order = programSteps(walk);
    const steps = writing ? order.slice(0, count) : order;
    const rows = parent?.data["moved"];
    if (!journal || !parent || (writing ? parent.id !== writing.id || !writing.owned() : !completeHandoff(journal, parent, action === "reverse" && !!walk.merged)) ||
        !isDeepStrictEqual(parent.data["order"], walk.statement.steps.map((s) => s.name)) ||
        !Array.isArray(rows) || rows.length !== steps.length || new Set(rows.map((r) => r.ship)).size !== steps.length) return null;
    const own = new Map<string, string>();
    for (const m of walk.statement.workspace!.members) {
      const idx = steps.flatMap((s, i) => repoOf(s) === m.key ? [i] : []);
      if (!idx.length) continue;
      const p = placeIn(steps[idx[0]!]!, a, walk, env), setup = rehearsalTarget(p, a.target, true);
      const lines = moveJournal(p.recordDir, a.target, true);
      if (!lines || !setup) return null;
      const moves = settled(lines).filter((l) => isMove(l) && l.target === a.target && l.environment === a.environment);
      const first = moves.findIndex((l) => l.id === rows[idx[0]!].ship);
      const previous = moves[first - 1], was = previous && nowOf(previous);
      if (!previous || !was?.healthy || was.state !== "live" || was.commit !== m.base || previous.data["target_sha256"] !== setup) return null;
      let cursor = first;
      for (const i of idx) {
        const s = steps[i]!, row = rows[i], child = moves[cursor++], state = child && nowOf(child);
        p.phaseBuild = walk.phases.builds.get(s.name)!;
        if (!child || child.kind !== "deploy" || row.step !== s.name || row.end !== "accepted" || row.ship !== child.id ||
            child.commit !== s.head || child.data["verified"] !== true || child.data["target_sha256"] !== setup ||
            child.data["program_move"] !== parent.id || state?.commit !== s.head || !state.healthy || state.state !== "live" ||
            !completeHandoff(lines, child) || !installedInRehearsal(p, a, child)) return null;
        own.set(m.key, child.id);
      }
      for (const i of idx.reverse().filter((i) => i >= count)) {
        const back = moves[cursor++], state = back && nowOf(back);
        if (!back || back.kind !== "rollback" || back.commit !== steps[i]!.head || back.data["target_sha256"] !== setup ||
            back.data["end"] !== "rolled back" || !state?.healthy || state.state !== "live" || state.commit !== walk.phases.path[i]!.commits[m.id] ||
            back.data["rolled_back_deploy"] !== own.get(m.key) || !completeHandoff(lines, back) ||
            !installedInRehearsal(p, a, back) || !reversePrefix(journal, a, walk, back, i)) return null;
        own.set(m.key, back.id);
      }
      if (cursor !== moves.length) return null;
    }
    return phaseHold(a, walk, env, count, own) === null ? { parent, rows, own } : null;
  } catch { return null; }
}

/** Individual healthy commits can come from unrelated deployments. Require one complete signed rehearsal or rollout, still in place. */
function promotionHold(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): string | null {
  if (!walk.workspace || a.environment === "preview") return null;
  const before: Ask = { ...a, environment: a.environment === "staging" ? "preview" : "staging" };
  const reason = `Deploy this exact signed workspace to ${before.environment} first and verify all its services there.`;
  if (walk.phases) {
    const prior = phaseRun(home, before, walk, env);
    if (!prior || (walk.merged && typeof activeProgram(home, before, walk, env, reason) === "string")) return reason;
    // A later preview of the same commits must not inherit an earlier health check.
    walk.phases.previous ??= prior.parent;
    if (!isDeepStrictEqual(walk.phases.previous, prior.parent)) return reason;
    return null;
  }
  const found = activeProgram(home, before, walk, env, reason);
  return typeof found === "string" ? found : null;
}

/** The caller that passed during expansion can break when the old interface
 * disappears. Probe the whole signed set, including unchanged members. Only
 * use pinned loopback locations, never a URL supplied by a health response. */
async function checkPhaseHealth(a: Ask, walk: Walk, env: NodeJS.ProcessEnv, count: number, own: ReadonlyMap<string, string>, sampleAll = false): Promise<string | null> {
  const phases = walk.phases;
  if (!phases || walk.review) return null;
  if (!walk.rehearsal || (a.environment === "production" && !phases.ordinary)) return REHEARSAL_CHANGED;
  const guard = () => walk.workspace!.hold() ?? phaseHold(a, walk, env, count, own);
  const issue = guard();
  if (issue) return issue;
  let failure: string | null = null;
  for (const m of walk.statement.workspace!.members) {
    const p = phases.initial.get(m.key)!;
    const t = p.policy.targets.find(t => t.name === a.target);
    const deploy = own.get(m.key) ?? heldAt(p, a).now?.deploy;
    const commit = phases.path[count]?.commits[m.id];
    if (!deploy || !commit || !t || !rehearsalTarget(p, a.target, true)) return REHEARSAL_CHANGED;
    const h = await probeHealth(healthUrl(t, t.url![a.environment]!), env);
    if (h.status === "unchecked") return REHEARSAL_CHANGED;
    const row: PhaseHealth = { environment: a.environment, service: m.id, commit, deploy,
      status: h.status, http: h.http, attempts: h.attempts, at: new Date().toISOString() };
    (phases.health ??= []).push(row);
    // A restored base does not promise the new feature. Unchanged receivers
    // still take part in the combined health check.
    const observe = count > 0 && walk.merged?.customers.get(m.key);
    if (observe && h.status === "healthy") {
      row.customer = await observe(t.url![a.environment]!, () => !phaseHold(a, walk, env, count, own));
      if (row.customer.status !== "passed") {
        const problem = row.customer.status === "failed" ? "returned a different result" : "could not be confirmed";
        failure ??= `${m.id} customer examples ${problem} in ${a.environment}. Check the running services together.`;
        if (!sampleAll) return guard() ?? failure;
      }
    }
    if (h.status !== "healthy") {
      failure ??= `${m.id} ${h.note} during the combined ${a.environment} health check. Check the services together.`;
      if (!sampleAll) return failure;
    }
  }
  return guard() ?? failure;
}

interface MonitorAsk extends Ask { move: string; samples: number; interval_s: number; auto_rollback: boolean }
interface MonitorResult {
  ok: boolean; state: "healthy" | "degraded" | "held" | "rolled_back" | "recovery_failed";
  move: string; samples: number; why: string; check?: string; phase_health?: PhaseHealth[]; reconciliation?: Observation[]; rollback?: ProgramMove;
}

// Reopen only the local workers named by this signed release. No builder, promotion
// handle or remote adapter is available to the observer.
async function reopenMonitor(home: string, a: MonitorAsk, env: NodeJS.ProcessEnv, walk: Walk, root: string, release: string): Promise<Walk | null> {
  if (!walk.workspace || env["LOKI_TRACE_ENDPOINT"] || env["LOKI_OTEL_ENDPOINT"]) return null;
  try {
    const folder = join(root, "merged-rehearsal");
    const load = (suffix: string) => {
      const file = join(folder, release + suffix);
      if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error("Missing local evidence.");
      return readFileSync(file);
    };
    const raw = load(".json"), doc = JSON.parse(raw.toString("utf8"));
    if (sha256(raw) !== release || signedRecordProblem(doc, "merged rehearsal") || doc.schema !== "loki.merged-rehearsal/1" ||
        doc.target !== a.target || doc.composite_sha256 !== a.composite_sha256) return null;
    const bytes = load(".workers");
    if (sha256(bytes) !== doc.workers_sha256) return null;
    const saved = JSON.parse(bytes.toString("utf8")) as { pin: ProgramPull["pin"]; dir: string }[];
    if (!Array.isArray(saved) || saved.length !== walk.statement.steps.length) return null;
    const { standInForge } = await import("../integrations/git_plain.ts");
    const { localRehearsalHost } = await import("./deliver_local.ts");
    const { deliverState } = await import("./merge_policy.ts");
    const { stopMarkerPath } = await import("../commands/control.ts");
    const entries = walk.statement.steps.map(s => {
      const { pin, dir } = saved.find(e => e.pin.name === s.name)!;
      const parent = dirname(pin.origin), sourceDir = walk.dirs.get(s.name), run = walk.runs.get(s.name);
      if (!sourceDir || !run || !s.branch || !s.base || !isAbsolute(dir) || realpathSync(dir) !== dir ||
          !isAbsolute(pin.origin) || realpathSync(pin.origin) !== pin.origin || join(parent, "remote.git") !== pin.origin ||
          !lstatSync(join(parent, "forge.json")).isFile() || !lstatSync(shipFile(recordDir(repoId(dir), env))).isFile())
        throw new Error("Missing local worker.");
      return { sourceDir, workerDir: dir, forge: standInForge(parent, true), pin, branch: s.branch, base: s.base, head: s.head, run };
    });
    const host = localRehearsalHost(entries, env);
    const current = () => !existsSync(stopMarkerPath(env)) && sha256(load(".workers")) === doc.workers_sha256 &&
      entries.every(e => {
        const state = deliverState(e.workerDir, env);
        return state.on && !state.targets.length;
      });
    if (host.snapshot() !== doc.host_sha256 || !current()) return null;
    const restored = await mergedEvidence(home, a, { ...host, monitor: release, current }, env);
    return restored.ok && "watching" in restored ? restored.watching ?? null : null;
  } catch { return null; }
}

/** Observe a completed rehearsal, never deploy a missing one. Authority lasts only for
 * this invocation and this move. A new invocation starts with no failure history. */
export async function monitorProgram(home: string, ask: MonitorAsk, env: NodeJS.ProcessEnv = process.env): Promise<MonitorResult> {
  env = { ...env, LOKI_RECORD_LOOKUP: "0", LOKI_CONTROL: "0", LOKI_JUDGE: "off" };
  const a = { ...ask, require_workspace_digest: true };
  let samples = 0;
  const held = (why: string): MonitorResult => ({ ok: false, state: "held", move: a.move, samples, why });
  if (sessionProblem(env) || typeof a.by !== "string" || !a.by || personOf(a.by, env) !== a.by)
    return held("Monitoring requires a named operator outside an agent session.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(a.program) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.target) ||
      !["preview", "staging"].includes(a.environment) || !/^[a-f0-9]{64}$/.test(a.composite_sha256 ?? "") ||
      !/^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(a.move) || typeof a.auto_rollback !== "boolean" ||
      !Number.isInteger(a.samples) || a.samples < 1 || a.samples > 120 || !Number.isInteger(a.interval_s) ||
      a.interval_s < 1 || a.interval_s > 3600 || (a.auto_rollback && a.samples < 2))
    return held("Use an exact rehearsal move and digest, 1 to 120 samples and an interval of 1 to 3600 seconds. Recovery needs at least two samples.");
  const { stopMarkerPath } = await import("../commands/control.ts");
  const stopped = () => existsSync(stopMarkerPath(env));
  if (stopped()) return held("Monitoring is stopped on this machine.");
  const root = recordDir(repoId(home), env);
  const lines = moveJournal(root, a.target, true);
  const owner = lines && completed(lines, a.move);
  if (!owner || owner.kind !== "program" || owner.environment !== a.environment || owner.target !== a.target ||
      owner.data["program"] !== a.program || owner.data["composite_sha256"] !== a.composite_sha256 ||
      owner.data["ok"] !== true || owner.data["reverse"] !== false || owner.data["rehearsal"] !== true ||
      lines!.findLast(l => l.kind === "program" && l.target === a.target && l.environment === a.environment)?.id !== a.move)
    return held(REHEARSAL_CHANGED);
  const release = owner.data["release_sha256"];
  let walk = await readProgramBuilds(home, a, env);
  if (!walk.statement || walk.refused.length) return held(walk.refused[0] ?? REHEARSAL_CHANGED);
  if (release !== undefined) {
    if (typeof release !== "string" || !/^[a-f0-9]{64}$/.test(release)) return held(REHEARSAL_CHANGED);
    const restored = await reopenMonitor(home, a, env, walk, root, release);
    if (!restored) return held("The signed merge, local worker permissions or release files could not be confirmed.");
    walk = restored;
  }
  checkMode(home, a, walk, env);
  const phases = walk.phases;
  if (walk.refused.length || !phases || !walk.workspace)
    return held("Monitoring requires a signed local compatibility rehearsal.");
  if (phases.maxAge && (!phases.outcomePolicy || a.auto_rollback))
    return held("Monitoring application effects requires signed outcome reports and does not allow automatic rollback.");
  const members = walk.statement.workspace!.members;
  const final = phases.path[programSteps(walk).length]!.commits;
  const start = phaseRun(home, a, walk, env);
  if (!start || start.parent.id !== a.move) return held(REHEARSAL_CHANGED);
  const baseline = start.parent.data["phase_health"];
  const previous = Array.isArray(baseline) ? baseline.filter(h => h?.environment === a.environment) : [];
  if (previous.length !== members.length || members.some((m, i) => {
    const h = previous[i], deploy = start.own.get(m.key) ?? heldAt(phases.initial.get(m.key)!, a).now?.deploy;
    return !deploy || h.service !== m.id || h.deploy !== deploy || h.commit !== final[m.id] ||
      (walk.merged?.customers.has(m.key) && h.customer?.status !== "passed") ||
      h.status !== "healthy" || !Number.isInteger(h.http) || h.http < 200 || h.http >= 300;
  })) return held("A complete signed health check for these service versions is required.");

  const same = (lines: readonly ReadLine[] | null): boolean => {
    if (!lines || stopped() || walk.workspace!.hold() ||
        (walk.merged && typeof activeProgram(home, a, walk, env, REHEARSAL_CHANGED) === "string") ||
        !isDeepStrictEqual(start.parent,
        lines.findLast(l => l.kind === "program" && l.target === a.target && l.environment === a.environment))) return false;
    const now = phaseRun(home, a, walk, env);
    return !!now && isDeepStrictEqual(now.parent, start.parent) && isDeepStrictEqual(now.own, start.own);
  };
  // One request per member per sample. Network retries must never count as separate observations.
  const probeEnv = { ...env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "1", LOKI_DEPLOY_HEALTH_INTERVAL: "0" };
  const run = newShipId(new Date());
  let last: ReadLine | undefined, failed: PhaseHealth | undefined;
  for (let i = 1; ; i++) {
    if (i > 1) await new Promise(resolve => setTimeout(resolve, a.interval_s * 1000));
    if (!same(moveJournal(root, a.target, true))) return held(REHEARSAL_CHANGED);
    phases.health = [];
    const issue = await checkPhaseHealth(a, walk, probeEnv, walk.statement.steps.length, start.own, true);
    samples++;
    const checks: PhaseHealth[] = phases.health;
    const unknown = checks.some(h => h.customer?.status === "unknown");
    const bad = checks.filter(h => h.status !== "healthy" || h.customer?.status === "failed");
    const only = bad.length === 1 ? bad[0] : undefined;
    const fault = !unknown && only && only.http !== null && only.http >= 500 && only.http < 600 &&
      members.some(m => m.id === only.service && m.head !== m.base) ? only : undefined;
    // A paused process cannot use old responses as fresh permission to reverse a move.
    const gap = fault && failed ? Date.parse(fault.at) - Date.parse(failed.at) : 0;
    const consecutive = a.auto_rollback && fault && failed && last && fault.service === failed.service &&
      fault.commit === failed.commit && fault.deploy === failed.deploy && gap > 0 && gap <= (a.interval_s + 60) * 1000;
    const recent = (lines: ReadLine[]) => lines.filter(l => l.kind === "program_check" && l.data["move"] === a.move);
    const sample = withGate(shipFile(root) + ".gate", () => {
      const lines = moveJournal(root, a.target, true);
      if (!lines || !same(lines)) return null;
      const observation = phases.outcomePolicy ? effectsAt(home, a, walk, env) : null;
      if (phases.outcomePolicy && (!observation?.outcome_pinned || observation.move_id !== a.move)) return null;
      const stale = !!last && !isDeepStrictEqual(recent(lines).at(-1), last);
      const invalid = stale || checks.length !== members.length || (!!issue && !bad.length && !unknown);
      const now = new Date();
      // Report verification may itself span the end of a short validity window.
      if (observation?.observed_at) {
        const age = now.getTime() - Date.parse(observation.observed_at);
        if (age < 0 || age >= observation.max_age_s * 1000) return null;
      }
      const state = invalid || unknown || observation?.state === "waiting" ? "held" :
        bad.length || observation?.state === "outstanding" ? "degraded" : "healthy";
      const row = { ...appendShip(root, { id: newShipId(now), kind: "program_check", at: now.toISOString(),
        commit: null, target: a.target, environment: a.environment, by: a.by, data: {
          program: a.program, composite_sha256: a.composite_sha256, rehearsal: true, move: a.move, state,
          ...(walk.merged ? { release_sha256: walk.merged.release } : {}),
          monitor: run, sample: i, samples: a.samples, interval_s: a.interval_s, auto_rollback: a.auto_rollback,
          phase_health: checks, ...(observation ? { observations: [observation] } : {}), ...actOfProgram(a, walk, env) } }), trusted: true };
      return { row, invalid, state, observation } as const;
    });
    if (!sample || sample.invalid) return held("Monitoring stopped because ownership, evidence or the active observer changed.");
    const { row, state, observation } = sample;
    const detail = { move: a.move, samples, check: row.id, phase_health: checks, ...(observation ? { reconciliation: [observation] } : {}) };
    if (consecutive && last && fault) {
      const pair = [last, row];
      // The reservation is the authority boundary. Recheck the signed pair and the
      // entire original move there, including deployments of retired builds.
      const monitor = { id: row.id, current: (lines: ReadLine[]) => {
        if (!same(lines) || !isDeepStrictEqual(recent(lines).slice(-2), pair)) return false;
        const age = Date.now() - Date.parse(fault.at);
        return age >= 0 && age <= 60_000;
      } };
      phases.health = undefined;
      const rollback = await reverse(home, { ...a, reason: fault.service + " returned repeated server errors during monitoring" }, env, walk, monitor);
      if (!rollback.move_id) return held(rollback.refused[0] ?? REHEARSAL_CHANGED);
      return { ...detail, ok: false, state: rollback.ok ? "rolled_back" : "recovery_failed", rollback,
        why: rollback.ok ? "Repeated server errors. The rehearsal returned to its previous versions and all services answered." :
          "Repeated server errors. Check the service history because recovery could not be confirmed." };
    }
    if (i === a.samples) return { ...detail, ok: state === "healthy", state,
      why: issue ?? observation?.reason ?? "Every service answered on the last check of the monitored rehearsal." };
    last = row;
    failed = fault;
  }
}

/** A completed move may be reused, but its old health answers may not. */
async function recheckServing(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv, parent: ReadLine): Promise<string | null> {
  const before = phaseRun(home, a, walk, env);
  if (!before || !isDeepStrictEqual(before.parent, parent)) return REHEARSAL_CHANGED;
  const issue = await checkPhaseHealth(a, walk, env, walk.statement.steps.length, before.own);
  if (issue) return issue;
  return isDeepStrictEqual(phaseRun(home, a, walk, env)?.parent, parent) ? null : REHEARSAL_CHANGED;
}

/** A promotion and a retry need the same proof of the active deployment.
 * Reusing children under a new coordinator ID would break their signed links. */
function activeProgram(home: string, before: Ask, walk: Walk, env: NodeJS.ProcessEnv, reason: string) {
  try {
    const parent = runsOf(home, before, walk, env).findLast((l) => l.data["ok"] === true), rows = parent?.data["moved"];
    if (!parent) return reason;
    if (walk.merged) {
      const journal = moveJournal(programRecord(home, env, walk), before.target, true);
      if (!journal || !completeHandoff(journal, parent) ||
          journal.findLast((l) => l.kind === "program" && l.target === before.target && l.environment === before.environment)?.id !== parent.id ||
          !isDeepStrictEqual(parent.data["order"], walk.merged.steps.map(s => s.name))) return reason;
    }
    if (!Array.isArray(rows) || rows.length !== walk.statement.steps.length) return reason;
    for (const [i, step] of programSteps(walk).entries()) {
      const p = placeIn(step, before, walk, env), { now, matches } = heldAt(p, before);
      if (!matches || now?.state !== "live" || !now.healthy || now.commit !== step.head || rows[i]?.step !== step.name ||
          rows[i].end !== "accepted" || rows[i].ship !== now.deploy) return reason;
      if (walk.rehearsal || walk.merged) {
        const journal = moveJournal(p.recordDir, before.target, true);
        if (!journal || busyAt(walk, journal, before)) return rehearsalChanged(step);
        if (walk.merged) {
          const child = completed(journal, now.deploy);
          if (!child || child.kind !== "deploy" || child.commit !== step.head || child.data["program_move"] !== parent.id ||
              !completeHandoff(journal, child)) return rehearsalChanged(step);
        }
      }
      if (!rehearsalMatches(p, before, now)) return rehearsalChanged(step);
    }
    return { parent, rows };
  } catch { return reason; }
}

/** A plan authorizes its original target and standing. In this walk only a move of our own may replace that standing. */
function current(s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv, own: ReadonlyMap<string, string>) {
  try {
    const before = walk.places.get(s.name)!, p = placeIn(s, a, walk, env);
    if (p.recordDir !== before.recordDir || JSON.stringify(before.policy) !== JSON.stringify(p.policy) ||
        (walk.rehearsal && !moveJournal(p.recordDir, a.target, true))) return null;
    const here = heldAt(p, a), expected = own.get(repoOf(s)) ?? heldAt(before, a).now?.deploy;
    return here.now?.deploy === expected ? { ...here, p } : null;
  } catch { return null; }
}

const stale = (s: ProgramStep, walk: Walk): ProgramStepMove => stepMove(s, walk, "refused", { say: ["The target or deployment changed since the program was checked. Review the current environment."] });

/** Check both commit and deployment identity again immediately before a reversal. rollBack repeats the comparison under its gate. */
async function undo(s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv, own: Map<string, string>, parent: ParentMove, reason: string): Promise<ProgramStepMove> {
  const here = current(s, a, walk, env, own);
  if (!here?.matches || here.now?.commit !== s.head || (walk.workspace && !rehearsalMatches(here.p, a, here.now)) || (walk.merged && walk.workspace?.hold())) return stale(s, walk);
  if (walk.phases) {
    const i = programSteps(walk).indexOf(s), m = walk.statement.workspace!.members.find((x) => x.key === repoOf(s))!;
    const target = here.p.policy.targets.find((t) => t.name === a.target)!;
    const valid = (skip?: string) => !walk.workspace!.hold() && !phaseHold(a, walk, env, i + 1, own, skip);
    if (!valid() || goesBackTo(here.lines, target, a.environment) !== walk.phases.path[i]!.commits[m.id]) return stale(s, walk);
    const build = walk.phases.builds.get(s.name)!;
    if (walk.phases.ordinary && !walk.phases.maxAge) here.p.expectedBuild = build;
    else here.p.phaseBuild = build;
    here.p.rehearsalParent = () => parent.owned() && valid(m.key);
  } else if (walk.rehearsal) here.p.rehearsalParent = parent.owned;
  const r = await rollBack(here.p, { target: a.target, environment: a.environment, by: a.by, program_move: parent.id, reason: `program ${a.program}: ${reason}` });
  if (r.id && r.end === "rolled back") own.set(repoOf(s), r.id);
  return stepMove(s, walk, r.refused.length ? "refused" : r.end ?? "failed", { id: r.id, say: [...r.refused, ...r.say] });
}

/** A reversal releases each target's lock before moving on. The earlier restored versions must still be the ones we left healthy. */
function restoredTogether(a: Ask, walk: Walk, env: NodeJS.ProcessEnv, own: Map<string, string>, restored: Map<string, ProgramStep>, step?: ProgramStep): boolean {
  if (step) restored.set(repoOf(step), step);
  if (step && walk.phases) {
    const issue = phaseHold(a, walk, env, programSteps(walk).indexOf(step), own);
    if (issue) { walk.refused.push(issue); return false; }
  }
  for (const s of restored.values()) {
    const here = current(s, a, walk, env, own);
    if (!own.has(repoOf(s)) || !here?.matches || !here.now?.commit || here.now.commit === s.head || here.now.state !== "live" || !here.now.healthy || (walk.workspace && !rehearsalMatches(here.p, a, here.now))) {
      walk.refused.push(`${words(s)}: the restored deployment changed or its health could not be confirmed. Review all services before continuing.`);
      return false;
    }
  }
  return true;
}

/** A local preview can stop after the provider write but before its first probe returns.
 * Only the same non-workspace program may replace its own unfinished step, never count it as complete. */
function interruptedPreview(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv) {
  if (walk.workspace || walk.review) return null;
  return previewStart(home, a, walk, env);
}

/** Only the retry path probes the worker. A read-only review can show identity but never authorize a retry. */
function previewStart(home: string, a: Ask, walk: Walk, env: NodeJS.ProcessEnv) {
  if (!walk.rehearsal || !walk.digest || a.environment !== "preview") return null;
  const journal = moveJournal(programRecord(home, env, walk), a.target, true), steps = walk.statement.steps;
  if (!journal) return null;
  const parent = journal.findLast((l) => l.kind === "program" && l.target === a.target && l.environment === a.environment);
  const done = parent?.data["moved"], pid = parent?.data["pid"];
  if (!parent || !Array.isArray(done) || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || (!walk.review && alive(pid)) ||
      parent.data["program"] !== a.program || !sameStatement(parent, walk) || parent.data["reverse"] !== false ||
      !isDeepStrictEqual(parent.data["order"], steps.map((x) => x.name)) || !isDeepStrictEqual(parent.data["rolled_back"], [])) return null;
  const rows = journal.filter((l) => l.id === parent.id);
  if (rows.length !== done.length + 1 || !rows.every((l, i) => l.trusted && l.kind === "program" && l.data["pid"] === pid &&
      l.data["rehearsal"] === true && l.data["end"] === "started" && isDeepStrictEqual(l.data["moved"], done.slice(0, i)))) return null;
  const s = steps[done.length], p = s && walk.places.get(s.name), last = p?.lines.at(-1);
  const t = p?.policy.targets.find((x) => x.name === a.target);
  if (!s || !p || !last || !last.trusted || last.kind !== "deploy" || last.commit !== s.head || last.target !== a.target || last.environment !== "preview" ||
      t?.provider !== "rehearsal" || t.database || t.preview_writes || last.data["target_sha256"] !== yesTo(t).setup ||
      last.data["program_move"] !== parent.id || last.data["pid"] !== pid || last.data["data"] !== null || last.data["end"] !== "started" ||
      last.data["rehearsal"] !== true || last.data["provider"] !== "rehearsal" || !ID.test(last.id) ||
      p.lines.filter((l) => l.id === last.id).length !== 1 || existsSync(join(p.recordDir, "deploys", last.id + ".json")) ||
      journal.slice(journal.indexOf(parent) + 1).some((l) => l.id !== last.id)) return null;
  if (!isDeepStrictEqual(moveJournal(p.recordDir, a.target, true), p.lines)) return null;
  for (const [i, row] of done.entries()) {
    const previous = steps[i]!, at = walk.places.get(previous.name);
    if (!at || row?.step !== previous.name || row.end !== "accepted") return null;
    const here = heldAt(at, a);
    if (!here.matches || here.now?.deploy !== row.ship || here.now?.commit !== previous.head || !here.now?.healthy ||
        here.now.state !== "live" || !rehearsalMatches(at, a, here.now)) return null;
  }
  return { step: s.name, id: last.id };
}

// Verification normally repairs permissions on an existing default key. A review must never do so.
function keyProblem(): string | null {
  if (process.env["LOKI_RECEIPT_SIGNING_KEY"]?.trim()) return null;
  const given = process.env["LOKI_RECEIPT_SIGNING_KEY_FILE"]?.trim();
  const file = given || join(process.env["HOME"] || homedir(), ".loki", "keys", RECEIPT_SIGNER_BASENAME);
  const why = "Check the receipt key permissions before reviewing. Use a private regular file (0600) and a private key directory (0700).";
  try {
    const key = lstatSync(file);
    if (!key.isFile() || key.mode & 0o077) return why;
    if (!given) {
      const dir = lstatSync(dirname(file));
      if (!dir.isDirectory() || dir.mode & 0o077) return why;
    }
  } catch (e) {
    // A retired public key may still verify the statement.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return why;
  }
  return null;
}

const printable = (value: string) => redactSecrets(String(value).replace(UNSAFE_TERMINAL_CHARS_RE, " ").replace(/https?:\/\/\S+/ig, "[address]"));

/** Read evidence up to the first reservation. No host observations or authority to move, even when every local check passes. */
export async function planProgram(home: string, request: Omit<Ask, "by">, env: NodeJS.ProcessEnv) {
  const a = { ...request, by: "local review" };
  const review: Review = { target: a.target, inspected: new Map() };
  const refused: string[] = [];
  const checked: string[] = [];
  const unchecked = ["Host pull requests, reviews and merge status", "Live service health, credentials and provider calls",
    "Deployment locks, new checks, database changes and rollback execution",
    "Pending messages and customer actions already taken. Check for delayed or duplicate deliveries before retrying."];
  let walk: Walk | undefined, pending: ReturnType<typeof previewStart> = null;
  try {
    const issue = keyProblem();
    if (issue) refused.push(issue);
    else walk = await readProgramBuilds(home, a, env, review);
    if (walk?.statement) {
      const c = walk.statement;
      checked.push("Local signature, signed step order and referenced receipt hashes");
      if (review.outcome !== "VERIFIED" || c.verdict !== "VERIFIED") {
        refused.push("The program has no current VERIFIED outcome.", ...programHolds(c));
      }
      if (!isDeepStrictEqual(c.rollback_order, c.steps.map(s => s.name).reverse()))
        refused.push("The signed rollback order does not reverse delivery.");
      if (walk.workspace) checked.push("Workspace configuration, joint evidence and local branch tips");
      if (!walk.refused.length) {
        const journal = moveJournal(programRecord(home, env, walk), a.target, true);
        const unfinished = journal && busyAt(walk, journal, a);
        if (!journal || unfinished) refused.push("The parent deployment journal is incomplete, untrusted or has unfinished work.");
        const result = await checkForward(home, a, env, walk);
        if (unfinished) pending = previewStart(home, a, walk, env);
        if (("ok" in result && result.ok) || walk.phases?.complete) checked.push("The complete signed sequence already appears in the local rehearsal history.");
        else if (review.inspected.size !== c.steps.length) refused.push("Some steps could not be checked against the current target.");
        if (review.inspected.size) checked.push("For inspected steps, local deploy policy, commit, recorded approvals, prerequisites and migration plan");
        if (!walk.rehearsal) refused.push("Current provider state needs a separate live check.");
        else for (const [name, got] of review.inspected) {
          const t = got.target;
          if (!t) continue;
          let loopback = false;
          try {
            const url = new URL(healthUrl(t, t.url?.[a.environment] ?? null)!);
            loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "0";
          } catch { /* A missing or invalid probe leaves health unknown. */ }
          if (!simpleRehearsal(t, !!walk.phases) || !loopback) refused.push(`${name}: local review only covers a loopback rehearsal without other integrations.`);
        }
      }
    }
  } catch { refused.push("The local statement, checkouts, deployment records or policies could not be checked."); }
  if (a.environment === "production") {
    unchecked.push("Production model review");
    refused.push("Production needs a fresh review at execution.");
  }
  if (walk) refused.push(...walk.refused);
  const c = walk?.statement, ws = c?.workspace;
  const steps = (c?.steps ?? []).map(s => {
    const got = review.inspected.get(s.name), p = walk?.places.get(s.name);
    const t = p?.policy.targets.find(x => x.name === a.target);
    const current = p && heldAt(p, a);
    const now = current?.now;
    const pointer = p && now?.state === "unknown" && now.commit === s.head && pending?.step === s.name && pending.id === now.deploy
      ? startPointerMatches(p, a, pending.id, s.head) ? "matches_unconfirmed_start" : "different_or_unreadable" : null;
    const service = ws?.members.find(m => m.key === repoOf(s))?.id;
    return { step: printable(s.name), service: service ? printable(service) : null, branch: printable(s.branch),
      commit: s.head, label: s.label, owners: s.owners.map(printable),
      proofs: s.proofs.map(r => ({ phase: r.phase, receipt_sha256: r.receipt_sha256, verdict: r.verdict })),
      checked: !!got, provider: t?.provider ?? null, target_sha256: t ? yesTo(t).setup : null,
      recorded: now ? { commit: now.commit, deployment: now.state === "unknown" ? null : now.deploy, state: now.state,
        healthy: now.state !== "unknown" && now.healthy, matching_setup: current.matches, pointer } : null,
      build_receipt_sha256: got?.receipt?.sha256 ?? null, approval_by: got?.yes?.by ? printable(got.yes.by) : null,
      holds: got?.holds.map(h => ({ class: h.class, approvers: h.approvers.map(printable), approved_by: h.approved_by && printable(h.approved_by) })) ?? [],
      next: got?.next ?? null, refused: got?.refused.map(printable) ?? [] };
  });
  const ok = refused.length === 0 && !!c && steps.length > 0;
  if (walk?.phases?.observations) {
    unchecked[unchecked.length - 1] = "The application report is operator controlled. Loki cannot independently confirm external effects.";
    for (const o of walk.phases.observations) if (o.state === "observed_clear") checked.push(o.environment + ": " + o.reason);
  }
  return { mode: "local_review", ok, authorized: false, ...(walk?.phases?.observations ? { reconciliation: walk.phases.observations } : {}), program: a.program, target: a.target, environment: a.environment,
    prerequisite: NEEDS[a.environment], rehearsal: walk?.rehearsal ?? null, composite_sha256: walk?.digest ?? null,
    signed_verdict: c?.verdict ?? null, outcome: review.outcome ?? null, workspace: ws ? { name: printable(ws.name), revision: ws.revision,
      compatibility_sha256: ws.compatibility?.path_sha256 ?? null } : null, order: steps.map(s => s.step),
    rollback_order: c?.rollback_order.map(printable) ?? [], steps, checked, unchecked, refused: [...new Set(refused.map(printable))] };
}

/** Moves every step to the environment in the order of the statement; a step whose build is live there already is left as it is. The first step that does not end
 *  accepted stops the walk. With its new build there, or perhaps there, the steps before it stay; else they are taken back in reverse. */
export async function deployProgram(homeDir: string, a: Ask, env: NodeJS.ProcessEnv = process.env): Promise<ProgramMove> {
  return forward(homeDir, a, env, await readProgramBuilds(homeDir, a, env));
}
async function checkForward(homeDir: string, a: Ask, env: NodeJS.ProcessEnv, walk: Walk) {
  if (!walk.statement) return result(a, walk, { ok: false });
  const steps = programSteps(walk);
  checkMode(homeDir, a, walk, env);
  const retry = walk.review ? null : interruptedPreview(homeDir, a, walk, env);
  if (!walk.workspace && !walk.review && !retry && !walk.refused.length) {
    const last = runsOf(homeDir, a, walk, env).at(-1);
    if (last?.data["end"] === "started" && last.data["checkouts_sha256"] === undefined)
      walk.refused.push("An older deployment stopped before all service locations could be verified. Reconcile the unfinished service before retrying.");
  }
  const retryPlace = (s: ProgramStep, p: Place): Place => {
    if (retry?.step === s.name) return { ...p, pendingPreview: retry.id };
    if (walk.phases) {
      const build = walk.phases.builds.get(s.name)!;
      p = walk.phases.ordinary && !walk.phases.maxAge ? { ...p, expectedBuild: build } : { ...p, phaseBuild: build };
    }
    if (walk.phases && a.environment === "staging") {
      const member = walk.statement.workspace!.members.find((m) => m.key === s.name && m.expanded === s.head);
      if (member) return { ...p, phasedPreview: (there, commit) => commit === s.head && there.commit === member.head &&
        phaseRun(homeDir, { ...a, environment: "preview" }, walk, env)?.own.get(member.key) === there.deploy };
    }
    return p;
  };
  const checkPrerequisite = async () => {
    if (!walk.phases || walk.review || a.environment === "preview") return null;
    return walk.phases.previous
      ? recheckServing(homeDir, { ...a, environment: a.environment === "production" ? "staging" : "preview" }, walk, env, walk.phases.previous)
      : REHEARSAL_CHANGED;
  };
  const unchanged = (complete: { parent: ReadLine; rows: readonly { ship: string }[] }) =>
    result(a, walk, { ok: true, move_id: complete.parent.id, moved: steps.map((s, i) =>
      stepMove(s, walk, "accepted", { id: complete.rows[i]!.ship, say: ["This signed sequence is already running."] })) });
  if (walk.phases && !walk.refused.length) {
    const complete = phaseRun(homeDir, a, walk, env);
    if (walk.merged && complete && typeof activeProgram(homeDir, a, walk, env, REHEARSAL_CHANGED) === "string")
      walk.refused.push(REHEARSAL_CHANGED);
    const hold = walk.workspace!.hold() ?? promotionHold(homeDir, a, walk, env) ??
      (complete ? null : phaseHold(a, walk, env, 0, new Map()));
    if (hold) walk.refused.push(hold);
    else if (walk.phases.maxAge) {
      walk.phases.complete = !!complete;
      const seen = observations(homeDir, a, walk, env);
      walk.phases.observations = seen;
      for (const o of seen) if (o.state !== "observed_clear") walk.refused.push(o.environment + ": " + o.reason);
    }
    if (!walk.refused.length && complete && ![...walk.phases.initial.values()].some((p) => busyAt(walk, p.lines, a))) {
      if (walk.review) return unchanged(complete);
      const issue = await checkPrerequisite() ?? await recheckServing(homeDir, a, walk, env, complete.parent) ??
        promotionHold(homeDir, a, walk, env);
      if (issue) walk.refused.push(issue);
      else if (walk.phases.observations && !isDeepStrictEqual(walk.phases.observations, observations(homeDir, a, walk, env)))
        walk.refused.push("The application observation changed during the health checks.");
      else return unchanged(complete);
    }
  }
  if (walk.phases && walk.refused.length) return result(a, walk, { ok: false });
  if (a.environment === "production") for (const why of programHolds(walk.statement)) walk.refused.push(`production needs a VERIFIED program: ${why}`);
  const owners = new Map<string, ReadLine>();
  for (const s of steps) {
    const p = walk.places.get(s.name);
    if (!p) continue;
    const busy = walk.rehearsal && busyAt(walk, p.lines, a);
    if (busy) { walk.refused.push(walk.review ? "An earlier deployment is unfinished. Check the local history." : busyReason(busy)); break; }
    // each build has to be the one that is healthy in the environment before when it moves on, and one place holds one build at a time
    if (!walk.phases && a.environment !== "preview" && steps.some((x) => x !== s && repoOf(x) === repoOf(s))) { walk.refused.push(`${words(s)}: this repository changes in two steps, so past preview move each of them by itself, in the order of the program: loki deploy to ${a.environment} --target ${a.target} --commit ${s.head.slice(0, 12)}`); continue; }
    if (s.label !== "VERIFIED") walk.refused.push(`${words(s)} is not VERIFIED (it is ${s.label}), so it is not deployed`);
    if (!s.head || !commitOf(p.repoDir, s.head)) { walk.refused.push(`${words(s)} has no build to deploy: its head ${s.head ? s.head.slice(0, 12) : "is empty"} is not a commit of its checkout`); continue; }
    const t = p.policy.targets.find((x) => x.name === a.target);
    if (!t) { walk.refused.push(`${words(s)}: no target ${a.target} is set up in its .loki/policies.json`); continue; }
    if (walk.workspace && !rehearsalMatches(p, a, heldAt(p, a).now, false)) { walk.refused.push(rehearsalChanged(s)); continue; }
    try {
      const build = { target: a.target, environment: a.environment, commit: s.head };
      const got = await (walk.review ? inspectBuild : prepare)(retryPlace(s, p), build);
      walk.review?.inspected.set(s.name, got);
      if (t.approvers && got.yes) owners.set(s.name, got.yes);
      for (const why of got.refused) walk.refused.push(`${words(s)}: ${why}`);
    } catch (e) { walk.refused.push(`${words(s)}: ${walk.review ? "the local build or policy could not be checked" : (e as Error).message.split("\n")[0]}`); }
  }
  if (steps.length === 0) walk.refused.push("the statement names no repository to deploy");
  // A member has its own deployment lock. Another operation can replace it while the next member is being checked.
  const own = new Map<string, string>(), confirmed = new Map<string, { step: ProgramStep; commit: string }>();
  const applied: ProgramStep[] = [];
  const ready = (reserved?: string): string | null => {
    for (const s of steps) {
      const p = walk.places.get(s.name);
      const target = p?.policy.targets.find(t => t.name === a.target);
      if (!p || !target || !windowOpen(target)) return `${words(s)}: the change window closed before the program could proceed.`;
      if (!target.approvers && !target.change_windows) continue;
      // A later member may be waiting on a provider. Recheck the entire service
      // set, including earlier members, immediately before its activation.
      try {
        const fresh = productionPolicy(p.repoDir).targets.find(t => t.name === a.target);
        if (!fresh || yesTo(fresh).setup !== yesTo(target).setup || !windowOpen(fresh))
          return `${words(s)}: the target or change window changed during the program.`;
        if (target.approvers) {
          const lines = moveJournal(p.recordDir, a.target, true);
          const yes = lines && yesLine(lines, fresh, a.environment, s.head);
          if (!yes?.by || !target.approvers.includes(yes.by) || !isDeepStrictEqual(yes, owners.get(s.name)))
            return `${words(s)}: the service owner's approval changed during the program.`;
        }
      } catch { return `${words(s)}: the current target and approval could not be verified.`; }
    }
    if (!walk.workspace) return null;
    const hold = walk.workspace.hold() ?? promotionHold(homeDir, a, walk, env);
    if (hold) return hold;
    if (walk.phases) return phaseHold(a, walk, env, applied.length, own, reserved);
    for (const { step, commit } of confirmed.values()) {
      const here = current(step, a, walk, env, own);
      if (!here?.matches || here.now?.commit !== commit || here.now.state !== "live" || !here.now.healthy || !rehearsalMatches(here.p, a, here.now))
        return `${words(step)}: an earlier deployment changed or is no longer healthy. Review the current environment.`;
    }
    return null;
  };
  if (!walk.refused.length) {
    let hold = ready();
    if (!hold && walk.phases && !walk.review && a.environment !== "preview") {
      hold = await checkPrerequisite() ?? ready();
    }
    if (hold) walk.refused.push(hold);
  }
  if (walk.merged && !walk.refused.length && steps.some((s) => heldAt(walk.places.get(s.name)!, a).now?.commit === s.head)) {
    const active = activeProgram(homeDir, a, walk, env, REHEARSAL_CHANGED);
    if (typeof active !== "string") return unchanged(active);
    walk.refused.push(active);
  }
  if (walk.refused.length) return result(a, walk, { ok: false, moved: steps.map((s) => stepMove(s, walk, "refused")) });

  return { steps, own, confirmed, applied, ready, retryPlace };
}

async function forward(homeDir: string, a: Ask, env: NodeJS.ProcessEnv, walk: Walk): Promise<ProgramMove> {
  const checked = await checkForward(homeDir, a, env, walk);
  if ("ok" in checked) return checked;
  const { steps, own, confirmed, applied, ready, retryPlace } = checked;
  const earlier = walk.workspace ? new Set(runsOf(homeDir, a, walk, env).map((l) => l.id)) : null;
  const log = begin(homeDir, a, walk, steps.map((s) => s.name), false, env);
  if (log.busy !== null) { walk.refused.push(log.busy); return result(a, walk, { ok: false, moved: steps.map((s) => stepMove(s, walk, "refused")) }); }
  const moved: ProgramStepMove[] = [];
  const guarded = steps.some(s => {
    const target = walk.places.get(s.name)?.policy.targets.find(t => t.name === a.target);
    return target?.approvers || target?.change_windows;
  });
  let stopped: ProgramStep | null = null, stay = false;
  // A reservation supersedes the destination's previous owner. Check its report
  // only through the first activation. Preview still serves its original deployment
  // throughout staging. Check it on every reservation, activation and completion.
  // Never require business health in the ownership guard, which also protects undo.
  const admitted = (): boolean => {
    const valid = walk.phases?.observations?.every(o => {
      if (o.environment !== a.environment)
        return isDeepStrictEqual(o, effectsAt(homeDir, { ...a, environment: o.environment }, walk, env));
      if (applied.length) return true;
      const refresh = readEffects(resolve(env.HOME || homedir()), o, [], walk.phases?.outcomePolicy);
      return refresh.state === "observed_clear" && refresh.sha256 === o.sha256;
    }) ?? true;
    if (!valid) walk.refused.push("An application observation changed or expired during the move. Review the current boundary again.");
    return valid;
  };
  for (const s of steps) {
    if (stopped) { moved.push(stepMove(s, walk, "not reached")); continue; }
    const here = current(s, a, walk, env, own);
    if (!here) { stopped = s; moved.push(stale(s, walk)); continue; }
    const there = here.now;
    if (!walk.phases && !walk.merged && here.matches && there?.state === "live" && there.healthy && steps.slice(steps.indexOf(s)).some((x) => repoOf(x) === repoOf(s) && x.head === there.commit) &&
        (!earlier || here.lines.some((l) => l.trusted && l.kind === "deploy" && l.id === there.deploy && earlier.has(String(l.data["program_move"]))))) {
      own.set(repoOf(s), there.deploy);
      confirmed.set(repoOf(s), { step: s, commit: there.commit! });
      moved.push(stepMove(s, walk, "accepted", { id: there.deploy, say: ["it was live there already, so it was not moved again"] }));
      continue;
    }
    if (walk.rehearsal) here.p.rehearsalParent = walk.phases ? () => log.owned() && !ready(repoOf(s)) : log.owned;
    if (guarded) here.p.serviceGate = () => ready(repoOf(s)) === null;
    if (walk.phases?.observations) here.p.rehearsalAdmission = admitted;
    const r = await moveTo(retryPlace(s, here.p), { target: a.target, environment: a.environment, commit: s.head, program_move: log.id, ...(walk.workspace || guarded ? { deliveryOn: () => ready() === null && admitted() } : {}) });
    const end = r.refused.length ? "refused" : r.end ?? "failed";
    moved.push(stepMove(s, walk, end, { id: r.id, say: [...r.refused, ...r.say] }));
    if (r.id) own.set(repoOf(s), r.id);
    if (end === "accepted" && r.id) { applied.push(s); confirmed.set(repoOf(s), { step: s, commit: s.head }); }
    else { stopped = s; stay = r.unsure === true || current(s, a, walk, env, own)?.now?.commit === s.head; }
    const denied = log.write(result(a, walk, { ok: false, moved }), true);
    if (denied) return denied;
    if (walk.phases && !stopped && !phaseRun(homeDir, a, walk, env, applied.length, log)) {
      walk.refused.push(rehearsalChanged(s));
      stopped = s;
      stay = true;
    }
    if (!stopped && applied.length < steps.length && !admitted()) stopped = s;
  }
  if (walk.workspace || guarded) {
    const drift = ready();
    if (drift) { walk.refused.push(drift); stopped ??= steps.at(-1)!; }
  }
  if (!stopped && !admitted()) stopped = steps.at(-1)!;
  if (!stopped && walk.phases) {
    const issue = await checkPhaseHealth(a, walk, env, steps.length, own);
    // Even an unhealthy response cannot authorize reversing a sequence whose
    // intermediate deployment records changed while the checks were running.
    if (!phaseRun(homeDir, a, walk, env, steps.length, log) || walk.workspace!.hold()) {
      stopped = steps.at(-1)!;
      stay = true;
      walk.refused.push(rehearsalChanged(stopped));
    } else {
      const hold = issue ?? promotionHold(homeDir, a, walk, env);
      if (hold) {
        walk.refused.push(hold);
        stopped = steps.at(-1)!;
        stay = !!walk.phases.health?.some(h => h.environment === a.environment && h.customer && h.customer.status !== "passed");
      } else if (!admitted()) stopped = steps.at(-1)!;
    }
  }
  const back: ProgramStepMove[] = [];
  if (stopped && !stay) {
    const restored = new Map<string, ProgramStep>();
    for (const s of applied.reverse()) {
      const r = await undo(s, a, walk, env, own, log, `${stopped.name} did not deploy`);
      back.push(r);
      const denied = log.write(result(a, walk, { ok: false, moved, rolled_back: back }), true);
      if (denied) return denied;
      if (r.end !== "rolled back" || !restoredTogether(a, walk, env, own, restored, s)) break;
    }
  }
  const m = result(a, walk, { ok: stopped === null, move_id: log.id, moved, rolled_back: back, waits: stay ? stopped!.name : null });
  return log.done(m);
}

/** Takes back, in the reverse order the statement gives, every step whose build is there, stopping at the first that does not go back. A step that was never
 *  reached, or that was taken back by itself, has nothing to take back. */
export async function rollBackProgram(homeDir: string, a: Ask & { reason: string }, env: NodeJS.ProcessEnv = process.env): Promise<ProgramMove> {
  return reverse(homeDir, a, env, await readProgramBuilds(homeDir, a, env));
}
async function reverse(homeDir: string, a: Ask & { reason: string }, env: NodeJS.ProcessEnv, walk: Walk, monitor?: MonitorRecovery): Promise<ProgramMove> {
  if (!walk.statement) return result(a, walk, { ok: false });
  const steps = programSteps(walk);
  checkMode(homeDir, a, walk, env);
  const order = [...steps].reverse();
  if (JSON.stringify(order.map((s) => s.name)) !== JSON.stringify(walk.statement.rollback_order)) walk.refused.push("The rollback order does not reverse the signed deployment order.");
  // actAt keeps trace ids across redeployments. Only the signed program move and the child's explicit link to it establish ownership.
  const parents = runsOf(homeDir, a, walk, env), runs = new Set(parents.map(l => l.id));
  if (parents.at(-1)?.data["end"] === "started" && !walk.workspace)
    walk.refused.push("The latest program deployment was interrupted. Reconcile the unfinished service before reversing the group.");
  // A redirected checkout or a lost service journal is not a step we can skip.
  // A retry may have stopped earlier than the first move, so keep the most
  // recent accepted or held deployment for each step across matching attempts.
  const expected = new Map<string, string>();
  for (const parent of parents) {
    const rows = parent.data["moved"];
    if (!Array.isArray(rows)) { walk.refused.push("The signed deployment history is incomplete."); break; }
    for (const row of rows) if (row?.end === "accepted" || row?.end === "held") {
      if (typeof row.ship !== "string" || !row.ship) walk.refused.push("A signed step has no deployment identifier.");
      else expected.set(row.step, row.ship);
    }
  }
  if (!parents.length) walk.refused.push("No signed deployment matches this exact program statement. Review the original order and service history.");
  const own = new Map<string, string>(), restored = new Map<string, ProgramStep>();
  const here: ProgramStep[] = [];
  for (const s of order) {
    const p = walk.places.get(s.name);
    if (!p) continue;
    const t = p.policy.targets.find((x) => x.name === a.target);
    if (!t) { walk.refused.push(`${words(s)}: no target ${a.target} is set up in its .loki/policies.json`); continue; }
    if (walk.rehearsal && !moveJournal(p.recordDir, a.target, true)) { walk.refused.push(rehearsalChanged(s)); continue; }
    const { now, lines, matches } = heldAt(p, a);
    const id = expected.get(s.name);
    if (id) {
      const linked = completed(lines, id);
      if (!linked || !isMove(linked) || linked.target !== a.target || linked.environment !== a.environment) {
        walk.refused.push(`${words(s)}: the recorded deployment is missing from this checkout. Review the original service history.`);
        continue;
      }
    }
    const history = settled(lines).filter((l) => isMove(l) && l.target === a.target && l.environment === a.environment && l.commit === s.head);
    const last = history.at(-1);
    if (!last) continue;
    const deployments = history.filter((l) => l.kind === "deploy");
    const ownMove = (l: typeof deployments[number]): boolean => {
      const ids = l.data["ids"] as { goal?: string; work?: string } | undefined;
      const move = l.data["program_move"];
      return ids?.goal === a.program && ids.work === `program-${a.program}` && typeof move === "string" && runs.has(move);
    };
    if (!deployments.some(ownMove)) continue;
    if (!ownMove(deployments.at(-1)!)) { walk.refused.push(`${words(s)}: a later deployment of this commit belongs to another operation`); continue; }
    if (!matches) { walk.refused.push(`${words(s)}: the target configuration changed or cannot be verified`); continue; }
    if (walk.workspace && !rehearsalMatches(p, a, now)) { walk.refused.push(rehearsalChanged(s)); continue; }
    if (nowOf(last)?.commit !== s.head) {
      // A prior reversal may have restored the files but left this service held. A retry must still account for it.
      own.set(repoOf(s), last.id);
      restored.set(repoOf(s), s);
      continue;
    }
    here.push(s);
    if (!now?.commit) walk.refused.push(`${words(s)}: nothing Loki put there is in ${a.environment} of ${a.target}`);
    // the first step of a repository in the reverse order is the build that has to be there now: a later build is not this program's to take back
    else if (here.find((x) => repoOf(x) === repoOf(s)) === s && now.commit !== s.head) walk.refused.push(`${words(s)}: ${a.environment} of ${a.target} holds ${now.commit.slice(0, 12)}, not this program's build ${s.head.slice(0, 12)}, so it is not taken back`);
  }
  const reversible = (count: number) => phaseRun(homeDir, a, walk, env, count, monitor ? undefined : "reverse");
  if (walk.phases && !walk.refused.length && (!reversible(here.length) ||
      !isDeepStrictEqual(here, order.slice(order.length - here.length))))
    walk.refused.push("The phased rehearsal history or its serving builds changed. Check the signed steps before rolling back.");
  if (!walk.refused.length) restoredTogether(a, walk, env, own, restored);
  if (order.length === 0 && !walk.refused.length) walk.refused.push("the statement names no repository to take back");
  if (here.length === 0 && !walk.refused.length) walk.refused.push(`no build of this program is in ${a.environment} of ${a.target}, so there is nothing to take back`);
  if (walk.refused.length) return result(a, walk, { ok: false, rolled_back: order.map((s) => stepMove(s, walk, "refused")) });

  const names = order.map((s) => s.name);
  const log = begin(homeDir, a, walk, names, true, env, monitor);
  if (log.busy !== null) { walk.refused.push(log.busy); return result(a, walk, { ok: false, rolled_back: order.map((s) => stepMove(s, walk, "refused")) }); }
  const back: ProgramStepMove[] = [];
  let stopped = false;
  for (const s of order) {
    if (!here.includes(s)) { back.push(stepMove(s, walk, "not there")); continue; }
    if (stopped) { back.push(stepMove(s, walk, "not reached")); continue; }
    const r = await undo(s, a, walk, env, own, log, a.reason);
    back.push(r);
    if (r.end !== "rolled back" || !restoredTogether(a, walk, env, own, restored, s)) stopped = true;
    const denied = log.write(result(a, walk, { ok: false, order: names, rolled_back: back }), true);
    if (denied) return denied;
    if (walk.phases && !stopped && (walk.workspace!.hold() || !reversible(steps.indexOf(s)))) {
      walk.refused.push(rehearsalChanged(s));
      stopped = true;
    }
  }
  if (!stopped && walk.phases) {
    const issue = await checkPhaseHealth(a, walk, env, 0, own);
    if (issue || !reversible(0)) {
      walk.refused.push(issue ?? REHEARSAL_CHANGED);
      stopped = true;
    }
  }
  const m = result(a, walk, { ok: !stopped, move_id: log.id, order: names, rolled_back: back });
  return log.done(m);
}
