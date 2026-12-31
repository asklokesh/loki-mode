// GET /v1/ship/history: what was deployed where, with every check and rollback, for each repository on this machine; GET /v1/ship/plan: what a deploy would
// change, from `loki deploy plan --json`. New file: no route owned the ship record (loki-ts/src/ship/ledger.ts). Read only and loopback only, as the other routes that read this
// machine's folders. POST /v1/ship/accept, /rollback, /yes, /program and /to answer a held deploy by running the same `loki deploy` command the terminal
// runs, so the page and the terminal write the same ledger line and say the same sentence; nothing here deploys or names a secret. A change across
// repositories can take many minutes, so its command runs on its own (a Hub that restarts does not stop it): the click is answered at once, and
// GET /v1/ship/program/:id tells how it ended.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { Context } from "hono";
import { rollbackPrompt } from "../../../../../loki-ts/src/cli/registry.ts";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import type { ProgramMove } from "../../../../../loki-ts/src/ship/program_deploy.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import type { Db } from "../../db/migrate.ts";
import { consentWithdrawn, resolveToken, standingNow, startRight, tenantOf, USER_ID } from "../../db/tenancy.ts";
import { audit, recordAction } from "../audit.ts";
import { commandFailed } from "../error_words.ts";
import { changes, localRepos, prOutcomes, runs, workIndex } from "../../db/schema.ts";
import { stoppedFor } from "../stopper.ts";
import { acceptedStartFor, queueSettings } from "./queue.ts";
import { headCovered, sealedHeadOf, sealedHeadIn, type MergeTarget } from "../../../../../loki-ts/src/util/sealed_head.ts";
import { runCollect, spawnStart, StartRequests, type StartRequest } from "../spawn.ts";
import { runView } from "./decisions.ts";
import { resolveRepo, runBaseOf, runFolderOf } from "../repos.ts";
import { syncWork } from "../work_index.ts";
import { sameOrigin } from "./session_control.ts";
import { canStart, originOk } from "./start.ts";
import { repoDirsOf } from "./workspace.ts";
import { reposSeen, serviceRecord } from "../service_record.ts";
import { ownerHere } from "./work.ts";
import { detectType, digest } from "../../../../../loki-ts/src/ship/providers.ts";
import { fileKeyPath, secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { listParts, MARK_WORDS } from "../../../../../loki-ts/src/util/parts.ts";
import type { NeedAction } from "./needs.ts";
import { settlementAnswer } from "../settlement.ts";
import { alive, decisionStatement, effectBytes, heldMigrationDecision, isMove, moveStatement, SHIP_ID, ENVIRONMENTS as PLACES, gitopsReadback, gitopsSource, nowOf, paymentIncidentOrigin, paymentIncidentScope, readShip, readShipJournal, settled, shipRecordDir, standings, stepsNow, type ReadLine, type Standing } from "../../../../../loki-ts/src/ship/ledger.ts";
import { parseOnce } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { contractOf, stepWords } from "../../../../../loki-ts/src/knowledge/change_order.ts";
import { REPO_RE } from "../../../../../loki-ts/src/workspace/select.ts";
import { atSetup, completed, controllerObservation, databaseLine, dataWaits, goesBackTo, interruptedReversal, linesFor, moveJournal, openSchemaWrite, pendingReversal, reviewedReversal, signedReconciledAcceptance, signedReversal, uncertainReversal, unfinishedAcceptance, yesTo } from "../../../../../loki-ts/src/ship/environments.ts";
import { addTarget, FIRST_PLACE, firstPlace, productionPolicy } from "../../../../../loki-ts/src/ship/targets.ts";
import type { Environment } from "../../../../../loki-ts/src/ship/ledger.ts";
import { safeGit } from "../../../../../loki-ts/src/util/safe_git.ts";
import { redactDeep, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { keptAccessibility } from "../../../../../loki-ts/src/ship/accessibility.ts";
import { approvedSlugOnHost, cleanHost, currentIncidentProvider } from "../../../../../loki-ts/src/util/code_host.ts";
import { listRuns, recordDir, recordsHere, registeredCheckouts, repoId } from "../../../../../loki-ts/src/util/repo_record.ts";
import { projectDeliveryFacts, readRecords, UNREADABLE_DELIVERIES } from "../../../../../loki-ts/src/ship/deliver.ts";
import { deliveryAsks, deliveryOf, type DeliveryAsks } from "../../../../../loki-ts/src/ship/deliver_local.ts";
import { journeysState, type JourneysState } from "../../../../../loki-ts/src/ship/journeys.ts";
import { deliverState, rehearsalControl } from "../../../../../loki-ts/src/ship/merge_policy.ts";
import { cleanQuoted } from "../../../../../loki-ts/src/util/redact.ts";
import { auditSteps, cliAnswer, repairHeld, startRepair, workerReceipts } from "../follow.ts";
import { personKey } from "../auth.ts";
import { incidentLine } from "./signals.ts";
import { noticeName, tellDelivery } from "../notices.ts";
import { affectedFor } from "../affected.ts";
import { getLine, lineId, runOfFiring, turnOff, turnOn, upsertLine } from "../../db/lines.ts";
import { problemsOf, setClosing, type ProblemRow, type ProblemState } from "../../db/problems.ts";
import { readResult } from "../integrity.ts";
import { closingCheck, readCount } from "../../../../../loki-ts/src/ship/after_deploy.ts";
import { paymentIncidents, type PaymentIncidentScope } from "../../../../../loki-ts/src/ship/after_ship.ts";
import { LINES_DIR, readLine, slug, writeLine, type LineSpec } from "../../../../../loki-ts/src/lines/line_file.ts";
import { orgOfKey, outsideOrg } from "../lines_keeper.ts";
import { observedDeployEnds, type ShipRecord } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import { goalWords } from "./programs.ts";

export type RecoveryDecision = {
  org: string; repo: string; project: string; item: string; requester: string; invocation: string; change: string;
  trace_id: string; request_sha256: string; hold: string; miss: string; action_sha256: string;
};
export type RecoveryApproval = { id: string; actor: string; at: string; action_sha256: string };
const recoveryKind = "ship.recovery.approve";
const recoveryId = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,159}$/;
const recoveryHash = /^[a-f0-9]{64}$/;

type ApplicationHold = "authority_changed" | "application_unhealthy" | "reversal_reconciled";
const applicationHold = (value: unknown): value is ApplicationHold =>
  value === "authority_changed" || value === "application_unhealthy" || value === "reversal_reconciled";

function originalApplicationHold(lines: ReadLine[], finish: ReadLine, original: ReadLine): boolean {
  if (finish.data.application_hold === undefined || original.data.end !== "held") return false;
  const rows = lines.filter(l => l.id === finish.id);
  const started = rows[0];
  return rows.length === 2 && rows[1] === finish && !!started?.trusted && started.kind === "accept" &&
    started.data.end === "started" && started.data.accepts === original.id && started.by === finish.by &&
    started.target === finish.target && started.environment === finish.environment && started.commit === finish.commit &&
    started.data.target_sha256 === finish.data.target_sha256 && started.data.provider === finish.data.provider &&
    started.data.rehearsal === finish.data.rehearsal && started.data.reason === finish.data.reason &&
    started.data.gitops_source_sha256 === finish.data.gitops_source_sha256;
}

function recoveryDetail(a: RecoveryDecision): string {
  const { org, repo, project, item, requester, invocation, change, trace_id, request_sha256, hold, miss, action_sha256 } = a;
  if (![org, project, item, invocation, hold, miss].every(s => typeof s === "string" && recoveryId.test(s)) ||
      typeof repo !== "string" || repo.length > 240 || !REPO_RE.test(repo) || repo !== repo.toLowerCase() ||
      typeof change !== "string" || !change.startsWith(repo + "#") || !/^[1-9]\d{0,15}$/.test(change.slice(repo.length + 1)) ||
      !USER_ID.test(requester) || !/^[0-9a-f]{32}$/.test(trace_id) || !recoveryHash.test(request_sha256) ||
      !recoveryHash.test(action_sha256) || hold === miss) throw new Error("Invalid recovery decision");
  const detail = JSON.stringify({ org, repo, project, item, requester, invocation, change, trace_id, request_sha256, hold, miss, action_sha256 });
  if (detail.length > 1900) throw new Error("Recovery evidence exceeds audit storage");
  return detail;
}

function recoveryTime(at: string): number {
  const time = Date.parse(at);
  return Number.isFinite(time) && new Date(time).toISOString() === at ? time : NaN;
}

function completedRecoveryAt(db: Db, a: RecoveryDecision): number {
  const sql = db.$client;
  if (!sql.query("select 1 from project_repos where org_id = ? and project_id = ? and repo = ?").get(a.org, a.project, a.repo) ||
      tenantOf(db, a.repo) !== a.org || !acceptedStartFor(sql, a.org, a.requester, a.invocation, a.item)) return NaN;
  const item = sql.query(`select finished_at from queue_items where id = ? and org_id = ? and repo = ? and ref = ? and trace_id = ?
    and kind = 'start' and state = 'done' and result is not null`).get(a.item, a.org, a.repo, a.change, a.trace_id) as { finished_at: string } | null;
  return item ? recoveryTime(item.finished_at) : NaN;
}

/** The requester asked when their item was queued: a permission taken from them since ends that, even once it is given back. */
function requestWithdrawn(db: Db, a: RecoveryDecision): boolean {
  const item = db.$client.query("select created_at from queue_items where id = ? and org_id = ?").get(a.item, a.org) as { created_at: string } | null;
  return !item || consentWithdrawn(db.$client, a.org, a.requester, item.created_at);
}

function recoveryRows(db: Db, a: RecoveryDecision) {
  return db.$client.query(`select id, ts, actor, detail from actions
    where org_id = ? and target = ? and kind = ? and result = 'ok' order by id`)
    .all(a.org, a.item, recoveryKind) as { id: number; ts: string; actor: string; detail: string }[];
}

/** Internal local declaration. The caller supplies references from its verified ship journal. No route dispatches a repair. */
export function approveLocalRecovery(db: Db, bearer: string, a: RecoveryDecision, readOnly = false): RecoveryApproval {
  const detail = recoveryDetail(a);
  return db.$client.transaction(() => {
    const now = new Date(), actor = resolveToken(db, bearer, now);
    const signIn = actor?.kind === "user" ? db.$client.query("select name from api_tokens where id = ? and user_id = ? and org_id = ?")
      .get(actor.tokenId, actor.userId, a.org) as { name: string } | null : null;
    const allowed = actor?.kind === "user" && actor.userId && actor.role === "admin" && actor.orgId === a.org &&
      actor.userId !== a.requester && actor.scopes.includes("org:admin") &&
      (standingNow(db, a.org, actor.userId).repos?.includes(a.repo) ?? true) &&
      signIn && /^signin-(?:(?:invite|link|setup)-)?[a-f0-9]{16}$/.test(signIn.name);
    const finished = allowed ? completedRecoveryAt(db, a) : NaN;
    if (!allowed || !actor?.userId || !(finished <= now.getTime()) ||
        startRight(db, a.org, a.requester, [a.repo]) !== "ok" || requestWithdrawn(db, a)) throw new Error("Recovery decision is unavailable");
    const matching = recoveryRows(db, a).filter(row => {
      const saved = JSON.parse(row.detail);
      return saved.hold === a.hold || saved.miss === a.miss;
    });
    // a kept approval stands only while its admin has not lost a permission since giving it
    if (matching.length === 1 && consentWithdrawn(db.$client, a.org, actor.userId, matching[0]!.id)) throw new Error("Recovery decision is unavailable");
    const replayAt = matching.length === 1 ? recoveryTime(matching[0]!.ts) : NaN;
    if (replayAt >= finished && replayAt <= now.getTime() && matching[0]!.detail === detail && matching[0]!.actor === actor.label) {
      return { id: `hub-recovery-${matching[0]!.id}`, actor: actor.userId, at: matching[0]!.ts, action_sha256: a.action_sha256 };
    }
    if (matching.length || readOnly) throw new Error("Recovery decision conflicts with retained evidence");
    const at = now.toISOString(), id = recordAction(db.$client,
      { org: a.org, kind: recoveryKind, target: a.item, result: "ok", detail, ts: at, actor: actor.label });
    return { id: `hub-recovery-${id}`, actor: actor.userId, at, action_sha256: a.action_sha256 };
  }).immediate();
}

/** Historical read for a trusted local caller that already has the exact receipt. Does not assert current permission. */
export function retainedLocalRecovery(db: Db, a: RecoveryDecision, receipt: RecoveryApproval): boolean {
  return db.$client.transaction(() => {
    const approved = recoveryTime(receipt.at);
    if (!USER_ID.test(receipt.actor) || receipt.actor === a.requester || receipt.action_sha256 !== a.action_sha256 ||
        !(approved >= completedRecoveryAt(db, a) && approved <= Date.now())) return false;
    const rows = recoveryRows(db, a).filter(row => {
      const saved = JSON.parse(row.detail);
      return saved.hold === a.hold || saved.miss === a.miss;
    });
    return rows.length === 1 && rows[0]!.detail === recoveryDetail(a) && receipt.id === `hub-recovery-${rows[0]!.id}` &&
      receipt.at === rows[0]!.ts && rows[0]!.actor === `user:${receipt.actor}@${a.org}`;
  })();
}

/** The key of a folder's repository. The Hub asks for it of every checkout on every beat, and asking git takes two processes each time, so the answer is kept while the folder's git config is the same
 *  file at the same time. The name of a folder with no remote is its first commit, so it is kept only while HEAD's own log is the same too. A linked worktree is asked every time. */
const keysHeld = new Map<string, { mark: string; key: string }>();
function keyOf(dir: string): string {
  const stamp = (file: string): string => { try { const s = statSync(join(dir, ".git", file)); return `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return ""; } };
  const mark = stamp("config"); // empty for a linked worktree, or no repository
  const held = keysHeld.get(dir);
  if (mark && (held?.mark === mark || held?.mark === `${mark} ${stamp("logs/HEAD")}`)) return held.key;
  const log = stamp("logs/HEAD"), id = repoId(dir);
  if (mark && (!id.local || log)) keysHeld.set(dir, { mark: id.local ? `${mark} ${log}` : mark, key: id.key }); else keysHeld.delete(dir);
  return id.key;
}
/** One folder for each repository this machine has a record of. */
export function repositories(repoDir: string, want: string | null): { key: string; dir: string }[] {
  const out = new Map<string, string>();
  for (const dir of [repoDir, ...registeredCheckouts()]) {
    try {
      const key = keyOf(dir);
      if (!out.has(key)) out.set(key, dir);
    } catch {
      // not a repository any more
    }
  }
  return [...out].map(([key, dir]) => ({ key, dir })).filter((r) => want === null || r.key === want || r.key.endsWith(`/${want}`)).sort((a, b) => a.key.localeCompare(b.key));
}

const NO_COPY = "This Hub has no copy of this repository, so there is no delivery to show. Start work in this repository from this Hub first; its delivery shows here then.";
const ONLY_COPY = "This Hub has only Loki's own copy of this repository, which does not hold the rules a person set for it, so nothing was done.";
/** copy: dir is the record's own mirror.git. It has no working tree, so no .loki/policies.json: it is read from, and no act is judged or written in it. */
type Found = { key: string; dir: string; copy?: true };
/** The one way these routes find a repository's folder: a checkout this machine has a record of, else a folder the Hub knows, else the record's own mirror.git.
 *  keep: which repositories the caller may reach. A folder found past the first step counts only when its key is the repository that was asked for, with its host
 *  when the host was named. A list: the names of the several repositories that were meant. */
function folderOf(ctx: RouteCtx, repo: string | null, keep: (key: string) => boolean = () => true, all = repositories(ctx.repoDir, null)): Found | string[] | null {
  const want = repo?.toLowerCase() ?? null, parts = want?.split("/") ?? [];
  // A nested namespace that happens to end with a host and slug is not that host.
  const matches = (key: string): boolean => want === null || key === want ||
    (parts.length === 2 ? key.slice(key.indexOf("/") + 1) === want : parts.length === 1 && key.endsWith(`/${want}`));
  const named = all.filter((r) => matches(r.key) && keep(r.key)), exact = named.find((r) => r.key === want);
  if (!exact && named.length > 1) return named.map((r) => r.key);
  const first = exact ?? named[0];
  // Reading delivery can register a checkout. Registration must not hide a second host discovered by the Hub.
  if (!want || exact) return first ?? null;
  const slug = parts.length > 2 ? parts.slice(1).join("/") : want;
  const asked = (dir: string): Found | null => {
    try {
      const key = keyOf(dir);
      return !key.startsWith("local/") && matches(key) && keep(key) ? { key, dir } : null;
    } catch {
      return null; // not a repository
    }
  };
  const hits = repoDirsOf(ctx.db, slug, ctx.repoDir).map(asked).filter((x) => x !== null);
  if (first) hits.unshift(first);
  const keys = [...new Set(hits.map((x) => x.key))];
  if (keys.length > 1) return keys;
  if (hits[0]) return hits[0];
  const record = resolveRepo(ctx.db, slug)?.dir;
  const mirror = record ? join(record, "mirror.git") : null;
  const copy = mirror && statSync(mirror, { throwIfNoEntry: false })?.isDirectory() ? asked(mirror) : null;
  return copy && { ...copy, copy: true };
}
/** The folder for an owner/name. Where two hosts have that name, github.com's is meant, as everywhere else an owner/name is read. */
export function slugDir(ctx: RouteCtx, repo: string, /** the repositories, when the caller has read them */ all = repositories(ctx.repoDir, null)): Found | null {
  const found = folderOf(ctx, `github.com/${repo}`, undefined, all) ?? folderOf(ctx, repo, undefined, all);
  return Array.isArray(found) ? null : found;
}

/** What the ship records of this machine say was put where, for the counts of Montrics. A repository nothing was ever put anywhere from has no record; one
 *  whose folder is gone still counts, because what was put there was put there. */
export function shipRecords(): ShipRecord[] {
  const records = recordsHere();
  const recordCounts = new Map<string, number>();
  for (const { key } of records) recordCounts.set(key.toLowerCase(), (recordCounts.get(key.toLowerCase()) ?? 0) + 1);
  const hosts = new Map<string, Set<string>>();
  const keys = [...records.map(r => r.key), ...registeredCheckouts().flatMap(dir => {
    try { return [repoId(dir).key]; } catch { return []; }
  })];
  for (const key of keys) {
    const [host, ...parts] = key.toLowerCase().split("/");
    if (!host || host === "local" || parts.length !== 2) continue;
    const repo = parts.join("/"), seen = hosts.get(repo) ?? new Set<string>();
    seen.add(host); hosts.set(repo, seen);
  }
  return records.map(({ key, dir }) => {
    const local = key.startsWith("local/");
    const repo = local ? null : key.slice(key.indexOf("/") + 1).toLowerCase();
    const journal = readShipJournal(dir), history = readRecords(dir);
    const observed = !journal.complete || !!journal.lines.length || !!history.length || !!history.unreadable;
    let canonical = false;
    try { canonical = dir === recordDir(key); } catch { /* The record has no usable canonical namespace. */ }
    const holdsScope = !canonical || recordCounts.get(key.toLowerCase()) !== 1 || !local && (!repo || !REPO_NAME.test(repo) || key.toLowerCase() !== `github.com/${repo}` ||
      hosts.get(repo)?.size !== 1) || journal.lines.some(l => l.data.incident_scope !== undefined) || history.some(r => r.repo !== key);
    const state = holdsScope ? "repository_scope" : !journal.complete || history.unreadable ? "journal_unconfirmed" : local ? "local" : "public";
    if (state === "repository_scope" || state === "journal_unconfirmed") return { key, repo, state, observed, ends: [], delivered: [] };
    const { ends, ambiguousEnds, localActs } = observedDeployEnds(journal.lines);
    return { key, repo, state, observed, ends, ambiguousEnds, localActs, delivered: projectDeliveryFacts(key, history, journal.lines) };
  });
}

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENTS = ["production", "staging", "preview"] as const;
/** What goes back where in one repository. Targets that cannot be read, or are not set up any more, go back to nothing. */
export function backToIn(dir: string, lines: ReturnType<typeof readShip>): (target: string, environment: Environment) => string | null {
  let targets: ReturnType<typeof productionPolicy>["targets"] = [];
  try { targets = productionPolicy(dir).targets; } catch { /* no policy that can be read */ }
  return (target, environment) => { const t = targets.find((x) => x.name === target); return t ? goesBackTo(lines, t, environment) : null; };
}
/** The environments each target of one repository has. null for a target the policy does not name (one only the ship record knows), where nothing is ruled out. */
export function environmentsIn(dir: string): (target: string) => readonly Environment[] | null {
  let targets: ReturnType<typeof productionPolicy>["targets"] = [];
  try { targets = productionPolicy(dir).targets; } catch { /* no policy that can be read */ }
  return (target) => targets.find((x) => x.name === target)?.environments ?? null;
}
/** The targets of one repository that run on this computer. A policy that cannot be read names none. */
function localIn(dir: string): string[] {
  try { return productionPolicy(dir).targets.filter((x) => x.provider === "local").map((x) => x.name); } catch { return []; }
}
/** The ports the places of this computer have, whichever repository names them: one port runs one build. */
const portsHere = (repoDir: string): number[] => repositories(repoDir, null).flatMap(({ dir }) => {
  try { return productionPolicy(dir).targets.map((t) => (t as { local?: { port?: number } }).local?.port).filter((p): p is number => typeof p === "number"); } catch { return []; }
});
/** The kind of app a folder holds when its policy file names no target; null when it holds none, has one, or cannot be read. */
function noPlaceKind(dir: string): string | null {
  try { return (productionPolicy(dir).targets.length ? "" : detectType(dir)) || null; } catch { return null; }
}
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME = /^[^\s-][^\u0000-\u001f\u007f]{0,99}$/;
const clean = (t: string): string => t.replace(/[\u0000-\u001f\u007f]/g, " ").trim();

/** Lines of a command as sentences after one another: each starts with a capital and ends with its own stop. */
const sentences = (lines: readonly string[]): string => lines.map((l) => l.replace(/[;,\s]+$/, "")).filter(Boolean).map((l) => `${l.charAt(0).toUpperCase()}${l.slice(1)}${/[.!?:]$/.test(l) ? "" : "."}`).join(" ");
/** What `loki deploy accept|rollback` printed, as one sentence for the page: its lines but the signed statement. A refusal prints "Not done: X." and
 *  one "  - reason" line for each reason on stderr: the reasons are the answer. */
export function deploySay(r: { exit: number | null; stdout: string; stderr: string }): { ok: boolean; say: string; command_said?: string } {
  const lines = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter(Boolean);
  if (r.exit === 0) return { ok: true, say: sentences(lines(r.stdout).filter((l) => !l.startsWith("statement:"))) };
  const err = lines(r.stderr.replace(/^loki deploy(?: [a-z]+)?: /gm, "")), reasons = err.filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  const say = sentences(reasons.length ? reasons : err) || sentences(lines(r.stdout).filter((l) => !l.startsWith("statement:"))) || "The command did not finish.";
  const no = commandFailed(`${r.stdout}\n${r.stderr}`, "Loki could not do this. Read what the command said, then try again.", say);
  return { ok: false, say: no.error, ...(no.error !== say && no.command_said ? { command_said: no.command_said } : {}) };
}

type Moved = { ok: true; move: unknown } | { ok: false; error: string; move?: unknown; command: string; command_said?: string };
/** The steps of a change in words: the home repository is "." in the record, which names nothing on a page. twice: it moves one repository in two steps, so
 *  past preview each step is moved by itself (ship/program_deploy.ts). */
export function stepNames(order: readonly string[], home: string): { titles: Record<string, string>; twice: boolean } {
  const repos = order.map((x) => contractOf(x) ?? x);
  return { titles: Object.fromEntries(order.map((x) => [x, stepWords(x, home).replace(" (this checkout)", "")])), twice: new Set(repos).size < repos.length };
}
interface ProgramIntent { dir: string; since: number; program: string; digest?: string; target: string; environment: string; by: string; reverse: boolean }
/** The command names a move, but only its own signed final line can confirm where the steps ended. */
function confirmedProgram(m: Partial<ProgramMove>, ask: ProgramIntent): boolean {
  if (!m.move_id || m.program !== ask.program || m.target !== ask.target || m.environment !== ask.environment ||
      typeof m.composite_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(m.composite_sha256) ||
      (ask.digest !== undefined && m.composite_sha256 !== ask.digest) ||
      !Array.isArray(m.order) || !m.order.length || !Array.isArray(m.moved) || !Array.isArray(m.rolled_back) || typeof m.rehearsal !== "boolean") return false;
  if (m.ok) {
    const done = ask.reverse ? m.rolled_back : m.moved;
    if ((ask.reverse ? m.moved : m.rolled_back).length || m.waits || m.refused?.length || !isDeepStrictEqual(done.map((x) => x.step), m.order) ||
        done.some((x) => ask.reverse ? x.end !== "rolled back" && x.end !== "not there" : x.end !== "accepted")) return false;
  }
  const rows = (a: ProgramMove["moved"]) => a.map((x) => ({ step: x.step, ship: x.ship_id, end: x.end }));
  const line = readShip(ask.dir).findLast((l) => l.id === m.move_id && l.kind === "program");
  if (!line?.trusted || !(Date.parse(line.at) >= ask.since) || line.by !== ask.by || line.target !== ask.target || line.environment !== ask.environment) return false;
  const d = line.data;
  return d["end"] !== "started" && d["program"] === ask.program && d["composite_sha256"] === m.composite_sha256 && d["reverse"] === ask.reverse &&
    d["ok"] === m.ok && d["rehearsal"] === m.rehearsal && d["waits"] === m.waits && isDeepStrictEqual(d["order"], m.order) &&
    isDeepStrictEqual(d["moved"], rows(m.moved)) && isDeepStrictEqual(d["rolled_back"], rows(m.rolled_back));
}

/** How a program move ended, from what its command printed (its log): the JSON of the move, or the sentences it stopped with. */
export function moveEnd(r: Pick<StartRequest, "log" | "exit" | "signal" | "command" | "cwd">, ask?: ProgramIntent): Moved {
  let said = "";
  try { said = r.log ? readFileSync(r.log, "utf8").slice(-1_000_000) : ""; } catch { /* its output was not kept */ }
  const strings = (x: unknown): boolean => Array.isArray(x) && x.every((s) => typeof s === "string");
  let move: Partial<ProgramMove> | null = null;
  for (const l of said.split("\n").reverse()) {
    if (!l.startsWith("{")) continue;
    try {
      const j = JSON.parse(l) as Partial<ProgramMove>;
      if (typeof j.ok === "boolean" && strings(j.order) && (j.refused === undefined || strings(j.refused)) &&
          Array.isArray(j.moved) && Array.isArray(j.rolled_back) &&
          [...j.moved, ...j.rolled_back].every((x) => x && typeof x.step === "string" && typeof x.end === "string" && strings(x.say))) {
        // Only the history route publishes recorded probes from signed rows.
        const { phase_health: _probes, ...answer } = j;
        move = answer; break;
      }
    } catch { /* another line */ }
  }
  const progressed = move && [...(move.moved ?? []), ...(move.rolled_back ?? [])].some((x) => x.end !== "refused" && x.end !== "not reached");
  if ((r.exit === 0 && !move?.ok) || (move?.ok && (r.exit !== 0 || !!r.signal)) ||
      (move && (move.ok || move.move_id || (ask && progressed)) && (!ask || !confirmedProgram(move, ask))))
    return { ok: false, error: "The signed result of this move could not be confirmed. Check the deployment record before retrying.", command: r.command };
  if (move?.ok === true && r.exit === 0) return { ok: true, move };
  const no = (error: string): Moved => ({ ok: false, error, ...(move ? { move } : {}), command: r.command });
  // the command's own answer first: which step refused, or how each step ended; its other lines only when it gave none
  if (move?.refused?.length) return no(move.refused.join("; "));
  if (move?.rehearsal) return no("The rehearsal did not finish successfully. It does not confirm a deployment.");
  const titles = stepNames(move?.order ?? [], basename(r.cwd)).titles, name = (step: string): string => titles[step] ?? step;
  const waits = move?.moved?.find((x) => x.step === move.waits), forward = !!move?.moved?.length, rows = forward ? move!.moved! : move?.rolled_back ?? [];
  if (waits) return no(`It waits at ${name(waits.step)}: ${waits.end === "held" ? "its new build is there, on hold" : "nobody knows whether its new build is there"}. The steps before it stay. ${waits.end === "held" ? "Accept that build, then" : "Look at it, then"} put the change live again to go on with the rest, or take the change back.`);
  if (rows.length) return no(`The change did not go through: ${rows.map((x) => `${name(x.step)} ${forward && x.end === "held" ? "did not pass, and its new build is not there" : x.end}`).join(", ")}.`);
  if (r.signal || typeof r.exit !== "number") return no("The move was stopped before it ended, so part of it may be there. Its card says how far it got.");
  if (!said.trim()) return no("The move ended without an answer. Its card says how far it got.");
  const end = deploySay({ exit: r.exit, stdout: "", stderr: said });
  return { ...no(end.say), ...(end.command_said ? { command_said: end.command_said } : {}) } as Moved;
}

/** One plan of `loki deploy plan --json`, with what is known of how its provider was tried (providers/conformance/deploy). */
export interface PlanView { target: string; environment: string; provider: string; commit: string; keys_from: string; /** the declared exposure limit, and whether it can be enforced */ exposure?: string; ok: boolean; changes: string[]; note: string; unsupported?: true; /** the target names no plan command: the move can be made, what it changes is not listed */ unlisted?: true; /** what is missing before this build can go there, one sentence each */ blocked: string[]; /** the step a person can take now: put it in that environment first, or say yes to this build */ next: "preview" | "staging" | "yes" | null; /** this build runs there now */ there?: true; tried: { adapter: string; mark: "real" | "stand-in" | "not run"; words: string; against: string | null; checked_at: string | null } }
export interface ShipPlanAnswer { plans: PlanView[]; digest: string; can_decide: boolean }
/** One problem an app's alerts named, as the app card shows it. */
export interface ProblemView { deployment?: { id: string; repo: string; target: string; environment: "production"; commit: string | null } | null; id: string; title: string; times: number; first_at: string; last_at: string; state: ProblemState; say: string; work: { source_id: string | null; run_id: string | null; pr_url: string | null; label: string | null } | null; live_at: string | null; before: number | null; after: number | null; checked_at: string | null }
export interface LookAfterAnswer { target: string; on: boolean; waits: boolean; job: string | null; monitor_owner: string | null; address: string | null; /** the name of the sender's secret, and where a person reads it */ sender: string; sender_at: string | null; say: string; mark: "stand-in" | "real" | "not run"; can: { switch: boolean }; /** a job file that is not the one Loki writes and nobody said yes to: what a person has to read before the yes, which is said to this sha256 */ shown: JobShown | null; problems: ProblemView[] }
export interface JobShown { file: string; sha256: string; what: string; where: string; senders: string[]; leave: LineSpec["leave"]; owner: string; stand_in: string }
export interface AppDoor { target: string; open: { environment: string; url: string } | null; actions: NeedAction[] }
type PlanRow = Omit<PlanView, "tried" | "keys_from"> & { keys_from: string | null };

const recordedTime = (at: unknown): at is string => typeof at === "string" && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
const recordedDigest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

/** Historical probes can cover only part of a rollout. Never forward the raw records or drop just a bad row. */
function recordedHealth(line: ReadLine) {
  const checks = line.data["phase_health"];
  if (!line.trusted || line.data["rehearsal"] !== true || !Array.isArray(checks) || !checks.length ||
      (line.environment !== "preview" && line.environment !== "staging" &&
        !(line.kind === "program" && line.environment === "production"))) return;
  const result = [];
  for (const check of checks) {
    if (!check || typeof check !== "object") return;
    const { service, environment, commit, deploy, status, http, attempts, at, customer } = check;
    if (typeof service !== "string" || !REPO_RE.test(service) || service.split("/").some(x => x === "." || x === "..") ||
        (environment !== line.environment && !(line.environment === "staging" && environment === "preview") &&
          !(line.environment === "production" && environment === "staging")) ||
        typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
        typeof deploy !== "string" || !SHIP_ID.test(deploy) ||
        (status !== "healthy" && status !== "FAILED_HEALTH") ||
        (http !== null && (!Number.isInteger(http) || http < 100 || http > 599)) ||
        (status === "healthy") !== (http >= 200 && http < 300) ||
        !Number.isSafeInteger(attempts) || attempts < 1 ||
        !recordedTime(at)) return;
    // A failed service probe never runs the examples. An interrupted read may have no responses.
    if (customer !== undefined && (!recordedDigest(line.data["release_sha256"]) || status !== "healthy" ||
        !customer || typeof customer !== "object" || Array.isArray(customer) ||
        !recordedDigest(customer.pin) || !recordedDigest(customer.observations_sha256) ||
        !["passed", "failed", "unknown"].includes(customer.status) ||
        !Number.isSafeInteger(customer.reads) || customer.reads < (customer.status === "unknown" ? 0 : 1))) return;
    result.push({ service, environment, status, http, attempts, at,
      ...(customer ? { customer: { status: customer.status, reads: customer.reads } } : {}) });
  }
  return result;
}

/** Join in journal order. A later sample can describe an earlier rehearsal, never a different rollout of the same program. */
function latestMonitoring(lines: readonly ReadLine[]) {
  const moves = new Map<string, ReadLine>(), latest = new Map<ReadLine, ReadLine>();
  for (const line of lines) {
    if (!line.trusted || line.data["rehearsal"] !== true) continue;
    const { move, program, composite_sha256: digest } = line.data;
    if (line.kind === "program") {
      if (line.data["ok"] === true && line.data["reverse"] === false && line.data["end"] !== "started" &&
          SHIP_ID.test(line.id) && typeof program === "string" && PROGRAM.test(program) &&
          typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) moves.set(line.id, line);
      continue;
    }
    if (line.kind !== "program_check" || typeof move !== "string") continue;
    const prior = moves.get(move);
    if (prior && prior.target === line.target && prior.environment === line.environment &&
        prior.data["program"] === program && prior.data["composite_sha256"] === digest) latest.set(prior, line);
  }
  return latest;
}

/** Test freshness at the time of the check. Historical samples never assert current health. */
function observationAt(o: NonNullable<ProgramMove["reconciliation"]>[number] | undefined, row: ReadLine, checked: number) {
  if (!o || o.environment !== row.environment || (o.source !== "operator_report" && o.source !== "operation_pair") || o.move_id !== row.id ||
      !Number.isInteger(o.max_age_s) || o.max_age_s < 1 || o.max_age_s > 3600 ||
      typeof o.boundary_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(o.boundary_sha256)) return null;
  // These flags identify the check, including while waiting. Keep paths, digests, operation IDs and raw reports private.
  const paired = o.source === "operation_pair", intake = o.expected_operations_sha256;
  if (intake !== undefined && (!paired || typeof intake !== "string" || !/^[a-f0-9]{64}$/.test(intake))) return null;
  if (o.outcome_pinned !== undefined && (o.outcome_pinned !== true || intake === undefined)) return null;
  // A pinned expectation is not evidence that either report has arrived or that the result matches.
  const signed = o.outcome_pinned === true && o.state !== "waiting";
  if (o.reports_verified !== (signed ? true : undefined)) return null;
  const base = { ...(paired ? { matched_operations: true as const } : {}), ...(intake !== undefined ? { intake_pinned: true as const } : {}),
    ...(o.outcome_pinned ? { outcome_pinned: true as const } : {}) };
  if (o.state === "waiting" && o.totals === undefined) return { ...base, state: "waiting" as const };
  if (!o.totals || !recordedTime(o.observed_at)) return null;
  const at = Date.parse(o.observed_at), expiry = at + o.max_age_s * 1000;
  if (at > checked || at < Date.parse(row.at) || !Number.isFinite(Date.parse(row.at)) ||
      !Number.isFinite(new Date(expiry).getTime()) || expiry <= checked) return null;
  const { expected, settled, pending, failed, duplicate, unknown } = o.totals;
  if (![expected, settled, pending, failed, duplicate, unknown].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (paired && expected === 0) || expected !== settled + pending + failed + duplicate + unknown ||
      o.state !== (expected === settled ? "observed_clear" : "outstanding")) return null;
  return { ...base, ...(signed ? { reports_verified: true as const } : {}),
    state: o.state, observed_at: o.observed_at, expires_at: new Date(expiry).toISOString(),
    totals: { expected, settled, pending, failed, duplicate, unknown } };
}

/** Validate only the last matching sample. A malformed observation cannot restore an older green result. */
function monitoringOf(move: ReadLine, line?: ReadLine) {
  // Check the latest sample here so a mismatched release cannot leave an older success visible.
  const release = move.data["release_sha256"];
  if (!line || line.commit !== null || !SHIP_ID.test(line.id) || typeof line.by !== "string" || !line.by.trim() ||
      line.data["release_sha256"] !== release ||
      (release !== undefined && !recordedDigest(release)) ||
      !recordedTime(line.at) || !recordedTime(move.at) || line.at < move.at ||
      (line.environment !== "preview" && line.environment !== "staging")) return;
  const { state, sample, samples, auto_rollback, phase_health } = line.data;
  if ((state !== "healthy" && state !== "degraded" && state !== "held") || typeof auto_rollback !== "boolean" ||
      typeof sample !== "number" || !Number.isSafeInteger(sample) || sample < 1 ||
      typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < sample || samples > 120 ||
      (auto_rollback && samples < 2) || !Array.isArray(phase_health)) return;
  const checks = state === "held" && !phase_health.length ? [] : recordedHealth(line);
  const installed = move.data["phase_health"];
  if (!checks || !Array.isArray(installed) || !recordedHealth(move)) return;
  // The observer walks the original signed member order. Only a held sample may stop early.
  const baseline = installed.filter(h => h.environment === line.environment);
  if (!baseline.length || baseline.some(h => h.status !== "healthy" || (h.customer && h.customer.status !== "passed")) ||
      new Set(baseline.map(h => h.service)).size !== baseline.length ||
      (state !== "held" && checks.length !== baseline.length) ||
      checks.some((c, i) => c.environment !== line.environment || c.at < move.at || c.at > line.at ||
        c.service !== baseline[i]?.service || phase_health[i].commit !== baseline[i].commit ||
        phase_health[i].deploy !== baseline[i].deploy ||
        (c.status === "healthy" && phase_health[i].customer?.pin !== baseline[i].customer?.pin) ||
        (c.customer && (c.customer.status === "unknown" ? c.customer.reads > baseline[i].customer.reads :
          c.customer.reads !== baseline[i].customer.reads)))) return;
  // A rollout with application effects cannot fall back to HTTP-only monitoring.
  const observations = line.data["observations"];
  let outcome;
  if (observations !== undefined || move.data["observations"] !== undefined) {
    if (auto_rollback || !Array.isArray(move.data["observations"]) || !Array.isArray(observations) || observations.length !== 1) return;
    const report = observationAt(observations[0], move, Date.parse(line.at));
    if (!report?.outcome_pinned || (report.state === "waiting" && state !== "held")) return;
    outcome = report.state === "waiting" ? { state: report.state } : {
      state: report.state, reports_verified: report.reports_verified, observed_at: report.observed_at, totals: report.totals,
    };
  }
  if (state !== "held" && checks.some(c => c.customer?.status === "unknown")) return;
  const failed = checks.some(c => c.status === "FAILED_HEALTH" || c.customer?.status === "failed") || outcome?.state === "outstanding";
  if ((state === "healthy" && failed) || (state === "degraded" && !failed)) return;
  return { at: line.at, state, sample, samples, auto_rollback, checks, ...(outcome ? { outcome } : {}) };
}

/** The move ID selects the latest signed rehearsal, never a command or file supplied by the browser.
 * A completed infrastructure rollback can still have outstanding customer requests. Inspect the
 * same read-only plan as the CLI and return counts only, never a file name, error log or authority. */
export async function customerReview(bin: string, found: Found, move: string, target: string, environment: string) {
  if (found.copy || !SHIP_ID.test(move) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(target) ||
      (environment !== "preview" && environment !== "staging")) return null;
  const latest = () => moveJournal(recordDir(found.key), target, true)?.findLast(
    l => l.target === target && l.environment === environment && l.kind === "program");
  const row = latest(), program = row?.data["program"], sha = row?.data["composite_sha256"];
  if (!row?.trusted || row.id !== move || row.data["end"] === "started" || row.data["rehearsal"] !== true ||
      !Array.isArray(row.data["observations"]) || typeof program !== "string" || !PROGRAM.test(program) ||
      typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) return null;
  const ran = await deliveryIo.run([bin, "deploy", "program", program, "--plan", "--target", target, "--environment", environment,
    "--sha256", sha, "--require-workspace-digest", "--json"], found.dir, 30_000);
  if (!isDeepStrictEqual(row, latest())) return null;
  try {
    const j = JSON.parse(ran.stdout);
    if (j.mode !== "local_review" || j.authorized !== false || j.rehearsal !== true || j.program !== program ||
        j.target !== target || j.environment !== environment || j.composite_sha256 !== sha || j.signed_verdict !== "VERIFIED" ||
        j.outcome !== "VERIFIED" || typeof j.ok !== "boolean" || ran.exit !== (j.ok ? 0 : 1) || !Array.isArray(j.refused) ||
        j.ok !== (j.refused.length === 0) || !Array.isArray(j.reconciliation)) return null;
    const rows = (j.reconciliation as NonNullable<ProgramMove["reconciliation"]>).filter(o => o.environment === environment);
    const checked = Date.now();
    const report = rows.length === 1 && observationAt(rows[0], row, checked);
    if (!report || (j.ok && report.state !== "observed_clear")) return null;
    return { move, environment, checked_at: new Date(checked).toISOString(), plan_passed: j.ok as boolean, ...report };
  } catch { return null; }
}

/** The plan the terminal makes, read again: the rows as the command printed them, or why there are none. Anything but its JSON is not a plan. */
async function planOf(bin: string, folder: string, target: string, environment: string): Promise<{ rows: PlanRow[] } | { error: string; command_said?: string }> {
  const ran = await runCollect([bin, "deploy", "plan", environment, "--target", target, "--json"], folder);
  try {
    const j = JSON.parse(ran.stdout.trim().split("\n").findLast((l) => l.startsWith("{")) ?? "") as { plans?: unknown };
    if (Array.isArray(j.plans)) return { rows: j.plans as PlanRow[] };
  } catch { /* not JSON */ }
  const said = deploySay(ran);
  return { error: said.ok || !said.say ? "The plan could not be read." : said.say, ...(said.command_said ? { command_said: said.command_said } : {}) };
}
const viewOf = (rows: PlanRow[]): PlanView[] => {
  const parts = listParts();
  return rows.map((r) => {
    const part = parts.find((x) => x.id === `deploy/${r.provider}`);
    const mark = part?.mark ?? "not run";
    // the page has a button for the missing step, so the command that a terminal needs is left out of the sentence
    return { ...r, keys_from: r.keys_from ?? "", blocked: (r.blocked ?? []).map((x) => (r.next ? x.replace(/: loki deploy (to|yes) .*$/, "") : x)), next: r.next ?? null, tried: { adapter: r.provider, mark, words: MARK_WORDS[mark], against: part?.against ?? null, checked_at: part?.checked_at ?? null } };
  });
};
const THIS_MACHINE = "The person who runs this Hub does this from their own machine.";
const PLACE: Record<string, string> = { preview: "preview", staging: "staging", production: "live" };
/** The address to open and the moves the record says can be asked, for each target of the standings. backTo: the build a rollback there goes back to, null for none. */
export function doorsOf(repo: string, standing: ReturnType<typeof standings>, may: boolean, backTo: (target: string, environment: Environment) => string | null, o: { environmentsOf?: (target: string) => readonly Environment[] | null; head?: string | null; /** delivery is on: the one batch card asks, so no button puts a build forward here */ delivers?: boolean; /** the targets that run on the Hub's computer: one has its door before its first build, or nothing could be put there */ local?: readonly string[]; gitops?: readonly string[] } = {}): AppDoor[] {
  const environmentsOf = o.environmentsOf ?? (() => null), head = o.head ?? null;
  /** "Put it live" is never offered where that very build is live already */
  const liveAtHead = (s: Standing | undefined): boolean => !!head && s?.state === "live" && !!s.commit && (s.commit === head || head.startsWith(s.commit));
  const instead = may ? null : THIS_MACHINE;
  return [...new Set([...standing.map((x) => x.target), ...(o.local ?? [])])].map((target): AppDoor => {
    const at = (e: string) => standing.find((x) => x.target === target && x.environment === e);
    // an address on the Hub's computer is a link only for a viewer who may act here: to anyone else it would be their own computer
    const opens = (url: string): boolean => /^https:\/\//i.test(url) || (may && /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/|$)/i.test(url));
    const best = (["production", "staging", "preview"] as const).map((e) => ({ e, s: at(e) })).find((x) => x.s?.url && opens(x.s.url));
    const post = (id: NeedAction["id"], label: string, path: string, environment: string, ask: NeedAction["ask"], confirm: string | null): NeedAction => ({
      id, label, primary: false, method: "POST", path, body: { repo, target, environment,
        ...(id === "take_back" ? { expected_deploy: at(environment)?.deploy,
          ...(o.gitops?.includes(target) ? { gitops_move: at(environment)?.deploy } : {}) } : {}) }, ask, confirm, instead,
    });
    const actions: NeedAction[] = [];
    // a place the target does not have is not offered: its plan would be empty and say nothing
    const has = (e: Environment): boolean => environmentsOf(target)?.includes(e) ?? true;
    // a place on this computer whose one environment is preview: the same move, asked for preview
    if (!o.delivers && o.local?.includes(target) && !has("staging") && has("preview") && at("preview")?.state !== "held" && !liveAtHead(at("preview"))) actions.push(post("put_staging", "Start it on this computer", "/v1/ship/to", "preview", [], null));
    if (!o.delivers && has("staging") && at("staging")?.state !== "held" && !liveAtHead(at("staging"))) actions.push(post("put_staging", "Put it in staging", "/v1/ship/to", "staging", [], null));
    if (!o.delivers && has("production") && at("staging")?.state === "live" && at("production")?.state !== "held" && !liveAtHead(at("production"))) actions.push(post("put_live", "Put it live", "/v1/ship/to", "production", [{ name: "confirm", label: "Type production to confirm", required: true }], null));
    // one button for each place that has an earlier build to go back to, each saying which place it is about
    for (const there of ["preview", "staging", "production"] as const) {
      const to = at(there)?.state === "live" || at(there)?.state === "held" ? backTo(target, there) : null;
      if (to && SHIP_ID.test(at(there)?.deploy ?? "")) actions.push(post("take_back", `Take back ${PLACE[there]}`, "/v1/ship/rollback", there, [{ name: "reason", label: "Reason", required: true }, ...(there === "production" ? [{ name: "confirm", label: "Type production to confirm", required: true }] : [])], rollbackPrompt(`${target} in ${there}`, `build ${to.slice(0, 12)}`)));
    }
    return { target, open: best ? { environment: best.e, url: best.s!.url! } : null, actions };
  });
}

/** The commit a deploy from this folder would put: its HEAD, null when it cannot be read. */
const headOf = (dir: string): string | null => { try { return safeGit(dir, ["rev-parse", "HEAD"]).trim() || null; } catch { return null; } };

/** The six words of a place, as the Deploys page says them. */
export type CellState = "live" | "moving" | "held" | "failed" | "unknown" | "taken_back" | "never";
/** One place of one app: what is there, how it got there and who did it, how long it took, and the acts that can be asked of it next. */
export interface Cell { environment: Environment; state: CellState; commit: string | null; at: string | null; healthy: boolean; url: string | null; rehearsal: boolean; who: string | null; took_s: number | null; say: string | null; /** with taken_back: the build that was taken off */ taken_off: string | null; deploy: string | null; acts: NeedAction[] }
/** Who asked for a line (the person who said it), null for what Loki did itself, and how many seconds its move took (its end against its start). */
export const whoOf = (l: ReadLine): string | null => { const a = l.data["asked_by"]; return typeof a === "string" && a ? a : l.by; };
export function tookOf(lines: readonly ReadLine[], l: ReadLine): number | null {
  if (l.data["end"] === undefined || l.data["end"] === "started") return null;
  const start = lines.find((x) => x.id === l.id), ms = start && start !== l ? Date.parse(l.at) - Date.parse(start.at) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : null;
}
/** The places of every app of a repository, one word each (S9). A move that is running now is moving; one that was cut off is failed; a take-back that ended is
 *  taken back until another build is put there. A place the app has and nothing was ever put in is never. Acts are the door's, split by place. */
export function matrixOf(lines: readonly ReadLine[], standing: readonly Standing[], doors: readonly AppDoor[], environmentsOf: (target: string) => readonly Environment[] | null = () => null): { target: string; cells: Cell[] }[] {
  const moves = settled(lines).filter((l) => l.trusted && (l.kind === "deploy" || l.kind === "rollback" || l.kind === "accept") && l.target !== null && l.environment !== null);
  const targets = [...new Set([...standing.map((x) => x.target), ...moves.map((l) => l.target!)])].sort();
  return targets.map((target) => {
    const cells: Cell[] = [];
    for (const environment of PLACES) {
      const st = standing.find((x) => x.target === target && x.environment === environment), newest = moves.findLast((l) => l.target === target && l.environment === environment);
      if (!st && !newest && !(environmentsOf(target)?.includes(environment) ?? false)) continue;
      const acts = (doors.find((d) => d.target === target)?.actions ?? []).filter((a) => a.body?.["environment"] === environment);
      const base = { environment, commit: st?.commit ?? newest?.commit ?? null, at: st?.at ?? newest?.at ?? null, healthy: st?.healthy ?? false, url: st?.url ?? null, rehearsal: (st?.rehearsal ?? newest?.data["rehearsal"]) === true, who: newest ? whoOf(newest) : null, took_s: newest ? tookOf(lines, newest) : null, taken_off: null as string | null, deploy: st?.deploy ?? newest?.id ?? null, acts };
      const reason = (newest?.data["decision"] as { reason?: unknown } | null | undefined)?.reason;
      if (!newest) { cells.push({ ...base, state: "never", say: null }); continue; }
      const end = newest.data["end"];
      if (end === "started") { cells.push(alive(newest.data["pid"]) ? { ...base, state: "moving", say: null } : { ...base, state: "failed", say: "It started and did not end, so what is there is not known." }); continue; }
      if (newest.kind === "rollback" && end === "rolled back") { cells.push({ ...base, state: "taken_back", taken_off: newest.commit, say: typeof newest.data["reason"] === "string" ? newest.data["reason"] : null }); continue; }
      const state: CellState = st?.state === "live" ? "live" : st?.state === "held" ? "held" : st?.state === "empty" ? "never" : "failed";
      cells.push({ ...base, state, say: state === "failed" || state === "held" ? (typeof reason === "string" ? reason : null) : null });
    }
    return { target, cells };
  });
}

const jobOf = (target: string): string => `look-after-${slug(target)}`;
/** Where the secret of a target's alert sender is kept (secret_stores.ts): one for each job, so no two repositories share one. */
const senderOf = (target: string, line: string): string => `jobs/${jobOf(target)}-${line.slice(0, 8)}.key`;
const kept = (sender: string): boolean => { try { return !!secretStore(process.env).read(sender)?.trim(); } catch { return false; } };
/** Where a person reads that secret. The value itself is never in an answer. */
const keptAt = (sender: string): string => {
  const store = (process.env["LOKI_SECRET_STORE"] || "file").trim().toLowerCase();
  try { return store === "file" ? `${fileKeyPath(sender, process.env)}, on this machine` : `the ${store} secret store, under ${sender}`; } catch { return sender; }
};
const LOOK_AFTER_WHAT = (target: string): string => `The app ${target} sent an alert. Read the alert data below, find the cause in this repository, and propose a fix as a pull request. Change only what the problem needs.`;

const lookAfterSpec = (target: string, id: string, by: string): LineSpec => ({ version: 1, name: jobOf(target), when: { kind: "alertmanager", senders: [senderOf(target, id)] }, what: LOOK_AFTER_WHAT(target), where: ".", leave: { actions: [] }, owner: by, stand_in: by });
/** The job file as a person has to see it, or null when it is exactly the one this press would write. */
const jobShown = (file: { file: string; sha256: string; line: LineSpec }, target: string, id: string, by: string): JobShown | null => {
  const l = file.line, plain = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
  return isDeepStrictEqual(plain(l), plain(lookAfterSpec(target, id, by))) ? null : { file: file.file, sha256: file.sha256, what: l.what, where: l.where, senders: "senders" in l.when ? l.when.senders : [], leave: l.leave, owner: l.owner, stand_in: l.stand_in };
};

/** The one seam between the delivery routes and the engine, so a test can stand in for it. */
export const deliveryIo = { run: runCollect, deliveryOf, deliveryAsks, journeysState };
/** Bind the confirmation to the staged build, the target policy, the changes it contains and the people currently allowed to approve it. */
export const batchDigest = (b: DeliveryAsks["batches"][number]): string =>
  digest([b.target, b.commit, b.target_sha256 ?? null, !!b.rehearsal, [...b.changes].sort(), [...b.approvers].sort()]);

export function batchHold(v: DeliveryAsks, b: DeliveryAsks["batches"][number]): string | null {
  if (v.hold || v.unreadable) return v.hold?.say ?? UNREADABLE_DELIVERIES;
  if (!v.state?.on || (v.state.targets.length && !v.state.targets.includes(b.target))) return "Delivery is off for this target.";
  if (!/^[0-9a-f]{64}$/.test(b.target_sha256 ?? "")) return "The target configuration could not be confirmed.";
  if (!b.changes.length || v.failing.length) return "The staged changes or the live checks need attention first.";
  for (const id of b.changes) {
    const change = v.changes.find((c) => c.change === id);
    if (change?.state !== "waiting_for_yes") return "The changes in staging have moved on. Read them again.";
    if (change.waits) return change.waits;
  }
  return null;
}
const ADMIN_SAY = "Only an administrator can do this.";
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const INCIDENT_REPO_KEY = /^(?!local\/)[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/;
export type IncidentEnrollment = (viewer: Readonly<{ org: string | null; user: string | null; host: string; repo: string }>) => PaymentIncidentScope | null;

export function enterpriseIncidentName(input: string): { host: string; repo: string } | null {
  const slash = input.indexOf("/"), host = input.slice(0, slash), repo = input.slice(slash + 1);
  if (slash <= 0 || host === "github.com" || host === "local" || cleanHost(host) !== host ||
      !INCIDENT_REPO_KEY.test(`github.com/${repo}`)) return null;
  try { return new URL(`https://${host}`).host === host ? { host, repo } : null; } catch { return null; }
}

function publicShipOrigin(dir: string, repo: string): boolean {
  try {
    const urls = safeGit(dir, ["config", "--get-all", "remote.origin.url"]).trim().split("\n");
    return urls.length === 1 && approvedSlugOnHost(urls[0], { GH_HOST: "github.com" }) === repo;
  } catch { return false; }
}

/** The journal must name this run and trace, and the signed deployment
 * statement must authorize the same run. Neither fact comes from Change. */
export function workDeploymentHistory(ctx: RouteCtx, c: Context, source: string, run: string) {
  const actor = currentActor(), { db } = ctx;
  if (actor?.kind !== "owner" || !ownerHere(ctx, c) || !sameOrigin(c)) return;
  try {
    const attempt = db.select().from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
    if (!attempt?.endedAt || !attempt.orgId || !attempt.originRepo || !attempt.traceId ||
        !/^[a-f0-9]{32}$/.test(attempt.traceId) || attempt.sigChecked !== 1 || attempt.attested !== 1 ||
        attempt.tampered || attempt.conflict) return;
    const slug = attempt.originRepo.replace(/^github\.com\//, "").toLowerCase(), repo = `github.com/${slug}`;
    if (!INCIDENT_REPO_KEY.test(repo) || tenantOf(db, slug) !== attempt.orgId) return;
    const recorded = db.select({ dir: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
    const folders = repositories(ctx.repoDir, slug), folder = folders[0];
    if (!recorded || folders.length !== 1 || folder?.key !== repo || !publicShipOrigin(recorded.dir, slug) ||
        !publicShipOrigin(folder.dir, slug)) return;
    const same = db.select({ source: runs.sourceId }).from(runs).where(and(eq(runs.orgId, attempt.orgId),
      eq(runs.runId, run), eq(runs.traceId, attempt.traceId))).limit(2).all();
    if (same.length !== 1 || same[0]?.source !== source) return;
    const root = recordDir(repo), journal = readShipJournal(root);
    if (!journal.complete) return;
    const ended = journal.lines.filter(line => line.kind === "deploy" && line.data.end !== "started");
    const counts = new Map<string, number>();
    for (const line of ended) counts.set(line.id, (counts.get(line.id) ?? 0) + 1);
    const candidates = ended.filter(line => line.trusted && line.data.trace_id === attempt.traceId &&
      (line.data.ids as { run?: unknown } | undefined)?.run === run && line.data.end === "accepted");
    if (!candidates.length || candidates.length > 8) return;
    const deployments = candidates.flatMap(line => {
      const { id, target, environment, commit } = line, { data } = line;
      if (counts.get(id) !== 1 || !SHIP_ID.test(id) || !target || !TARGET.test(target) || !environment ||
          !ENVIRONMENTS.includes(environment) || !commit || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit) ||
          data.rehearsal !== false || data.scope === "offline_simulation" || data.scope === "rehearsal" ||
          data.incident_scope !== undefined || typeof data.provider !== "string" || !data.provider ||
          data.provider === "rehearsal" || data.verified !== true || data.statement !== `deploys/${id}.json`) return [];
      try {
        const statement = moveStatement(root, line);
        return statement &&
          statement.kind === "deploy" && statement.id === id && statement.authorizing_run_id === run &&
          statement.target === target && statement.destination === environment && statement.head_sha === commit &&
          statement.provider === data.provider && statement.rehearsal === false && statement.end === "accepted" &&
          statement.finished_at === line.at && statement.recorded_at === line.at && statement.incident_scope === undefined
          ? [{ repo, id, target, environment, commit }] : [];
      } catch { return []; }
    });
    if (deployments.length && isDeepStrictEqual(journal, readShipJournal(root)) &&
        publicShipOrigin(recorded.dir, slug) && publicShipOrigin(folder.dir, slug))
      return { source_id: source, run_id: run, deployments };
  } catch { /* Scope or signed history could not be confirmed. */ }
  return undefined;
}

/** Reopen the exact installation for a local authorized read. The callback
 * receives evidence only while the enrolled viewer and checkout still match. */
export async function withEnterpriseIncidentJournal(ctx: RouteCtx, c: Context, name: { host: string; repo: string },
    read: (evidence: { scope: PaymentIncidentScope; key: string; root: string }) => Response): Promise<Response> {
  const { host, repo } = name, actor = currentActor(), db = ctx.db.$client;
  const hold = (status: 403 | 409, code: string, error: string) => c.json({ code, error }, status, { "Cache-Control": "private, no-store" });
  const denied = () => hold(403, "incident_host_scope_unavailable", "The Hub could not confirm read access for this installation. Ask the Hub owner to review the enrolled scope.");
  const missing = () => hold(409, "incident_evidence_unavailable", "The Hub could not confirm signed incident evidence for this installation.");
  if (!ctx.peerIsLoopback(c) || !sameOrigin(c) || !actor || !deliveryRole().person ||
      (actor.kind === "owner" && !ownerHere(ctx, c))) return denied();
  const viewer = { org: actor.kind === "owner" ? null : actor.orgId, user: actor.kind === "user" ? actor.userId : null, host, repo };
  const bearer = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const authorized = (scope: PaymentIncidentScope): boolean => {
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(scope.enrollment_id) || scope.host !== host || scope.repo !== repo ||
        !db.query(`select 1 from project_repos p join team_repos t on t.org_id=p.org_id and t.repo=p.repo
          where p.org_id=? and p.project_id=? and p.repo=? and t.team_id=?`).get(scope.org, scope.project, repo, scope.team)) return false;
    if (actor.kind === "owner") return true;
    const now = bearer && resolveToken(ctx.db, bearer, new Date(), undefined, false);
    return !!now && now.kind === "user" && now.tokenId === actor.tokenId && now.userId === viewer.user &&
      now.orgId === scope.org && now.orgId === viewer.org && now.scopes.includes("runs:read") &&
      now.repos === null && !!db.query("select 1 from team_members where org_id=? and team_id=? and user_id=?")
        .get(scope.org, scope.team, now.userId);
  };
  try {
    const scope = paymentIncidentScope(ctx.incidentEnrollment?.(viewer));
    if (!scope) return denied();
    if (!authorized(scope) || !await currentIncidentProvider(ctx.incidentProvider, scope)) return denied();
    const dirs = new Set<string>();
    const candidates = new Set([ctx.repoDir, ...registeredCheckouts(), ...repoDirsOf(ctx.db, repo, ctx.repoDir)]);
    for (const candidate of candidates) {
      // Linked worker worktrees inherit a remote and are not installation checkouts.
      if (lstatSync(join(candidate, ".git"), { throwIfNoEntry: false })?.isDirectory() &&
          paymentIncidentOrigin(candidate, host, repo)) dirs.add(realpathSync(candidate));
      if (dirs.size > 1) return missing();
    }
    const dir = dirs.values().next().value;
    if (!dir) return missing();
    return db.transaction(() => {
      if (!isDeepStrictEqual(paymentIncidentScope(ctx.incidentEnrollment?.(viewer)), scope) || !authorized(scope)) return denied();
      if (!paymentIncidentOrigin(dir, host, repo) || productionPolicy(dir).team !== scope.team) return missing();
      const localKey = repoId(dir).key;
      // The record key names no port; paymentIncidentOrigin holds the checkout to the exact one.
      if (localKey !== `${host.replace(/:\d*$/, "")}/${repo}`) return missing();
      const result = read({ scope, key: localKey, root: recordDir(localKey) });
      if (!isDeepStrictEqual(paymentIncidentScope(ctx.incidentEnrollment?.(viewer)), scope) || !authorized(scope)) return denied();
      if (!paymentIncidentOrigin(dir, host, repo) || productionPolicy(dir).team !== scope.team) return missing();
      return result;
    })();
  } catch { return missing(); }
}
/** The settlement of one incident the reader was already allowed to see. Amounts also need the right to write runs. */
function settlementRead(c: Context, rows: ReturnType<typeof paymentIncidents>, recordDir: string, repoKey: string, id: string, scope?: PaymentIncidentScope): Response {
  const incident = rows.find(x => x.id === id);
  if (!incident) return c.json({ error: "That incident is not in this history." }, 404, { "Cache-Control": "private, no-store" });
  return c.json(settlementAnswer({ recordDir, repoKey, incident, scope, amounts: deliveryRole().write, caseOnly: c.req.query("case") === "1" }),
    200, { "Cache-Control": "private, no-store" });
}
function enterpriseIncidentRead(ctx: RouteCtx, c: Context, name: { host: string; repo: string }): Promise<Response> {
  return withEnterpriseIncidentJournal(ctx, c, name, ({ scope, key, root }) => {
    const rows = paymentIncidents(root, key, scope), one = c.req.query("settlement");
    return one !== undefined ? settlementRead(c, rows, root, key, one, scope) :
      c.json({ repo: `${scope.host}/${scope.repo}`, incidents: rows }, 200, { "Cache-Control": "private, no-store" });
  });
}
const CHANGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The id of a piece of work; it may hold a colon. It is looked up, never passed to a command. */
const WORK_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const JOURNEY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** What this caller may do: act (a person who may start work), admin, and write (a person who may write runs). */
export function deliveryRole(): { person: boolean; act: boolean; admin: boolean; write: boolean } {
  const a = currentActor(), person = !!a && !isAgentActor(a) && (a.kind === "owner" || a.kind === "user");
  const has = (scope: "work:start" | "org:admin" | "runs:write"): boolean => person && (a!.kind === "owner" || a!.scopes.includes(scope));
  return { person, act: has("work:start"), admin: has("org:admin"), write: has("runs:write") };
}

/** The name this caller's acts are signed with. The account of this machine is the owner; anybody else is signed under their own name or not at all (null). */
export function signsAs(): string | null {
  const a = currentActor();
  const name = a?.kind === "user" && a.userId ? a.userId : actorLabel();
  if (!personOf(name).startsWith("error:")) return name;
  return a?.kind === "user" ? null : userInfo().username;
}

/** The view as this caller may act on it. */
export function deliveryFor<V extends DeliveryAsks>(v: V, may: { act: boolean; admin: boolean }): V {
  const can = may.act ? v.can.filter((w) => w !== "on" || may.admin) : [];
  const say = may.act && !may.admin && v.can.includes("on") ? `${v.say} An administrator can turn it on.` : v.say;
  return { ...v, say, can, changes: may.act ? v.changes : v.changes.map((x) => ({ ...x, steps: x.steps.map((s) => ({ ...s, can_undo: false })) })) };
}
function journeysFor(v: JourneysState, may: { act: boolean; admin: boolean }): JourneysState {
  const journeys = v.journeys.map((original) => {
    if (may.admin && may.act) return original;
    const { coverage: _examples, review: _review, ...j } = original;
    if (!may.act) return { ...j, can: [] };
    if (!j.can.some((w) => w !== "check")) return j;
    return { ...j, can: j.can.filter((w) => w === "check"), say: `${j.say} An administrator confirms or removes it.` };
  });
  return { ...v, journeys, can: may.act ? v.can : [] };
}

type Body = Record<string, unknown>;
type DeliveryPermission = "admin" | "act" | "write" | "adminAndAct";
/** more: fields of one route's answer, sent with it whether it went through or not. */
type Acted = { ok: boolean; code?: string; say: string; more?: Body };
type Held = { code: string; say: string };

/** The one audit row writer of a delivery act. */
const actRows = (db: RouteCtx["db"], kind: string, repo: string, subject: string | undefined) => (result: "intent" | "ok" | "failed" | "refused", say: string, org?: string | null, ids: Body = {}): void => {
  const id = (k: string): unknown => ids[k] ?? null;
  audit(db, { kind, target: `${repo || "-"}${subject ? `#${cleanQuoted(subject, 100)}` : ""}`, result, org, detail: JSON.stringify({ trace_id: id("trace_id"), run: id("run"), goal: id("goal"), work: id("work"), session: id("session"), say }) });
};

/** Runs the loki commands of one act in the repository's folder. A gated act has its intent row already and gets an ok or failed row here. */
async function runActs(ctx: RouteCtx, row: ReturnType<typeof actRows>, list: string[][], dir: string, repo: string, org: string | null, gated: boolean): Promise<Acted> {
  const said: string[] = [];
  let ids: Body = {};
  for (const argv of list) {
    const proof = argv[0] === "deliver" && argv[1] === "step"
      ? workerReceipts(ctx.db, { repo, dir, key: repoId(dir).key, org }, readRecords(shipRecordDir(dir))) : undefined;
    const ran = await deliveryIo.run([ctx.startBin ?? "loki", ...argv], dir, 0, proof);
    const got = argv[0] === "deploy" ? deploySay(ran) : cliAnswer(ran);
    said.push(got.say);
    const steps = auditSteps(ctx.db, repo, org, got as Body);
    ids = { ...ids, ...(got as Body), ...(steps[0] ? { ...steps[0].ids, trace_id: steps[0].trace_id } : {}) };
    // the first command is the person's act; one that follows it only goes on with it, and the next pass does that too
    if (!got.ok && said.length === 1) {
      row(gated ? "failed" : "refused", got.say, org, ids);
      return { ok: false, code: "refused", say: got.say, ...(typeof got.command_said === "string" ? { more: { command_said: got.command_said } } : {}) };
    }
  }
  const say = said.join(" ");
  row("ok", say, org, ids);
  return { ok: true, say };
}

const signed = (tool: "deliver" | "journeys", by: string, ...verb: string[]): string[] => [tool, ...verb, "--by", by, "--json"];

/** The newest piece of work of this change in this repository, of the caller's organisation. */
const pieceOf = (ctx: RouteCtx, change: string, repo: string, org: string | null) => ctx.db.select().from(workIndex).where(and(eq(workIndex.changeId, change), eq(workIndex.originRepo, repo), org ? or(eq(workIndex.orgId, org), isNull(workIndex.orgId)) : isNull(workIndex.orgId))).orderBy(desc(workIndex.updatedAt)).limit(1).get();
const pullOf = (ctx: RouteCtx, change: string): string | null => ctx.db.select({ url: changes.prUrl }).from(changes).where(eq(changes.changeId, change)).get()?.url ?? null;
/** The code host knows a change by the number of its pull request, the Hub by the id of the piece of work: the number at the end of the address the run
 *  recorded, and only when that address is of this repository. */
const numberOf = (ctx: RouteCtx, change: string, repo: string, org: string | null): string | null => {
  if (!WORK_ID.test(change) || !pieceOf(ctx, change, repo, org)) return null;
  const url = pullOf(ctx, change) ?? "";
  return url.toLowerCase().includes(`/${repo.toLowerCase()}/`) ? (/\/(\d{1,9})$/.exec(url)?.[1] ?? null) : null;
};
const NO_PULL = "The Hub knows no pull request of this change in this repository.";
const NOT_READY: Held = { code: "not_ready", say: "This change is not ready to merge: its label is not VERIFIED with every line shown." };

/** Cards and actions must use the same Hub-recorded receipt. For a removed
 * worktree, keep the original path for Wall names and read Git from its base. */
export function mergeProof(ctx: RouteCtx, source: string, run: string) {
  const receipt = runView(ctx.db, source, run)?.receipt;
  if (!receipt || !/^[a-f0-9]{64}$/.test(receipt)) return null;
  const folder = runFolderOf(ctx.db, source, run);
  const here = folder && existsSync(join(folder, ".loki", "runs", run, "receipt.json"));
  const base = here ? null : runBaseOf(ctx.db, source, run);
  const sealed = base ? sealedHeadIn(join(base.record, "runs"), run, receipt) : here ? sealedHeadOf(folder!, run, receipt) : null;
  if (!sealed || "error" in sealed || !sealed.target) return null;
  return { receipt, sealed: { ...sealed, target: sealed.target }, git: base?.git ?? folder!, originalDir: base?.originalDir ?? folder! };
}

/** A yes to merge is for one commit: the change is ready, nothing is stopped, and the commit is the one its run sealed (or that run's Wall child of it) and
 *  the last one the Hub read for the pull request. A push the Hub has not read yet is refused by `loki deliver arm`, which asks the code host first.
 *  With no commit asked for, it is the one the Hub last read, or the one the run sealed when it read none. */
async function mayMerge(ctx: RouteCtx, change: string, repo: string, org: string | null, asked: string | null): Promise<Held | { head: string; target: MergeTarget; receipt: string }> {
  const sqlite = ctx.sqlite ?? (ctx.db as unknown as { $client: Database }).$client;
  syncWork(ctx.db);
  const piece = pieceOf(ctx, change, repo, org);
  if (piece?.state !== "ready" || piece.harm || piece.proofTotal < 1) return NOT_READY;
  if (queueSettings(sqlite).halted || stoppedFor(sqlite, { org, run: piece.latestRun })) return { code: "stopped", say: "Everything is stopped, so nothing is merged. A person lifts the stop first." };
  const proof = mergeProof(ctx, piece.latestSource, piece.latestRun);
  if (!proof) return { code: "receipt_unverifiable", say: "The receipt does not confirm this change against a target branch. Verify it again before merging." };
  const { receipt, sealed } = proof;
  const read = ctx.db.select({ head: prOutcomes.headSha }).from(prOutcomes).where(eq(prOutcomes.prUrl, pullOf(ctx, change) ?? "")).get()?.head;
  const head = asked ?? (read || sealed.head);
  if ((read && read !== head) || !(await headCovered(proof.git, piece.latestRun, sealed, head, proof.originalDir))) return { code: "head_moved", say: "This pull request has commits that Loki did not check, so it is not merged by this press. Look at them, or let Loki run on it again." };
  return { head, target: sealed.target, receipt };
}

export interface MergeAsk { change: string; head: string; shown: string; receipt: string }
export interface MergeDoor {
  offer(change: string, repo: string, org: string | null): Promise<MergeAsk | Held>;
  arm(ask: MergeAsk, repo: string, org: string | null, by: string): Promise<Acted>;
}
/** The one way a person's yes merges a ready change, for the route and for chat. The caller has already checked that a person who may act said it.
 *  change: the id of the piece of work. */
export function mergeDoor(ctx: RouteCtx): MergeDoor {
  const held = (repo: string, org: string | null): boolean => org === null || tenantOf(ctx.db, repo) === org;
  return {
    async offer(change, repo, org) {
      if (!REPO_NAME.test(repo) || !held(repo, org)) return NOT_READY;
      const may = await mayMerge(ctx, change, repo, org, null);
      if ("code" in may) return may;
      if (numberOf(ctx, change, repo, org) === null) return { code: "no_pull_request", say: NO_PULL };
      return { change, head: may.head, receipt: may.receipt, shown: `Merge ${change} at commit ${may.head.slice(0, 7)} into ${may.target.branch} at ${may.target.sha.slice(0, 7)} when the rules of its branch pass. A branch with no rules merges at once.` };
    },
    async arm(ask, repo, org, by) {
      const row = actRows(ctx.db, "delivery.merge_one", repo, ask.change);
      const no = (h: Held): Acted => {
        row("refused", h.say, org);
        return { ok: false, ...h };
      };
      if (!REPO_NAME.test(repo) || !held(repo, org)) return no(NOT_READY);
      const at = slugDir(ctx, repo);
      if (!at || at.copy) return no({ code: "repo_not_local", say: at ? ONLY_COPY : NO_COPY });
      const may = await mayMerge(ctx, ask.change, repo, org, ask.head);
      if ("code" in may) return no(may);
      if (ask.receipt !== may.receipt)
        return no({ code: "receipt_changed", say: "The verification changed after the merge was offered. Review the new result first." });
      const number = numberOf(ctx, ask.change, repo, org);
      if (number === null) return no({ code: "no_pull_request", say: NO_PULL });
      row("intent", "", org);
      // The signed record holds a name. Who pressed is kept here, so the follow pass can take the merge back if their permission goes.
      const actor = currentActor();
      if (org && actor?.kind === "user" && actor.userId && !audit(ctx.db, { kind: "delivery.merge_asked", target: `${repo}#${number}`, result: "ok", org, detail: JSON.stringify({ person: actor.userId, by, head: may.head }) }))
        return no({ code: "unrecorded", say: "Who asked could not be recorded, so nothing was armed. Try again." });
      return runActs(ctx, row, [signed("deliver", by, "arm", number, "--head", may.head, "--verified-target", `${may.target.sha}:${may.target.branch}`)], at.dir, repo, org, true);
    },
  };
}

type RepairStatus = { say: string; work: string | null; active: boolean };
/** The audit row identifies the request. Its queue state says what happened since. A finished worker cannot attest that a fix reached production. */
export function withRepairs<V extends DeliveryAsks>(db: Db, v: V, repo: string, queue: boolean): V & { taken_back: (V["taken_back"][number] & { repair: RepairStatus | null; can_repair: boolean })[] } {
  const sqlite = db.$client, org = tenantOf(db, repo) ?? tenantOf(db, null) ?? "";
  const repairOf = (change: string): RepairStatus | null => {
    const rows = sqlite.query("select detail from actions where kind = 'delivery.repair' and lower(target) = lower(?) and org_id = ? order by id desc").all(`${repo}#${change}`, org) as { detail: string }[];
    for (const row of rows) {
      let d: { say: string; item: string | null };
      try { d = JSON.parse(row.detail); }
      catch { return { say: "The repair status is unavailable.", work: null, active: false }; }
      if (!d || typeof d.say !== "string" || !d.say) continue;
      if (!d.item) return { say: d.say, work: null, active: false };
      // Only link a run the Hub has seen for this repair. A worker's result alone can name an unrelated run.
      const item = sqlite.query(`select q.state, q.held_reason, q.lease_expires_at,
          (select r.run_id from runs r where r.started_by = 'queue:' || q.id
            and coalesce(r.org_id, '') = coalesce(q.org_id, '') and lower(r.origin_repo) = lower(q.repo)
            and r.run_id = coalesce(json_extract(case when json_valid(q.result) then q.result end, '$.run_id'), r.run_id)
            order by r.started_at desc limit 1) work
        from queue_items q where q.id = ? and q.kind = 'start' and coalesce(q.org_id, '') = ? and lower(q.repo) = lower(?)
          and lower(json_extract(case when json_valid(q.request) then q.request end, '$.via')) = lower(?)`)
        .get(d.item, org, repo, `repair:${repo}#${change}`) as { state: string; held_reason: string | null; lease_expires_at: string | null; work: string | null } | null;
      const status = (say: string, active = false): RepairStatus => ({ say, work: item?.work ?? null, active });
      switch (item?.state) {
        case "queued":
          if (item.held_reason !== null) return status("The repair is on hold. Review it in the queue.");
          return status("The repair is queued.", true);
        case "leased":
          if (item.lease_expires_at && Date.parse(item.lease_expires_at) <= Date.now()) return status("The repair worker stopped reporting. Check the queue.");
          return status("A worker has picked up the repair.", true);
        case "failed": return status("The repair attempt failed.");
        case "cancelled": return status("The repair was cancelled.");
        case "done": return status("The repair run ended. Check its proof and delivery status.");
        default: return status("The repair status is unavailable.");
      }
    }
    return null;
  };
  const may = queue && deliveryRole().act;
  // a change that could not be taken back whole is a person's, and startRepair refuses it
  const canRepair = (change: string): boolean => may && !v.hold && !v.unreadable && v.changes.find((c) => c.change === change)?.state !== "stopped" && repairHeld(db, org, repo, change, v.changes.find((c) => c.change === change)?.run_id ?? null) === null;
  return { ...v, taken_back: v.taken_back.map((t) => ({ ...t, repair: repairOf(t.change), can_repair: canRepair(t.change) })) };
}

/** The GET and POST routes of delivery and journeys. A POST is a person's: each runs the command the terminal runs, in the repository's folder, and leaves one audit row. */
function mountDelivery(ctx: RouteCtx): void {
  const inOrg = (repo: string): boolean => {
    const a = currentActor();
    return !a || a.kind === "owner" || (!!a.orgId && tenantOf(ctx.db, repo) === a.orgId);
  };
  // A stop prevents new authority. It must never prevent withdrawing a rehearsal decision.
  const rehearsalFor = (dir: string, by: string, org: string | null, view?: DeliveryAsks) => {
    const control = rehearsalControl(dir, by);
    if (!control || control.enabled) return control;
    const db = ctx.sqlite ?? ctx.db.$client;
    if (queueSettings(db).halted || stoppedFor(db, { org })) return null;
    const current = view ?? deliveryIo.deliveryAsks(dir);
    if (!current.state.on || current.hold || current.unreadable || current.failing.length ||
        current.changes.some((c) => c.run_id && stoppedFor(db, { org, run: c.run_id }))) return null;
    return control;
  };
  const read = <T>(path: string, of: (dir: string, repo: string, found: Found) => T | Promise<T>): void => {
    ctx.app.get(path, async (c) => {
      const repo = c.req.query("repo") ?? "";
      if (!REPO_NAME.test(repo)) return c.json({ error: "name the repository as owner/name", code: "repo_required" }, 400);
      if (!inOrg(repo)) return c.json({ error: "repository not found", code: "repo_not_found" }, 404);
      const found = slugDir(ctx, repo);
      if (!found) return c.json({ error: NO_COPY, code: "repo_not_local" }, 409);
      try {
        return c.json((await of(found.dir, repo, found)) as object);
      } catch (e) {
        return c.json({ error: `That could not be read: ${cleanQuoted(e instanceof Error ? e.message : String(e), 300)}`, code: "unreadable" }, 409);
      }
    });
  };
  read("/v1/ship/delivery", async (dir, repo, found) => {
    const view = await deliveryIo.deliveryOf(dir);
    // A checkout can change remotes while its delivery is being read. Bind the slug only to the repository we resolved.
    if (view.repo !== found.key) throw new Error("The repository changed while reading delivery. Refresh to try again.");
    const may = deliveryRole(), by = may.admin && may.act && !found.copy ? signsAs() : null;
    const control = by && view.state?.on ? rehearsalFor(dir, by, tenantOf(ctx.db, repo), view) : null;
    // the pages link a named approver to the card their yes is taken from, also one who may not start work
    const me = may.write ? signsAs() : null;
    return { ...withRepairs(ctx.db, deliveryFor(view, may), repo, canStart(ctx.db.$client, !!ctx.queue)), requested_repo: repo,
      batches: view.batches.map((b) => (me !== null && b.approvers.includes(me) ? { ...b, you: true } : b)),
      ...(control ? { rehearsal_control: control } : {}) };
  });
  read("/v1/ship/journeys", (dir) => journeysFor(deliveryIo.journeysState(dir), deliveryRole()));
  ctx.app.get("/v1/ship/affected", async (c) => {
    const repo = (c.req.query("repo") ?? "").toLowerCase(), deploy = c.req.query("deploy") || null, a = currentActor();
    if (!REPO_NAME.test(repo)) return c.json({ error: "name the repository as owner/name", code: "repo_required" }, 400);
    const owner = !a || a.kind === "owner";
    const missing = () => c.json({ error: "repository not found", code: "repo_not_found" }, 404);
    if (!inOrg(repo) || (a && a.kind !== "owner" && a.repos && !a.repos.includes(repo))) return missing();
    const found = slugDir(ctx, repo);
    if (!found) return c.json({ error: NO_COPY, code: "repo_not_local" }, 409);
    // A grant names owner/name only, so another host's record of that name is not this reader's.
    if (!owner && (found.key !== `github.com/${repo}` || !publicShipOrigin(found.dir, repo))) return missing();
    const org = a && a.kind !== "owner" ? a.orgId : (tenantOf(ctx.db, repo) ?? tenantOf(ctx.db, null) ?? "");
    c.header("Cache-Control", "private, no-store");
    try {
      return c.json(await affectedFor({ sql: ctx.db.$client, org, repo, dir: found.dir, key: found.key, copy: !!found.copy, deploy, owner }));
    } catch (e) {
      return c.json({ error: `That could not be read: ${cleanQuoted(e instanceof Error ? e.message : String(e), 300)}`, code: "unreadable" }, 409);
    }
  });

  // A named team is bound at report admission. A caller cannot choose a team,
  // installation or deadline, and a later policy change cannot transfer a hold.
  const incidents = (c: Context, requested: string, action?: "ack" | "escalate", id?: string) => {
    const qualified = !action && requested.startsWith("github.com/") && INCIDENT_REPO_KEY.test(requested);
    const repo = qualified ? requested.slice(requested.indexOf("/") + 1) : requested;
    const exactKey = qualified ? requested : `github.com/${repo.toLowerCase()}`;
    const actor = currentActor(), org = tenantOf(ctx.db, repo), db = ctx.db.$client;
    const deny = () => c.json({ error: "This incident belongs to another team." }, 403);
    if (!ctx.peerIsLoopback(c) || !sameOrigin(c) || !actor || !deliveryRole().person || !org ||
        !REPO_NAME.test(repo) || !inOrg(repo) || (actor.kind !== "owner" && actor.repos !== null && !actor.repos.includes(repo.toLowerCase()))) return deny();
    if (action && (actor.kind !== "user" || !deliveryRole().write || !actor.userId)) return deny();
    const found = folderOf(ctx, exactKey);
    if (!found || Array.isArray(found) || found.copy) return c.json({ error: NO_COPY }, 409);
    try {
      const decide = db.transaction(() => {
        if (tenantOf(ctx.db, repo) !== org || repoId(found.dir).key !== exactKey ||
            !publicShipOrigin(found.dir, repo.toLowerCase())) return deny();
        const team = productionPolicy(found.dir).team;
        if (actor.kind === "user") {
          if (action) {
            const bearer = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
            const now = bearer && resolveToken(ctx.db, bearer, new Date(), undefined, false);
            if (!now || now.kind !== "user" || now.tokenId !== actor.tokenId || now.userId !== actor.userId ||
                now.orgId !== org || !now.scopes.includes("runs:write") ||
                (now.repos !== null && !now.repos.includes(repo.toLowerCase()))) return deny();
          }
          if (!db.query(`select 1 from team_members m
            join team_repos r on r.org_id = m.org_id and r.team_id = m.team_id
            join memberships u on u.org_id = m.org_id and u.user_id = m.user_id
            where m.org_id = ? and m.team_id = ? and m.user_id = ? and r.repo = ?`).get(org, team, actor.userId, repo.toLowerCase())) return deny();
        }
        const recorded = paymentIncidents(recordDir(found.key), found.key);
        const rows = recorded.filter(row => row.team === team);
        const status = (row: typeof rows[number]) => {
          const flags = db.query("select kind, actor, ts from actions where org_id = ? and target = ? and kind in ('incident.ack','incident.escalate') and result = 'ok' order by id")
            .all(org, row.id) as { kind: string; actor: string; ts: string }[];
          const ack = flags.find(x => x.kind === "incident.ack"), escalation = flags.find(x => x.kind === "incident.escalate");
          return { ...row, acknowledged_by: ack?.actor ?? null, acknowledged_at: ack?.ts ?? null,
            escalated_at: escalation?.ts ?? null, overdue: !row.recovered_at && !ack && Date.now() >= Date.parse(row.deadline) };
        };
        if (!action) {
          const one = c.req.query("settlement");
          if (one !== undefined) {
            const answer = settlementRead(c, rows, recordDir(found.key), found.key, one);
            return repoId(found.dir).key !== exactKey || !publicShipOrigin(found.dir, repo.toLowerCase()) ? deny() : answer;
          }
          const history = rows.map(status);
          if (repoId(found.dir).key !== exactKey || !publicShipOrigin(found.dir, repo.toLowerCase())) return deny();
          // An incident of an earlier team stays with that team. The owner is told how many there are.
          const withheld = actor.kind === "owner" ? recorded.length - rows.length : 0;
          return c.json({ repo: requested, incidents: history, ...(withheld ? { withheld } : {}) }, 200, { "Cache-Control": "private, no-store" });
        }
        const row = rows.find(x => x.id === id);
        if (!row || actor.kind !== "user" || !publicShipOrigin(found.dir, repo.toLowerCase())) return deny();
        const state = status(row);
        if (row.recovered_at || (action === "ack" ? state.acknowledged_at : state.escalated_at)) return c.json({ changed: false, incident: state });
        if (action === "escalate" && !state.overdue) return c.json({ error: "This incident is not overdue." }, 409);
        recordAction(db, { org, actor: actorLabel(), kind: "incident." + action, target: row.id, result: "ok", detail: row.team });
        return c.json({ changed: true, incident: status(row) });
      });
      return action ? decide.immediate() : decide();
    } catch { return c.json({ error: "The signed incident history could not be confirmed." }, 409); }
  };
  ctx.app.get("/v1/ship/incidents", c => {
    if (c.req.queries("repo")?.length !== 1) return c.json({ error: "Name exactly one repository." }, 400);
    const requested = c.req.query("repo") ?? "", enterprise = enterpriseIncidentName(requested);
    return enterprise ? enterpriseIncidentRead(ctx, c, enterprise) : incidents(c, requested);
  });
  for (const action of ["ack", "escalate"] as const) ctx.app.post("/v1/ship/incidents/" + action, async c => {
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) return c.json({ error: "Use JSON." }, 400);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.repo !== "string" || typeof body?.id !== "string" || !/^[0-9a-f]{64}$/.test(body.id))
      return c.json({ error: "Supply the repository and incident ID." }, 400);
    return incidents(c, body.repo, action, body.id);
  });

  /** commands: the loki commands to run one after another for this body, or the sentence that says what is wrong with it.
   *  gate: a reason this body may not be acted on now; with a gate the act leaves an intent row before it and an ok or failed row after it. */
  const post = (path: string, kind: string, need: DeliveryPermission, commands: (b: Body, by: string, org: string | null) => string[][] | string, gate?: (b: Body, repo: string, org: string | null, by: string, dir: string) => Promise<Held | null>, own?: (b: Body, repo: string, org: string | null, by: string, dir: string) => Promise<Acted>): void => {
    ctx.app.post(path, async (c) => {
      let b: Body = {};
      try {
        const v = JSON.parse(await c.req.text()) as unknown;
        if (v && typeof v === "object" && !Array.isArray(v)) b = v as Body;
      } catch { /* no body: no repository, refused below */ }
      const repo = typeof b["repo"] === "string" && REPO_NAME.test(b["repo"]) ? b["repo"] : "";
      const subject = ["change", "id", "target"].map((k) => b[k]).find((x) => typeof x === "string") as string | undefined;
      const row = actRows(ctx.db, kind, repo, subject);
      const no = (status: 400 | 403 | 404 | 409, code: string, say: string, org?: string | null): Response => {
        row("refused", say, org);
        return c.json({ ok: false, say, error: say, code }, status);
      };
      if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no(400, "bad_content_type", "content-type must be application/json");
      if (!sameOrigin(c)) return no(403, "origin_not_allowed", "origin not allowed");
      const may = deliveryRole();
      if (!may.person) return no(403, "person_only", "only a person can do this; a run, an agent or a service cannot");
      if (need === "adminAndAct" ? !may.admin || !may.act : !may[need])
        return no(403, "role_missing", need === "admin" || (need === "adminAndAct" && !may.admin) ? ADMIN_SAY : "A person who may start work on this Hub can do this.");
      if (!repo) return no(400, "repo_required", "name the repository as owner/name");
      if (!inOrg(repo)) return no(404, "repo_not_found", "repository not found");
      const org = tenantOf(ctx.db, repo), at = slugDir(ctx, repo);
      // turning delivery off and taking a merge back need no rule of the repository, so those two are done from Loki's own copy too
      if (!at || (at.copy && kind !== "delivery.off" && kind !== "delivery.unmerge_one")) return no(409, "repo_not_local", at ? ONLY_COPY : NO_COPY, org);
      const dir = at.dir;
      const by = signsAs();
      if (by === null) return no(409, "name_unusable", "Your sign-in name cannot be written in the signed record, so nothing was done. Ask an administrator for a name of letters, digits, spaces and . _ @ + -", org);
      const list = commands(b, by, org);
      if (typeof list === "string") return no(400, "bad_request", list, org);
      if (gate) {
        const held = await gate(b, repo, org, by, dir);
        if (held) return no(409, held.code, held.say, org);
        row("intent", "", org);
      }
      const done = own ? await own(b, repo, org, by, dir) : await runActs(ctx, row, list, dir, repo, org, !!gate);
      let unwritten: string | null = null;
      if (done.ok && kind === "delivery.undo") {
        const change = text(b, "change");
        const unsent = (e: unknown): void => {
          process.stderr.write(`loki-control: the notice for ${repo}#${change} could not be sent: ${e instanceof Error ? e.message : String(e)}\n`);
        };
        try {
          // the rule incidentLine uses: only an undo that took the change back from production is told
          const last = readRecords(shipRecordDir(dir, process.env)).find((x) => x.change === change && x.state === "taken_back")?.steps.at(-1);
          if (last) {
            // the name and organisation the delivery pass uses, so the press and the pass keep one key and tell once
            const { key } = repoId(dir), named = key.split("/").slice(1).join("/");
            void tellDelivery(ctx.db, tenantOf(ctx.db, named) ?? tenantOf(ctx.db, null) ?? "", { repo: named, name: noticeName(key), change, state: "taken_back", say: last.say, by: actorLabel() }, process.env).catch(unsent);
          }
        } catch (e) {
          unsent(e);
        }
        unwritten = await incidentLine(ctx, { undo: true, org: org ?? "", repo, change, by, dir, origin: new URL(c.req.url).origin });
      }
      return done.ok ? c.json({ ok: true, say: unwritten ? `${done.say} ${unwritten}` : done.say, ...done.more }) : c.json({ ok: false, say: done.say, error: done.say, code: done.code, ...done.more }, 409);
    });
  };
  const text = (b: Body, k: string): string => (typeof b[k] === "string" ? (b[k] as string) : "");
  post("/v1/ship/delivery/on", "delivery.on", "admin", (b, by) => {
    if (Object.keys(b).some((k) => !["repo", "targets", "target_sha256", "merge_only", "until", "limit_usd"].includes(k)))
      return "Review delivery separately from automatic local rehearsal.";
    const targets = b["targets"] ?? [], until = b["until"] ?? null, limit = b["limit_usd"] ?? null;
    if (!Array.isArray(targets) || !targets.every((t) => typeof t === "string" && TARGET.test(t)) || new Set(targets).size !== targets.length) return "Name each target once.";
    const hashes = b["target_sha256"] ?? [];
    if (!Array.isArray(hashes) || hashes.length !== targets.length || hashes.some((h) => typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h)) || (targets.length === 0) !== (b["merge_only"] === true))
      return "Refresh and review the current delivery settings first.";
    if (until !== null && !(typeof until === "string" && /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(until))) return "The end date is written as 2026-01-31.";
    if (limit !== null && !(typeof limit === "number" && Number.isFinite(limit) && limit >= 0)) return "The money limit is a number of dollars.";
    const selected = targets.length ? targets.flatMap((t, i) => ["--target", t, "--sha256", hashes[i]]) : ["--merge-only"];
    return [signed("deliver", by, "on", ...selected, ...(until ? ["--until", until as string] : []), ...(limit !== null ? ["--limit-usd", String(limit)] : []))];
  }, async (b, _repo, org, _by, dir) => {
    if (queueSettings(ctx.sqlite ?? ctx.db.$client).halted || stoppedFor(ctx.sqlite ?? ctx.db.$client, { org }))
      return { code: "stopped", say: "A stop is in effect. Delivery was not enabled." };
    let v: DeliveryAsks;
    try { v = deliveryIo.deliveryAsks(dir); }
    catch { return { code: "unreadable", say: "Delivery settings could not be checked. Refresh and try again." }; }
    if (v.hold || v.unreadable) return { code: "delivery_held", say: v.hold?.say ?? UNREADABLE_DELIVERIES };
    const targets = (b["targets"] ?? []) as string[], hashes = b["target_sha256"] as string[];
    const available = v.available_targets;
    if (!v.can.includes("on") || !available || (targets.length === 0 && available.length > 0) ||
      targets.some((name, i) => !available.some((a) => a.name === name && a.target_sha256 === hashes[i])))
      return { code: "targets_changed", say: "Delivery settings changed. Review the current targets before turning delivery on." };
    return null;
  });
  post("/v1/ship/delivery/off", "delivery.off", "act", (_b, by) => [signed("deliver", by, "off")]);
  post("/v1/ship/delivery/rehearsal", "delivery.rehearsal", "adminAndAct", (b, by) => {
    const review = text(b, "review");
    if (typeof b["enabled"] !== "boolean" || !/^[a-f0-9]{64}$/.test(review) || Object.keys(b).some((k) => !["repo", "enabled", "review"].includes(k)))
      return "Review the current local rehearsal settings first.";
    return [signed("deliver", by, "rehearsal", b["enabled"] ? "--on" : "--off", "--review", review)];
  }, async (b, _repo, org, by, dir) => {
    try {
      const control = rehearsalFor(dir, by, org);
      if (control && control.review === b["review"] && control.enabled !== b["enabled"]) return null;
      return { code: "rehearsal_changed", say: "This rehearsal decision is unavailable or has changed. Refresh and review it again." };
    } catch {
      return { code: "unreadable", say: "The local rehearsal settings could not be read. Refresh and try again." };
    }
  });
  post("/v1/ship/delivery/undo", "delivery.undo", "act", (b, by) => {
    const change = text(b, "change"), step = b["step"];
    return CHANGE.test(change) && Number.isInteger(step) && (step as number) >= 0 ? [signed("deliver", by, "undo", change, String(step))] : "Name the change and the step.";
  });
  const door = mergeDoor(ctx);
  const pullNumber = (b: Body, org: string | null): string | null => numberOf(ctx, text(b, "change"), text(b, "repo"), org);
  post("/v1/ship/delivery/merge", "delivery.merge_one", "act", (b, _by, org) => {
    if (pullNumber(b, org) === null) return NO_PULL;
    return /^[0-9a-f]{40}$/.test(text(b, "head")) ? [] : "Name the commit the yes is for, as 40 hex characters.";
  }, undefined, (b, repo, org, by) => door.arm({ change: text(b, "change"), head: text(b, "head"), receipt: text(b, "receipt"), shown: "" }, repo, org, by));
  // One press for several changes of one repository: each is armed by the same door as one merge, with its own checks and audit rows.
  type Item = { change: string; head: string; receipt?: string };
  const isItem = (x: unknown): x is Item => !!x && typeof x === "object" && typeof (x as Item).change === "string" && typeof (x as Item).head === "string" && /^[0-9a-f]{40}$/.test((x as Item).head);
  post("/v1/ship/delivery/merge-many", "delivery.merge_many", "act", (b) => {
    const items = b["items"];
    if (b["yes"] !== true) return "Say yes to merge these changes.";
    return Array.isArray(items) && items.length > 0 && items.every(isItem) ? [] : "Name each change and the commit the yes is for, as 40 hex characters.";
  }, undefined, async (b, repo, org, by) => {
    const asked = new Map<string, Item>();
    for (const i of b["items"] as Item[]) if (!asked.has(i.change)) asked.set(i.change, i);
    const merged: string[] = [], left: { change: string; code: string; say: string }[] = [];
    for (const { change, head, receipt } of asked.values()) {
      // one that breaks off is named and the others go on, so the answer always says which were asked for
      const done = await door.arm({ change, head, receipt: typeof receipt === "string" ? receipt : "", shown: "" }, repo, org, by).catch((e: unknown): Acted => {
        process.stderr.write(`loki-control: a merge broke off: ${cleanQuoted(e instanceof Error ? e.message : String(e), 300)}\n`);
        return { ok: false, code: "not_known", say: "Whether the code host was asked for this one is not known. Look at its pull request." };
      });
      if (done.ok) merged.push(change);
      else left.push({ change, code: done.code ?? "refused", say: done.say });
    }
    const say = [`Asked the code host to merge ${merged.length} of ${asked.size}.`, left[0]?.say].filter(Boolean).join(" ");
    return { ok: merged.length > 0, code: left[0]?.code, say, more: { merged, left } };
  });
  post("/v1/ship/delivery/unmerge", "delivery.unmerge_one", "act", (b, by, org) => {
    const change = pullNumber(b, org);
    return change === null ? NO_PULL : [signed("deliver", by, "disarm", change)];
  }, async () => null);
  post("/v1/ship/delivery/yes", "delivery.yes", "write", (b, by) => {
    const target = text(b, "target"), commit = text(b, "commit"), policy = text(b, "target_sha256");
    if (b["confirm"] !== "production") return "Type production to confirm.";
    if (!TARGET.test(target) || !/^[0-9a-f]{40}$/i.test(commit)) return "Name the target and the full build commit.";
    if (!/^[0-9a-f]{64}$/.test(policy) || !/^[0-9a-f]{64}$/.test(text(b, "digest"))) return "Open the latest staging record to confirm this build.";
    return [["deploy", "yes", "--target", target, "--environment", "production", "--commit", commit, "--sha256", policy, "--by", by, "--via", "hub"], ["deliver", "step", "--json"]];
  }, async (b, _repo, org, by, dir) => {
    const sqlite = ctx.sqlite ?? ctx.db.$client;
    const stopped = { code: "stopped", say: "A stop is in effect. No production approval was recorded." };
    if (queueSettings(sqlite).halted || stoppedFor(sqlite, { org })) return stopped;
    // The card is a snapshot. Read the local ledger again, without a host request, before accepting anything from it.
    let v: DeliveryAsks;
    try { v = deliveryIo.deliveryAsks(dir); }
    catch { return { code: "unreadable", say: "The staged build could not be checked. No approval was recorded." }; }
    if (v.hold || v.unreadable) return { code: "batch_held", say: v.hold?.say ?? UNREADABLE_DELIVERIES };
    const batch = v.batches.find((t) => t.target === b["target"] && t.commit === b["commit"]);
    if (!batch || batch.target_sha256 !== b["target_sha256"] || batchDigest(batch) !== b["digest"])
      return { code: "batch_changed", say: "The staged build, configuration or approvers changed. Review the latest staging record." };
    if (!batch.approvers.includes(by)) return { code: "not_an_approver", say: "Only a named approver can confirm this build." };
    const why = batchHold(v, batch);
    if (why) return { code: "batch_held", say: why };
    if (v.changes.some((c) => batch.changes.includes(c.change) && c.run_id && stoppedFor(sqlite, { org, run: c.run_id }))) return stopped;
    return null;
  });
  post("/v1/ship/delivery/wrong-call", "delivery.wrong_call", "act", (b, by) => (CHANGE.test(text(b, "change")) ? [signed("deliver", by, "wrong-call", text(b, "change"))] : "Name the change."));
  // the person's press for the repair of a taken back change: it needs no switch, and one change gets one repair, whoever starts it
  post("/v1/ship/delivery/repair", "delivery.repair_asked", "act", (b) => (CHANGE.test(text(b, "change")) ? [] : "Name the change."), undefined, async (b, repo, org, by, dir) => {
    if (!canStart(ctx.db.$client, !!ctx.queue)) return { ok: false, code: "no_queue", say: "The queue of this Hub is off, so work cannot start from here." };
    const done = startRepair(ctx.db, { dir, org: org ?? tenantOf(ctx.db, null) ?? "", repo, change: text(b, "change"), by: { key: personKey(currentActor()), label: by }, env: process.env, queue: !!ctx.queue });
    const { ok, say } = (await done.begun) ?? done;
    return { ok, say, code: ok ? undefined : "no_repair" };
  });
  post("/v1/ship/journeys/propose", "journey.propose", "act", (_b, by) => [signed("journeys", by, "propose")]);
  for (const verb of ["confirm", "remove"] as const) post(`/v1/ship/journeys/${verb}`, `journey.${verb}`, "admin", (b, by) => {
    const id = text(b, "id"), review = text(b, "review");
    if (!JOURNEY_ID.test(id)) return "Name the journey.";
    if (!/^[a-f0-9]{64}$/.test(review)) return "Refresh the journey and review its current definition first.";
    return [signed("journeys", by, verb, id, "--review", review)];
  });
  post("/v1/ship/journeys/check", "journey.check", "act", (_b, by) => [signed("journeys", by, "check")]);
}

export function mount(ctx: RouteCtx): void {
  mountDelivery(ctx);
  const requests = ctx.requests ?? new StartRequests(null);
  // accept, rollback and program answer on ctx.act (this machine's owner); yes answers on ctx.app under runs:write, so a runner can record a named approver's yes
  // said in chat. Every kind runs the same `loki deploy` command in the repository's folder and says its sentence.
  const intents = new WeakMap<StartRequest, ProgramIntent>();
  const decide = (kind: "accept" | "rollback" | "yes" | "program" | "to"): void => {
    const where = kind === "yes" ? ctx.app : ctx.act;
    where.post(`/v1/ship/${kind}`, async (c) => {
      const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>, detail: string, target?: string): Response => { audit(ctx.db, { kind: `ship.${kind}`, target, result: "refused", detail }); return c.json(body, status); };
      if (kind !== "yes" && !ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
      if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
      if (kind === "yes" && isAgentActor(currentActor())) return refuse(403, { error: "An agent cannot say yes for a person.", code: "agent_refused" }, "agent credential");
      if (kind === "to") {
        const who = currentActor();
        if (who && isAgentActor(who)) return refuse(403, { error: "An agent cannot do this for a person.", code: "agent_refused" }, "agent credential");
        if (who && who.kind === "service") return refuse(403, { error: "A service cannot do this for a person.", code: "agent_refused" }, "service credential");
      }
      let b: Record<string, unknown> = {};
      try { b = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { return c.json({ error: "invalid JSON" }, 400); }
      if (!b || typeof b !== "object" || Array.isArray(b)) return c.json({ error: "the request body must be a JSON object", code: "bad_body" }, 400);
      const text = (k: string): string => (typeof b[k] === "string" ? clean(b[k] as string) : "");
      const repo = typeof b["repo"] === "string" ? b["repo"] : "", target = typeof b["target"] === "string" ? b["target"] : "", environment = typeof b["environment"] === "string" ? b["environment"] : "";
      const reason = text("reason"), program = text("program"), by = text("by"), via = text("via"), commit = text("commit");
      const name = `${repo} ${program ? `${program} ` : ""}${target} ${environment}`;
      if (!repo || !TARGET.test(target) || !(ENVIRONMENTS as readonly string[]).includes(environment)) return refuse(400, { error: "Name the repository, the target and the environment." }, "bad body", name);
      const rollback = kind === "rollback" || (kind === "program" && b["rollback"] === true);
      if (kind === "accept" || rollback) {
        if (reason.length < 1 || reason.length > 300) return refuse(400, { error: "Give a reason of 1 to 300 characters." }, "bad reason", name);
        if (reason.startsWith("-")) return refuse(400, { error: "The reason must not start with a dash." }, "bad reason", name);
        if (rollback && environment === "production" && b["confirm"] !== environment) return refuse(400, { error: "Type the environment name to roll back production." }, "production not confirmed", name);
      }
      if (kind === "to") {
        if (typeof b["digest"] !== "string" || !b["digest"]) return refuse(400, { error: "Send the digest of the plan you looked at." }, "no digest", name);
      }
      if ((kind === "to" || kind === "program") && environment === "production" && b["confirm"] !== "production") return refuse(400, { error: "Type production to put it live." }, "production not confirmed", name);
      if (kind === "program" && !PROGRAM.test(program)) return refuse(400, { error: "Name the program." }, "bad program", name);
      if (kind === "yes") {
        if (!NAME.test(by) || !NAME.test(via)) return refuse(400, { error: "Say who says yes (by) and where it was said (via)." }, "bad by or via", name);
        if (commit && !/^[0-9a-f]{7,40}$/i.test(commit)) return refuse(400, { error: "The commit is 7 to 40 hex characters." }, "bad commit", name);
      }
      const caller = currentActor();
      let theirs = (_key: string): boolean => true;
      if (kind === "yes") {
        // Only the owner's own credential, which the entry from chat holds, may pass on another person's yes (as routes/decisions.ts does). Anyone else who
        // signed in says yes as themselves, for a repository of their own organisation; a service says it for nobody.
        if (caller && caller.kind !== "owner") {
          if (caller.kind !== "user" || !caller.userId) return refuse(403, { error: "A service cannot say yes for a person.", code: "agent_refused" }, "service credential", name);
          if (by !== caller.userId) return refuse(403, { error: `You are signed in as ${caller.userId}, so you can say yes only under that name.`, code: "not_you" }, "another person's name", name);
          theirs = (key) => tenantOf(ctx.db, key.split("/").slice(1).join("/")) === caller.orgId;
        }
      }
      // the whole name, or a shorter one that only one repository here has: a deploy is never decided for a repository somebody did not mean
      const found = folderOf(ctx, repo, theirs);
      if (Array.isArray(found)) return refuse(409, { error: `More than one repository on this machine is called ${repo}. Name it in full: ${found.join(", ")}.`, code: "repo_ambiguous" }, "more than one repository", name);
      if (!found || found.copy) return refuse(404, { error: found ? ONLY_COPY : NO_COPY, code: "repo_not_local" }, "repo not local", name);
      const folder = found.dir;
      let expectedDeploy: string | undefined;
      let reviewed: ReadLine | null = null;
      let expectedConfiguration: string | undefined;
      let expectedSource: string | undefined;
      let configured: ReturnType<typeof productionPolicy>["targets"][number] | undefined;
      const displayed = b["expected_deploy"];
      if (kind === "accept" || kind === "rollback") {
        const journal = moveJournal(recordDir(found.key), target, true);
        const here = journal && standings(journal).find(s => s.target === target && s.environment === environment);
        if (typeof displayed !== "string" || !SHIP_ID.test(displayed) || !journal || !here ||
            here.deploy !== displayed || !completed(journal, displayed) || (kind === "accept" && here.state !== "held"))
          return refuse(409, { code: "move_changed", error: "The displayed deployment changed or its record is incomplete. Review the current deployment." }, "displayed move changed", name);
        try { configured = productionPolicy(folder).targets.find(t => t.name === target); }
        catch { return refuse(409, { error: "The target settings could not be confirmed. Refresh the deployment.", code: "gitops_changed" }, "target policy unreadable", name); }
        // A changed provider must not filter out the displayed move's unfinished decision.
        const scoped = configured ? linesFor(journal, configured) : journal;
        const interrupted = unfinishedAcceptance(scoped.some(l => l.id === displayed) ? scoped : journal, target, here.environment, kind === "accept");
        if (interrupted)
          return refuse(409, { code: "move_changed", error: interrupted }, "incomplete deployment decision", name);
        if (kind === "rollback") {
          const original = completed(journal, displayed);
          if (original?.data.provider === "gitops") {
            const source = gitopsSource(folder);
            if (!source || !gitopsReadback(journal, source).matches(original))
              return refuse(409, { code: "move_changed", error: "The original GitOps checkout could not be confirmed." }, "rollback origin changed", name);
            expectedSource = source;
          }
        }
        const record = completed(journal, displayed);
        if (!record)
          return refuse(409, { code: "move_changed", error: "The displayed deployment changed or its record is incomplete. Review the current deployment." }, "displayed move changed", name);
        reviewed = record;
        expectedDeploy = displayed;
      }
      if (kind === "accept") {
        const requestedMove = b["gitops_move"];
        if (configured?.provider === "gitops" || requestedMove !== undefined) {
          const journal = moveJournal(recordDir(found.key), target, true);
          const current = journal && standings(journal).find(s => s.target === target && s.environment === environment);
          const history = journal ? settled(journal) : [];
          const matches = history.filter(l => l.id === current?.deploy && l.target === target && l.environment === environment &&
            (l.kind === "deploy" || l.kind === "rollback"));
          const move = matches.length === 1 ? matches[0] : undefined;
          const source = gitopsSource(folder);
          const records = source && move && journal ? gitopsReadback(journal, source) : undefined;
          const evidence = move && records?.evidence(move);
          if (repo !== found.key || configured?.provider !== "gitops" || typeof requestedMove !== "string" || !SHIP_ID.test(requestedMove) ||
              !current || !journal || current.state !== "held" || current.deploy !== requestedMove ||
              (expectedDeploy !== undefined && expectedDeploy !== requestedMove) ||
              !source || !move || !records?.current(current) || !atSetup(journal, configured, current) ||
              evidence?.state !== "confirmed" || !reason.match(/[0-9a-f]+/gi)?.includes(evidence.commit))
            return refuse(409, { error: "Refresh the original GitOps move. Verify the applied configuration and serving image, then include the full confirmed commit in the reason.", code: "gitops_changed" }, "original GitOps move or confirmation missing", name);
          if (configured.gitops?.controller_signer && !controllerObservation({ repoDir: folder, recordDir: recordDir(found.key), lines: journal }, configured, current))
            return refuse(409, { code: "gitops_changed", error: "Import a fresh signed controller report for this exact deployment, then refresh Live." }, "controller proof unavailable", name);
          reviewed = move;
          expectedDeploy = requestedMove;
          expectedConfiguration = evidence.commit;
          expectedSource = source;
        }
      }
      if ((kind === "to" || (kind === "program" && !rollback)) && stoppedFor(ctx.sqlite ?? ctx.db.$client, { org: orgOfKey(ctx, found.key) })) return refuse(409, { error: "Everything on this Hub is stopped, so no build is put anywhere until a person lifts the stop.", code: "stopped" }, "stopped", name);
      const actor = actorLabel(), who = kind === "yes" ? by : personOf(actor).startsWith("error:") ? userInfo().username : actor;
      const base = [ctx.startBin ?? "loki", "deploy"];
      let composite: string | undefined;
      if (kind === "program") {
        // A rollback refers to the move in the selected place. A forward move uses the most recent order shown on the change card.
        const rows = settled(readShip(recordDir(found.key))).filter((l) => l.kind === "program" && l.data["program"] === program);
        const row = rows.filter((l) => !rollback || (l.target === target && l.environment === environment)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
        const proof = row?.data["composite_sha256"];
        if ((row && !row.trusted) || (proof !== undefined && (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof))) ||
            b["composite_sha256"] !== proof || (!row && rows.some((r) => r.data["composite_sha256"] !== undefined))) {
          return refuse(409, { error: "The signed program move is missing or changed. Review the latest deployment and its step order.", code: "program_changed" }, "program changed", name);
        }
        composite = typeof proof === "string" ? proof : undefined;
      }
      let build = ""; // of the plan the yes was said to: a commit that lands meanwhile is another build
      if (kind === "to") {
        // the plan again: a move is asked for the plan that was looked at, and nothing else
        const now = await planOf(base[0]!, folder, target, environment);
        if ("error" in now) return refuse(409, { ...now, command: `loki deploy plan ${environment} --target ${target}` }, now.error, name);
        const plan = now.rows[0];
        build = plan?.commit ?? "";
        if (!build || digest(now.rows) !== b["digest"]) return refuse(409, { error: "The plan changed since you looked. Read it again.", code: "plan_changed" }, "plan changed", name);
        // The digest identifies the plan shown. A blocked or unrelated plan is never leave to move a build.
        if (!plan || now.rows.length !== 1 || plan.target !== target || plan.environment !== environment || !/^[0-9a-f]{7,40}$/i.test(build) ||
            plan.ok !== true || plan.unsupported || plan.there || plan.next || (plan.blocked ?? []).length) {
          return refuse(409, { error: "This plan cannot put that build there. Check the plan again.", code: "plan_blocked" }, "plan blocked", name);
        }
      }
      const argv = kind === "to" ? [...base, "to", environment, "--target", target, "--commit", build, "--by", who] : kind === "program" ? [...base, "program", program, "--require-workspace-digest", ...(composite ? ["--sha256", composite] : []), "--target", target, "--environment", environment, "--by", who, ...(rollback ? ["--rollback", "--reason", reason] : []), "--json"]
        : kind === "yes" ? [...base, "yes", "--target", target, "--environment", environment, "--by", who, "--via", via, ...(commit ? ["--commit", commit] : [])]
        : [...base, kind, "--target", target, "--environment", environment, "--by", who, "--reason", reason,
          ...(expectedDeploy ? ["--expected-deploy", expectedDeploy] : [])];
      const shown = kind === "to" ? `loki deploy to ${environment} --target ${target} --commit ${build}` : kind === "yes" ? `loki deploy yes --target ${target} --environment ${environment} --by "${who}" --via "${via}"` : kind === "program" ? `loki deploy program ${program} --require-workspace-digest${composite ? ` --sha256 ${composite}` : ""} --target ${target} --environment ${environment} --by "${who}"${rollback ? ' --rollback --reason "<why>"' : ""}` : `loki deploy ${kind} --target ${target} --environment ${environment} --by "${who}" --reason "<why>"${expectedDeploy ? ` --expected-deploy ${expectedDeploy}` : ""}`;
      if (kind === "program") {
        const r = requests.open({ kind: "ship.program", target: name, cwd: folder });
        intents.set(r, { dir: recordDir(found.key), since: r.created_ms, program, digest: composite, target, environment, by: who, reverse: rollback });
        r.command = shown;
        const ran = await (ctx.spawnImpl ?? spawnStart)(argv, folder, (code, signal) => {
          requests.exited(r, code, signal);
          const end = moveEnd(r, intents.get(r));
          audit(ctx.db, { actor, kind: `ship.${kind}`, target: name, result: end.ok ? "ok" : "refused", detail: `by ${who}; ${end.ok ? "moved" : end.error}`.slice(0, 500) });
        }, { LOKI_CONTROL: "0" }, r.log ? { logFile: r.log } : {});
        if ("error" in ran) return refuse(409, { error: ran.error, command: shown }, ran.error, name);
        r.pid = ran.pid;
        audit(ctx.db, { kind: `ship.${kind}`, target: name, result: "ok", detail: `by ${who}; started, pid ${ran.pid}` });
        await requests.settle(r, ctx.startWatchMs ?? 0); // a refusal comes in a moment, and is the answer to the click
        return answerOf(c, r);
      }
      const dir = recordDir(repoId(folder).key);
      const before = kind === "yes" ? null : moveJournal(dir, target, !!expectedDeploy);
      const existing = new Set(before?.map(line => line.id));
      // Ship records can be rounded to seconds. The original journal prefix,
      // unique new scoped move and exact signed statement identify the result.
      const since = Math.floor(Date.now() / 1000) * 1000;
      const ran = await runCollect(argv, folder);
      const said = deploySay(ran);
      // printMove names the signed statement last. Another move by the same person can finish during this one.
      const path = ran.stdout.trimEnd().split("\n").at(-1)?.trim().match(/^statement: (.+)$/)?.[1];
      const sourceCurrent = !expectedSource || gitopsSource(folder) === expectedSource;
      const journal = kind !== "yes" && path && sourceCurrent ? moveJournal(dir, target, !!expectedDeploy) : null;
      const readback = expectedSource && journal ? gitopsReadback(journal, expectedSource) : undefined;
      const expectedReason = expectedDeploy ? redactSecrets(reason).slice(0, 300) : undefined;
      const suffix = journal && before && isDeepStrictEqual(journal.slice(0, before.length), before) ? journal.slice(before.length) : [];
      const newMoves = new Set(suffix.filter(l => isMove(l) && l.target === target && l.environment === environment).map(l => l.id));
      const candidate = newMoves.size === 1 ? journal?.findLast(l => l.trusted && l.kind === (kind === "to" ? "deploy" : kind) &&
        !existing.has(l.id) && newMoves.has(l.id) && Date.parse(l.at) >= since && l.target === target && l.environment === environment && l.data.statement === `deploys/${l.id}.json` &&
        path === join(dir, "deploys", `${l.id}.json`) && completed(journal, l.id) === l &&
        (!expectedDeploy || (l.data[kind === "rollback" ? "rolled_back_deploy" : "accepts"] === expectedDeploy &&
          l.data.reason === expectedReason && reviewed && isDeepStrictEqual(completed(journal, expectedDeploy), reviewed))) &&
        (!expectedSource || (l.data.provider === "gitops" && readback?.matches(l))) &&
        (kind === "to" ? l.commit === build && l.data["asked_by"] === who : l.by === who)) : undefined;
      if (candidate && reviewed && !said.ok && candidate.data.end === "held" &&
          (kind === "rollback" || (kind === "accept" && (!expectedSource ||
            (expectedConfiguration && candidate.data.operator_reported_configuration === expectedConfiguration))))) {
        const spec = kind === "accept" && candidate.data.application_hold !== undefined &&
          productionPolicy(folder).targets.find(t => t.name === target && yesTo(t).setup === candidate.data.target_sha256);
        const pending = spec && journal && originalApplicationHold(journal, candidate, reviewed)
          ? dataWaits(linesFor(journal.slice(0, journal.findIndex(l => l.id === candidate.id)), spec), spec, candidate.environment!)
          : undefined;
        const hold = heldMigrationDecision(dir, candidate, reviewed, pending);
        if (hold === "application_held" && applicationHold(candidate.data.application_hold) &&
            (candidate.data.application_hold !== "reversal_reconciled" ||
              (spec && journal && signedReconciledAcceptance(dir, journal, spec, candidate))))
          return refuse(409, { code: "migration_application_held",
            expected_deploy: expectedDeploy, result_deploy: candidate.id, application_hold: candidate.data.application_hold,
            error: candidate.data.application_hold === "reversal_reconciled"
              ? "The signed migration step receipts were confirmed. Application acceptance remains held. Refresh the original move and review current policy and health before deciding again."
              : "The pending migrations were reversed. Application acceptance remains held. Refresh the original move and review current policy and health before deciding again." },
          "application held after confirmed reversal", name);
        if (hold === "before_write" || hold === "unconfirmed") {
          const code = hold === "before_write" ? "migration_not_attempted" : "migration_unconfirmed";
          const error = hold === "before_write"
            ? "The pending migration reversal stopped before writing. Refresh Live and review the original deployment and authority."
            : "The migration reversal is unconfirmed. Ask the database operator to review the original database and signed records. Do not retry the decision.";
          return refuse(409, { code, error }, code, name);
        }
      }
      const line = candidate && (!expectedDeploy || (reviewed && decisionStatement(dir, candidate, reviewed))) &&
        (!expectedSource || kind === "rollback" || (expectedConfiguration && readback?.confirmation(candidate) === expectedConfiguration))
        ? candidate : undefined;
      const now = line && nowOf(line);
      if (said.ok && kind !== "yes" && (!line || (kind === "rollback" ? line.data["end"] !== "rolled back" :
          line.data["end"] !== "accepted" || now?.state !== "live" || !now.commit || now.commit !== line.commit))) {
        return refuse(409, { code: "outcome_unknown", error: "The command finished, but its signed result could not be confirmed. Check the app and its record before trying again." }, "outcome unknown", name);
      }
      // the command did what was asked and the place is held until a person looked (a GitOps repository, a check that asks): that is no refusal
      const waits = !said.ok && line?.data["end"] === "held" && (kind === "to"
        ? (line.data["decision"] as { action?: string } | null)?.action === "hold"
        : kind === "rollback" && (line.data["rolled_back"] as { unseen?: boolean } | null)?.unseen === true &&
          (!expectedSource || readback?.evidence(line)?.state === "confirmed"));
      if (!said.ok && !waits && expectedDeploy && (ran.exit === null || (path && !line)))
        return refuse(409, { code: "outcome_unknown", error: "The original decision could not be confirmed. Review its deployment history before another action." }, "decision outcome unknown", name);
      if (waits) said.ok = true;
      if (kind === "accept" && said.ok && expectedSource) {
        said.say = "Operator report recorded. Open Live for the latest controller and serving image status.";
      }
      const ids = (line?.data["ids"] ?? {}) as { run?: string | null; goal?: string | null; work?: string | null };
      audit(ctx.db, { kind: `ship.${kind}`, target: name, result: said.ok ? "ok" : "refused", detail: kind === "to" ? JSON.stringify({ trace_id: typeof line?.data["trace_id"] === "string" ? line.data["trace_id"] : null, source: null, run: ids.run ?? null, goal: ids.goal ?? null, work: ids.work ?? null, session: null, say: `by ${who}; ${said.say}`.slice(0, 400) }) : `by ${who}${via ? ` via ${via}` : ""}; ${said.say}`.slice(0, 500) });
      // The response acknowledges this one action. A rollback creates a new
      // move that must be explicitly opened before any further decision.
      const decision = expectedDeploy && line && (kind === "rollback" || kind === "accept")
        ? { expected_deploy: expectedDeploy, result_deploy: line.id } : {};
      if (waits) return c.json({ ok: true, waits: true, say: said.say, ...decision });
      if (said.ok) return c.json({ ok: true, ...decision, say: kind === "to" ? line?.data["rehearsal"] === true ? `The rehearsal in ${environment} went through. Nothing left this machine.` : `It is ${environment === "production" ? "live" : `in ${environment}`} now.` : said.say, ...(kind === "to" ? { details: said.say } : {}) });
      if (kind === "yes" && /not a named approver/i.test(said.say)) return c.json({ error: said.say, code: "not_an_approver" }, 403);
      return c.json({ error: said.say, command: shown, ...(said.command_said ? { command_said: said.command_said } : {}) }, 409);
    });
  };
  /** 202 while the command runs, with the id to ask again; then its end: 200 with the move, or 409 with why not and the command a terminal would run. */
  const answerOf = (c: Context, r: StartRequest): Response => {
    if (r.exit === undefined) return c.json({ ok: true, moving: true, id: r.id }, 202);
    const end = moveEnd(r, intents.get(r));
    return c.json({ ...end, id: r.id }, end.ok ? 200 : 409);
  };
  ctx.act.get("/v1/ship/program/:id", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own moves" }, 403);
    const r = requests.get(c.req.param("id") ?? "");
    if (!r || r.kind !== "ship.program") return c.json({ error: "This Hub does not know this move any more. Its card says how far it got.", code: "request_not_found" }, 404);
    return answerOf(c, r);
  });
  decide("accept");
  decide("rollback");
  decide("yes");
  decide("program");
  decide("to");
  const asked = (c: Context): string | null => c.req.query("repo") || null;
  // Served wherever the Hub's token is the gate, not only on this machine: a person who is not at the Hub's machine reads what it recorded (the repositories of
  // their organisation only, with no act offered that needs the machine: doorsOf says whose machine it is). Without a token, only this machine may read it.
  ctx.app.get("/v1/ship/services", async (c) => {
    const reader = currentActor();
    if (!ctx.peerIsLoopback(c) && !ctx.token) return c.json({ error: "only this machine may read its own ship record" }, 403);
    c.header("Cache-Control", "private, no-store");
    const mine = reposSeen(ctx.db, repositories(ctx.repoDir, null), reader)
      .filter((r) => !reader || reader.kind === "owner" || publicShipOrigin(r.dir, r.key.slice(r.key.indexOf("/") + 1).toLowerCase()));
    return c.json(await serviceRecord(mine));
  });
  ctx.app.get("/v1/ship/history", (c) => {
    const at = ctx.peerIsLoopback(c), reader = currentActor();
    if (!at && !ctx.token) return c.json({ error: "only this machine may read its own ship record" }, 403);
    c.header("Cache-Control", "private, no-store");
    const read = new Map<string, ReturnType<typeof readShipJournal>>();
    const linesIn = (dir: string) => {
      if (!read.has(dir)) read.set(dir, readShipJournal(dir));
      return read.get(dir)!.lines;
    };
    const words = goalWords(ctx.db, ctx.repoDir);
    const requested = asked(c);
    const allowed = repositories(ctx.repoDir, null).filter(r => {
      if (!reader || reader.kind === "owner") return true;
      // Slug-only grants cannot establish this reader's authority on another
      // host. This history also contains the signed incident source records.
      if (!r.key.startsWith("github.com/")) return false;
      const repo = r.key.slice(r.key.indexOf("/") + 1).toLowerCase();
      return publicShipOrigin(r.dir, repo) && tenantOf(ctx.db, repo) === reader.orgId && (reader.repos?.includes(repo) ?? true);
    });
    const theirs = allowed.filter(r => !requested || r.key === requested ||
      (!INCIDENT_REPO_KEY.test(requested) && r.key.endsWith(`/${requested}`)));
    let records: ReturnType<typeof readShip>[] | undefined;
    const programNow = (move: ReadLine) => {
      // A multi-repository request is not a grant to read other repositories.
      records ??= reader && reader.kind !== "owner" ? allowed.map(r => linesIn(recordDir(r.key))) : recordsHere().map(r => linesIn(r.dir));
      return stepsNow(move, records, (rows, there) => {
        const repo = allowed.find(r => read.get(recordDir(r.key))?.lines === rows);
        if (!repo) return false;
        try {
          const spec = productionPolicy(repo.dir).targets.find(t => t.name === there.target);
          return !!spec && !!controllerObservation({ repoDir: repo.dir, recordDir: recordDir(repo.key), lines: [...rows] }, spec, there);
        } catch { return false; }
      });
    };
    const repos = theirs.map(({ key, dir }) => {
      const lines = linesIn(recordDir(key));
      // a change across repositories is not a move of one build, so it has a list of its own: read as one, it would show an empty label and a wrong sentence
      const monitoring = latestMonitoring(lines);
      const all = settled(lines), changes = all.filter((l) => l.kind === "program");
      const newest = new Map(changes.map((l) => [`${String(l.data["program"])} ${l.target} ${l.environment}`, l.id]));
      // running: its process is still there (a start without one was cut off); now: what the places of the newest move of each place hold today
      const programs = changes.map((l) => {
        const { observations, phase_health: _probes, monitoring: _sample, ...data } = l.data;
        const effects_required = l.trusted && data.rehearsal === true && Array.isArray(observations);
        return { ...l, data, phase_health: recordedHealth(l), monitoring: monitoringOf(l, monitoring.get(l)), effects_required: effects_required || undefined, goal_words: words(String(l.data["program"])), ...stepNames(Array.isArray(l.data["order"]) ? (l.data["order"] as string[]) : [], basename(key.startsWith("local/") ? dir : key)), who: whoOf(l), took_s: tookOf(lines, l), running: l.data["end"] === "started" && alive(l.data["pid"]), ...([...newest.values()].includes(l.id) ? { now: programNow(l) } : {}) };
      });
      let specs: ReturnType<typeof productionPolicy>["targets"] = [];
      try { specs = productionPolicy(dir).targets; }
      catch { /* Signed history can still identify GitOps when current policy is unavailable. */ }
      const gitopsSpecs = specs.filter(t => t.provider === "gitops");
      const gitopsTargets = gitopsSpecs.map(t => t.name);
      const observed = new Map<string, NonNullable<ReturnType<typeof controllerObservation>>>();
      const gitopsHistory = all.filter(l => l.trusted && l.data["provider"] === "gitops" && (l.kind === "deploy" || l.kind === "rollback"));
      const source = (gitopsTargets.length || gitopsHistory.length) && read.get(recordDir(key))?.wellFormed ? gitopsSource(dir) : null;
      const gitopsRecords = gitopsReadback(lines, source);
      const unknownSource = new Set<string>();
      const reversals = new Map<string, NonNullable<ReturnType<typeof pendingReversal>>>();
      const interruptions = new Map<string, NonNullable<ReturnType<typeof interruptedReversal>>>();
      const beforeWrite = new Set<string>();
      const applicationHolds = new Map<string, ApplicationHold>();
      const placeKey = (target: string, environment: Environment) => JSON.stringify([target, environment]);
      const unresolved = new Set<string>(), reviewIds = new Map<string, string>();
      const reviews = new Map<ReadLine, ReadLine>();
      // Preserve the hold even when the original files cannot be reopened.
      // A historical review alone cannot establish what is installed today.
      const root = recordDir(key), currentPlaces = standings(lines);
      const byScope = new Map(currentPlaces.map(s => [placeKey(s.target, s.environment), s] as const));
      for (const finish of lines) {
        if (!finish.target || !finish.environment || !uncertainReversal(finish)) continue;
        const scope = placeKey(finish.target, finish.environment);
        const review = read.get(root)?.complete && reviewedReversal(lines, finish);
        if (review && signedReversal(root, lines, finish)) {
          reviews.set(finish, review);
        } else {
          const place = byScope.get(scope);
          if (place && place.rehearsal === (finish.data.rehearsal === true) &&
              (!review || (place.state === "held" && review.data.expected_deploy === place.deploy))) unresolved.add(scope);
        }
      }
      const here = currentPlaces.map(s => {
        const scope = placeKey(s.target, s.environment);
        const latest = lines.findLast(l => isMove(l) && l.target === s.target && l.environment === s.environment);
        if (latest?.kind === "accept" && latest.data.end === "started" &&
            (!read.get(root)?.complete || s.state !== "held" || latest.data.accepts !== s.deploy)) unresolved.add(scope);
        if (s.state === "held" && read.get(root)?.complete) {
          const original = completed(lines, s.deploy);
          if (latest?.kind === "accept" && latest.data.accepts === s.deploy && latest.data.application_hold !== undefined) {
            const reason = latest.data.application_hold;
            const spec = specs.find(t => t.name === s.target && yesTo(t).setup === latest.data.target_sha256);
            const pending = original && spec && originalApplicationHold(lines, latest, original)
              ? dataWaits(linesFor(lines.slice(0, lines.findIndex(l => l.id === latest.id)), spec), spec, s.environment) : undefined;
            if (applicationHold(reason) && original && completed(lines, latest.id) === latest &&
                heldMigrationDecision(root, latest, original, pending) === "application_held" &&
                (reason !== "reversal_reconciled" || (spec && signedReconciledAcceptance(root, lines, spec, latest))))
              applicationHolds.set(scope, reason);
            else unresolved.add(scope);
          } else if (latest?.kind === "accept" && latest.data.accepts === s.deploy && latest.data.end === "started") {
            const target = specs.find(t => t.name === s.target && yesTo(t).setup === latest.data.target_sha256);
            const pins = target && interruptedReversal(root, lines, target, s.environment);
            if (pins && pins.deployment === s.deploy && pins.acceptance === latest.id && s.commit &&
                latest.commit === s.commit && ownerHere(ctx, c) && !unresolved.has(scope))
              interruptions.set(scope, pins);
            else unresolved.add(scope);
          }
        }
        if (s.rehearsal && s.state === "held" && s.commit && read.get(root)?.complete) {
          const target = specs.find(t => t.name === s.target && t.provider === "rehearsal" && t.database?.provider === "rehearsal");
          const move = completed(lines, s.deploy);
          const pending = target && pendingReversal(linesFor(lines, target), s.target, s.environment);
          let pointerMatches = false;
          if (target && (move?.kind === "rollback" || move?.kind === "deploy") && move.data.provider === "rehearsal" && move.data.rehearsal === true &&
              SHIP_ID.test(s.deploy) && atSetup(lines, target, s)) {
            try {
              const site = parseOnce(effectBytes(root, `rehearsal/${s.target}.${s.environment}.json`).toString("utf8"), "rehearsal site");
              const originalId = move.data.rolled_back_deploy;
              const original = typeof originalId === "string" ? completed(lines, originalId) : null;
              if (isDeepStrictEqual(site, { commit: s.commit, id: s.deploy })) {
                pointerMatches = true;
                const migration = move.kind === "deploy" ? move : original;
                const binding = databaseLine(lines, s.target, s.environment);
                const eligible = !target.database?.drain && migration && binding && binding.data.end !== "started" &&
                  binding.data.provider === "rehearsal" && binding.data.rehearsal === true &&
                  binding.data.target_sha256 === move.data.target_sha256 && lines.indexOf(binding) < lines.indexOf(migration) &&
                  typeof binding.data.id === "string" && binding.data.id === (migration.data.data as { database?: string } | undefined)?.database &&
                  signedReversal(root, lines, move);
                const review = reviews.get(move);
                if (eligible && pending?.acceptance === null && pending.deployment === s.deploy &&
                    !lines.some(l => l.kind === "migration_review" && l.data.expected_deploy === s.deploy))
                  reversals.set(scope, pending);
                else if (eligible && review && !unresolved.has(scope)) reviewIds.set(scope, review.id);
                else if (original && !interruptions.has(scope) && !applicationHolds.has(scope) &&
                    !unresolved.has(scope) && heldMigrationDecision(root, move, original) === "before_write")
                  beforeWrite.add(scope);
              }
            } catch { /* A missing or changed local pointer cannot identify the original review. */ }
          }
          if (move && reviews.has(move) && !reviewIds.has(scope)) unresolved.add(scope);
          if (interruptions.has(scope) && !pointerMatches) unresolved.add(scope);
        }
        const current = gitopsHistory.filter(l => l.id === s.deploy && l.target === s.target && l.environment === s.environment);
        const actual = current.length === 1 ? current[0] : undefined;
        const isGitOps = current.length > 0 || gitopsTargets.includes(s.target);
        if (!isGitOps || s.rehearsal || !s.commit)
          return interruptions.has(scope) ? { ...s, healthy: false, url: null, verified: false } : s;
        const target = gitopsSpecs.find(t => t.name === s.target);
        const interrupted = interruptions.get(scope);
        if (interrupted) {
          // The unfinished acceptance deliberately fails current(). Corroborate
          // the prior held move only for review. Never observe or authorize it.
          const index = lines.findIndex(l => l.id === interrupted.acceptance), start = lines[index];
          if (index > 0 && start && source && start.data.gitops_source_sha256 === source &&
              actual && target && gitopsRecords.matches(start) && gitopsRecords.matches(actual) &&
              atSetup(lines, target, s) && gitopsReadback(lines.slice(0, index), source).current(s))
            return { ...s, healthy: false, url: null, verified: false };
          unresolved.add(scope);
        }
        if (!interrupted && actual && target && atSetup(lines, target, s) && gitopsRecords.current(s)) {
          if (s.state === "held" && read.get(recordDir(key))?.complete) {
            const pending = pendingReversal(linesFor(lines, target), s.target, s.environment);
            const pendingDecision = pending?.acceptance ? completed(lines, pending.acceptance) : undefined;
            if (pending?.deployment === s.deploy && pending.acceptance !== null &&
                [pending.deployment, pending.acceptance, pending.migration].every(id => SHIP_ID.test(id)) &&
                pendingDecision && signedReversal(root, lines, pendingDecision))
              reversals.set(placeKey(s.target, s.environment), pending);
            const decision = all.findLast(l => l.trusted && l.kind === "accept" && l.target === s.target &&
              l.environment === s.environment && l.data.accepts === s.deploy);
            if (!unresolved.has(scope) && !pending && decision?.data.end === "held" && completed(lines, decision.id) === decision &&
                decision.data.gitops_source_sha256 === source && decision.data.target_sha256 === actual.data.target_sha256 &&
                heldMigrationDecision(root, decision, actual) === "before_write")
              beforeWrite.add(placeKey(s.target, s.environment));
          }
          const observation = controllerObservation({ repoDir: dir, recordDir: recordDir(key), lines }, target, s);
          if (observation) observed.set(s.deploy, observation);
          if (s.state === "held" || (s.state === "live" && observation)) return s;
        }
        if (applicationHolds.delete(scope)) unresolved.add(scope);
        unknownSource.add(scope);
        return { ...s, state: "unknown" as const, commit: null, healthy: false, url: null, verified: false };
      });
      const envsOf = environmentsIn(dir), door = doorsOf(key, here, ownerHere(ctx, c), backToIn(dir, lines), { environmentsOf: envsOf, head: headOf(dir), delivers: deliverState(dir).on, local: localIn(dir), gitops: gitopsTargets })
        .map(d => ({ ...d, actions: d.actions.filter(a => {
          const environment = a.body?.["environment"] as Environment;
          const scope = placeKey(d.target, environment);
          return !unknownSource.has(scope) && !unresolved.has(scope) && !reversals.has(scope) && !interruptions.has(scope) && !reviewIds.has(scope);
        }) }));
      // a repository with no code host is known by a hash, so a person is told the name of its folder
      const publicOrigin = key.startsWith("github.com/") && publicShipOrigin(dir, key.slice("github.com/".length));
      const corroborated = new Set(reviews.values());
      const history = all.filter(l => l.kind !== "program" && (publicOrigin || l.kind !== "incident")).map(l => {
        if (l.kind === "migration_review") {
          const { observation, acceptance, expected_deploy, migration_deploy, automatic } = l.data;
          return { ...l, data: corroborated.has(l) ? { observation, acceptance, expected_deploy, migration_deploy,
            ...(automatic === true ? { automatic: true } : {}) } : {},
            who: whoOf(l), took_s: tookOf(lines, l) };
        }
        const { incident_scope, gitops_source_sha256: _source, ...data } = l.data;
        const gitops = gitopsRecords.evidence(l);
        if (data.provider === "gitops" && (!gitopsRecords.matches(l) || gitops?.state === "unconfirmed" ||
            (l.kind === "accept" && !gitopsRecords.confirmation(l)))) {
          delete data["configuration_attempt"];
          delete data["configuration_commit"];
          delete data["configuration_previous"];
          delete data["configuration_base"];
          delete data["operator_reported_configuration"];
          if (l.kind === "accept") delete data.reason;
        }
        const watched = data["checks"] as Record<string, unknown> | null | undefined;
        if (watched && (watched["numbers"] || watched["availability"])) data["checks"] = { ...watched,
          ...(watched["numbers"] ? { numbers: redactDeep(watched["numbers"]) } : {}), ...(watched["availability"] ? { availability: redactDeep(watched["availability"]) } : {}) };
        const scope = paymentIncidentScope(incident_scope);
        const incident_repo = at && (!reader || reader.kind === "owner") && l.trusted && l.kind === "deploy" &&
          data.end === "accepted" && data.rehearsal !== true && scope && paymentIncidentOrigin(dir, scope.host, scope.repo)
          ? `${scope.host}/${scope.repo}` : undefined;
        return { ...l, data, ...(gitops ? { gitops } : {}), ...(incident_repo ? { incident_repo } : {}), who: whoOf(l), took_s: tookOf(lines, l) };
      });
      const matrix = matrixOf(lines, here, door, envsOf).map(m => ({ ...m, cells: m.cells.map(cell => {
        const scope = placeKey(m.target, cell.environment);
        if (unknownSource.has(scope)) return { ...cell, state: "unknown" as const, commit: null,
          healthy: false, url: null, taken_off: null, acts: [], say: "Check the GitOps checkout, applied configuration and serving image. Live requires a fresh signed controller report." };
        return interruptions.has(scope) && !unresolved.has(scope) ? { ...cell, state: "held" as const, healthy: false,
          url: null, acts: [], say: "Acceptance was interrupted. Review the signed migration records before any further decision." } : cell;
      }) }));
      const { complete, wellFormed } = read.get(recordDir(key))!;
      // A torn or unsigned record is not an empty or a whole one: the page holds on it.
      return { repo: key, journal: { complete, well_formed: wellFormed }, ...(key.startsWith("local/") ? { name: basename(dir) } : {}),
        environments: here.map(s => ({ ...s, accessibility: redactDeep(keptAccessibility(root, s.target, s.environment)), ...(interruptions.has(placeKey(s.target, s.environment)) && !unresolved.has(placeKey(s.target, s.environment))
          ? { interrupted_reversal: interruptions.get(placeKey(s.target, s.environment)) }
          : reversals.has(placeKey(s.target, s.environment))
          ? { pending_reversal: reversals.get(placeKey(s.target, s.environment)) }
          : unresolved.has(placeKey(s.target, s.environment)) ? { reversal_unconfirmed: true }
          : reviewIds.has(placeKey(s.target, s.environment)) ? { reversal_review_id: reviewIds.get(placeKey(s.target, s.environment)) } : {}),
          ...(applicationHolds.has(placeKey(s.target, s.environment)) ? { application_hold: applicationHolds.get(placeKey(s.target, s.environment)) } : {}),
          ...(beforeWrite.has(placeKey(s.target, s.environment)) ? { reversal_blocked_before_write: true } : {}), ...(gitopsTargets.includes(s.target) ||
          gitopsHistory.some(l => l.id === s.deploy) ? { gitops: true,
            controller_required: gitopsSpecs.some(t => t.name === s.target && !!t.gitops?.controller_signer),
            ...(observed.get(s.deploy) ?? { controller_verified: false }) } : {}) })),
        matrix, door, history, programs,
        schema_writes: specs.flatMap((spec) => PLACES.flatMap((environment) => { const w = openSchemaWrite(linesFor(lines, spec), spec.name, environment); return w ? [{ target: spec.name, environment, ...w }] : []; })) };
    });
    // can_decide: this viewer may accept, roll back and move a change here, by the one rule every button of the Hub goes by (work.ts ownerHere)
    const no_place = theirs.flatMap(({ key, dir }) => { const kind = noPlaceKind(dir); return kind ? [{ repo: key, ...(key.startsWith("local/") ? { name: basename(dir) } : {}), kind }] : []; });
    return c.json({ repos: repos.filter((r) => !r.journal.complete || r.history.length + r.programs.length + r.door.length > 0), no_place, can_decide: ownerHere(ctx, c), reading: { at_machine: at, say: at ? null : "Read from another machine: this is what the Hub's own machine recorded, and acts that need that machine are not offered here." } });
  });
  ctx.act.get("/v1/ship/plan", async (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const target = c.req.query("target") ?? "", environment = c.req.query("environment") ?? "";
    if (!TARGET.test(target) || !(ENVIRONMENTS as readonly string[]).includes(environment)) return c.json({ error: "Name the target and the environment." }, 400);
    const found = folderOf(ctx, asked(c));
    if (Array.isArray(found)) return c.json({ error: "More than one repository on this machine has that name. Name it in full.", code: "repo_ambiguous" }, 409);
    if (!found) return c.json({ error: NO_COPY, code: "repo_not_local" }, 404);
    if (c.req.query("move") !== undefined) {
      if (!ownerHere(ctx, c)) return c.json({ error: NOT_OWNER }, 403);
      c.header("Cache-Control", "private, no-store");
      if (asked(c) !== found.key || ["repo", "target", "environment", "move"].some(k => c.req.queries(k)?.length !== 1))
        return c.json({ error: "Name exactly one local repository and rehearsal." }, 400);
      const report = await customerReview(ctx.startBin ?? "loki", found, c.req.query("move")!, target, environment);
      return report ? c.json(report) : c.json({ error: "The current rehearsal and application report could not be confirmed. Reload the latest move." }, 409);
    }
    const folder = found.dir;
    const got = await planOf(ctx.startBin ?? "loki", folder, target, environment);
    if ("error" in got) return c.json(got, 502);
    return c.json({ plans: viewOf(got.rows), digest: digest(got.rows), can_decide: ownerHere(ctx, c) } satisfies ShipPlanAnswer);
  });

  // LOOK AFTER THIS APP: the one job file that turns an alert sender into work, and what became of each problem it named. The state of a problem is worked out
  // on read (a pull request, the build that holds it live, then the closing check) and kept with setClosing, so every reader says the same.
  const sqlite = ctx.sqlite ?? ctx.db.$client;
  const callerOrg = (): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : null; };
  const folderFor = (c: Context, target: string, repo: string | null): Found | Response => {
    if (!TARGET.test(target)) return c.json({ error: "Name the target." }, 400);
    const got = folderOf(ctx, repo);
    if (Array.isArray(got)) return c.json({ error: "More than one repository on this machine has that name. Name it in full.", code: "repo_ambiguous" }, 409);
    return got ?? c.json({ error: NO_COPY, code: "repo_not_local" }, 404);
  };
  const problemView = async (where: { key: string; dir: string }, target: string, p: ProblemRow): Promise<ProblemView> => {
    const org = p.org_id, nowIso = new Date().toISOString();
    const f = p.firing_id ? (sqlite.query("select trace_id, item_id, source_id, run_id, state from line_firings where id = ? and line_id = ? and org_id is ?").get(p.firing_id, p.line_id, org) as { trace_id: string | null; item_id: string | null; source_id: string | null; run_id: string | null; state: string } | null) : null;
    const candidates = f?.source_id && f.run_id ? [{ source_id: f.source_id, run_id: f.run_id }] : f?.trace_id
      ? sqlite.query("select source_id, run_id from runs where trace_id = ? and org_id is ? limit 2").all(f.trace_id, org) as { source_id: string; run_id: string }[] : [];
    const identity = candidates.length === 1 ? candidates[0]! : null;
    const run = identity ? runOfFiring(sqlite, { ...identity, trace_id: null, item_id: null }, org) : null;
    const scoped = run ? sqlite.query("select pr_url, origin_repo, trace_id from runs where source_id = ? and run_id = ? and org_id is ?")
      .get(run.source_id, run.run_id, org) as { pr_url: string | null; origin_repo: string | null; trace_id: string | null } | null : null;
    // Only a github.com origin is recorded on a run. Without one, the run is this repository's when the repository's own record on this machine started it.
    const startedHere = (): boolean => { try { return listRuns(recordDir(where.key)).some((x) => x.start.run_id === run!.run_id && x.start.source_id === run!.source_id); } catch { return false; } };
    const sameRepo = !!scoped && (scoped.origin_repo ? scoped.origin_repo === where.key || `github.com/${scoped.origin_repo}` === where.key : startedHere());
    const pr = sameRepo ? scoped?.pr_url ?? null : null;
    const label = run?.verdict && sameRepo ? readResult({ verdict: run.verdict, tampered: run.tampered === 1, attested: run.attested === 1, sig_checked: run.sig_checked === 1 }).word : null;
    const work = run && sameRepo ? { source_id: run.source_id, run_id: run.run_id, pr_url: pr, label } : null;
    let deployment: ProblemView["deployment"] = null;
    const out = (state: ProblemState, say: string, live_at: string | null, before: number | null, after: number | null, checked: string | null): ProblemView => ({ id: p.id, title: p.title, times: p.times, first_at: p.first_at, last_at: p.last_at, state, say, work, live_at, before, after, checked_at: checked, deployment });
    const unknown = (say: string) => out("cannot_tell", say, null, null, null, null);
    if (!pr || !run) {
      if (p.live_at || candidates.length > 1) return unknown("The alert could not be matched to one recorded fix and deployment.");
      return out("watching", run?.ended_at ? "The work on it ended without a fix. Open the work to see why." : f?.state === "refused" ? "The work for it did not start, so no fix is coming. The job says why." : f ? "Loki is working on it. No fix is proposed yet." : "Counted. No work has started for it.", null, null, null, null);
    }

    const binding = JSON.stringify([where.key, target, "production", p.firing_id, p.first_at]);
    const orgKey = org ?? "";
    const pinned = sqlite.query("select detail from actions where org_id is ? and kind = 'app.problem.deployment' and target = ? and result = 'ok' order by id desc limit 1")
      .get(orgKey, p.id) as { detail: string } | null;
    let pin: { binding?: string; deploy?: string } | null;
    try { pin = pinned ? JSON.parse(pinned.detail) as typeof pin : null; } catch { return unknown("The deployment association could not be read."); }
    if (pin?.binding !== binding) pin = null;
    if (p.live_at && !pin) return unknown("This earlier monitoring record has no exact deployment ID. Its recovery is unconfirmed.");
    const journal = readShipJournal(recordDir(where.key));
    if (!journal.complete) return unknown("The signed deployment history could not be read.");
    const signed = settled(journal.lines).filter(line => line.trusted && line.kind === "deploy" && line.target === target &&
      line.environment === "production" && line.data.end === "accepted" && line.data.rehearsal !== true && nowOf(line)?.healthy === true &&
      (line.data.ids as { run?: unknown } | undefined)?.run === run.run_id && !!scoped?.trace_id &&
      line.data.trace_id === scoped.trace_id && !!line.commit);
    const matches = pin ? signed.filter(line => line.id === pin?.deploy) : signed;
    if (matches.length > 1) return unknown("Several deployments name this fix. Supply the exact deployment before attributing recovery.");
    const live = matches[0] ?? null;
    if (live) deployment = { id: live.id, repo: where.key, target, environment: "production", commit: live.commit };
    if (p.state === "stopped") return deployment
      ? out("stopped", p.note ?? "Stopped.", p.live_at, p.count_before, p.count_after, p.checked_at)
      : unknown("The deployment recorded for this recovery could not be confirmed.");
    if (pin && !live) return unknown("The recorded deployment could not be confirmed in the signed history.");
    const current = standings(journal.lines).find(row => row.target === target && row.environment === "production");
    if (live && (current?.deploy !== live.id || current.state !== "live" || !current.healthy || current.commit !== live.commit))
      return unknown("The recorded fix deployment is no longer confirmed as live. Its recovery check is paused.");
    const expected = { firing: p.firing_id, first_at: p.first_at };
    let tspec: Awaited<ReturnType<typeof productionPolicy>>["targets"][number] | undefined;
    try { tspec = productionPolicy(where.dir).targets.find((t) => t.name === target); } catch { /* no policy that can be read: no count is connected */ }
    const counted = !!tspec?.errors;
    const count = async (): Promise<number | null> => (counted && tspec ? readCount(tspec, "production", process.env, recordDir(where.key)) : null);
    if (!live) {
      // the count before the fix is read here, once, while the fix is not live: read any later it would not be the count before
      if (p.state !== "fix_proposed") setClosing(sqlite, p.id, { state: "fix_proposed", count_before: await count(), checked_at: nowIso }, org, expected);
      return out("fix_proposed", "A fix is proposed. The Hub has no matching signed deployment for it.", null, null, null, null);
    }
    const before = p.count_before;
    let after = p.count_after, since = p.since_live;
    if (!p.live_at) {
      // first look at a fix that is live: an alert that came after it went live counts as seen since
      since = Math.max(since, p.last_at > live.at ? 1 : 0);
      const bound = sqlite.transaction(() => {
        const row = sqlite.query("select live_at, last_at from app_problems where id = ? and firing_id is ? and first_at = ? and org_id is ?")
          .get(p.id, expected.firing, expected.first_at, org) as { live_at: string | null; last_at: string } | null;
        if (!row || row.live_at) return false;
        if (!setClosing(sqlite, p.id, { state: "live", live_at: live.at, checked_at: nowIso }, org, expected)) return false;
        sqlite.query("update app_problems set since_live = ? where id = ?").run(Math.max(since, row.last_at > live.at ? 1 : 0), p.id);
        recordAction(sqlite, { kind: "app.problem.deployment", result: "ok", target: p.id, org: orgKey, detail: JSON.stringify({ binding, deploy: live.id }) });
        return true;
      }).immediate();
      if (!bound) return unknown("The alert changed while reading its deployment. Refresh the monitor.");
    }
    const over = Date.parse(nowIso) >= Date.parse(live.at) + 24 * 3600_000;
    if (over && after === null) {
      after = await count();
      const journal = readShipJournal(recordDir(where.key));
      const active = journal.complete ? standings(journal.lines).find(row => row.target === target && row.environment === "production") : null;
      if (active?.deploy !== live.id || active.state !== "live" || !active.healthy || active.commit !== live.commit)
        return unknown("The deployment changed while the monitor was reading. Recovery is unconfirmed.");
    }
    const closing = closingCheck({ live_at: live.at, now: nowIso, fired_since: since, before, after, count_read: counted });
    if (closing.state !== p.state || after !== p.count_after) {
      const changed = setClosing(sqlite, p.id, { state: closing.state, live_at: live.at, count_after: after, checked_at: nowIso, note: closing.say }, org, { ...expected, last_at: p.last_at });
      if (!changed) return unknown("Another alert arrived while the monitor was reading. Refresh to see the current state.");
      audit(ctx.db, { kind: "app.problem.checked", target: p.id, result: "ok", org, detail: JSON.stringify({ trace_id: f?.trace_id ?? null, source: run.source_id, run: run.run_id, goal: null, work: null, session: null, say: closing.say.slice(0, 400) }) });
    }
    return out(closing.state, closing.say, live.at, before, after, nowIso);
  };
  /** The targets a person can mean: what the policy file names, and what was deployed here before. */
  const targetsOf = (where: { key: string; dir: string }): string[] => {
    let named: string[] = [];
    try { named = productionPolicy(where.dir).targets.map((t) => t.name); } catch { /* a policy that cannot be read names none */ }
    return [...new Set([...named, ...readShip(recordDir(where.key)).map((l) => l.target)])].filter((t): t is string => typeof t === "string" && t !== "").sort();
  };
  const lookAfter = async (c: Context, where: { key: string; dir: string }, target: string): Promise<LookAfterAnswer> => {
    const org = callerOrg(), name = jobOf(target), line = getLine(sqlite, lineId(where.key, name), org), file = readLine(where.dir, name);
    const on = !!line && !!file && line.off === 0 && line.approved_sha256 === file.sha256;
    const waits = !!line && !!file && line.off === 0 && line.approved_sha256 !== file.sha256;
    const address = line ? `${new URL(c.req.url).origin}/v1/jobs/${line.id}/fire` : null;
    const rows = line ? problemsOf(sqlite, line.id, org) : [];
    const problems = await Promise.all(rows.map(p => problemView(where, target, p)));
    const part = listParts().find((x) => x.id.includes("alertmanager"));
    const sender = (file?.line.when.kind === "alertmanager" ? file.line.when.senders[0] : undefined) ?? senderOf(target, lineId(where.key, name));
    const proven = !on || kept(sender);
    const shown = file && !on && line?.approved_sha256 !== file.sha256 ? jobShown(file, target, lineId(where.key, name), actorLabel()) : null;
    const say = on ? `Looking after ${target}. ${problems.length ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"} so far.` : "No alert has come yet. Point your alert sender at the address under Details."}${proven ? "" : " The secret your alert sender presents is not there, so every alert is refused. Turn this off and on to make one."}`
      : waits ? `The job file for ${target} changed since somebody said yes, so no alert starts work. Read it below, then turn it on again.`
      : shown ? `Not looking after ${target}. ${shown.file} is there already and is not the file Loki writes. Read it below before you turn it on.`
      : `Not looking after ${target}. Turn it on to have Loki read its alerts and propose a fix for each problem as a draft pull request. That writes ${LINES_DIR}/${name}.json into this repository's folder.`;
    return { target, on, waits, job: line?.id ?? null, monitor_owner: on ? file?.line.owner ?? null : null, address, sender, sender_at: line ? keptAt(sender) : null, say, mark: part?.mark ?? "not run", can: { switch: ownerHere(ctx, c) }, shown, problems };
  };
  // THE FIRST PLACE OF AN APP: one local target, written into the policy file after a yes to the exact lines. Nothing is started by it.
  const NOT_OWNER = "Only the person this Hub belongs to sets up a place, on the Hub's own computer.";
  const HAS_PLACE = `This repository has a place named ${FIRST_PLACE} already.`;
  const unreadable = (why: string): string => `The policy file of this repository cannot be read: ${why.slice(0, 300)}. Mend it first.`;
  const stopOn = (key: string): boolean => queueSettings(sqlite).halted || !!stoppedFor(sqlite, { org: orgOfKey(ctx, key) });
  const STOPPED = "Everything on this Hub is stopped, so no place is set up until a person lifts the stop.";
  ctx.act.get("/v1/ship/place", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const where = folderFor(c, FIRST_PLACE, asked(c));
    if (where instanceof Response) return where;
    let has = false, broken: string | null = null;
    try { has = productionPolicy(where.dir).targets.length > 0; } catch (e) { broken = unreadable((e as Error).message); }
    const why_not = broken ?? (has ? "This repository has a place already." : !ownerHere(ctx, c) ? NOT_OWNER : stopOn(where.key) ? STOPPED : null);
    const p = has || broken ? null : firstPlace(where.dir, undefined, portsHere(ctx.repoDir));
    const proposal = p && { target: FIRST_PLACE, environment: "preview", start: p.start, start_from: p.found ? "the app proof" : "not found", port: p.port, lines: p.lines, sha256: p.sha256 };
    return c.json({ has, can: why_not === null, why_not, proposal });
  });
  ctx.act.post("/v1/ship/place", async (c) => {
    let name = FIRST_PLACE;
    const refuse = (status: 400 | 403 | 404 | 409, code: string, error: string): Response => { audit(ctx.db, { kind: "ship.place", target: name, result: "refused", detail: code }); return c.json({ error, code }, status); };
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const who = currentActor();
    if (who && (isAgentActor(who) || who.kind === "service")) return refuse(403, "agent_refused", "An agent or a service cannot do this for a person.");
    if (!ownerHere(ctx, c)) return refuse(403, "not_owner", NOT_OWNER);
    let b: Record<string, unknown> | null = null;
    try { b = JSON.parse(await c.req.text()) as Record<string, unknown> | null; } catch { return c.json({ error: "invalid JSON" }, 400); }
    const repo = typeof b?.["repo"] === "string" ? b["repo"] : "", start = b?.["start"], port = b?.["port"];
    if (!repo) return c.json({ error: "Name the repository." }, 400);
    const where = folderFor(c, FIRST_PLACE, repo);
    if (where instanceof Response) return where;
    name = `${where.key} ${FIRST_PLACE}`;
    if (where.copy) return refuse(404, "repo_not_local", ONLY_COPY);
    if (stopOn(where.key)) return refuse(409, "stopped", STOPPED);
    if (typeof start !== "string" || !start.trim() || start.length > 300 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(start)) return refuse(400, "bad_start", "The start command is one line of 1 to 300 characters, with no hidden ones.");
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) return refuse(400, "bad_port", "The port is a whole number from 1024 to 65535.");
    const place = firstPlace(where.dir, { start, port });
    if (b?.["shown"] !== place.sha256) return refuse(409, "changed", "The lines changed since you read them. Read them again.");
    try { if (productionPolicy(where.dir).targets.length) return refuse(409, "has_target", "This repository has a place already."); } catch (e) { return refuse(409, "policy_unreadable", unreadable((e as Error).message)); }
    audit(ctx.db, { kind: "ship.place", target: name, result: "intent", detail: place.sha256 });
    const got = addTarget(where.dir, place.spec);
    if (!got.ok) {
      if (got.code === "has_target") return refuse(409, got.code, HAS_PLACE);
      if (got.code === "policy_not_json") return refuse(409, got.code, `The policy file of this repository is not JSON, so Loki does not rewrite it. Add these lines to it:\n${got.error}`);
      if (got.code === "agent_refused") return refuse(403, got.code, "An agent cannot do this for a person.");
      return refuse(409, "policy_unreadable", unreadable(got.error));
    }
    audit(ctx.db, { kind: "ship.place", target: name, result: "ok", detail: place.sha256 });
    return c.json({ ok: true, target: FIRST_PLACE, environment: "preview", say: `The place is set up: ${FIRST_PLACE}, preview, on port ${port}. Nothing was started. Press Start it on this computer to start the app here. To change or remove the place, edit .loki/policies.json in the folder of the app.` });
  });
  ctx.act.get("/v1/ship/look-after", async (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const target = c.req.query("target") ?? "", where = folderFor(c, target, asked(c));
    if (where instanceof Response) return where;
    return c.json(await lookAfter(c, where, target));
  });
  ctx.act.post("/v1/ship/look-after", async (c) => {
    const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>, detail: string, target?: string): Response => { audit(ctx.db, { kind: "ship.look_after", target, result: "refused", detail }); return c.json(body, status); };
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const who = currentActor();
    if (who && isAgentActor(who)) return refuse(403, { error: "An agent cannot do this for a person.", code: "agent_refused" }, "agent credential");
    if (who && who.kind === "service") return refuse(403, { error: "A service cannot do this for a person.", code: "agent_refused" }, "service credential");
    let b: Record<string, unknown> = {};
    try { b = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { return c.json({ error: "invalid JSON" }, 400); }
    const target = typeof b["target"] === "string" ? b["target"] : "", repo = typeof b["repo"] === "string" && b["repo"] ? b["repo"] : null;
    if (typeof b["on"] !== "boolean") return c.json({ error: "Say on or off." }, 400);
    const where = folderFor(c, target, repo);
    if (where instanceof Response) return where;
    const org = callerOrg(), name = jobOf(target), by = actorLabel(), now = new Date().toISOString(), id = lineId(where.key, name);
    if (b["on"] && where.copy) return refuse(404, { error: ONLY_COPY, code: "repo_not_local" }, "only a copy", target);
    if (b["on"]) {
      // a mistyped name would be looked after for ever and never seen again: the target is one the policy file or the ship record has
      const targets = targetsOf(where);
      if (!targets.includes(target)) return refuse(409, { error: `${target} is not a target of this repository. ${targets.length ? `Its targets: ${targets.join(", ")}.` : "It names none yet, under production in .loki/policies.json."}`, code: "no_target" }, "not a target", target);
      let file = readLine(where.dir, name);
      if (!file) {
        if (existsSync(join(where.dir, LINES_DIR, `${name}.json`))) return refuse(409, { error: `${LINES_DIR}/${name}.json is there already and cannot be read as a job. Mend it or remove it, then turn this on again.`, code: "job_unreadable" }, "unreadable", target);
        writeLine(where.dir, lookAfterSpec(target, id, by));
        file = readLine(where.dir, name);
        if (!file) return refuse(409, { error: "The job file was written but cannot be read back. Check loki/jobs in the repository.", code: "job_unreadable" }, "unreadable", target);
      }
      if (file.line.when.kind !== "alertmanager") return refuse(409, { error: `${file.file} is another job, one that no alert starts. Rename it, then turn this on again.`, code: "job_taken" }, "job name taken", target);
      // a yes is to the words a person read: a file that is not the one Loki writes is shown first, and turned on only by a press that names that very version
      const shown = getLine(sqlite, id, org)?.approved_sha256 === file.sha256 ? null : jobShown(file, target, id, by);
      if (shown && b["sha256"] !== file.sha256) return refuse(409, { error: b["sha256"] === undefined ? `${file.file} is not the file Loki writes. Read what it says, then say yes to exactly that version.` : "The job file changed since you looked. Read it again before you turn it on.", code: "job_changed", shown }, "job file not looked at", target);
      // the secret the alert sender presents, made once and kept in the secret store; a person reads it there
      if (file.line.when.senders.includes(senderOf(target, id)) && !kept(senderOf(target, id))) {
        try { secretStore(process.env).write(senderOf(target, id), `${randomBytes(24).toString("base64url")}\n`); } catch (e) { return refuse(409, { error: `The secret for the alert sender could not be kept: ${(e as Error).message.slice(0, 200)}`, code: "no_secret" }, "secret not kept", target); }
      }
      const orgHere = orgOfKey(ctx, where.key);
      upsertLine(sqlite, { repo: where.key, name, org: orgHere, file: file.file, spec: JSON.stringify(file.line), sha256: file.sha256, moved_from: null, at: now });
      const line = getLine(sqlite, id, org);
      if (!line) return refuse(404, { error: "No such job." }, "no job", target);
      if (outsideOrg(ctx, line) && !ctx.queue) return refuse(409, { error: "A job of another organisation starts only through the work queue, and the queue of this Hub is off.", code: "no_queue" }, "no queue", target);
      // the press of a signed-in person is the yes, to exactly the file that is on disk now
      turnOn(sqlite, id, file.sha256, by, now, org);
    } else {
      const line = getLine(sqlite, id, org);
      if (line) turnOff(sqlite, id, by, now, org);
    }
    audit(ctx.db, { kind: b["on"] ? "job.on" : "job.off", target: id, result: "ok", org: org ?? undefined, detail: JSON.stringify({ trace_id: null, source: null, run: null, goal: null, work: null, session: null, say: `Look after ${target} was turned ${b["on"] ? "on" : "off"} by ${by}.` }) });
    return c.json(await lookAfter(c, where, target));
  });
}
