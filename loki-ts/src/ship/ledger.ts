// The ship record (#1006): one line for every deploy, rollback, yes, approval, acceptance, database and incident of a repository, in the order they happened.
// New file: the repository record (util/repo_record.ts) owns runs and outcomes, and no module owned what was put where.
//   ~/.loki/repos/<repo>/ship.jsonl        one signed line per event
//   ~/.loki/repos/<repo>/deploys/<id>.json the signed statement of one deploy, rollback or acceptance of a held deploy (loki.deploy/1, checked by `loki verify <file>`)
// A line opens a gate only when its signature holds against a key this machine has: a line somebody typed into the file reads as untrusted.
import type { DeployStatus } from "../measures/types.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { privateReport } from "../util/atomic.ts";
import { basename, dirname, join } from "node:path";
import { signatureHolds } from "../integrations/delivery.ts";
import { readEvents } from "../engine10/events.ts";
import type { Obj } from "../engine10/types.ts";
import { withAccepted, type Acceptance, type SafetyFinding, type SafetyResult } from "../features/app_safety.ts";
import { traceIdFor, traceIdOfLog } from "../trace/ids.ts";
import { cleanHost, incidentProviderPin } from "../util/code_host.ts";
import { DEPLOY_SCHEMA, parseOnce, signedRecordProblem, pubFor, signDeployRecord, signingKeyProblem } from "../util/receipt_signer.ts";
import { appendLine, ensureSub, recordDir as recordDirOf, repoId, repoRecord, writeAtomic } from "../util/repo_record.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";

export const ENVIRONMENTS = ["preview", "staging", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export const isEnvironment = (v: unknown): v is Environment => (ENVIRONMENTS as readonly unknown[]).includes(v);

/** accept: a named person took something Loki held. With a target it is the build held there; with none it is one finding of an app's safety list.
 *  program: one change across several repositories moved in its order, or taken back in reverse (ship/program_deploy.ts); it holds no commit of its own.
 *  alone: a kind of change was allowed to merge without a reviewer, or that was taken back (ship/merge_policy.ts); it moved nothing.
 *  journey: a named person confirmed, changed or removed a journey of the product (ship/journeys.ts); it moved nothing.
 *  migration_effect: one signed reversal result under the original application acceptance.
 *  migration_intent: a schema write on a live database is about to start. The move's own line records what came of it.
 *  migration_close: a named approver's observation of an interrupted schema write, checked against the database's facts.
 *  recovery: a named person turning automatic take-back on or off for a target.
 *  run_close: a named person's statement about a move whose pipeline run or command recorded no result. It changes no place.
 *  migration_review: a signed observation of an interrupted data reversal. It never changes application state.
 *  deliver: delivery was turned on, off or paused, or one of its acts on the code host was recorded (ship/merge_policy.ts). */
export type ShipKind = "deploy" | "rollback" | "accept" | "yes" | "approval" | "database" | "incident" | "program" | "program_check" | "alone" | "journey" | "deliver" | "controller" | "migration_review" | "migration_effect" | "migration_intent" | "migration_close" | "run_close" | "recovery";
const KINDS: readonly string[] = ["deploy", "rollback", "accept", "yes", "approval", "database", "incident", "program", "program_check", "alone", "journey", "deliver", "controller", "migration_review", "migration_effect", "migration_intent", "migration_close", "run_close", "recovery"];

/** The ids an act belongs to; carried in data.ids of every new ship line, with data.trace_id beside them. A missing id is null, never made up. */
export interface ActIds { goal: string | null; work: string | null; run: string | null; session: string | null; /** the agreed expectation the sealed run states; absent when none was recorded */ expectation?: string }
export function actIds(env: NodeJS.ProcessEnv = process.env, more: Partial<ActIds> = {}): ActIds {
  return { goal: more.goal ?? env["LOKI_GOAL_ID"] ?? null, work: more.work ?? env["LOKI_CHANGE_ID"] ?? null, run: more.run ?? null, session: more.session ?? null, ...(more.expectation ? { expectation: more.expectation } : {}) };
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** The digest of the agreed expectation that a sealed composite states for this build. None, or two that differ: none. */
function agreedExpectation(roots: readonly string[], build: { commit: string; tree: string }): string | null {
  const found = new Set<string>();
  for (const root of new Set(roots)) {
    let ids: string[] = [];
    try { ids = readdirSync(root); } catch { continue; }
    for (const id of ids) {
      try {
        const c = JSON.parse(readFileSync(join(root, id, "composite.json"), "utf8")) as { expectation_sha256?: unknown; steps?: { head?: unknown }[] };
        if (typeof c.expectation_sha256 === "string" && /^[a-f0-9]{64}$/.test(c.expectation_sha256) &&
            c.steps?.some((s) => s.head === build.commit || (build.tree !== "" && s.head === build.tree))) found.add(c.expectation_sha256);
      } catch { /* this run states none */ }
    }
  }
  return found.size === 1 ? [...found][0]! : null;
}
/** What a line about this build carries: the ids of the run that made it and that run's trace, so a deploy, a yes and a take-back stand in the one trace of the
 *  work. An id given in `over` wins (a change across repositories names its goal), then the environment, then the run's own first line. The run is the newest one
 *  under `roots` whose receipt names this commit, else these files; it only says where the act belongs, so nothing is opened by it. Never throws. */
export function actOf(roots: readonly string[], build: { commit: string; tree: string } | null, env: NodeJS.ProcessEnv, over: Partial<ActIds> & { trace_id?: string | null } = {}): { ids: ActIds; trace_id: string | null } {
  let run: string | null = null, started: Obj = {}, trace: string | null = null, at: string | null = null, like: string | null = null;
  try {
    look: for (const root of build ? new Set(roots) : []) {
      let ids: string[] = [];
      try { ids = readdirSync(root).sort().reverse(); } catch { continue; }
      for (const id of ids) {
        let r: Obj;
        try { r = JSON.parse(readFileSync(join(root, id, "receipt.json"), "utf8")) as Obj; } catch { continue; }
        if (r["head_sha"] === build!.commit) { at = join(root, id); break look; }
        if (build!.tree !== "" && r["tree"] === build!.tree) like ??= join(root, id);
      }
    }
    if ((at ??= like) !== null) {
      const evs = readEvents(join(at, "events.jsonl"));
      run = basename(at);
      started = evs.find((e) => e.type === "run.started")?.data ?? {};
      trace = traceIdOfLog(evs);
    }
  } catch { /* the act is recorded without them */ }
  const ids = actIds(env, { goal: over.goal ?? env["LOKI_GOAL_ID"] ?? text(started["goal_id"]), work: over.work ?? env["LOKI_CHANGE_ID"] ?? text(started["change_id"]), run: over.run ?? run, session: over.session ?? null,
    expectation: over.expectation ?? (build ? agreedExpectation(roots, build) ?? undefined : undefined) });
  return { ids, trace_id: over.trace_id ?? trace ?? (ids.goal !== null || env["LOKI_TRACE_ID"] ? traceIdFor({ LOKI_TRACE_ID: env["LOKI_TRACE_ID"], LOKI_GOAL_ID: ids.goal ?? "" }, "") : null) };
}

export interface ShipLine {
  v: 1;
  id: string;
  kind: ShipKind;
  at: string;
  target: string | null;
  environment: Environment | null;
  commit: string | null;
  by: string | null; // the person who said it; null for what Loki did itself
  data: Obj;
}
export interface ReadLine extends ShipLine {
  trusted: boolean; // the signature holds against a key of this machine
}

/** Immutable enrollment in signed ship evidence. It carries no viewer grant. */
export interface PaymentIncidentScope {
  enrollment_id: string; org: string; project: string; team: string;
  host: string; repo: string; app_id: number; installation_id: number; account_id: number; repository_id: number;
}
export function paymentIncidentScope(value: unknown): PaymentIncidentScope | undefined {
  if (!isObj(value) || Object.keys(value).length !== 10) return;
  const { enrollment_id, org, project, team, host, repo, app_id, installation_id, account_id, repository_id } = value;
  const id = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const key = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v);
  if (!key(enrollment_id) || !key(org) || !key(project) || !key(team) ||
      typeof host !== "string" || host === "github.com" || typeof repo !== "string" ||
      !id(app_id) || !id(installation_id) || !id(account_id) || !id(repository_id)) return;
  const pin = incidentProviderPin({ host, repo, app_id, installation_id, account_id, repository_id });
  return pin ? { enrollment_id, org, project, team, ...pin } : undefined;
}

export function paymentDeployScope(lines: readonly ReadLine[], site: { deploy: string; target: string; environment: Environment; commit: string }): PaymentIncidentScope | undefined {
  const rows = settled(lines).filter(line => line.kind === "deploy" && line.trusted && line.id === site.deploy &&
    line.target === site.target && line.environment === site.environment && line.commit === site.commit &&
    line.data.end === "accepted" && line.data.rehearsal !== true && line.data.scope !== "offline_simulation" && line.data.scope !== "rehearsal");
  return rows.length === 1 ? paymentIncidentScope(rows[0]!.data.incident_scope) : undefined;
}

/** Match a literal configured HTTPS origin. No SSH port inference or network request. */
export function paymentIncidentOrigin(dir: string, host: string, repo: string): boolean {
  try {
    const urls = safeGit(dir, ["config", "--get-all", "remote.origin.url"]).trim().split("\n");
    if (urls.length !== 1 || !urls[0]!.startsWith("https://")) return false;
    const remote = new URL(urls[0]!);
    return remote.origin === `https://${host}` && !remote.username && !remote.password && !remote.search && !remote.hash &&
      remote.pathname.replace(/\/$/, "").replace(/\.git$/i, "").toLowerCase() === `/${repo}`;
  } catch { return false; }
}

/* Portable signing context. Preserve origin port and path case across builder and reviewer checkouts. */
export function gitopsOrigin(value: string): readonly string[] | null {
  if (!value || /[\s?#\\]/.test(value)) return null;
  const url = /^(https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^/@]+@)?([^/@]+)\/(.+)$/i.exec(value);
  const scp = url ? null : /^(?:[^/@:]+@)?([^/@:]+):([^/].*)$/.exec(value);
  const host = cleanHost(url?.[2] ?? scp?.[1] ?? "");
  const path = (url?.[3] ?? scp?.[2] ?? "").replace(/\/$/, "").replace(/\.git$/i, "");
  if (!host || !/^[a-z0-9_][\w.-]*(?:\/[a-z0-9_][\w.-]*){1,3}$/i.test(path) ||
      path.split("/").some(part => part === "." || part === "..")) return null;
  return [url?.[1]?.toLowerCase() ?? "ssh", host, path];
}

/** One exact physical source for a GitOps move. The repository record key alone omits origin ports and cannot distinguish clones. */
export function gitopsSource(dir: string): string | null {
  try {
    const location = realpathSync(dir);
    const git = (...args: string[]) => safeGitSpawn(location, args, { encoding: "utf8", timeout: 1_000, maxBuffer: 16_384 });
    const where = git("rev-parse", "--show-toplevel", "--absolute-git-dir");
    const lines = where.stdout?.split("\n") ?? [];
    if (where.status !== 0 || lines.length !== 3 || lines[2] !== "" || !lines[0] || !lines[1]) return null;
    const identity = (path: string) => {
      const real = realpathSync(path), stat = statSync(real, { bigint: true });
      if (!stat.isDirectory() || stat.ino <= 0n || stat.birthtimeNs <= 0n) throw new Error("Source identity unavailable");
      return [real, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
    };
    const configured = git("config", "--null", "--get-all", "remote.origin.url");
    let origin: readonly string[] | null = null;
    if (configured.status === 0) {
      const values = configured.stdout.split("\0");
      if (values.length !== 2 || values[1] !== "") return null;
      origin = gitopsOrigin(values[0]!);
      const remote = git("remote", "get-url", "--all", "origin");
      const urls = remote.stdout?.split("\n") ?? [];
      if (!origin || remote.status !== 0 || urls.length !== 2 || urls[1] !== "" ||
          JSON.stringify(gitopsOrigin(urls[0]!)) !== JSON.stringify(origin)) return null;
    } else if (configured.status !== 1 || configured.stdout || configured.stderr || configured.error) return null;
    return createHash("sha256").update(JSON.stringify(["loki.gitops.source/1", identity(location),
      identity(lines[0]), identity(lines[1]), origin])).digest("hex");
  } catch { return null; }
}

export const newShipId = (now: Date): string => `ship-${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${randomBytes(3).toString("hex")}`;
export const shipFile = (recordDir: string): string => join(recordDir, "ship.jsonl");

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function signed(body: Obj): Obj {
  const out = signDeployRecord(body);
  if (!out) throw new Error(`nothing was recorded: this machine has no usable signing key (${signingKeyProblem() ?? "none found"})`);
  return out;
}

/** Signs one line and appends it. Throws when it cannot be signed or written: an event nobody can check is not recorded as if it could be. */
export function appendShip(recordDir: string, line: Omit<ShipLine, "v">): ShipLine {
  const body: ShipLine = { v: 1, ...line };
  appendLine(shipFile(recordDir), signed(body as unknown as Obj));
  return body;
}

const EFFECT_BYTES = 4096;

/** No mkdir, lock, symlink traversal or blocking on a pipe during local review.
 * The path comes only from recordDir(repoId(home)) and a checked destination. */
export function effectBytes(root: string, relativeFile: string, limit = EFFECT_BYTES): Buffer {
  const path = join(root, relativeFile);
  const invalid = () => new Error("unsafe observation file");
  if (typeof process.getuid !== "function" || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw invalid();
  const uid = process.getuid();
  let d = root;
  for (const part of dirname(relativeFile).split("/")) {
    if (!part || part === ".." || part === ".") throw invalid();
    d = join(d, part);
    const s = lstatSync(d);
    if (!s.isDirectory() || s.uid !== uid || s.mode & 0o022) throw invalid();
  }
  return privateReport(path, limit);
}

export { privateReport };

function parsed(text: string, keyFor: typeof pubFor): ReadLine | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(j) || j["v"] !== 1 || typeof j["id"] !== "string" || !KINDS.includes(String(j["kind"])) || typeof j["at"] !== "string" || !isObj(j["data"])) return null;
  if (j["environment"] !== null && !isEnvironment(j["environment"])) return null;
  const { signature: _signature, ...body } = j;
  return { ...(body as unknown as ShipLine), trusted: signatureHolds(j, (kid) => keyFor(kid)) };
}

/** wellFormed preserves structure separately from trust. A scoped reader must check each relevant signature. */
interface Journal { lines: ReadLine[]; wellFormed: boolean; complete: boolean }
function journalOf(text: string): Journal {
  const lines: ReadLine[] = [], rows = text.split("\n");
  let wellFormed = text.endsWith("\n");
  if (wellFormed) rows.pop();
  // the key files are read once for one reading of the journal, not once for each of its lines
  const keys = new Map<unknown, ReturnType<typeof pubFor>>();
  const keyFor = (kid: unknown) => { if (!keys.has(kid)) keys.set(kid, pubFor(kid)); return keys.get(kid); };
  for (const row of rows) {
    const line = parsed(row, keyFor);
    if (line) lines.push(line);
    else wellFormed = false;
  }
  return { lines, wellFormed, complete: wellFormed && lines.every((l) => l.trusted) };
}

/** Every readable line in file order. A torn line is skipped; an unsigned or edited one is returned with trusted false. Never throws. */
export function readShip(recordDir: string): ReadLine[] {
  try { return journalOf(readFileSync(shipFile(recordDir), "utf8")).lines; }
  catch { return []; }
}

/** For decisions that depend on no later action, report unreadable or unsigned evidence
 * while retaining the readable history. A new record has no journal until its first action. */
export function readShipJournal(recordDir: string): Journal {
  try {
    const path = shipFile(recordDir), stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { lines: [], wellFormed: true, complete: true };
    if (stat.isFile() && stat.nlink === 1) return journalOf(readFileSync(path, "utf8"));
  } catch { /* unknown */ }
  return { lines: [], wellFormed: false, complete: false };
}

// ---------- what is where ----------

/** live: it answers and was accepted; held: it is there and waits for a person; unknown: a move started or ended without anyone knowing what is there;
 *  empty: there is a database and no build yet. */
// An immediate reversal has its own provider operation under the failed deploy's journal entry.
export interface Now { image_digest?: string; provider_id?: string; template_sha256?: string; commit: string | null; state: "live" | "held" | "unknown" | "empty"; healthy: boolean; url: string | null }
export interface Standing extends Now { target: string; environment: Environment; deploy: string; at: string; verified: boolean; rehearsal: boolean; database: string | null }

/** Whether a commit was shipped with a VERIFIED receipt, from the newest deploy line that names it. */
/** A queue observation can only block delivery. A switch change or a lost
 * local delivery file cannot turn the same PR back into a direct merge. */
export function queueHold(lines: readonly ReadLine[], change: string): ReadLine | undefined {
  return lines.findLast(l => l.kind === "deliver" && l.trusted &&
    l.data.act === "queue_hold" && l.data.change === change);
}

/** A queue request is signed before dispatch, then bound to the entry
 * and group read from the host. The latest line must match the saved record. */
export interface QueueRequest {
  repo: string; change: string; base: string; head: string; request: string;
  github?: { pull: string; tip: string; authority: string; requested_at: string; policy_source?: "external" | "worker" };
  entry?: string; group?: string; final?: string;
}

export function queueJournal(recordDir: string, request: QueueRequest, append = false): QueueRequest | null {
  const journal = readShipJournal(recordDir);
  if (!journal.complete) throw new Error("Queue journal unavailable.");
  const line = journal.lines.findLast(l => l.kind === "deliver" && l.data.act === "queue_request" &&
    l.data.repo === request.repo && l.data.change === request.change);
  const prior = line?.data.queue as QueueRequest | undefined;
  if (line && (!prior || prior.repo !== request.repo || prior.change !== request.change ||
      prior.head !== line.commit || !prior.request || !prior.base ||
      (prior.group && !prior.entry) || (!prior.github && prior.entry && !prior.group) || (prior.final && !prior.group)))
    throw new Error("Invalid queue request journal.");
  if (!append) return prior ?? null;
  if (prior && (prior.request !== request.request || prior.head !== request.head || prior.base !== request.base ||
    JSON.stringify(prior.github) !== JSON.stringify(request.github) ||
    (prior.entry && prior.entry !== request.entry) || (prior.group && prior.group !== request.group) ||
    (prior.final && prior.final !== request.final))) throw new Error("Queue request changed.");
  if (!prior && (request.entry || request.group || request.final)) throw new Error("Missing queue request.");
  if ((request.group && !request.entry) || (!request.github && request.entry && !request.group) || (request.final && !prior?.group))
    throw new Error("Missing queue entry or group.");
  appendShip(recordDir, { id: newShipId(new Date()), kind: "deliver", at: new Date().toISOString(),
    target: null, environment: null, commit: request.head, by: null,
    data: { act: "queue_request", repo: request.repo, change: request.change, queue: request } });
  return request;
}

const shippedVerified = (lines: readonly ReadLine[], commit: string | null): boolean => lines.findLast((l) => l.trusted && l.kind === "deploy" && l.commit === commit)?.data["verified"] === true;
export const nowOf = (l: ReadLine): Now | null => {
  const n = l.data["now"] as Now | undefined;
  // Older journals could record a refused GitOps push as held after a migration.
  // Only successful writes reach deployment checks. Do not let accept promote an unobserved build.
  if (n?.state === "held" && l.kind === "deploy" && l.data["provider"] === "gitops" && l.data["checks"] == null)
    return { commit: n.commit, state: "unknown", healthy: false, url: null };
  return n && typeof n === "object" && ["live", "held", "unknown"].includes(n.state) ? n : null;
};
/** A line that says what is in an environment. An acceptance is one: the same build is there, and it is not held any more. */
const withdrawn = (l: ReadLine): boolean => {
  const { end, provider, rehearsal, retained, reason, phase_effects, phased, program_move, schema_write, provider_write } = l.data;
  if (!l.trusted || l.kind !== "deploy" || end !== "withdrawn" || nowOf(l) ||
      (retained !== null && typeof retained !== "string")) return false;
  if (schema_write === "blocked" || schema_write === "aborted") return typeof provider === "string" && typeof reason === "string" && !!reason;
  if (provider_write === "blocked") return typeof provider === "string" && typeof reason === "string" && !!reason;
  return rehearsal === true && provider === "rehearsal" && (
    (phase_effects === true && phased === true && typeof retained === "string" && typeof program_move === "string") ||
    (typeof program_move === "string" && reason === "program service approval or window changed before activation") ||
    (program_move === undefined && reason === "delivery stopped before activation"));
};
export const isMove = (l: ReadLine): boolean => l.trusted && !withdrawn(l) && (l.kind === "deploy" || l.kind === "rollback" || l.kind === "accept") && l.target !== null && l.environment !== null;

/** The owner of the destination immediately before this deployment, even if a commit was deployed several times. */
export function liveBefore(lines: readonly ReadLine[], target: string, environment: Environment, deploy: string): Standing | null {
  const start = lines.findIndex(l => isMove(l) && l.id === deploy && l.target === target && l.environment === environment);
  if (start < 0) return null;
  return standings(lines.slice(0, start)).find(s => s.target === target && s.environment === environment && s.state === "live") ?? null;
}

/** What is in each environment of each target now: the newest signed move of each. */
export function standings(lines: readonly ReadLine[]): Standing[] {
  const out = new Map<string, Standing>();
  const databases = new Map<string, string>();
  for (const l of lines.filter((x) => x.trusted && x.kind === "database" && x.data["end"] !== "started")) {
    const key = `${l.target} ${l.environment}`;
    databases.set(key, String(l.data["id"]));
    out.set(key, { commit: null, state: "empty", healthy: false, url: null, target: l.target!, environment: l.environment!, deploy: l.id, at: l.at, verified: false, rehearsal: l.data["rehearsal"] === true, database: String(l.data["id"]) });
  }
  // A signed withdrawal before activation is not a new owner. Suppress only
  // the exact matching reservation, leaving any uncertain start visible.
  const held = lines.filter(withdrawn);
  for (const l of lines.filter(isMove)) {
    if (l.kind === "deploy" && l.data["end"] === "started" && !l.data["data"] &&
        held.some(h => h.id === l.id && h.target === l.target && h.environment === l.environment && h.commit === l.commit &&
          h.data["provider"] === l.data["provider"] && h.data["rehearsal"] === l.data["rehearsal"] &&
          h.data["program_move"] === l.data["program_move"] && h.data["target_sha256"] === l.data["target_sha256"] &&
          h.data["phased"] === l.data["phased"] && h.data["phase_effects"] === l.data["phase_effects"] &&
          h.data["retained"] === (out.get(`${l.target} ${l.environment}`)?.deploy ?? null) &&
          lines.indexOf(h) > lines.indexOf(l) && lines.filter(x => x.id === l.id).length === 2)) continue;
    const n = nowOf(l);
    const taken = l.kind === "accept" ? out.get(`${l.target} ${l.environment}`) : undefined; // the deploy that put it there stays the one it is known by
    if (n) out.set(`${l.target} ${l.environment}`, { ...n, target: l.target!, environment: l.environment!, deploy: taken?.deploy ?? l.id, at: taken?.at ?? l.at, verified: false, rehearsal: l.data["rehearsal"] === true, database: databases.get(`${l.target} ${l.environment}`) ?? null });
  }
  // A withdrawn attempt put nothing anywhere, so it says nothing about whether a build was verified.
  const made = lines.filter(l => !held.some(h => h.id === l.id && h.target === l.target && h.environment === l.environment));
  return [...out.values()].map(s => s.commit ? { ...s, verified: shippedVerified(made, s.commit) } : s).sort((a, b) => a.target.localeCompare(b.target) || ENVIRONMENTS.indexOf(a.environment) - ENVIRONMENTS.indexOf(b.environment));
}

/** The lines a person reads: a move is written when it starts, again as it goes on and when it ends; only its newest line counts. A start with no end is a
 *  move that was interrupted, or is still running. An unsigned line ends nothing: it would hide a move that is running. */
export const settled = <L extends ShipLine & { trusted?: boolean }>(lines: readonly L[]): L[] => {
  const newest = new Map<string, L>();
  for (const l of lines) {
    if (l.kind === "program_check" || l.kind === "controller" || l.kind === "migration_effect" || l.kind === "migration_intent" || l.kind === "migration_close" || l.kind === "run_close") continue;
    const over = newest.get(l.id);
    if (l.trusted !== false && (l.data["end"] !== "started" || !over || over.data["end"] === "started")) newest.set(l.id, l);
  }
  // Observations and delivery decisions never move an environment.
  return lines.filter((l) => l.kind !== "program_check" && l.kind !== "controller" && l.kind !== "migration_effect" && l.kind !== "migration_intent" && l.kind !== "migration_close" && l.kind !== "run_close" && l.kind !== "alone" && l.kind !== "journey" && l.kind !== "deliver" && (l.data["end"] !== "started" || (newest.get(l.id) ?? l) === l));
};
export const configurationOid = (v: unknown): v is string =>
  typeof v === "string" && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);

/** The CLI and Hub must attribute the same confirmed Git object and the same single
 * operator report. Neither a push attempt nor an operator report observes a controller. */
export function gitopsReadback(rows: readonly ReadLine[], source: string | null) {
  const unique = new Map<string, ReadLine | null>(), reports = new Map<string, ReadLine | null>();
  const unfinished = new Set<string>();
  for (const l of settled(rows)) {
    unique.set(l.id, unique.has(l.id) ? null : l);
    const id = l.data.accepts;
    if (l.kind === "accept" && l.data.end === "started" && typeof id === "string") unfinished.add(id);
    if (l.kind === "accept" && l.data.end === "accepted" && typeof id === "string")
      reports.set(id, reports.has(id) ? null : l);
  }
  // A truncated journal or a different source cannot identify the original move.
  const finished = new Set<string>();
  for (const l of rows) {
    const last = unique.get(l.id);
    if (!last || last.data.provider !== "gitops") continue;
    if (l === last) finished.add(l.id);
    if ((l !== last && finished.has(l.id)) || !source || !l.trusted || l.data.gitops_source_sha256 !== source || l.data.provider !== "gitops" ||
        l.data.rehearsal === true || l.kind !== last.kind || l.target !== last.target ||
        l.environment !== last.environment || l.commit !== last.commit || l.data.target_sha256 !== last.data.target_sha256)
      unique.set(l.id, null);
  }
  const report = (move: ReadLine) => {
    const l = reports.get(move.id), config = move.data.configuration_commit, build = nowOf(move);
    if (unfinished.has(move.id) || unique.get(move.id) !== move || (move.kind !== "deploy" && move.kind !== "rollback") ||
        move.data.provider !== "gitops" || move.data.end !== "held" || move.data.configuration_attempt !== undefined ||
        !configurationOid(config) || build?.state !== "held" || !configurationOid(build.commit) ||
        (move.kind === "deploy" ? move.commit : (move.data.rolled_back as { to?: string } | null)?.to) !== build.commit ||
        !l || unique.get(l.id) !== l || l.data.provider !== "gitops" || !l.by || l.data.withdrawn ||
        l.target !== move.target || l.environment !== move.environment || l.commit !== build.commit || l.at < move.at ||
        typeof move.data.target_sha256 !== "string" || l.data.target_sha256 !== move.data.target_sha256 ||
        l.data.operator_reported_configuration !== config || typeof l.data.reason !== "string" ||
        !l.data.reason.match(/[0-9a-f]+/gi)?.includes(config)) return undefined;
    const current = nowOf(l);
    return current?.state === "live" && current.commit === build.commit ? l : undefined;
  };
  const confirmation = (l: ReadLine) => {
    const move = typeof l.data.accepts === "string" ? unique.get(l.data.accepts) : undefined;
    return move && report(move) === l ? move.data.configuration_commit as string : undefined;
  };
  const evidence = (move: ReadLine) => {
    if (move.data.provider !== "gitops" || move.data.rehearsal === true ||
        (move.kind !== "deploy" && move.kind !== "rollback")) return;
    if (unique.get(move.id) !== move) return { state: "unconfirmed" as const };
    const { configuration_commit: commit, configuration_attempt: attempt } = move.data;
    if (attempt !== undefined && commit === undefined && configurationOid(attempt))
      return { state: "attempted" as const, commit: attempt };
    if (move.data.end === "started" || attempt !== undefined || !configurationOid(commit)) return { state: "unconfirmed" as const };
    const build = nowOf(move)?.commit, l = report(move);
    return { state: "confirmed" as const, commit, ...(configurationOid(build) ? { build } : {}),
      ...(l?.by ? { reported: { by: l.by, at: l.at } } : {}) };
  };
  const current = (s: Standing): boolean => {
    const move = unique.get(s.deploy);
    if (!move || move.target !== s.target || move.environment !== s.environment || unfinished.has(s.deploy)) return false;
    const seen = evidence(move);
    if (seen?.state !== "confirmed" || !seen.build || seen.build !== s.commit ||
        (move.kind === "deploy" ? move.commit : (move.data.rolled_back as { to?: string } | null)?.to) !== s.commit) return false;
    return s.state === "live" ? !!seen.reported : s.state === "held" && move.data.end === "held" &&
      nowOf(move)?.state === "held" && !reports.has(move.id);
  };
  return { evidence, confirmation, current, report, matches: (l: ReadLine) => unique.get(l.id) === l };
}

/** The process that wrote the start of a move is still there. */
export const alive = (pid: unknown): boolean => {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** What the places hold now of the builds a change across repositories put there: the state of a build that is still there, or "gone" when another one is there or
 *  it was taken back by itself. `records`: the lines of every ship record of this machine. A step whose record is not here has no entry. */
export function stepsNow(move: ReadLine, records: readonly (readonly ReadLine[])[],
    gitopsCurrent?: (lines: readonly ReadLine[], standing: Standing) => boolean): Record<string, Now["state"] | "gone"> {
  const rows = (Array.isArray(move.data["moved"]) ? move.data["moved"] : []) as { step: string; ship: string | null }[];
  const put = rows.flatMap((r) => {
    const candidates = r.ship ? records.filter(ls => ls.some(l => l.trusted && l.id === r.ship && isMove(l))) : [];
    const of = candidates.length === 1 ? candidates[0] : undefined;
    return of ? [{ step: r.step, of, line: of.findLast((l) => l.trusted && l.id === r.ship)! }] : [];
  });
  return Object.fromEntries(put.map((x) => {
    const there = standings(x.of).find((s) => s.target === x.line.target && s.environment === x.line.environment);
    // a repository that changes in two steps holds its last one, and that one holds the first; a take-back names the build it took off, and what came back is in its `now`
    const holds = put.slice(put.indexOf(x)).some((y) => y.of === x.of && (y.line.kind === "rollback" ? nowOf(y.line)?.commit : y.line.commit) === there?.commit);
    if (there && holds && there.state === "live" && x.of.some(l => l.trusted && l.id === there.deploy && l.data.provider === "gitops") &&
        !gitopsCurrent?.(x.of, there)) return [x.step, "unknown"];
    return [x.step, there && holds ? there.state : "gone"];
  }));
}

/** What became of one build that was put somewhere: live, taken back afterwards, held for a person now, failed, or replaced before anybody accepted it. */
export interface DeployEnd { id: string; at: string; environment: Environment; status: DeployStatus; run: string | null; work: string | null; trace_id: string | null; /** when its deploy, acceptance and take-back ended: the same acts told to the Hub another way carry one of these times */ acts: string[] }
/** Every deploy of a repository, oldest first, with what became of it: the one reading that the counts of deploys, take-backs and held ones are made from. A
 *  rehearsal happened to nobody, a line nobody can check says nothing, and a move that has not ended is not one yet: none of them is here. The line of a change
 *  across repositories is not one either: each build it moved has its own line in the record of its own repository. */
export function deployEnds(lines: readonly ReadLine[]): DeployEnd[] {
  const real = lines.filter((l) => l.data["rehearsal"] !== true), out: DeployEnd[] = [];
  const here = new Map<string, { d: DeployEnd; commit: string | null; provider: unknown; gitops: boolean }[]>();
  const isGitOps = (l: ReadLine) => l.data.provider === "gitops" || l.data.gitops_source_sha256 !== undefined ||
    l.data.operator_reported_configuration !== undefined;
  for (const l of settled(real)) {
    if (!isMove(l) || l.data["end"] === "started") continue;
    const key = `${l.target} ${l.environment}`, all = here.get(key) ?? [], now = nowOf(l), there = now?.commit === l.commit;
    here.set(key, all);
    if (l.kind === "deploy") {
      const gitops = isGitOps(l);
      const ids = (l.data["ids"] ?? {}) as Partial<ActIds>;
      // Detached history cannot re-establish which controller key governed
      // this installation or establish what was serving at its old timestamp.
      const status = gitops ? "unconfirmed" : l.data["end"] === "accepted" ? "live" :
        l.data["rolled_back"] && !there ? "taken_back" : there && now?.state === "held" ? "held" : "failed";
      const d: DeployEnd = { id: l.id, at: l.at, environment: l.environment!, status, run: ids.run ?? null, work: ids.work ?? null, trace_id: text(l.data["trace_id"]), acts: [l.at] };
      out.push(d);
      all.push({ d, commit: l.commit, provider: l.data.provider, gitops });
      continue;
    }
    const link = l.kind === "accept" ? l.data.accepts : l.data.rolled_back_deploy;
    const sameProvider = (p: unknown) => p === undefined || l.data.provider === undefined || p === l.data.provider;
    const matching = all.filter(x => x.commit === l.commit && sameProvider(x.provider));
    if (link === undefined && (isGitOps(l) || matching.some(x => x.gitops))) continue;
    const scoped = typeof link === "string" ? matching.filter(x => x.d.id === link) : [];
    const backs = l.kind === "accept" && scoped.length === 0 && typeof link === "string"
      ? real.filter(x => x.id === link && x.kind === "rollback" && x.data.end !== "started") : [];
    const back = backs.length === 1 ? backs[0] : undefined;
    const restored = back?.trusted && back.target === l.target && back.environment === l.environment &&
      back.data.end === "held" && nowOf(back)?.commit === l.commit && !isGitOps(back) && sameProvider(back.data.provider) &&
      Date.parse(back.at) <= Date.parse(l.at) && !matching.some(x => x.gitops);
    const of = link === undefined || restored ? matching.findLast(x => x.d.status === "live" || x.d.status === "held") :
      scoped.length === 1 ? scoped[0] : undefined;
    if (!of || of.gitops !== isGitOps(l)) continue;
    if (of.gitops) {
      of.d.acts.push(l.at);
      continue;
    }
    if (of.d.status !== "live" && of.d.status !== "held") continue;
    of.d.status = l.kind === "accept" ? (l.data["end"] === "held" ? "held" : "live") : there ? "held" : "taken_back";
    of.d.acts.push(l.at);
  }
  // held is what is there now and waits, as Needs you reads it (standings); a build that was held and is not there any more was replaced
  const held = new Set(standings(real).filter(s => s.state === "held").flatMap(s => {
    const current = real.findLast(l => l.trusted && l.id === s.deploy && l.target === s.target && l.environment === s.environment);
    if (current && isGitOps(current)) return [];
    return here.get(`${s.target} ${s.environment}`)?.findLast(x => !x.gitops && x.commit === s.commit &&
      (current?.data.provider === undefined || x.provider === undefined || current.data.provider === x.provider))?.d ?? [];
  }));
  for (const d of out) if (d.status !== "unconfirmed") {
    if (held.has(d)) d.status = "held";
    else if (d.status === "held") d.status = "replaced";
  }
  return out;
}

// ---------- safety findings a person accepted (#912) ----------

/** Which app of its repository a folder is: its path from the top, "" for the repository itself. A yes for one app says nothing about another. */
const appOf = (dir: string): string => {
  const r = safeGitSpawn(dir, ["rev-parse", "--show-prefix"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().replace(/\/$/, "") : "";
};
/** Every yes to a safety finding of this app that was not taken back, each with the finding it was said to. Reads only, and never throws. */
export function acceptancesOf(dir: string, env: NodeJS.ProcessEnv = process.env): (Acceptance & { finding: SafetyFinding })[] {
  let list: (Acceptance & { finding: SafetyFinding })[] = [];
  try {
    const app = appOf(dir);
    for (const l of readShip(recordDirOf(repoId(dir), env))) {
      const d = l.data as { app?: unknown; finding?: SafetyFinding; reason?: unknown; withdrawn?: unknown };
      if (l.kind !== "accept" || !l.trusted || l.by === null || !d.finding || d.app !== app) continue;
      const id = String(d.finding.id);
      const of = String(d.finding.of);
      list = list.filter((x) => x.id !== id || (d.withdrawn !== true && x.of !== of)); // the last word counts, and one that takes it back ends every yes to it
      if (d.withdrawn !== true) list.push({ id, of, by: l.by, at: l.at, reason: String(d.reason), finding: d.finding });
    }
  } catch {
    // no record of this repository: nobody accepted anything
  }
  return list;
}
/** The safety result as the people of this machine left it: each finding of this app that a named person accepted says so. */
export const asAccepted = (dir: string, r: SafetyResult, env: NodeJS.ProcessEnv = process.env): SafetyResult => withAccepted(r, acceptancesOf(dir, env));
/** Signs a named person's yes to one finding of the app in `dir`, or takes it back. The caller checked that a person asks (sessionProblem) and who it is (personOf). */
export function acceptFinding(dir: string, f: SafetyFinding, a: { by: string; reason: string; withdraw: boolean }, env: NodeJS.ProcessEnv = process.env): void {
  const now = new Date();
  const finding = { id: f.id, check: f.check, where: f.where, plain: f.plain, of: f.of };
  appendShip(shipRecordDir(dir, env), { id: newShipId(now), kind: "accept", at: now.toISOString(), target: null, environment: null, commit: null, by: a.by, data: { app: appOf(dir), finding, reason: a.reason, ...(a.withdraw ? { withdrawn: true } : {}) } });
}

export const SHIP_ID = /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/;
/** Reopen only the exact signed statement named by a trusted terminal move. */
export function moveStatement(root: string, line: ReadLine): Obj | null {
  const d = line.data;
  if (!line.trusted || !SHIP_ID.test(line.id) || d.statement !== `deploys/${line.id}.json`) return null;
  try {
    const s = parseOnce(effectBytes(root, d.statement, 256 * 1024).toString("utf8"), "deployment statement");
    if (!isObj(s) || signedRecordProblem(s, "deployment statement") || s.schema !== DEPLOY_SCHEMA ||
        s.id !== line.id || s.kind !== line.kind || s.head_sha !== line.commit ||
        s.target !== line.target || s.destination !== line.environment ||
        s.recorded_at !== line.at || s.finished_at !== line.at ||
        s.target_sha256 !== d.target_sha256 || s.provider !== d.provider || s.rehearsal !== d.rehearsal ||
        s.gitops_source_sha256 !== d.gitops_source_sha256 || s.image_receipt_sha256 !== d.image_receipt_sha256) return null;
    return s;
  } catch { return null; }
}

function signedDecision(root: string, line: ReadLine, original: ReadLine) {
  try {
    const d = line.data, link = line.kind === "accept" ? "accepts" : "rolled_back_deploy";
    if (!original.trusted || !SHIP_ID.test(original.id) || line.id === original.id || !SHIP_ID.test(line.id) || (line.kind !== "accept" && line.kind !== "rollback") ||
        (original.kind !== "deploy" && original.kind !== "rollback") || d[link] !== original.id ||
        original.target !== line.target || original.environment !== line.environment ||
        !line.commit || nowOf(original)?.commit !== line.commit || !line.by ||
        !d.provider || d.provider !== original.data.provider || d.rehearsal !== original.data.rehearsal ||
        typeof d.target_sha256 !== "string" || d.target_sha256 !== original.data.target_sha256 ||
        d.gitops_source_sha256 !== original.data.gitops_source_sha256 ||
        d.statement !== `deploys/${line.id}.json`) return null;
    const s = moveStatement(root, line), now = nowOf(line);
    if (!s || s[link] !== original.id || s.reason !== d.reason || !now?.commit) return null;
    return { d, s, now };
  } catch { return null; }
}

function reversalData(value: unknown): value is Obj {
  if (!isObj(value) || typeof value.ok !== "boolean" ||
      (value.blocked_before_write !== undefined && value.blocked_before_write !== true) ||
      (value.write_unconfirmed !== undefined && value.write_unconfirmed !== true)) return false;
  if ((value.ok || value.blocked_before_write) && value.write_unconfirmed !== undefined) return false;
  if ((value.ok || value.blocked_before_write) && value.failed_migration_deploy !== undefined) return false;
  return !value.ok || (value.blocked_before_write === undefined && value.waits === undefined);
}

function acceptanceReversal(data: unknown) {
  if (!reversalData(data) || !Array.isArray(data.ids) || !Array.isArray(data.tried) ||
      !data.tried.every(id => typeof id === "string" && SHIP_ID.test(id)) ||
      new Set(data.tried).size !== data.tried.length ||
      !isDeepStrictEqual(data.tried.slice(0, data.ids.length), data.ids)) return null;
  return { data, ids: data.ids, tried: data.tried };
}

/** Identify a signed hold without treating it as an accepted decision or
 * as proof that the database did or did not change. */
export function heldMigrationDecision(root: string, line: ReadLine, original: ReadLine,
    pending?: readonly string[]): "unconfirmed" | "before_write" | "application_held" | null {
  const evidence = signedDecision(root, line, original);
  if (!evidence || evidence.d.end !== "held" || evidence.now.state !== "held" ||
      evidence.s.asked_by !== line.by || !moveStatement(root, original)) return null;
  const { d, s, now } = evidence;
  if (line.kind === "accept") {
    const reversal = acceptanceReversal(d.data_back);
    if (s.exit_code !== 1 || now.commit !== line.commit || !reversal ||
        !isDeepStrictEqual(s.data_back, d.data_back) || s.operator_reported_configuration !== d.operator_reported_configuration) return null;
    const { data, ids, tried } = reversal;
    if (d.application_hold !== undefined || s.application_hold !== undefined) {
      const recovery = d.reconciliation;
      const recognized = d.application_hold === "reversal_reconciled"
        ? isObj(recovery) && typeof recovery.by === "string" && !!recovery.by.trim() &&
          typeof recovery.reason === "string" && !!recovery.reason.trim() &&
          typeof recovery.effects_sha256 === "string" && /^[0-9a-f]{64}$/.test(recovery.effects_sha256) &&
          recovery.migration_deploy === ids.at(-1)
        : recovery === undefined && (d.application_hold === "authority_changed" || d.application_hold === "application_unhealthy");
      return recognized && isDeepStrictEqual(s.reconciliation, recovery) &&
        s.application_hold === d.application_hold && data.ok === true &&
        ids.length > 0 && isDeepStrictEqual(ids, tried) && isDeepStrictEqual(ids, pending)
        ? "application_held" : null;
    }
    if (data.ok !== false) return null;
    if (data.blocked_before_write === true) return tried.length === ids.length ? "before_write" : null;
    return tried.length === ids.length + 1 ? "unconfirmed" : null;
  }
  const back = s.rollback, summary = d.rolled_back;
  if (!isObj(back) || !isObj(summary) || s.exit_code !== 0 || s.rollback_exit !== 1 ||
      !isObj(back.code) || back.code.ok !== true || back.code.unseen || back.code.unsure ||
      back.ok !== false || back.commit !== now.commit || summary.to !== now.commit ||
      summary.unseen || summary.ok !== false || !reversalData(back.data) || back.data.ok !== false ||
      !isDeepStrictEqual(back.data, summary.data)) return null;
  return back.data.blocked_before_write === true ? "before_write" : "unconfirmed";
}

/** A CLI exit and a path are insufficient. The signed statement must confirm the
 * same decision, build, operator and result as the original and terminal rows. */
export function decisionStatement(root: string, line: ReadLine, original: ReadLine): boolean {
  try {
    const proof = signedDecision(root, line, original);
    if (!proof) return false;
    const { d, s, now } = proof;
    if (line.kind === "accept") {
      const reversal = acceptanceReversal(d.data_back);
      return (d.data_back === undefined || (!!reversal && reversal.data.ok === true &&
        reversal.ids.length > 0 && isDeepStrictEqual(reversal.ids, reversal.tried))) &&
        s.application_hold === undefined && d.application_hold === undefined &&
        s.accepted_by === line.by && s.exit_code === 0 && d.end === "accepted" &&
        s.operator_reported_configuration === d.operator_reported_configuration && now.state === "live" &&
        (d.image_receipt_sha256 === undefined || (d.image_receipt_sha256 === original.data.image_receipt_sha256 &&
          s.receipt_sha256 === d.image_receipt_sha256 && now.image_digest === nowOf(original)?.image_digest)) &&
        now.commit === line.commit && isDeepStrictEqual(s.data_back, d.data_back);
    }
    const back = s.rollback as { ok?: boolean; commit?: string; code?: Record<string, unknown>; data?: unknown } | undefined;
    const reported = d.rolled_back as { ok?: boolean; to?: string; unseen?: boolean; data?: unknown } | undefined;
    if (s.asked_by !== line.by || s.exit_code !== 0 || back?.code?.ok !== true ||
        back.commit !== now.commit || reported?.to !== now.commit || back.ok !== reported.ok ||
        !isDeepStrictEqual(back.data, reported.data) || (back.data !== undefined &&
          (!reversalData(back.data) || (back.ok === true && back.data.ok !== true))) ||
        (d.image_receipt_sha256 !== undefined && back.code.image_digest !== now.image_digest) ||
        back.code.configuration_commit !== d.configuration_commit || back.code.configuration_attempt !== d.configuration_attempt) return false;
    return d.end === "rolled back"
      ? now.state === "live" && back.ok === true && s.rollback_exit === 0 && !reported.unseen && !back.code.unseen
      : d.end === "held" && now.state === "held" && back.ok === false && s.rollback_exit === 1 &&
        reported.unseen === true && back.code.unseen === true;
  } catch { return false; }
}

/** Writes the signed statement of one deploy, rollback or acceptance and returns its path. `loki verify <path>` checks it offline. */
export function writeStatement(recordDir: string, id: string, fields: Obj): string {
  const path = join(ensureSub(recordDir, "deploys"), `${id}.json`);
  writeAtomic(path, `${JSON.stringify(signed({ schema: DEPLOY_SCHEMA, ...fields }), null, 2)}\n`);
  return path;
}

/** The record folder of the repository a folder belongs to, made when it is missing. */
export function shipRecordDir(repoDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return repoRecord(repoDir, { env }).dir;
}

/** An agent session of a run may not say yes, approve or read a secret: those belong to a person. */
export function sessionProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  return env["LOKI_E10_STAGE"] ? "this is an agent session of a Loki run; only a person can do this, from their own terminal" : null;
}

const PERSON = /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,79}$/;
/** The person an action is recorded under: --by, else LOKI_ACTOR. A string that starts with "error:" is why there is none. */
export function personOf(by: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const name = (by ?? env["LOKI_ACTOR"] ?? "").trim();
  if (!name) return "error: name the person: --by <name> (or set LOKI_ACTOR)";
  return PERSON.test(name) ? name : "error: --by takes one name or address of up to 80 letters, digits, spaces and . _ @ + -";
}
