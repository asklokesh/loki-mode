// B1 WORK QUEUE: the durable queue in the Control Plane store (table queue_items, migration 0011) and its routes under /v1/queue.
// New file: no route or module owned a queue in the store (the file queue is loki-ts/src/commands/queue.ts, the trigger server's is in memory).
// Dark: mount() registers the routes only on a server started with LOKI_QUEUE=control; otherwise /v1/queue is a 404 and nothing here runs.
// Owner only: every route is declared `machine` in auth.ts ROUTE_SCOPES, so a scoped API token gets 403 before a handler runs.
//
// Every check-then-write is one immediate transaction (BEGIN IMMEDIATE takes the write lock before the first read), so two workers, or two
// servers on one SQLite file, never both lease one item and never pass the concurrency caps together. Two machines may share the store only
// through one server process per file on a local disk: SQLite locking over a network volume is not relied on (the v1 bound, plan decision 3).
// A lease is fenced by a token the server mints and returns once: heartbeat, complete and fail need it and state 'leased', so a worker whose
// lease expired and was taken by another gets 409 and can change nothing.
import { readCell } from "../../db/unreadable.ts";
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import type { Database } from "bun:sqlite";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Context } from "hono";
import { validOrderContext } from "../../../../../loki-ts/src/util/context_pack.ts";
import { changeIdFor } from "../../../../../loki-ts/src/engine10/events.ts";
import { SPREAD_LONGEST_MS } from "../../../../../loki-ts/src/runner/endings.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { liveWorker, placement, type WorkerRegion } from "./runners.ts";
import { recordAction } from "../audit.ts";
import { repairLeaseReview } from "../follow.ts";
import { reachedRepos } from "../../db/caps.ts";
import { dbOf, hasColumn, hasTable } from "../../db/migrate.ts";
import { PgDatabase } from "../../db/pg.ts";
import { ownerOrg, repoOrgOf, tenantOf } from "../../db/tenancy.ts";
import { isLoopbackHost, tenancyOn } from "../auth.ts";
import { campaignTick } from "./campaigns.ts";
import { actRefusal } from "./decisions.ts";
import type { RouteCtx } from "./index.ts";
import { canStart, originOk, startBrief } from "./start.ts";
import { sameOrigin } from "./session_control.ts";
import { checkMany, runFlags, type RunOpts } from "../spawn.ts";
import { resolveRepo } from "../repos.ts";
import { loadEvents } from "../runs.ts";
import { githubRepoFromUrl, readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { footprintOf, meets, type Footprint } from "../../../../../loki-ts/src/ship/footprint.ts";
import { switchOn } from "./switches.ts";
import { STOP_BOUND_S, stopOrderOf, type StopOrder } from "../../../../../loki-ts/src/util/run_control.ts";
import { cleanSteerText } from "./steer.ts";

export const queueOn = (env: Record<string, string | undefined>): boolean => (env.LOKI_QUEUE ?? "").trim().toLowerCase() === "control";

// HUB-QUEUE: "answer" is a BLOCKED answer saved on the Hub for a run that ran elsewhere; the worker of its repository runs `loki answer <run>`.
// F5 (#828): "part" is one attempt of one part of a program whose driver runs on another machine (loki-ts/src/plan/driver.ts startProgram, remote).
export const KINDS = ["start", "trigger.job", "task", "answer", "part", "scan", "look", "proof"] as const;
/** What a lease takes when it names no kinds: never a B2 campaign task, which only `loki queue campaign work` runs. */
const DEFAULT_LEASE_KINDS = ["start", "trigger.job"] as const;
/** B2: a campaign task item's ref, request and repository, as only the campaign pump writes them (enqueue with o.internal). */
export const TASK_REF_RE = /^task:cmp-[0-9a-f-]{36}:[0-9]{1,5}$/;
/** HUB-QUEUE: an answer item's ref: answer:<run id> (the run id shape control.ts accepts). */
export const ANSWER_REF_RE = /^answer:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
/** #955: a run handed from another machine to a runner: ref run:<run id>, request.resume says where its branch and record are on origin. The runner goes
 *  on with that same run, so its record stays one record. */
export const RUN_REF_RE = /^run:(e10-[A-Za-z0-9-]{1,80})$/;
/** An app check item's ref: proof:<source>/<run>. */
const PROOF_REF_RE = /^proof:([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
export function resumeProblem(ref: string, request: unknown, repo: string | null): string | null {
  const r = (request as { resume?: Record<string, unknown> } | null)?.resume;
  if (!r || typeof r !== "object") return "a handed over run needs request.resume";
  if (r.run_id !== RUN_REF_RE.exec(ref)?.[1]) return "request.resume.run_id must be the run its ref names";
  if (!partOriginOk(r.origin)) return "request.resume.origin must be a git address with no credential in it";
  if (repo === null) return "a handed over run needs its repository";
  if (!repo.startsWith("checkout.local/") && normRepo(githubRepoFromUrl(r.origin) ?? "") !== repo) return `request.resume.origin is not ${repo} on GitHub`;
  if (r.branch !== `loki/${r.run_id}` || r.evidence !== `refs/loki/evidence/${r.run_id}`) return "request.resume names another branch or evidence ref than the run's own";
  if (typeof r.head !== "string" || !/^[0-9a-f]{40,64}$/.test(r.head)) return "request.resume.head must be a commit";
  if (typeof r.source !== "string" || !/^[0-9a-f]{16}$/.test(r.source)) return "request.resume.source must be the run's source id";
  if (r.change_id !== undefined && (typeof r.change_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(r.change_id))) return "request.resume.change_id is not a change id";
  return null;
}
/** F5 (#828): a part item's ref and dedupe key, the same deterministic string: part:<program key, 16 hex>:<part id>:a<attempt>. */
export const PART_REF_RE = /^part:([0-9a-f]{16}):([A-Za-z0-9][A-Za-z0-9._-]{0,63}):a([1-9][0-9]{0,4})$/;
/** The git URL a part worker clones: https, ssh or an absolute path (a local or mounted bare repository); never a transport helper, never a credential. */
export const partOriginOk = (u: unknown): u is string => typeof u === "string" && u.length <= 500 && /^(?:https:\/\/|ssh:\/\/|git@[A-Za-z0-9.-]+:|\/)/.test(u) && !/[\s\x00-\x1f\x7f]/.test(u) && !/^https:\/\/[^/]*@/.test(u);
export const STATES = ["queued", "leased", "done", "failed", "cancelled"] as const;
const OPEN = "('queued', 'leased')", TERMINAL = "('done', 'failed', 'cancelled')";

export interface QueueLimits { maxActive: number; maxActivePerRepo: number; maxOpen: number; retentionDays: number; maxReleases?: number }
const int = (raw: string | undefined, dflt: number, lo: number, hi: number): number => {
  const n = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt;
};
/** Server-side caps, from the server's env (a lease request cannot raise them). Defaults: 4 leased at once (MAX_PARALLEL of `loki queue`),
 *  1 per repository (review S4: a second run of one repository needs its own checkout), 10000 open items, finished items kept 30 days. An out-of-range value keeps the default. */
export function queueLimits(env: Record<string, string | undefined> = process.env): QueueLimits {
  return {
    maxActive: int(env.LOKI_QUEUE_MAX_ACTIVE, 4, 1, 1000),
    maxActivePerRepo: int(env.LOKI_QUEUE_MAX_ACTIVE_PER_REPO, 1, 1, 1000), // review S4: one run per repository unless the operator raises it
    maxOpen: int(env.LOKI_QUEUE_MAX_OPEN, 10_000, 1, 1_000_000),
    retentionDays: int(env.LOKI_QUEUE_RETENTION_DAYS, 30, 1, 3650),
    maxReleases: int(env.LOKI_QUEUE_MAX_RELEASES, 20, 1, 1000), // review 2 item 1: hand-backs of one item before it fails
  };
}

type Row = {
  id: string; kind: string; repo: string | null; org_id?: string | null; ref: string; request: string; change_id: string | null; dedupe_key: string | null; state: string;
  priority: number; attempts: number; max_attempts: number; lease_owner: string | null; lease_actor?: string | null; lease_token_sha256: string | null; lease_expires_at: string | null;
  created_at: string; updated_at: string; leased_at: string | null; finished_at: string | null; last_error: string | null; result: string | null; trace_id?: string | null;
  held_reason?: string | null; held_cause?: string | null; held_at?: string | null; not_now_since?: string | null; losses?: number; last_checkpoint?: string | null; // migration 0032; absent on a store without it
};
const parseJson = (s: string | null): unknown => { if (s === null) return null; try { return JSON.parse(s); } catch { return null; } };
/** The public shape of an item. Never the lease token or its hash. */
export const itemOut = (r: Row) => ({
  id: r.id, kind: r.kind, repo: r.repo, ref: redactSecrets(r.ref), request: parseJson(r.request), change_id: r.change_id, dedupe_key: r.dedupe_key, state: r.state,
  priority: r.priority, attempts: r.attempts, max_attempts: r.max_attempts, lease_owner: r.lease_owner, lease_expires_at: r.lease_expires_at,
  created_at: r.created_at, updated_at: r.updated_at, leased_at: r.leased_at, finished_at: r.finished_at, last_error: r.last_error === null ? null : redactSecrets(r.last_error), result: parseJson(r.result), trace_id: r.trace_id ?? null,
  ...(isOperation(r) ? { provider_reconciliation: true,
    provider_review: r.held_cause === "unknown_act" || (r.state === "leased" && !!r.lease_expires_at && Date.parse(r.lease_expires_at) <= Date.now()) } : {}),
  held_reason: r.held_reason ?? null, held_cause: r.held_cause ?? null, held_at: r.held_at ?? null, not_now_since: r.not_now_since ?? null,
  not_before: r.state === "queued" ? r.lease_expires_at : null, losses: r.losses ?? 0,
  ending: r.state === "queued" && (r.held_reason ?? null) !== null ? "held" : r.state === "queued" && r.lease_expires_at !== null && Date.parse(r.lease_expires_at) > Date.now() ? "not_now" : null,
});
export type QueueItemOut = ReturnType<typeof itemOut>;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
/** review N2: two hex digests compared in constant time. */
const sameHash = (a: string, b: string): boolean => { const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex"); return x.length === y.length && x.length > 0 && timingSafeEqual(x, y); };
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEY_RE = /^[A-Za-z0-9._:#/@+=-]{1,200}$/;
// A request names what to run. Anything that looks like a credential or a reply capability (a Slack response_url) is refused, never stored.
const SECRETISH = /token|secret|password|passwd|credential|authorization|api[_-]?key|response_url|cookie/i;
function secretKey(v: unknown, depth = 0): string | null {
  if (depth > 6 || v === null || typeof v !== "object") return null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (SECRETISH.test(k)) return k;
    const inner = secretKey(x, depth + 1);
    if (inner) return inner;
  }
  return null;
}

/** The issue forms a start item may hold: owner/repo#N or #N (N from 1). The owner starts with a letter or digit; no part is "." or "..". */
/** review S3: a repository name as the queue compares it: lower case, no .git suffix. */
export const normRepo = (r: string): string => r.toLowerCase().replace(/\.git$/, "");
const canonicalStartRef = (ref: string): string => { const m = /^([^#]+)#(.+)$/.exec(ref); return m ? `${normRepo(m[1]!)}#${m[2]}` : ref; };

/** GAP-PODS: a brief (text) start item: ref brief:<16 hex of sha256(repo, newline, brief)>, request.brief the text, repo the GitHub repository it runs in.
 *  The worker runs `loki start <brief>` in a clone of that repository. The text is one argv element: never dash-leading, no control characters but
 *  newline and tab, at most 8000 characters. */
export const BRIEF_REF_RE = /^brief:[0-9a-f]{16}$/;
export const briefRef = (repo: string, brief: string): string => `brief:${sha(`${normRepo(repo)}\n${brief}`).slice(0, 16)}`;
export function briefTextOk(brief: unknown): brief is string {
  return typeof brief === "string" && brief.trim() !== "" && brief.length <= 8000 && !brief.trim().startsWith("-") && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(brief);
}

export function startRefOk(ref: string): boolean {
  const m = /^(?:([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/([A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}))?#([1-9][0-9]{0,9})$/.exec(ref);
  return !!m && m[2] !== "." && m[2] !== "..";
}

/** One actions row per state change, in the caller's transaction (the same table and shape audit.ts writes for owner actions). */
function record(sqlite: Database, at: string, kind: string, id: string, result: string, detail: Record<string, unknown>): void {
  recordAction(sqlite, { ts: at, kind: `queue.${kind}`, target: id, result, detail: redactSecrets(JSON.stringify(detail)) });
}

// F4 (#828): the Hub's queue settings, a global halt and caps on open (queued plus leased) items, global or per organisation. Kept as rows of the
// actions table (kind hub.queue_settings, target "*" or an organisation id; the newest row of a target is its setting), so every server on one store
// reads the same value inside its own transaction and the history of who halted or capped is the audit trail. The retention sweep in enqueue
// removes only queue.% rows, never these. No row: not halted and no cap (the server's own LOKI_QUEUE_MAX_OPEN still applies).
const SETTINGS_KIND = "hub.queue_settings";
const SETTINGS_LOST = "the queue settings could not be read; turn the halt off to hand work out again";
export type QueueSettings = { regions?: WorkerRegion[] | null; halted: boolean; reason: string | null; max_open: number | null; at: string | null; by: string | null };
export function queueSettings(sqlite: Database, target = "*"): QueueSettings {
  const r = sqlite.query("select ts, actor, detail from actions where kind = ? and target = ? order by id desc limit 1").get(SETTINGS_KIND, target) as { ts: string; actor: string; detail: string | null } | null;
  const d = (r ? parseJson(r.detail) : null) as { halted?: unknown; reason?: unknown; max_open?: unknown; regions?: unknown } | null;
  // a setting that cannot be read hands nothing out: the Hub reads as halted, and an organisation takes nothing new, until it is saved again
  if (r && typeof d?.halted !== "boolean") return { ...(target === "*" ? {} : { regions: null }), halted: target === "*", reason: target === "*" ? SETTINGS_LOST : null, max_open: target === "*" ? null : 0, at: r.ts, by: r.actor };
  const cap = d && Number.isInteger(d.max_open) && (d.max_open as number) >= 0 ? (d.max_open as number) : null;
  return { ...(d?.regions !== undefined ? { regions: placement(d.regions) } : {}), halted: d?.halted === true, reason: typeof d?.reason === "string" ? d.reason : null, max_open: cap, at: r?.ts ?? null, by: r?.actor ?? null };
}
/** Set the global halt or a cap. Body: { halt?: boolean, reason?: string, max_open?: integer >= 0 or null (no cap), org?: id }. With org, set max_open or regions
 *  (the halt is global). A field left out keeps its value. Answers the settings now in force. */
export function setQueueSettings(sqlite: Database, b: Record<string, unknown>, o: { now?: Date } = {}): QueueResult {
  const org = b.org === undefined || b.org === null ? null : typeof b.org === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(b.org) ? b.org : undefined;
  if (org === undefined) return bad("org must be an organisation id");
  if (b.halt !== undefined && typeof b.halt !== "boolean") return bad("halt must be true or false");
  if (org && (b.halt !== undefined || b.reason !== undefined)) return bad("the halt is global: set it without org");
  if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 500)) return bad("reason must be a string of at most 500 characters");
  const cap = b.max_open === undefined ? undefined : b.max_open === null ? null : Number.isInteger(b.max_open) && (b.max_open as number) >= 0 && (b.max_open as number) <= 1_000_000 ? (b.max_open as number) : NaN;
  if (Number.isNaN(cap)) return bad("max_open must be an integer from 0 to 1000000, or null for no cap");
  const regions = b.regions === undefined ? undefined : placement(b.regions);
  if (regions === null || (regions && (!org || regions.some(p => p.repos.some(r => r !== normRepo(r)))))) return bad("Regional enrollment requires an organisation and unique regions, repositories and worker token IDs.");
  if (b.halt === undefined && cap === undefined && !regions) return bad("give halt or max_open");
  const now = (o.now ?? new Date()).toISOString(), target = org ?? "*";
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    if (org && !sqlite.query("select 1 from orgs where id = ?").get(org)) { out = { status: 404, body: { error: `no organisation ${org}`, code: "org_not_found" } }; return; }
    const cur = queueSettings(sqlite, target);
    if (org && regions && regions.some(p => p.repos.some(repo => tenantOf(dbOf(sqlite), repo) !== org) ||
        p.workers.some(id => !liveWorker(sqlite, org, id, o.now ?? new Date())))) {
      out = bad("Each regional repository and active worker must belong to this organisation.");
      return;
    }
    if (org && regions) {
      const open = sqlite.query(`select repo, request from queue_items where org_id = ? and state in ${OPEN}`).all(org) as Pick<Row, "repo" | "request">[];
      if (open.some(item => {
        const pinned = (parseJson(item.request) as { region?: string } | null)?.region;
        const assigned = regions.find(p => item.repo && p.repos.includes(item.repo))?.region;
        const previous = cur.regions?.find(p => item.repo && p.repos.includes(item.repo))?.region;
        return assigned !== pinned || (previous !== undefined && assigned !== previous);
      })) {
        out = { status: 409, body: { code: "placement_conflict", error: "Finish existing work before assigning a repository a new region." } };
        return;
      }
    }
    const halted = b.halt === undefined ? cur.halted : (b.halt as boolean);
    const reason = !halted ? null : typeof b.reason === "string" ? b.reason : b.halt === undefined ? cur.reason : null;
    const next = { ...(regions !== undefined || cur.regions !== undefined ? { regions: regions ?? cur.regions } : {}), halted, reason, max_open: cap === undefined ? cur.max_open : cap };
    const detail = redactSecrets(JSON.stringify(next));
    // recordAction reserves 2000 characters including the optional away marker.
    if (org && (detail.length > 1980 || detail !== JSON.stringify(next))) {
      out = bad("The regional settings cannot be stored intact. Reduce the enrollment size or remove secret-like values.");
      return;
    }
    recordAction(sqlite, { ts: now, kind: SETTINGS_KIND, target, result: "ok", detail, org });
    out = { status: 200, body: { target, settings: queueSettings(sqlite, target) } };
  }).immediate();
  return out;
}
/** The 429 for an enqueue over a stored cap, or null. The global cap counts every open item; with tenancy on, the organisation the item's
 *  repository belongs to is checked against its own cap over its open items. Called inside the enqueue transaction. */
function capRefusal(sqlite: Database, repo: string | null): QueueResult | null {
  const g = queueSettings(sqlite, "*");
  if (g.max_open !== null) {
    const n = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN}`).get() as { n: number }).n;
    if (n >= g.max_open) return { status: 429, body: { error: `the Hub caps open queue items at ${g.max_open} and ${n} are open; retry when some finish`, code: "queue_quota", max_open: g.max_open } };
  }
  if (repo === null || !tenancyOn(process.env)) return null;
  const org = tenantOf(dbOf(sqlite), repo), max = org ? queueSettings(sqlite, org).max_open : null;
  if (max === null) return null;
  const n = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN} and org_id = ?`).get(org) as { n: number }).n;
  return n < max ? null : { status: 429, body: { error: `organisation ${org} caps open queue items at ${max} and ${n} are open; retry when some finish`, code: "queue_quota", org, max_open: max } };
}

/** What a token of one organisation may not put in an item of its own repository, or null: the address, the run or the words of another's. A runner takes work
 *  of every organisation with one git and GitHub sign-in, so the repository of the item alone does not hold it to its organisation. The owner may. */
function scopedRefusal(sqlite: Database, org: string, kind: string, ref: string, repo: string, rq: Record<string, unknown>): QueueResult | null {
  const no: QueueResult = { status: 403, body: { error: `this token may start work only for organisation ${org}'s repositories`, code: "repo_not_in_org" } }, db = dbOf(sqlite);
  const resume = kind === "start" && RUN_REF_RE.test(ref) ? rq.resume as { origin: string; run_id: string } | undefined : undefined;
  const origin = kind === "part" ? rq.origin as string : resume?.origin, run = kind === "part" ? rq.run_id : kind === "answer" || kind === "proof" ? rq.run : resume?.run_id;
  if (origin !== undefined && normRepo(githubRepoFromUrl(origin) ?? "") !== repo) return no;
  // by the run's id alone: that is how a runner finds the folder it goes on in
  if (typeof run === "string" && sqlite.query("select 1 x from runs where run_id = ? and coalesce(org_id, '') != ? limit 1").get(run, org)) return no;
  const said = kind === "trigger.job" ? rq.spec : kind === "start" && BRIEF_REF_RE.test(ref) ? rq.brief : undefined;
  if (typeof said !== "string") return null;
  for (const m of said.matchAll(/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})(?:#|\/(?:issues|pull)\/)[0-9]/g)) {
    const held = repoOrgOf(db, normRepo(m[1]!));
    if (held && held !== org) return no;
  }
  // one word is no brief: `loki start` reads it as an issue, a link or a file of the runner
  return kind === "start" && !/\s/.test(said.trim()) ? bad("say in a few words what should be built or fixed; name an issue as owner/repo#N", "bad_brief") : null;
}

export type EnqueueIn = { kind?: unknown; ref?: unknown; repo?: unknown; request?: unknown; dedupe_key?: unknown; priority?: unknown; max_attempts?: unknown };
export type QueueResult = { status: 200 | 201 | 400 | 403 | 404 | 409 | 429 | 503; body: Record<string, unknown> };
const bad = (error: string, code = "bad_request"): QueueResult => ({ status: 400, body: { error, code } });

// Authentication can precede a concurrent SCIM change. Check again under the write lock.
function offboarded(sqlite: Database, org: string | null, by?: unknown): boolean {
  const actor = currentActor();
  if (actor?.kind === "user" && !sqlite.query("select 1 from memberships where org_id = ? and user_id = ?").get(actor.orgId, actor.userId)) return true;
  return typeof by === "string" && !!sqlite.query("select 1 from identities where org_id = ? and user_id = ? and active = 0").get(org, by);
}

/** Enqueue one item. Idempotent on dedupe_key while an item with that key is open (200 with deduped true; a different kind, ref or repo under the
 *  same key is a 409). Refused with 429 when the open items reach maxOpen. Finished items older than the retention are removed here, 100 at a time. */
export function enqueue(sqlite: Database, b: EnqueueIn, o: { now?: Date; limits?: QueueLimits; internal?: { changeId: string }; /** a person's words for the run, from the Hub's own send back only */ note?: { text: string; by: string }; /** #860: the organisation of the token that asked; its repositories only */ org?: string | null } = {}): QueueResult {
  const lim = o.limits ?? queueLimits();
  if (typeof b.kind !== "string" || !(KINDS as readonly string[]).includes(b.kind) || ((b.kind === "task" || b.kind === "look" || b.kind === "proof") && !o.internal)) return bad(`kind must be one of ${DEFAULT_LEASE_KINDS.join(", ")}${b.kind === "task" ? " (a task item is queued only by its campaign)" : ""}`);
  if (typeof b.ref !== "string" || b.ref.trim() === "" || b.ref.length > 2000) return bad("ref must be a non-empty string of at most 2000 characters");
  const repo = b.repo === undefined || b.repo === null ? null : typeof b.repo === "string" && REPO_RE.test(b.repo) ? normRepo(b.repo) : undefined;
  if (o.org && (!repo || tenantOf(dbOf(sqlite), repo) !== o.org || !(heldRepos()?.includes(repo) ?? true))) return { status: 403, body: { error: `this token may start work only for organisation ${o.org}'s repositories`, code: "repo_not_in_org" } };
  if (repo === undefined) return bad("repo must be owner/repo or null");
  if (b.request !== undefined && (b.request === null || typeof b.request !== "object" || Array.isArray(b.request))) return bad("request must be a JSON object");
  const request: Record<string, unknown> = { ...(b.request as Record<string, unknown> | undefined) }, asking = currentActor();
  // #862: the signed-in person who asked, said by the Hub and never by the request; the worker's run is theirs, so it counts toward their spend cap. Only the
  // owner's token may name somebody else (chat and the tracker hold it, #956), as for a stop (stopOf)
  if (asking && asking.kind !== "owner") delete request.by;
  if (asking?.kind === "user" && asking.userId) request.by = asking.userId;
  // a note reaches the run as a direction of a person, so a request that brings its own is not believed: only the Hub's send back sets one
  delete request.note;
  delete request.note_by;
  if (o.note) {
    request.note = o.note.text;
    request.note_by = o.note.by;
  }
  // The Hub pins the export signer and account before the first lease. A restart
  // without the configured signer must never fall back to an unsigned receipt.
  if (request.provider_payment !== undefined && request.provider_operation_id === undefined) return bad("A payment needs a stable provider operation ID.");
  if (request.settlement_pin !== undefined) return bad("Only the Hub pins a settlement source.");
  if (request.provider_operation_id !== undefined && (settlementConfigured() || request.provider_payment !== undefined)) {
    const source = settlementSource(), payment = request.provider_payment;
    if (!source || !validPayment(payment)) return bad("A signed payment needs an operator-configured settlement source, amount_minor and currency.");
    request.settlement_pin = source.pin;
  }
  const sk = secretKey(request);
  if (sk) return bad(`request field '${sk}' looks like a credential or a reply address; the queue never stores one`, "secret_refused");
  let requestText = JSON.stringify(request);
  if (requestText.length > 16_000) return bad("request is over 16000 characters");
  // review S6: the redactor ingest uses. A ref or request it would change holds a secret-looking value: refused, so nothing secret is stored and
  // what runs is never silently altered (the caller removes the value and enqueues again).
  if (redactSecrets(b.ref) !== b.ref || redactSecrets(requestText) !== requestText) return bad("a secret-looking value (a token, a key or a password) was found in the ref or the request; remove it and enqueue again", "secret_refused");
  const operation = request.provider_operation_id;
  if (operation !== undefined && (typeof operation !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(operation) ||
      b.kind !== "start" || !repo || !hasEndings(sqlite) || !hasTable(sqlite, "queue_operation_keys") || (b.max_attempts !== undefined && b.max_attempts !== 1) ||
      (b.dedupe_key !== undefined && b.dedupe_key !== `provider-op:${operation}`)))
    return bad("A provider operation requires a repository, a stable lowercase ID and a single attempt.");
  const key = operation !== undefined ? `provider-op:${operation}` : b.dedupe_key === undefined || b.dedupe_key === null ? null : typeof b.dedupe_key === "string" && KEY_RE.test(b.dedupe_key) ? b.dedupe_key : undefined;
  if (key === undefined) return bad("dedupe_key must be 1 to 200 of A-Z a-z 0-9 . _ : # / @ + = -");
  if (operation === undefined && key?.startsWith("provider-op:")) return bad("Reserved provider operation key.");
  const priority = b.priority === undefined ? 0 : Number.isInteger(b.priority) && Math.abs(b.priority as number) <= 100 ? (b.priority as number) : NaN;
  if (Number.isNaN(priority)) return bad("priority must be an integer from -100 to 100");
  const maxAttempts = operation !== undefined ? 1 : b.max_attempts === undefined ? 3 : Number.isInteger(b.max_attempts) && (b.max_attempts as number) >= 1 && (b.max_attempts as number) <= 10 ? (b.max_attempts as number) : NaN;
  if (Number.isNaN(maxAttempts)) return bad("max_attempts must be an integer from 1 to 10");
  const kind = b.kind, now = (o.now ?? new Date()).toISOString();
  // review S3: one issue is one item however its repository was spelled (case, a .git suffix): owner/repo#N is stored as the normalized repository.
  const ref = kind === "start" ? canonicalStartRef(b.ref.trim()) : b.ref.trim();
  // review M2: what reaches a command line. kind start: the worker runs `loki start <ref>`, so the ref is an issue (owner/repo#N or #N, the forms
  // `loki queue add` accepts), never a flag, a path or free text. kind trigger.job: the trigger server runs request.spec through its own
  // valid_spec and handle_job_event (one argv element); it is refused here too when it could not pass there (dash-leading, control characters).
  const briefItem = kind === "start" && BRIEF_REF_RE.test(ref);
  if (briefItem) {
    const text = (request as { brief?: unknown }).brief;
    if (!briefTextOk(text)) return bad("a brief start item carries request.brief: 1 to 8000 characters, not starting with a dash, no control characters", "bad_brief");
    if (repo === null || repo.startsWith("checkout.local/") || ref !== briefRef(repo, text)) return bad("a brief start item needs the GitHub repository it runs in and ref brief:<hash of that repository and the brief>", "bad_brief");
  }
  const handedOver = kind === "start" && RUN_REF_RE.test(ref);
  if (handedOver) {
    const why = resumeProblem(ref, request, repo);
    if (why !== null) return bad(why, "bad_resume");
  }
  if (kind === "start" && !briefItem && !handedOver && !startRefOk(ref)) return bad("a start item's ref must be an issue: owner/repo#N or #N (a flag, a path or free text is refused)", "bad_ref");
  // review S2: an owner/repo#N item belongs to that repository; a bare #N item to one checkout with no GitHub origin (checkout.local/<hash>, set by
  // `loki queue`), so a bare issue number is never shared between checkouts.
  if (kind === "start" && !briefItem && !handedOver) {
    const named = /^([^#]+)#/.exec(ref)?.[1] ?? null;
    if (named ? repo !== named : !(repo ?? "").startsWith("checkout.local/")) return bad(named ? `a start item for ${named} must have repo ${named}` : "a bare #N start item needs the repo of its checkout (checkout.local/<id>)", "bad_repo");
  }
  if (kind === "task") {
    const path = (request as { path?: unknown }).path, camp = (request as { campaign?: unknown }).campaign;
    if (!TASK_REF_RE.test(ref) || repo === null || typeof path !== "string" || !path.startsWith("/") || typeof camp !== "string" || !ref.startsWith(`task:${camp}:`)) return bad("a task item needs its campaign's ref, repository and checkout path", "bad_task");
  }
  if (kind === "answer") {
    const rq = request as { run?: unknown; answer?: unknown; decide?: unknown };
    const m = ANSWER_REF_RE.exec(ref);
    if (!m || repo === null || repo.startsWith("checkout.local/") || rq.run !== m[1]) return bad("an answer item needs ref answer:<run id>, the run's owner/repo and request.run", "bad_answer");
    if (rq.decide === true ? rq.answer !== undefined : typeof rq.answer !== "string" || rq.answer.trim() === "" || rq.answer.length > 4000) return bad("an answer item carries either request.answer (1 to 4000 characters) or request.decide true", "bad_answer");
  }
  if (kind === "part") { // F5 (#828): the driver's deterministic key is the ref, so a restarted driver gets the same item back (dedupe below), never a second one
    const m = PART_REF_RE.exec(ref), rq = request as Record<string, unknown>, issue = rq.issue as { title?: unknown; body?: unknown; order_context?: unknown } | null | undefined;
    if (!m || key !== ref || repo === null) return bad("a part item needs ref and dedupe_key part:<program key>:<part>:a<attempt> and its repository", "bad_part");
    if (rq.program !== `prog-${m[1]}` || rq.part !== m[2] || rq.attempt !== Number(m[3]) || rq.branch !== `loki/p-${m[1]}/${m[2]}/a${m[3]}`) return bad("a part item's program, part, attempt and branch must match its ref", "bad_part");
    if (!partOriginOk(rq.origin) || typeof rq.base_sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rq.base_sha) || typeof rq.run_id !== "string" || !/^e10-[A-Za-z0-9-]{1,80}$/.test(rq.run_id)) return bad("a part item needs the origin to fetch from (https, ssh or an absolute path, no credential), the base commit and the run id", "bad_part");
    if (typeof rq.change_id !== "string" || !/^program-[0-9a-f]{16}$/.test(rq.change_id) || typeof rq.provider !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(rq.provider)) return bad("a part item needs the program's change id and provider", "bad_part");
    if (!issue || typeof issue.title !== "string" || typeof issue.body !== "string" || issue.title.trim() === "" || typeof rq.slice !== "string" || rq.slice.trim() === "") return bad("a part item carries its task (slice) and its issue file (title and body, its tagged goal lines word for word)", "bad_part");
    if (issue.order_context !== undefined && !validOrderContext(issue.order_context, issue.title, m[2])) return bad("invalid order context for this part", "bad_part");
  }
  if (kind === "scan") { // a scan of one repository's dependency files (routes/holes.ts); only a worker that asks for kind scan by name takes it
    if (repo === null || repo.startsWith("checkout.local/") || ref !== `scan:${repo}`) return bad("a scan item needs ref scan:<owner/name> and that repository", "bad_scan");
  }
  if (kind === "look") { // one read-only look (routes/looks.ts, the only writer); only a runner that asks for kind look by name takes it
    if (repo === null || repo.startsWith("checkout.local/") || !/^look:look-[0-9a-f]{16}$/.test(ref) || typeof (request as { text?: unknown }).text !== "string") return bad("a look item needs its look's ref, repository and text", "bad_look");
  }
  if (kind === "proof") { // one check of a built run's app, asked for by a person (routes/proof_page.ts); only a runner that asks for kind proof takes it
    const rq = request as { source?: unknown; run?: unknown; head?: unknown };
    const m = PROOF_REF_RE.exec(ref);
    if (!m || repo === null || repo.startsWith("checkout.local/") || rq.source !== m[1] || rq.run !== m[2] || typeof rq.head !== "string" || maxAttempts !== 1) return bad("a proof item needs its run's ref, repository and head", "bad_proof");
  }
  if (kind === "trigger.job") {
    const spec = (request as { spec?: unknown }).spec;
    if (typeof spec !== "string" || spec.trim() === "" || spec.trim().startsWith("-") || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(spec)) return bad("a trigger.job request needs a spec that does not begin with a dash and has no control characters", "bad_spec");
    // re-review nit: request.job_id is the trigger server's own id (secrets.token_urlsafe(12): 16 of A-Z a-z 0-9 _ -). It keys that server's job
    // status, its reply targets (a Slack or Linear reply goes to the target stored under it) and the proof window, so its shape is checked here
    // and the item's dedupe key must be trigger:<job_id>; the store cannot hold a job_id that names something else.
    const jobId = (request as { job_id?: unknown }).job_id;
    if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(jobId) || key !== `trigger:${jobId}`) return bad("a trigger.job request needs the trigger server's job_id (16 of A-Z a-z 0-9 _ -) and dedupe_key trigger:<job_id>", "bad_job_id");
  }
  if (o.org && repo) { const no = scopedRefusal(sqlite, o.org, kind, ref, repo, request); if (no) return no; }
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const tenant = tenantOf(dbOf(sqlite), repo);
    const regions = tenant ? queueSettings(sqlite, tenant).regions : undefined;
    const region = regions?.find(p => repo && p.repos.includes(repo))?.region;
    if (regions === null || request.region_org !== undefined || (request.region !== undefined && (!region || request.region !== region))) {
      out = { status: 403, body: { error: "The requested region is not approved for this repository.", code: "region_denied" } };
      return;
    }
    if (region) {
      request.region = region;
      request.region_org = tenant; // org_id can be reassigned when project membership changes
      requestText = JSON.stringify(request);
      if (requestText.length > 16_000) { out = bad("request is over 16000 characters"); return; }
    }
    if ((o.org && tenant !== o.org) || offboarded(sqlite, tenant, request.by)) { out = { status: 403, body: { error: "user deactivated" } }; return; }
    // Retention first, so a refused enqueue (a replay, a conflict, a full queue) still removes old rows (review N1): finished items
    // older than LOKI_QUEUE_RETENTION_DAYS, 100 per enqueue (indexed on state and finished_at). The audit rows of the queue are the admin's to keep or
    // prune like every other (#992, db/prune.ts applyRetention).
    const cutoff = new Date(Date.parse(now) - lim.retentionDays * 86_400_000).toISOString();
    const reservations = hasTable(sqlite, "queue_operation_keys");
    const expired = sqlite.query(`select id, dedupe_key from queue_items where state in ${TERMINAL} and finished_at < ?
      ${reservations ? "" : "and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:')"} limit 100`).all(cutoff) as Pick<Row, "id" | "dedupe_key">[];
    for (const item of expired) {
      if (isOperation(item)) sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(sha(item.dedupe_key!));
      sqlite.query("delete from queue_items where id = ?").run(item.id);
    }
    if (operation !== undefined && sqlite.query("select 1 from queue_operation_keys where digest = ?").get(sha(key!))) {
      out = { status: 409, body: { code: "operation_reserved", error: "This operation has already been reserved. Review its provider history." } };
      return;
    }
    // review M3: the dedupe key is the caller's idempotency key for one item. It is remembered for finished items too, for as long as the row is
    // kept (LOKI_QUEUE_RETENTION_DAYS), so a replayed enqueue of an item that already ran answers with that item and creates nothing.
    if (key) {
      const have = sqlite.query("select * from queue_items where dedupe_key = ? order by rowid desc limit 1").get(key) as (Row & { org_id: string | null }) | null;
      if (have) {
        out = have.kind === kind && have.ref === ref && have.repo === repo && (operation === undefined || have.request === requestText)
          ? { status: 200, body: { item: itemOut(have), deduped: true } }
          : { status: 409, body: { error: "an item already holds this dedupe_key with a different kind, ref or repo", code: "dedupe_conflict", ...(o.org && have.org_id !== o.org ? {} : { item: itemOut(have) }) } }; // another organisation's item is not shown
        return;
      }
    }
    // One open start item per issue and repository, as the file queue holds a ref once: a second add answers with the open one.
    if (kind === "start") {
      const open = sqlite.query(`select * from queue_items where ref = ? and kind = 'start' and repo is ? and state in ${OPEN} limit 1`).get(ref, repo) as Row | null;
      if (open) {
        out = operation !== undefined || isOperation(open)
          ? { status: 409, body: { error: "This issue already has an open item. Reconcile the existing operation first.", code: "operation_conflict" } }
          : { status: 200, body: { item: itemOut(open), deduped: true } };
        return;
      }
    }
    const open = (sqlite.query(`select count(*) n from queue_items where state in ${OPEN}`).get() as { n: number }).n;
    if (open >= lim.maxOpen) { out = { status: 429, body: { error: `the queue holds ${open} open items (limit ${lim.maxOpen}); retry later`, code: "queue_full" } }; return; }
    const capped = capRefusal(sqlite, repo); // F4 (#828): the stored caps (POST /v1/queue/settings)
    if (capped) { out = capped; return; }
    const id = `q-${randomUUID()}`;
    const joined = handedOver ? (request as { resume: { change_id?: string } }).resume.change_id : undefined;
    const changeId = o.internal ? o.internal.changeId : joined ? joined : kind === "part" ? (request as { change_id: string }).change_id /* a part joins its program's change */ : changeIdFor({ issueRef: ref, originRepo: repo, runId: id });
    sqlite.query(`insert into queue_items (id, kind, repo, ref, request, change_id, dedupe_key, state, priority, attempts, max_attempts, created_at, updated_at, org_id, trace_id)
      values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?, ?)`).run(id, kind, repo, ref, requestText, changeId, key, priority, maxAttempts, now, now, tenant, randomBytes(16).toString("hex"));
    record(sqlite, now, "enqueue", id, "ok", { kind, ref: clip(ref, 300), repo, dedupe_key: key });
    out = { status: 201, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), deduped: false } };
  }).immediate();
  return out;
}

/** Whether queue_items has the endings columns (migration 0032); checked once per handle, so a store without them behaves as in 13.4.0. */
const endingCols = new WeakMap<Database, boolean>();
export function hasEndings(sqlite: Database): boolean {
  let v = endingCols.get(sqlite);
  if (v === undefined) {
    v = hasColumn(sqlite, "queue_items", "held_reason");
    endingCols.set(sqlite, v);
  }
  return v;
}
const HOLD_CAUSES = ["access_refused", "login_expired", "lost_three_times", "not_now_24h", "unknown_act"] as const;
const NOT_NOW_TOTAL_MS = 24 * 3600_000, LOSSES_TO_HOLD = 3;

/** Whether queue_items has the lease_epoch column (migration 0031); checked once per handle, so a store without it still leases. */
const epochCols = new WeakMap<Database, boolean>();
export function hasLeaseEpoch(sqlite: Database): boolean {
  let v = epochCols.get(sqlite);
  if (v === undefined) {
    v = hasColumn(sqlite, "queue_items", "lease_epoch");
    epochCols.set(sqlite, v);
  }
  return v;
}

/** Only a standalone SQLite restart grants recovery time. A PostgreSQL Hub
 * joining a shared store cannot infer that any worker went offline. */
export function standStill(sqlite: Database, now: Date, lifeSeconds = 300): number {
  if (sqlite instanceof PgDatabase) return 0;
  const until = new Date(now.getTime() + lifeSeconds * 1000).toISOString();
  return sqlite.query(`update queue_items set lease_expires_at = ? where state = 'leased' and lease_expires_at < ?
    and (dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:' or lease_expires_at > ?)`).run(until, until, now.toISOString()).changes;
}

/** A given lease_epoch that is not the row's is a worker from an older lease: 409 stale_epoch. Not given: as before. */
const staleEpoch = (r: Row, given: unknown): QueueResult | null => {
  if (given === undefined || given === null) return null;
  const have = (r as Row & { lease_epoch?: number }).lease_epoch;
  if (have === undefined || given === have) return null;
  return { status: 409, body: { error: "this lease was taken again since; the epoch is stale", code: "stale_epoch" } };
};

const isOperation = (row: Pick<Row, "dedupe_key">) => row.dedupe_key?.startsWith("provider-op:") === true;

// The worker may have crossed the provider boundary before any reply. One lease
// exhausts the budget, even when the worker reports a normal hand-back.
function reviewOperation(sqlite: Database, id: string, now: string): QueueResult {
  const reason = "The provider may have completed this operation. Review its receipt before closing it.";
  sqlite.query(`update queue_items set state = 'queued', attempts = 1, lease_owner = null, lease_token_sha256 = null,
    lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = 'unknown_act',
    held_at = ? where id = ?`).run(now, reason, now, id);
  record(sqlite, now, "hold", id, "held", { cause: "unknown_act", reason });
  return { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
}

/** The review exists even when no run was ingested or no worker has polled
 * since expiry. Reading Needs you does not mutate leases. */
export function providerReviews(sqlite: Database, now: number) {
  if (!hasEndings(sqlite)) return [];
  return sqlite.query(`select id, repo, change_id, case when state = 'leased' then lease_expires_at else held_at end as at
    from queue_items where substr(dedupe_key,1,12) = 'provider-op:' and
    ((state = 'queued' and held_cause = 'unknown_act') or (state = 'leased' and lease_expires_at <= ?))`)
    .all(new Date(now).toISOString()) as { id: string; repo: string; change_id: string | null; at: string }[];
}

type Payment = { amount_minor: number; currency: string };
function validPayment(value: unknown): value is Payment {
  const v = value as Payment | null;
  return !!v && Object.keys(v).length === 2 && Number.isSafeInteger(v.amount_minor) && v.amount_minor > 0 &&
    typeof v.currency === "string" && /^[A-Z]{3}$/.test(v.currency);
}
const settlementConfigured = () => process.env.LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY !== undefined || process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT !== undefined;
function settlementSource() {
  const key = process.env.LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY, account = process.env.LOKI_QUEUE_SETTLEMENT_ACCOUNT;
  return key && /^[a-f0-9]{64}$/.test(key) && account && /^[A-Za-z0-9_-]{1,96}$/.test(account)
    ? { key, account, pin: sha(JSON.stringify([account, key])) } : null;
}
type ProviderReceipt = { operation: string; receipt: string; [field: string]: unknown };
type Settlement = { sha256: string; observed_at: string; pin: string; reservation: string } & (
  { outcome: "settled"; settled_at: string } |
  { outcome: "permanently_voided"; voided_at: string; never_settled: true; delayed_execution_blocked: true }
);
function signedSettlement(row: Record<string, unknown>, item: Row, request: Record<string, unknown>): Settlement | null {
  const source = settlementSource(), payment = request.provider_payment;
  const { operation, receipt, observed_at, signature } = row;
  const voided = row.status === "permanently_voided";
  // Absence, rejection and a temporary cancellation say nothing about delayed work.
  if (voided ? Object.keys(row).length !== 13 || row.never_settled !== true || row.delayed_execution_blocked !== true
             : Object.keys(row).length !== 11 || row.status !== "settled") return null;
  const eventAt = voided ? row.voided_at : row.settled_at;
  if (!source || request.settlement_pin !== source.pin || !validPayment(payment) ||
      row.repo !== item.repo || row.account !== source.account || row.item !== item.id ||
      row.amount_minor !== payment.amount_minor || row.currency !== payment.currency ||
      typeof operation !== "string" || typeof receipt !== "string" || typeof signature !== "string" || !/^[a-f0-9]{128}$/.test(signature) ||
      typeof eventAt !== "string" || typeof observed_at !== "string" || !item.held_at) return null;
  const event = Date.parse(eventAt), observed = Date.parse(observed_at), heldAt = Date.parse(item.held_at), now = Date.now();
  if (!(Date.parse(item.created_at) <= event && event <= observed && heldAt <= observed && (!voided || heldAt <= event) &&
      observed <= now && now - observed <= 15 * 60_000) ||
      new Date(event).toISOString() !== eventAt || new Date(observed).toISOString() !== observed_at) return null;
  const order = [source.account, item.id, item.repo, operation, payment.amount_minor, payment.currency];
  const message = JSON.stringify(voided
    ? ["loki.queue.permanent_void.v1", ...order, "permanently_voided", receipt, eventAt, observed_at, "never_settled", true, "delayed_execution_blocked", true]
    : ["loki.queue.settlement.v1", ...order, "settled", receipt, eventAt, observed_at]);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(source.key, "hex").toString("base64url") }, format: "jwk" });
  if (!verify(null, Buffer.from(message), key, Buffer.from(signature, "hex"))) return null;
  // Keep one receipt namespace across both outcomes, including pre-upgrade settlements.
  const proof = { sha256: sha(message), observed_at, pin: source.pin,
    reservation: sha(JSON.stringify(["settled-receipt", source.account, receipt])) };
  return voided
    ? { ...proof, outcome: "permanently_voided", voided_at: eventAt, never_settled: true, delayed_execution_blocked: true }
    : { ...proof, outcome: "settled", settled_at: eventAt };
}

function privateReceiptDirectory() {
  const directory = process.env.LOKI_QUEUE_RECEIPTS_DIR;
  if (!directory || !isAbsolute(directory) || !constants.O_NOFOLLOW || !process.getuid) return null;
  try {
    const dir = lstatSync(directory);
    return dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077) ? { directory, dir } : null;
  } catch { return null; }
}

/** An operator provisioned, read-only export of terminal provider receipts. Only
 * the Hub sets the directory. Neither an item nor a caller chooses a path. */
async function localReceipt(repo: string, operation: string): Promise<ProviderReceipt | null> {
  const source = privateReceiptDirectory();
  if (!source) return null;
  const { directory, dir } = source;
  const path = join(directory, sha(JSON.stringify([repo, operation])) + ".json");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== dir.uid || (file.mode & 0o077) || file.size < 1 || file.size > 4096) return null;
    const data = Buffer.alloc(file.size);
    if (readSync(fd, data, 0, data.length, 0) !== data.length) return null;
    const row = JSON.parse(data.toString("utf8"));
    if (!row || row.repo !== repo || row.operation !== operation) return null;
    if (row.status === "settled" && Object.keys(row).length === 4) return { operation, receipt: row.receipt };
    // Never reduce a negative or malformed export to the unsigned legacy pair.
    return (row.status === "settled" && Object.keys(row).length === 11) ||
      (row.status === "permanently_voided" && Object.keys(row).length === 13) ? row : null;
  } finally { closeSync(fd); }
}

/** Local provider boundary. Only a trusted lookup can close the review. No HTTP
 * caller or worker can declare its own payment successful or authorize replay. */
export async function reconcileOperation(sqlite: Database, id: string,
    lookup: (repo: string, operation: string) => Promise<ProviderReceipt | null>, automaticPin?: string): Promise<QueueResult> {
  const pending: QueueResult = { status: 409, body: { code: "reconciliation_required", error: "A matching provider receipt is required." } };
  const approved = (row: Row) => automaticPin === undefined ||
    (process.env.LOKI_QUEUE_AUTO_RECONCILE === "1" && settlementSource()?.pin === automaticPin &&
      (parseJson(row.request) as { settlement_pin?: unknown } | null)?.settlement_pin === automaticPin);
  sqlite.transaction(() => {
    const expired = sqlite.query("select * from queue_items where id = ? and state = 'leased' and lease_expires_at <= ?")
      .get(id, new Date().toISOString()) as Row | null;
    if (expired && isOperation(expired) && approved(expired)) reviewOperation(sqlite, id, expired.lease_expires_at!);
  }).immediate();
  const review = (): Row | null => sqlite.query("select * from queue_items where id = ? and state = 'queued' and held_cause = 'unknown_act'").get(id) as Row | null;
  const r = review();
  if (!r?.repo || !isOperation(r) || !approved(r)) return pending;
  const operation = r.dedupe_key!.slice("provider-op:".length);
  if ((parseJson(r.request) as { provider_operation_id?: unknown } | null)?.provider_operation_id !== operation ||
      r.max_attempts !== 1 || r.attempts !== 1) return pending;
  let found;
  try { found = await lookup(r.repo, operation); } catch { return pending; }
  if (!found || found.operation !== operation || typeof found.receipt !== "string" ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(found.receipt) || redactSecrets(found.receipt) !== found.receipt) return pending;
  return sqlite.transaction((): QueueResult => {
    const current = review();
    if (!current || !approved(current) || current.dedupe_key !== r.dedupe_key || current.repo !== r.repo || current.held_at !== r.held_at ||
        current.request !== r.request || current.attempts !== 1 || current.max_attempts !== 1) return pending;
    const now = new Date().toISOString();
    const request = JSON.parse(current.request);
    let evidence: Settlement | null | undefined;
    if (request.settlement_pin !== undefined || request.provider_payment !== undefined || settlementConfigured() || Object.keys(found).length !== 2) {
      try { evidence = signedSettlement(found, current, request); } catch { return pending; }
      if (!evidence ||
          !hasTable(sqlite, "queue_operation_keys") ||
          !sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(evidence.reservation).changes) return pending;
    }
    const voided = evidence?.outcome === "permanently_voided";
    if (voided) sqlite.query("insert into queue_operation_keys (digest) values (?) on conflict do nothing").run(sha(current.dedupe_key!));
    const result = { operation, receipt: found.receipt, evidence, ...(voided ? { outcome: "permanently_voided" } : {}) };
    sqlite.query(`update queue_items set state = ?, finished_at = ?, updated_at = ?, result = ?,
      held_reason = null, held_at = null, held_cause = null where id = ?`).run(voided ? "cancelled" : "done", now, now, JSON.stringify(result), id);
    record(sqlite, now, "reconcile", id, voided ? "permanently_voided" : "done",
      { operation, ...(automaticPin ? { automatic: true } : {}), ...(evidence ? { outcome: evidence.outcome, sha256: evidence.sha256 } : {}) });
    return { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
}

/** Owner-enabled, read-only provider lookup. Keep scanning past missing exports.
 * The cursor is disposable. Every decision is made against the durable hold
 * and a fresh signature in reconcileOperation, even after a Hub restart. */
export function paymentReconciler(sqlite: Database, stopped: () => boolean = () => false) {
  let cursor = "", running = false;
  return async (): Promise<void> => {
    if (running || stopped() || process.env.LOKI_QUEUE_AUTO_RECONCILE !== "1") return;
    const source = settlementSource();
    if (!source || !privateReceiptDirectory() || !hasEndings(sqlite) || !hasTable(sqlite, "queue_operation_keys")) return;
    running = true;
    try {
      const batch = sqlite.query(`select id from queue_items where id > ? and kind = 'start' and max_attempts = 1
        and substr(dedupe_key,1,12) = 'provider-op:' and
        ((state = 'queued' and held_cause = 'unknown_act') or (state = 'leased' and lease_expires_at <= ?))
        and json_extract(case when json_valid(request) then request end, '$.settlement_pin') = ?
        order by id limit 1024`).all(cursor, new Date().toISOString(), source.pin) as { id: string }[];
      // One bounded snapshot. Yield between groups so missing receipts do
      // not consume the entire freshness window or stall interactive use.
      for (const [index, { id }] of batch.entries()) {
        if (index && index % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        if (stopped() || process.env.LOKI_QUEUE_AUTO_RECONCILE !== "1" || settlementSource()?.pin !== source.pin) return;
        cursor = id;
        await reconcileOperation(sqlite, id, localReceipt, source.pin);
      }
      if (batch.length < 1024) cursor = "";
    } finally { running = false; }
  };
}

/** Returns expired leases to queued with one more loss, and holds an item at its third (a store from before 13.5.0 counts an attempt and fails it at max_attempts). Called inside the lease transaction only. */
function sweepExpired(sqlite: Database, now: string, except: string | null = null): void {
  const expired = sqlite.query(`select id, kind, attempts, max_attempts, lease_owner, ref, dedupe_key from queue_items where state = 'leased' and lease_expires_at <= ? and id is not ?`).all(now, except) as Pick<Row, "id" | "kind" | "attempts" | "max_attempts" | "lease_owner" | "ref" | "dedupe_key">[];
  const endings = hasEndings(sqlite);
  for (const e of expired) {
    if (isOperation(e)) { reviewOperation(sqlite, e.id, now); continue; }
    // a look or an app check ends with its first lost lease (max_attempts 1): it may have been paid already, and a person asks again with one press
    if (endings && e.kind !== "look" && e.kind !== "proof") {
      // an expired lease is a loss, not an attempt: three losses with no new checkpoint in between hold the item for a person
      const losses = ((sqlite.query("select losses n from queue_items where id = ?").get(e.id) as { n: number } | null)?.n ?? 0) + 1, holds = losses >= LOSSES_TO_HOLD, stage = holds ? stageOf(sqlite, e.id) : null;
      const why = `Lost three times with no new checkpoint${stage ? `, at stage ${stage}` : ""}.`;
      sqlite.query(`update queue_items set state = 'queued', losses = ?, lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?,
        held_reason = ?, held_cause = ?, held_at = ?, last_error = ? where id = ?`).run(losses, now, holds ? why : null, holds ? "lost_three_times" : null, holds ? now : null,
        clip(`lease held by ${e.lease_owner ?? "?"} expired (loss ${losses})`, 500), e.id);
      record(sqlite, now, "expire", e.id, holds ? "held" : "requeued", { owner: e.lease_owner, losses, attempts: e.attempts, max_attempts: e.max_attempts });
      continue;
    }
    const attempts = e.attempts + 1, give = attempts >= e.max_attempts;
    sqlite.query(`update queue_items set state = ?, attempts = ?, lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, updated_at = ?,
      finished_at = ?, last_error = ? where id = ?`).run(give ? "failed" : "queued", attempts, now, give ? now : null,
      clip(`lease held by ${e.lease_owner ?? "?"} expired (attempt ${attempts} of ${e.max_attempts})`, 500), e.id);
    record(sqlite, now, "expire", e.id, give ? "failed" : "requeued", { owner: e.lease_owner, attempts, max_attempts: e.max_attempts });
  }
}

/** The lease pick's clause (one ? for now): no newer provider-wait hand-back of this item whose not_before is still ahead (queue.release rows, deferred). */
/** F5 (#828): the lease pick's clause (one ? for now). A queued item's lease_expires_at is null, except after a provider-wait hand-back, where it holds the
 *  provider's reset (not_before): no worker leases the item before then. The column is indexed with state (queue_items_lease), so the pick stays cheap. */
const DEFERRED_UNTIL = "(lease_expires_at is null or lease_expires_at <= ?)";
const NOT_STOPPED = "not exists (select 1 from stops s where s.lifted_at is null and (s.kind = 'all' or (s.kind = 'org' and s.target = queue_items.org_id) or (s.kind = 'goal' and substr(queue_items.ref, 1, length(s.target) + 6) = 'part:' || s.target || ':' and (s.org_id is null or s.org_id = queue_items.org_id)) or (s.kind = 'run' and (queue_items.ref = 'run:' || s.target or (queue_items.kind = 'proof' and json_extract(queue_items.request, '$.run') = s.target)) and (s.org_id is null or s.org_id = queue_items.org_id))))";
export type LeaseIn = { payment?: unknown; operation_id?: unknown; owner?: unknown; kinds?: unknown; repo?: unknown; lease_seconds?: unknown; /** what this runner can do beyond the kinds it names */ can?: unknown };
/** The stored footprint of one item, or null (no table, no row, a row that cannot be read). */
function footprintRow(sqlite: Database, org: string, id: string): Footprint | null {
  const r = sqlite.query("select files from footprints where org_id = ? and item_id = ?").get(org, id) as { files: string } | null;
  const files = r ? parseJson(r.files) : null;
  return Array.isArray(files) && files.length ? { files: files.map(String) } : null;
}

/** Switch "footprint": keeps the files a queued brief is likely to touch, when this machine has a checkout of its repository. A checkout here belongs to
 *  the organisation that owns the Hub, so only its items are read. A failure prints one line and changes nothing about the enqueue. */
function keepFootprint(sqlite: Database, id: string, repo: string, brief: string): void {
  try {
    if (!hasTable(sqlite, "footprints")) return;
    const item = sqlite.query("select org_id from queue_items where id = ?").get(id) as { org_id: string | null } | null;
    const owner = ownerOrg(dbOf(sqlite)) ?? "", org = item?.org_id || owner;
    if (!item || org !== owner || !switchOn(sqlite, org, "footprint")) return;
    for (const { realpath } of sqlite.query("select realpath from local_repos").all() as { realpath: string }[]) {
      if (githubRepoFromUrl(readOriginUrl(realpath))?.toLowerCase() !== repo.toLowerCase()) continue;
      const fp = footprintOf(brief, realpath);
      if (fp) sqlite.query("insert into footprints (org_id, item_id, repo, files, at) values (?, ?, ?, ?, ?) on conflict (org_id, item_id) do nothing").run(org, id, repo, JSON.stringify(fp.files), new Date().toISOString());
      return;
    }
  } catch (e) {
    console.error(`footprint not kept for ${id}: ${redactSecrets((e as Error).message)}`);
  }
}

/** Switch "footprint": among the queued items of repositories with a leased item, `skip` meets a leased one's files and `free` meets none, so it may be
 *  leased past the per-repository cap. An item without a footprint, or beside a leased one without it, is in neither: today's rule holds for it. */
function sameFiles(sqlite: Database, full: readonly string[], kinds: readonly string[], org: string | undefined, repo: string | null | undefined, now: string): { skip: string[]; free: string[]; waits: { repo: string; behind: string; shared: string[] } | null } {
  const out: { skip: string[]; free: string[]; waits: { repo: string; behind: string; shared: string[] } | null } = { skip: [], free: [], waits: null };
  if (!hasTable(sqlite, "footprints")) return out;
  const leased = sqlite.query("select id, repo, org_id from queue_items where state = 'leased' and repo is not null").all() as { id: string; repo: string; org_id: string | null }[];
  if (!leased.length) return out;
  const owner = ownerOrg(dbOf(sqlite)) ?? "";
  const busy = new Map<string, { id: string; fp: Footprint | null }[]>();
  for (const l of leased) busy.set(l.repo, [...(busy.get(l.repo) ?? []), { id: l.id, fp: footprintRow(sqlite, l.org_id || owner, l.id) }]);
  const queued = sqlite.query(`select id, repo, org_id from queue_items where state = 'queued' and kind in (${kinds.map(() => "?").join(", ")})${hasEndings(sqlite) ? " and held_reason is null" : ""} and ${DEFERRED_UNTIL} order by priority desc, created_at`).all(...kinds, now) as { id: string; repo: string | null; org_id: string | null }[];
  for (const q of queued) {
    if (q.repo === null || (repo !== undefined && q.repo !== repo) || (org !== undefined && q.org_id !== org)) continue;
    const beside = busy.get(q.repo), mine = q.org_id || owner;
    if (!beside || !switchOn(sqlite, mine, "footprint")) continue;
    const fp = footprintRow(sqlite, mine, q.id);
    if (!fp) continue;
    const hit = beside.map((l) => ({ behind: l.id, shared: l.fp ? meets(fp, l.fp) : [] })).find((h) => h.shared.length);
    if (hit) { out.skip.push(q.id); out.waits ??= { repo: q.repo, ...hit }; } else if (full.includes(q.repo) && beside.every((l) => l.fp)) out.free.push(q.id);
  }
  return out;
}

/** When a runner last asked for kind proof, by the organisation and repository it asked for ("*": any). Empty after a restart until the next poll. */
const proofHeard = new Map<string, number>();
/** Whether a runner that can check a built run's app asked for work of this repository lately (the window of runnersHeard). */
export function runnerTakesProof(org: string | null | undefined, repo: string, now: Date = new Date(), env: Record<string, string | undefined> = process.env): boolean {
  const quietMs = int(env.LOKI_HUB_RUNNER_QUIET_MIN, 10, 1, 10_080) * 60_000;
  const keys = [org ?? "*", "*"].flatMap((o) => [`${o} ${normRepo(repo)}`, `${o} *`]);
  return keys.some((k) => now.getTime() - (proofHeard.get(k) ?? -Infinity) <= quietMs);
}
/** The newest app check queued for a run, or null. change_id is the claim it was queued for. */
export function proofItem(sqlite: Database, source: string, run: string): { id: string; change_id: string | null; state: string; result: unknown; last_error: string | null } | null {
  const r = sqlite.query("select id, change_id, state, result, last_error from queue_items where kind = 'proof' and ref = ? order by rowid desc limit 1").get(`proof:${source}/${run}`) as { id: string; change_id: string | null; state: string; result: string | null; last_error: string | null } | null;
  return r ? { ...r, result: parseJson(r.result) } : null;
}

/** Lease the next item: highest priority, then oldest. One immediate transaction: expired leases are swept, the overall and per-repository caps are
 *  counted, and the item is taken, so no two callers can pass a cap together or take one item. `repo` present (a string or null) limits the lease
 *  to that repository's items (null: items with no repository); absent, any repository. Nothing to take is a 200 with item null and the reason. */
// #828: org, when given, limits the pick to that organisation's items (a worker token's; org_id, #991).
/** Apply the same owner-approved placement to the worker pick and its depth.
 * A pinned job never falls back to the ordinary pool after enrollment changes. */
function regionalScope(sqlite: Database, org: string | undefined, now: Date) {
  const actor = currentActor();
  const regions = org ? queueSettings(sqlite, org).regions : undefined;
  const worker = org && actor?.kind === "service" && actor.role === "worker" && actor.orgId === org &&
    regions?.find(p => p.workers.includes(actor.tokenId));
  const pin = "json_extract(case when json_valid(request) then request end, '$.region')";
  const pinOrg = "json_extract(case when json_valid(request) then request end, '$.region_org')";
  const blocked = { sql: "1 = 0", args: [] as string[] };
  if (regions === null || (actor?.kind === "service" && actor.role === "worker" &&
      (!org || org !== actor.orgId || !liveWorker(sqlite, org, actor.tokenId, now)))) return blocked;
  // Match the current project assignment as well as the queue stamp. A changed
  // tenant cannot inherit work pinned in the old tenant, even in the same region.
  const current = `coalesce(queue_items.org_id, '') = coalesce(
    (select min(p.org_id) from project_repos p where lower(p.repo) = queue_items.repo and p.repo like '%/%'),
    (select id from orgs where owner = 1), '')`;
  if (worker) return { sql: `${current} and ${pinOrg} = queue_items.org_id and ${pin} = ? and repo in (${worker.repos.map(() => "?").join(",")})`, args: [worker.region, ...worker.repos] };
  // An owner request spans organisations. Shield even old items lacking a pin.
  const policies = org ? [regions] : (sqlite.query("select distinct target from actions where kind = ? and target <> '*'").all(SETTINGS_KIND) as { target: string }[])
    .map(row => queueSettings(sqlite, row.target).regions);
  if (policies.includes(null)) return blocked;
  const protectedRepos = policies.flatMap(policy => policy?.flatMap(p => p.repos) ?? []);
  const ordinary = protectedRepos.length ? ` and (repo is null or repo not in (${protectedRepos.map(() => "?").join(",")}))` : "";
  return { sql: `${current} and (request is null or (json_valid(request) and ${pin} is null and ${pinOrg} is null))${ordinary}`, args: protectedRepos };
}

const workerBinding = (org: string, id: string): string => "worker:" + sha(org + ":" + id);

// An operation ID is scoped to its caller. Keep receipts in the same transaction as the change.
function receiptKey(operation: unknown): string | null {
  if (typeof operation !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(operation)) return null;
  const actor = currentActor();
  const caller = actor?.kind === "service" ? workerBinding(actor.orgId, actor.tokenId) : actorLabel();
  return sha(JSON.stringify([caller, operation]));
}

export function lease(sqlite: Database, b: LeaseIn, o: { now?: Date; limits?: QueueLimits; org?: string } = {}): QueueResult {
  const receipt = receiptKey(b.operation_id);
  if (b.operation_id !== undefined && (!receipt || !hasLeaseEpoch(sqlite))) return bad("Expected an operation ID and lease epochs.");
  const lim = o.limits ?? queueLimits();
  if (typeof b.owner !== "string" || b.owner.trim() === "" || b.owner.length > 200) return bad("owner must be a non-empty string of at most 200 characters");
  // A distinct selector also makes older Hubs refuse instead of leasing an unrelated start.
  const paymentOnly = Array.isArray(b.kinds) && b.kinds.length === 1 && b.kinds[0] === "payment";
  const payment = b.payment as (Payment & { item: string; operation: string; pin: string }) | undefined;
  if (paymentOnly !== (payment !== undefined) || (paymentOnly && (!payment || !hasLeaseEpoch(sqlite) ||
      typeof payment.item !== "string" || !/^q-[0-9a-f-]{36}$/.test(payment.item) ||
      typeof payment.operation !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(payment.operation) ||
      !validPayment({ amount_minor: payment.amount_minor, currency: payment.currency }) ||
      typeof payment.pin !== "string" || payment.pin !== settlementSource()?.pin)))
    return bad("Expected a single payment matching the configured settlement source.");
  const kinds = paymentOnly ? ["start"] : b.kinds === undefined ? [...DEFAULT_LEASE_KINDS] : Array.isArray(b.kinds) && b.kinds.length > 0 && b.kinds.every((k) => (KINDS as readonly string[]).includes(k as string)) ? (b.kinds as string[]) : null;
  if (!kinds) return bad(`kinds must be a non-empty list of ${KINDS.join(", ")}`);
  const hasRepo = Object.prototype.hasOwnProperty.call(b, "repo");
  const repo = !hasRepo || b.repo === null ? null : typeof b.repo === "string" && REPO_RE.test(b.repo) ? normRepo(b.repo) : undefined;
  if (repo === undefined || (paymentOnly && !repo)) return bad("repo must be owner/repo or null");
  const secs = b.lease_seconds === undefined ? 300 : Number.isInteger(b.lease_seconds) && (b.lease_seconds as number) >= 1 && (b.lease_seconds as number) <= 3600 ? (b.lease_seconds as number) : NaN;
  if (Number.isNaN(secs)) return bad("lease_seconds must be an integer from 1 to 3600");
  const t = o.now ?? new Date(), now = t.toISOString(), owner = b.owner.trim();
  if (kinds.includes("proof") && !(hasRepo && repo === null)) proofHeard.set(`${o.org ?? "*"} ${hasRepo ? repo : "*"}`, t.getTime());
  let out: QueueResult = { status: 200, body: { item: null, reason: "empty" } };
  sqlite.transaction(() => {
    if (offboarded(sqlite, null)) { out = { status: 403, body: { error: "user deactivated" } }; return; }
    if (receipt && sqlite.query("select 1 from actions where kind = 'queue.lease_receipt' and target = ?").get(receipt)) {
      out = { status: 409, body: { code: "lease_ack_lost", error: "Already leased. Check the previous assignment before polling again." } };
      return;
    }
    sweepExpired(sqlite, now);
    // F4 (#828): while the owner has halted the Hub nothing is leased; a worker gets this answer and keeps polling, and enqueue still works
    const halt = queueSettings(sqlite, "*");
    if (halt.halted) { out = { status: 200, body: { item: null, reason: "halted", ...(halt.reason ? { halt_reason: halt.reason } : {}) } }; return; }
    // B2: top every running campaign up to its concurrency before the pick (a savepoint of its own; a failure changes nothing here)
    campaignTick(sqlite, now, null, lim);
    const active = (sqlite.query("select count(*) n from queue_items where state = 'leased'").get() as { n: number }).n;
    if (active >= lim.maxActive) { out = { status: 200, body: { item: null, reason: "limit_total", active, max_active: lim.maxActive } }; return; }
    const full = (sqlite.query("select repo from queue_items where state = 'leased' and repo is not null group by repo having count(*) >= ?").all(lim.maxActivePerRepo) as { repo: string }[]).map((r) => r.repo);
    const capped = reachedRepos(sqlite, t); // #862: work of a project that has spent its month waits in the queue
    if (hasRepo && repo !== null && capped.includes(repo)) { out = { status: 200, body: { item: null, reason: "spend_cap", repo } }; return; }
    const files = sameFiles(sqlite, full, kinds, o.org, hasRepo ? repo : undefined, now);
    const waitsBody = files.waits ? { item: null, reason: "waits_same_files", ...files.waits } : null;
    if (hasRepo && repo !== null && full.includes(repo) && !files.free.length) { out = { status: 200, body: waitsBody ?? { item: null, reason: "limit_repo", repo, max_active_per_repo: lim.maxActivePerRepo } }; return; }
    const marks = (l: readonly string[]): string => l.map(() => "?").join(", ");
    const orFree = files.free.length ? ` or id in (${marks(files.free)})` : "";
    // a held item gave its place to the others of its campaign: let go again it waits for one, so no more of a campaign run at once than it was given
    const wide = hasTable(sqlite, "campaign_items") ? (sqlite.query("select ci.campaign_id id from campaign_items ci join campaigns c on c.id = ci.campaign_id join queue_items q on q.id = ci.queue_item_id where ci.state = 'queued' and q.state = 'leased' group by ci.campaign_id, c.concurrency having count(*) >= c.concurrency").all() as { id: string }[]).map((r) => r.id) : [];
    const notWide = wide.length ? `not exists (select 1 from campaign_items ci where ci.queue_item_id = queue_items.id and ci.campaign_id in (${wide.map(() => "?").join(", ")}))` : "";
    const notCapped = capped.length ? ` and (repo is null or repo not in (${capped.map(() => "?").join(", ")}))` : "";
    const kindIn = kinds.map(() => "?").join(", "), fullIn = full.map(() => "?").join(", ");
    // A signed payment cannot go to a legacy worker or to a Hub restarted
    // without its original account and key. Leave unrelated work eligible.
    const capabilities = Array.isArray(b.can) ? b.can : [];
    const pin = settlementConfigured() && privateReceiptDirectory() ? settlementSource()?.pin : undefined;
    const legacy = "(json_extract(request, '$.settlement_pin') is null and json_extract(request, '$.provider_payment') is null)";
    const eligible = !capabilities.includes("provider_operation") ? "false" : !settlementConfigured() ? legacy :
      pin && capabilities.includes("provider_payment_v1") ? `json_extract(request, '$.settlement_pin') = '${pin}'` : "false";
    const where = [`state = 'queued'`, `kind in (${kindIn})`, ...(hasRepo ? [repo === null ? "repo is null" : "repo = ?"] : []), ...(full.length && (!hasRepo || files.free.length) ? [`(repo is null or repo not in (${fullIn})${orFree})`] : []),
      ...(files.skip.length ? [`id not in (${marks(files.skip)})`] : []),
      ...(notCapped ? [notCapped.replace(" and ", "")] : []),
      ...(notWide ? [notWide] : []),
      ...(o.org !== undefined ? ["org_id = ?"] : []),
      ...(hasTable(sqlite, "stops") ? [NOT_STOPPED] : []), // a stopped scope hands out nothing, also what is queued after the stop
      ...(hasEndings(sqlite) ? ["held_reason is null"] : []), // a held item waits for a person and is never leased
      ...(Array.isArray(b.can) && b.can.includes("tries") ? [] : [`(request is null or request not like '%"tries":%')`]), // an older runner would run it once
      ...(Array.isArray(b.can) && b.can.includes("split") ? [] : [`(request is null or request not like '%"split":%')`]), // an older runner would build it as one run
      `(dedupe_key is null or substr(dedupe_key,1,12) <> 'provider-op:' or case when json_valid(request) then ${eligible} else false end)`,
      DEFERRED_UNTIL]; // F5 (#828): an item handed back for a provider wait is not leased before its not_before
    const placement = regionalScope(sqlite, o.org, t);
    where.push(placement.sql);
    const args: string[] = [...kinds, ...(hasRepo && repo !== null ? [repo] : []), ...(full.length && (!hasRepo || files.free.length) ? [...full, ...files.free] : []), ...files.skip, ...capped, ...wide, ...(o.org !== undefined ? [o.org] : []), now, ...placement.args];
    if (payment) {
      where.push("id = ? and dedupe_key = ? and attempts = 0 and max_attempts = 1 and lease_epoch = 0");
      args.push(payment.item, `provider-op:${payment.operation}`);
    }
    // An unavailable repair must not block unrelated work behind it. Only look up a delivery for a repair.
    const order = `from queue_items where ${where.join(" and ")} order by priority desc, created_at, rowid`;
    let pick = sqlite.query(`select * ${order} limit 1`).get(...args) as Row | null;
    if (pick && payment) {
      const req = parseJson(pick.request) as Record<string, unknown> | null;
      if (req?.provider_operation_id !== payment.operation || req.settlement_pin !== payment.pin ||
          !validPayment(req.provider_payment) || req.provider_payment.amount_minor !== payment.amount_minor ||
          req.provider_payment.currency !== payment.currency) {
        out = bad("The payment does not match this item.");
        return;
      }
    }
    if (pick?.kind === "start" && pick.request?.includes("repair:")) {
      const review = repairLeaseReview(dbOf(sqlite));
      let remaining: { id: string }[] | undefined;
      while (pick?.kind === "start") {
        const request = parseJson(pick.request) as { via?: unknown; by?: unknown } | null;
        if (typeof request?.via !== "string" || !request.via.startsWith("repair:")) break;
        let why: string | null;
        try { why = review(pick, request.via.slice("repair:".length), request.by); }
        catch { why = "The repair approval could not be checked."; }
        if (!why) break;
        // Materialize only identifiers and only after a refusal. Preserve the original queue order.
        remaining ??= (sqlite.query(`select id ${order}`).all(...args) as { id: string }[]).slice(1).reverse();
        if (why !== "wait" && hasEndings(sqlite)) {
          sqlite.query("update queue_items set held_reason = ?, held_at = ?, held_cause = 'access_refused', updated_at = ? where id = ? and state = 'queued'")
            .run(why, now, now, pick.id);
          record(sqlite, now, "hold", pick.id, "held", { cause: "access_refused", reason: why });
        }
        const next = remaining.pop();
        pick = next ? sqlite.query("select * from queue_items where id = ? and state = 'queued'").get(next.id) as Row | null : null;
      }
    }
    if (!pick) {
      const waiting = full.length > 0 && !!sqlite.query(`select 1 from queue_items where state = 'queued' and kind in (${kindIn})${hasRepo ? (repo === null ? " and repo is null" : " and repo = ?") : ""}${notCapped}${hasEndings(sqlite) ? " and held_reason is null" : ""} limit 1`).get(...kinds, ...(hasRepo && repo !== null ? [repo] : []), ...capped);
      const behind = notWide !== "" && !!sqlite.query(`select 1 from queue_items where state = 'queued'${hasEndings(sqlite) ? " and held_reason is null" : ""} and ${notWide.replace("not exists", "exists")} limit 1`).get(...wide);
      out = { status: 200, body: waitsBody ?? { item: null, reason: waiting ? "limit_repo" : capped.length ? "spend_cap" : behind ? "limit_campaign" : "empty" } };
      return;
    }
    const token = randomBytes(24).toString("base64url"), expires = new Date(t.getTime() + secs * 1000).toISOString();
    const actor = currentActor();
    const hasActor = hasColumn(sqlite, "queue_items", "lease_actor");
    if (actor && actor.kind !== "owner" && (pick.org_id !== actor.orgId ||
        (actor.repos !== null && !actor.repos.includes(pick.repo ?? "")) || ((actor.kind === "user" || actor.role === "worker") && !hasActor))) {
      out = { status: 403, body: { error: "Cannot bind this lease to the authenticated user." } };
      return;
    }
    const regional = (parseJson(pick.request) as { region?: string } | null)?.region;
    if (regional && (!hasActor || actor?.kind !== "service" || tenantOf(dbOf(sqlite), pick.repo) !== actor.orgId)) {
      out = { status: 403, body: { error: "Regional worker required." } };
      return;
    }
    const binding = actor?.kind === "service" && actor.role === "worker" ? workerBinding(actor.orgId, actor.tokenId) : actorLabel();
    const n = sqlite.query(`update queue_items set state = 'leased', lease_owner = ?${hasActor ? ", lease_actor = ?" : ""}, lease_token_sha256 = ?, lease_expires_at = ?, leased_at = ?, updated_at = ?${hasLeaseEpoch(sqlite) ? ", lease_epoch = lease_epoch + 1" : ""}
      where id = ? and state = 'queued'`).run(clip(owner, 200), ...(hasActor ? [binding] : []), sha(token), expires, now, now, pick.id).changes;
    if (n !== 1) { out = { status: 503, body: { error: "the item changed while it was being leased", code: "lease_race" } }; return; }
    if (receipt) recordAction(sqlite, { ts: now, kind: "queue.lease_receipt", target: receipt, result: "leased", org: pick.org_id });
    record(sqlite, now, "lease", pick.id, "ok", { owner, repo: pick.repo, attempts: pick.attempts, lease_seconds: secs });
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(pick.id) as Row), lease_token: token, lease_expires_at: expires, ...(hasLeaseEpoch(sqlite) ? { lease_epoch: (sqlite.query("select lease_epoch e from queue_items where id = ?").get(pick.id) as { e: number }).e } : {}) } };
  }).immediate();
  return out;
}

function visibleToCaller(row: Row): boolean {
  const actor = currentActor();
  return !actor || actor.kind === "owner" || (actor.orgId === row.org_id && (actor.repos === null || actor.repos.includes(row.repo ?? "")));
}

function currentLeaseScope(sqlite: Database, r: Row, now: Date): boolean {
  const actor = currentActor();
  const access = regionalScope(sqlite, actor && actor.kind !== "owner" ? actor.orgId : undefined, now);
  const worker = actor?.kind === "service" && actor.role === "worker";
  const bound = worker ? r.lease_actor === workerBinding(actor.orgId, actor.tokenId) : !r.lease_actor?.startsWith("worker:");
  return bound && !!sqlite.query(`select 1 from queue_items where id = ? and ${access.sql}`).get(r.id, ...access.args);
}

const held = (sqlite: Database, id: string, token: unknown, now: Date): Row | QueueResult => {
  const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
  if (!r) return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
  if (!visibleToCaller(r))
    return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
  if (r.state === "leased" && !currentLeaseScope(sqlite, r, now))
    return { status: 409, body: { error: "Worker or regional enrollment changed.", code: "lease_lost" } };
  if (typeof token !== "string" || r.state !== "leased" || !r.lease_token_sha256 || !sameHash(sha(token), r.lease_token_sha256)) {
    const stop = r.state === "cancelled" ? stopOrderOf(parseJson(r.result)) : null; // #958: the worker writes it into the run it stops
    return { status: 409, body: { error: `this lease is no longer held (item is ${r.state})`, code: "lease_lost", state: r.state, ...(stop ? { stop } : {}) } };
  }
  if (isOperation(r) && !(r.lease_expires_at && Date.parse(r.lease_expires_at) > now.getTime())) {
    reviewOperation(sqlite, id, now.toISOString());
    return { status: 409, body: { error: "The operation expired. Review the provider receipt.", code: "lease_lost" } };
  }
  return r;
};
const isResult = (x: Row | QueueResult): x is QueueResult => "status" in x && "body" in x;

/** Extend a held lease. 409 lease_lost when the token does not hold the item (expired and taken, completed, cancelled). */
/** F5 (#828): a heartbeat may carry the worker's stage (running, pushing); a change of stage is one queue.stage actions row, so the item's stage is read
 *  from its newest such row (itemView) and repeated beats of one stage write nothing. */
export function heartbeat(sqlite: Database, id: string, b: { lease_token?: unknown; lease_epoch?: unknown; lease_seconds?: unknown; stage?: unknown; checkpoint?: unknown; checkpoint_n?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (b.checkpoint !== undefined && b.checkpoint !== null && (typeof b.checkpoint !== "string" || !/^[0-9a-f]{7,64}$/.test(b.checkpoint))) return bad("checkpoint must be a commit id");
  const n = b.checkpoint_n ?? null;
  if (n !== null && !(Number.isSafeInteger(n) && (n as number) >= 0)) return bad("checkpoint_n must be a whole number of 0 or more");
  const secs = b.lease_seconds === undefined ? 300 : Number.isInteger(b.lease_seconds) && (b.lease_seconds as number) >= 1 && (b.lease_seconds as number) <= 3600 ? (b.lease_seconds as number) : NaN;
  if (Number.isNaN(secs)) return bad("lease_seconds must be an integer from 1 to 3600");
  if (b.stage !== undefined && (typeof b.stage !== "string" || !/^[a-z][a-z _-]{0,39}$/.test(b.stage))) return bad("stage must be 1 to 40 lower-case letters, spaces, _ or -");
  const t = o.now ?? new Date();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    // the holder's token is checked first: only ordinary work can renew an expired lease; the other items are swept after
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    sweepExpired(sqlite, t.toISOString(), id);
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    const expires = new Date(t.getTime() + secs * 1000).toISOString();
    sqlite.query("update queue_items set lease_expires_at = ?, updated_at = ? where id = ?").run(expires, t.toISOString(), id);
    // progress is a higher count of checkpoints than the item ever had (an older runner sends no count: an id never seen on the item); it starts the lost leases and the not-now stretch again
    const checkpoint = typeof b.checkpoint === "string" ? b.checkpoint : null;
    if ((checkpoint !== null || n !== null) && hasEndings(sqlite)) {
      const seen = checkpointSeen(sqlite, id, checkpoint ?? "");
      const grew = n !== null ? (n as number) > seen.best : !seen.known;
      if (grew || !seen.known) record(sqlite, t.toISOString(), "checkpoint", id, checkpoint ?? "", { owner: r.lease_owner, checkpoint, n });
      if (grew) sqlite.query("update queue_items set losses = 0, not_now_since = null where id = ?").run(id);
      if (checkpoint !== null) sqlite.query("update queue_items set last_checkpoint = ? where id = ?").run(checkpoint, id);
    }
    if (typeof b.stage === "string" && stageOf(sqlite, id) !== b.stage) record(sqlite, t.toISOString(), "stage", id, b.stage, { owner: r.lease_owner, stage: b.stage });
    out = { status: 200, body: { id, lease_expires_at: expires } };
  }).immediate();
  return out;
}

/** Finish a held item: done (complete) or failed (fail, terminal: a run that ran and failed is not retried by the queue). */
export function finish(sqlite: Database, id: string, how: "complete" | "fail", b: { operation_id?: unknown; lease_token?: unknown; lease_epoch?: unknown; result?: unknown; error?: unknown }, o: { now?: Date } = {}): QueueResult {
  const receipt = receiptKey(b.operation_id);
  if (b.operation_id !== undefined && (!receipt || !hasLeaseEpoch(sqlite) || !Number.isSafeInteger(b.lease_epoch)
      || typeof b.lease_token !== "string")) return bad("Expected an operation ID, lease epoch and token.");
  const resultText = b.result === undefined || b.result === null ? null : redactSecrets(JSON.stringify(b.result));
  const look = (sqlite.query("select kind from queue_items where id = ?").get(id) as { kind: string } | null)?.kind === "look"; // its answer is what was asked for, kept whole
  if (!look && resultText !== null && resultText.length > 4000) return bad("result is over 4000 characters");
  if (b.result !== undefined && b.result !== null && secretKey(b.result)) return bad("result carries a field that looks like a credential", "secret_refused");
  const err = how === "fail" ? (typeof b.error === "string" && b.error.trim() ? clip(redactSecrets(b.error.trim()), 500) : "failed") : null;
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const digest = receipt ? sha(JSON.stringify([id, how, b.lease_epoch, b.lease_token, b.result, b.error])) : null;
    if (receipt && digest) {
      const previous = sqlite.query("select result from actions where kind = 'queue.finish_receipt' and target = ?").get(receipt) as { result: string } | null;
      if (previous) {
        const row = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
        out = row && visibleToCaller(row) && !offboarded(sqlite, null) && sameHash(previous.result, digest)
          && currentLeaseScope(sqlite, row, o.now ?? new Date())
          && !staleEpoch(row, b.lease_epoch) && row.state === (how === "complete" ? "done" : "failed")
          ? { status: 200, body: { item: itemOut(row), replayed: true } }
          : { status: 409, body: { code: "operation_conflict", error: "Cannot confirm this completion." } };
        return;
      }
    }
    // review 2 item 4: every other expired lease is swept first. This item's own lease, expired but not yet swept, still lets its last holder
    // complete or fail it: nobody else has held the item since (a sweep would have cleared the token), so the result is the only one there is.
    sweepExpired(sqlite, now, id);
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    sqlite.query(`update queue_items set state = ?, lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, result = ?, last_error = coalesce(?, last_error) where id = ?`)
      .run(how === "complete" ? "done" : "failed", now, now, resultText, err, id);
    if (hasEndings(sqlite)) sqlite.query("update queue_items set not_now_since = null where id = ?").run(id);
    if (receipt && digest) recordAction(sqlite, { ts: now, kind: "queue.finish_receipt", target: receipt, result: digest, org: r.org_id });
    record(sqlite, now, how, id, how === "complete" ? "done" : "failed", { owner: r.lease_owner, ...(err ? { error: err } : {}) });
    if (r.kind === "look") {
      // read from what was sent, not from the masked JSON text, which a mask may leave unreadable
      const said = (b.result ?? {}) as { answer?: unknown; why?: unknown; usd?: unknown; commit?: unknown };
      const answer = typeof said.answer === "string" ? redactSecrets(said.answer) : null;
      sqlite.query("update looks set state = ?, answer = ?, why = ?, usd = ?, commit_sha = ?, ended_at = ? where id = ? and state = 'running'")
        .run(answer === null ? "failed" : "done", answer, answer !== null ? null : typeof said.why === "string" ? clip(redactSecrets(said.why), 500) : err ?? "The runner gave no answer.", typeof said.usd === "number" ? said.usd : null, typeof said.commit === "string" && /^[0-9a-f]{4,64}$/.test(said.commit) ? said.commit : "", now, r.ref.slice("look:".length));
    }
    // B2: a campaign's item records its end and its campaign is topped up (a savepoint of its own; a failure changes nothing here)
    campaignTick(sqlite, now, id);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** review S4: hand a held item back (another run is active in the worker's checkout): queued again, no attempt counted, one queue.release row.
 *  F5 (#828): with provider_wait true (the worker's provider hit a usage limit or its login expired) the hand-back is a non-counting infrastructure event:
 *  it never counts toward the release limit, and with not_before (an ISO time, the provider's reset) no worker leases the item before then. */
export function release(sqlite: Database, id: string, b: { payment_pin?: unknown; lease_token?: unknown; lease_epoch?: unknown; reason?: unknown; provider_wait?: unknown; ending?: unknown; not_before?: unknown }, o: { now?: Date; limits?: QueueLimits } = {}): QueueResult {
  if (b.ending !== undefined && b.ending !== null && b.ending !== "not_now") return bad("ending must be not_now");
  const now = (o.now ?? new Date()).toISOString(), maxReleases = (o.limits ?? queueLimits()).maxReleases ?? 20, wait = b.provider_wait === true || b.ending === "not_now";
  if (b.not_before !== undefined && b.not_before !== null && (!wait || typeof b.not_before !== "string" || Number.isNaN(Date.parse(b.not_before)))) return bad("not_before is an ISO time, given only with provider_wait true");
  const notBefore = wait && typeof b.not_before === "string" ? new Date(Math.min(Date.parse(b.not_before), Date.parse(now) + 7 * 86_400_000)).toISOString() : null; // a reset more than a week away is read as a week
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    sweepExpired(sqlite, now); // review 2 item 4: an expired lease is swept first, so it cannot be handed back without its attempt (409)
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (b.payment_pin !== undefined) {
      // Spend this lease before the external call. Only a fresh, matching lease can
      // get the explicit acknowledgement. A lost reply can never be reissued.
      const req = parseJson(r.request) as Record<string, unknown> | null;
      if (!isOperation(r) || b.lease_epoch !== 1 || !hasLeaseEpoch(sqlite) || r.attempts !== 0 ||
          r.max_attempts !== 1 || !validPayment(req?.provider_payment) || req?.settlement_pin !== b.payment_pin ||
          b.payment_pin !== settlementSource()?.pin || !privateReceiptDirectory() || queueSettings(sqlite, "*").halted ||
          (hasTable(sqlite, "stops") && !sqlite.query(`select 1 from queue_items where id = ? and ${NOT_STOPPED}`).get(id))) {
        out = { status: 409, body: { error: "Payment dispatch unavailable. Do not resubmit.", code: "dispatch_refused" } };
        return;
      }
      const review = reviewOperation(sqlite, id, now);
      out = { status: 200, body: { ...review.body, dispatch_reserved: true } };
      return;
    }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    if (wait && hasEndings(sqlite)) {
      // 24 hours of not-nows hold the item with the last reason. A passed wait for the provider's own reset starts the clock again; the short pause between two tries does not, or an item whose provider stays away would be tried for ever
      const waited = (sqlite.query("select ts, json_extract(case when json_valid(detail) then detail end, '$.not_before') nb from actions where kind = 'queue.release' and target = ? and result = 'deferred' order by id desc limit 1").get(id) as { ts: string; nb: string | null } | null) ?? null;
      const reset = waited !== null && waited.nb !== null && waited.nb <= now && Date.parse(waited.nb) - Date.parse(waited.ts) > SPREAD_LONGEST_MS;
      const since = reset ? now : r.not_now_since ?? now, reason = typeof b.reason === "string" && b.reason.trim() ? clip(redactSecrets(b.reason.trim()), 300) : "The provider is not answering.";
      if (Date.parse(now) - Date.parse(since) > NOT_NOW_TOTAL_MS) {
        sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = 'not_now_24h', held_at = ?, not_now_since = ? where id = ?").run(now, reason, now, since, id);
        record(sqlite, now, "hold", id, "held", { owner: r.lease_owner, cause: "not_now_24h", reason });
        out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), held: true } };
        return;
      }
      sqlite.query("update queue_items set not_now_since = ? where id = ?").run(since, id);
    }
    if (wait) {
      sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = ?, leased_at = null, updated_at = ? where id = ?").run(notBefore, now, id); // not_before kept in lease_expires_at while queued (DEFERRED_UNTIL)
      record(sqlite, now, "release", id, "deferred", { owner: r.lease_owner, reason: typeof b.reason === "string" ? clip(b.reason, 300) : "the provider is waiting", not_before: notBefore });
      out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row), not_before: notBefore } };
      return;
    }
    // review 2 item 1: hand-backs are counted from this item's queue.release actions rows (no schema change; the rows are kept for the retention).
    // At LOKI_QUEUE_MAX_RELEASES (20) the item fails with the reason instead of going back once more.
    const released = (sqlite.query("select count(*) n from actions where kind = 'queue.release' and target = ? and result != 'deferred'").get(id) as { n: number }).n;
    if (released >= maxReleases) {
      const err = `handed back ${released} times because another loki run was active in its checkout; failed`;
      sqlite.query("update queue_items set state = 'failed', lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, last_error = ? where id = ?").run(now, now, err, id);
      record(sqlite, now, "fail", id, "failed", { owner: r.lease_owner, error: err });
      out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
      return;
    }
    sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ? where id = ?").run(now, id);
    record(sqlite, now, "release", id, "requeued", { owner: r.lease_owner, reason: typeof b.reason === "string" ? clip(b.reason, 300) : null });
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** Hold a leased item for a person: it stays queued with held_reason set, its lease is cleared, and no lease picks it until `unhold`. */
export function hold(sqlite: Database, id: string, b: { lease_token?: unknown; lease_epoch?: unknown; reason?: unknown; cause?: unknown; stage?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (!hasEndings(sqlite)) return { status: 503, body: { error: "this store has no endings columns yet", code: "endings_unavailable" } };
  if (typeof b.reason !== "string" || b.reason.trim() === "" || b.reason.length > 500) return bad("reason must be a plain sentence of at most 500 characters");
  if (typeof b.cause !== "string" || !(HOLD_CAUSES as readonly string[]).includes(b.cause)) return bad(`cause must be one of ${HOLD_CAUSES.join(", ")}`);
  if (b.stage !== undefined && (typeof b.stage !== "string" || !/^[a-z][a-z _-]{0,39}$/.test(b.stage))) return bad("stage must be 1 to 40 lower-case letters, spaces, _ or -");
  const now = (o.now ?? new Date()).toISOString(), reason = clip(redactSecrets(b.reason.trim()), 300);
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    sweepExpired(sqlite, now, id);
    const r = held(sqlite, id, b.lease_token, o.now ?? new Date());
    if (isResult(r)) { out = r; return; }
    const stale = staleEpoch(r, b.lease_epoch);
    if (stale) { out = stale; return; }
    if (isOperation(r)) { out = reviewOperation(sqlite, id, now); return; }
    sqlite.query("update queue_items set state = 'queued', lease_owner = null, lease_token_sha256 = null, lease_expires_at = null, leased_at = null, updated_at = ?, held_reason = ?, held_cause = ?, held_at = ? where id = ?").run(now, reason, b.cause as string, now, id);
    record(sqlite, now, "hold", id, "held", { owner: r.lease_owner, cause: b.cause, reason, ...(typeof b.stage === "string" ? { stage: b.stage } : {}) });
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** A person lets a held item go back in the queue: the held fields, the not-now clock and the count of losses are cleared; the action row names who. 409 when not held. */
export function unhold(sqlite: Database, id: string, o: { now?: Date; by?: string } = {}): QueueResult {
  if (!hasEndings(sqlite)) return { status: 503, body: { error: "this store has no endings columns yet", code: "endings_unavailable" } };
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
    if (!r) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (r.state !== "queued" || (r.held_reason ?? null) === null) { out = { status: 409, body: { error: "the item is not held", code: "not_held", state: r.state } }; return; }
    if (isOperation(r) || (r.held_cause === "unknown_act" && r.held_reason?.startsWith("The original lease actor is unknown."))) {
      out = { status: 409, body: { error: "Review the original operation before proceeding.", code: "reconciliation_required" } };
      return;
    }
    sqlite.query("update queue_items set held_reason = null, held_cause = null, held_at = null, not_now_since = null, losses = 0, lease_expires_at = null, updated_at = ? where id = ?").run(now, id);
    record(sqlite, now, "unhold", id, "queued", { by: o.by ?? actorLabel(), was: r.held_cause, at: now });
    out = { status: 200, body: { say: "It is back in the queue. Loki goes on with it when its turn comes.", item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

/** How the queue stands on a run whose item went back to it: held for a person, unknown (nobody can tell whether something it sent arrived), or not now (Loki comes
 *  back to it by itself). item: the queue item; until: not before this time, when the item says so. */
export interface QueueEnd { provider_reconciliation?: boolean; ending: "held" | "unknown" | "not_now"; item: string; why: string; since: string; until: string | null }
/** The reader every page asks: the item of a run is the one with its trace id, else the one with its change id (an item that starts or goes on with work; the parts of a
 *  goal share one change id, so they are never matched by it), and only within one organisation. Items are read once for all the runs of a request. */
export function queueEnds(sqlite: Database): (r: { traceId: string | null; changeId: string | null; orgId: string | null }) => QueueEnd | null {
  type Q = { dedupe_key: string | null; id: string; kind: string; change_id: string | null; trace_id: string | null; org_id: string | null; held_reason: string | null; held_cause: string | null; held_at: string | null; not_now_since: string | null; lease_expires_at: string | null; updated_at: string };
  const byTrace = new Map<string, Q>(), byChange = new Map<string, Q>();
  try {
    if (hasEndings(sqlite)) for (const q of sqlite.query("select id, kind, dedupe_key, change_id, trace_id, org_id, held_reason, held_cause, held_at, not_now_since, lease_expires_at, updated_at from queue_items where state = 'queued' order by created_at").all() as Q[]) {
      if (q.trace_id) byTrace.set(`${q.org_id ?? ""}/${q.trace_id}`, q);
      if (q.change_id && (q.kind === "start" || q.kind === "trigger.job")) byChange.set(`${q.org_id ?? ""}/${q.change_id}`, q);
    }
  } catch { /* a store without the queue has no endings to tell */ }
  return (r) => {
    const o = r.orgId ?? "", q = (r.traceId ? byTrace.get(`${o}/${r.traceId}`) : undefined) ?? (r.changeId ? byChange.get(`${o}/${r.changeId}`) : undefined);
    if (!q) return null;
    if (q.held_reason !== null) return { ...(isOperation(q) ? { provider_reconciliation: true } : {}), ending: q.held_cause === "unknown_act" ? "unknown" : "held", item: q.id, why: q.held_reason, since: q.held_at ?? q.updated_at, until: null };
    const until = q.lease_expires_at, after = until ? ` It waits until ${until.slice(0, 16).replace("T", " ")} UTC at the earliest.` : "";
    return { ending: "not_now", item: q.id, why: q.not_now_since ? `Not now. Loki comes back to it by itself.${after}` : "It is in the queue. Loki goes on with it when its turn comes.", since: q.not_now_since ?? q.updated_at, until };
  };
}

/** Who stops an item: the request's own {by, from} when it comes with the owner's token (chat, the tracker and the command line hold it and name the
 *  person), else this request's actor from the Hub. A person or service with a token of its own is always recorded as itself (#860). */
export const stopOf = (b: unknown): StopOrder => {
  const caller = currentActor();
  return (!caller || caller.kind === "owner" ? stopOrderOf(b) : null) ?? { by: actorLabel(), from: "hub" };
};
/** Cancel a queued or leased item (a leased one's worker learns at its next heartbeat, 409 lease_lost, and stops its run). 409 when finished. The item's
 *  result keeps who stopped it and from where. */
export function cancel(sqlite: Database, id: string, o: { now?: Date; stop?: StopOrder } = {}): QueueResult {
  const stop = o.stop ?? stopOf(null);
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const r = sqlite.query("select * from queue_items where id = ?").get(id) as Row | null;
    if (!r) { out = { status: 404, body: { error: "queue item not found", code: "item_not_found" } }; return; }
    if (r.state !== "queued" && r.state !== "leased") { out = { status: 409, body: { error: `item is already ${r.state}`, code: "item_finished", state: r.state } }; return; }
    if (isOperation(r) && r.held_cause === "unknown_act") {
      out = { status: 409, body: { code: "reconciliation_required", error: "Review the provider receipt before closing this operation." } };
      return;
    }
    if (isOperation(r) && r.state === "leased") {
      out = reviewOperation(sqlite, id, now);
      return;
    }
    sqlite.query("update queue_items set state = 'cancelled', lease_token_sha256 = null, lease_expires_at = null, finished_at = ?, updated_at = ?, result = ? where id = ?").run(now, now, JSON.stringify(stop), id);
    record(sqlite, now, "cancel", id, "cancelled", { was: r.state, owner: r.lease_owner, by: stop.by, from: stop.from });
    campaignTick(sqlite, now, id);
    out = { status: 200, body: { item: itemOut(sqlite.query("select * from queue_items where id = ?").get(id) as Row) } };
  }).immediate();
  return out;
}

export interface ListQuery { /** a token's organisation */ org?: string; /** the repositories its person is held to */ repos?: readonly string[] | null; state?: string; kind?: string; repo?: string; ref?: string; dedupe_key?: string; limit?: number; cursor?: string }
type QueueScope = Pick<ListQuery, "org" | "repos">;
function restrictQueue(q: QueueScope, where: string[], args: (string | number)[]): void {
  if (q.org !== undefined) { where.push("org_id = ?"); args.push(q.org); }
  if (q.repos) { where.push("repo in (select value from json_each(?))"); args.push(JSON.stringify(q.repos)); }
}
/** A page of items, newest first (at most 200), with the total and an opaque offset cursor, as GET /v1/runs. Each filter is one indexed column. */
export function listItems(sqlite: Database, q: ListQuery): QueueResult {
  const states = q.state ? q.state.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (states.some((s) => !(STATES as readonly string[]).includes(s))) return bad(`state must be among ${STATES.join(", ")}`);
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : 50, 1), 200);
  const offset = Math.min(Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0), 1_000_000_000);
  const where: string[] = [], args: (string | number)[] = [];
  if (states.length) { where.push(`state in (${states.map(() => "?").join(", ")})`); args.push(...states); }
  restrictQueue(q, where, args);
  if (q.kind) { where.push("kind = ?"); args.push(q.kind); }
  if (q.repo) { where.push("repo = ?"); args.push(normRepo(q.repo)); }
  if (q.ref) { where.push("ref = ?"); args.push(q.ref); }
  if (q.dedupe_key) { where.push("dedupe_key = ?"); args.push(q.dedupe_key); }
  const w = where.length ? `where ${where.join(" and ")}` : "";
  const total = (sqlite.query(`select count(*) n from queue_items ${w}`).get(...args) as { n: number }).n;
  const rows = sqlite.query(`select * from queue_items ${w} order by created_at desc, rowid desc limit ? offset ?`).all(...args, limit, offset) as Row[];
  return { status: 200, body: { items: rows.map(itemOut), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null } };
}

export function queueStats(sqlite: Database, lim: QueueLimits = queueLimits(), scope: QueueScope = {}): QueueResult {
  const where: string[] = [], args: (string | number)[] = [];
  restrictQueue(scope, where, args);
  if (scope.org) {
    const placement = regionalScope(sqlite, scope.org, new Date());
    where.push(placement.sql);
    args.push(...placement.args);
  }
  const filter = where.length ? " where " + where.join(" and ") : "";
  const by = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<string, number>;
  for (const r of sqlite.query(`select state, count(*) n from queue_items${filter} group by state`).all(...args) as { state: string; n: number }[]) by[r.state] = r.n;
  return { status: 200, body: { states: by, limits: { max_active: lim.maxActive, max_active_per_repo: lim.maxActivePerRepo, max_open: lim.maxOpen, retention_days: lim.retentionDays } } };
}

const MAX_BODY = 64_000;
type GuardC = { req: { text: () => Promise<string>; header: (n: string) => string | undefined; method: string } };
/** The guard /v1/queue is mounted behind, for the queue and for B2's /v1/campaigns (routes/campaigns.ts): null when the routes must not be mounted
 *  (the switch is off, no store, or a non-loopback bind without the owner token, which prints one stderr line naming `what`). */
export function queueGuard(ctx: RouteCtx, what: string) {
  if (!ctx.queue || !ctx.sqlite) return null;
  // Mounted as /v1/start is (review M1): on a loopback bind only loopback requests (the socket peer and the Host) from a loopback page or a
  // non-browser client, and a JSON body on every POST, so no web page open on this machine can queue work. On any other bind only with the owner
  // token or a scoped one (the bearer guard enforces it), from no page but this Hub's own; with no token the queue is not mounted at all.
  const loopback = ctx.act === ctx.app;
  if (!loopback && !ctx.token) { process.stderr.write(`loki-control: the ${what} ${what === "work queue" ? "is" : "routes are"} not mounted: a non-loopback bind needs LOKI_CONTROL_TOKEN\n`); return null; }
  const app = loopback ? ctx.act : ctx.app;
  const refusal = (c: GuardC): string | null => {
    if (loopback && (!ctx.peerIsLoopback(c as never) || !isLoopbackHost(c.req.header("host")))) return "loopback requests only";
    const origin = c.req.header("origin");
    if (loopback ? !originOk(origin) : !sameOrigin(c)) return "origin not allowed";
    if (c.req.method === "POST" && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return "content-type must be application/json";
    return null;
  };
  let warned = false;
  const guard = async (c: GuardC, f: (body: Record<string, unknown>) => QueueResult | Promise<QueueResult>): Promise<QueueResult> => {
    const no = refusal(c);
    if (no) return { status: 403, body: { error: no, code: "refused" } };
    let body: Record<string, unknown> = {};
    if (c.req.method === "POST") {
      const text = await c.req.text();
      if (text.length > MAX_BODY) return { status: 400, body: { error: `body over ${MAX_BODY} characters`, code: "body_too_large" } };
      if (text.trim() !== "") {
        try { const v = JSON.parse(text); if (v === null || typeof v !== "object" || Array.isArray(v)) return bad("body must be a JSON object"); body = v as Record<string, unknown>; } catch { return bad("invalid JSON"); }
      }
    }
    try { return await f(body); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!warned) { warned = true; process.stderr.write(`loki-control: ${what} unavailable: ${msg}\n`); }
      return { status: 503, body: { error: `${what} unavailable: ${clip(msg, 200)}`, code: `${what === "work queue" ? "queue" : what}_unavailable` } };
    }
  };
  const send = (c: { json: (b: unknown, s: number) => Response }, r: QueueResult) => c.json(r.body, r.status);
  return { app, guard, send };
}

/** A Hub with no queue, on the app other machines reach (a person's phone): POST /v1/start runs the work on the computer of the Hub. A signed-in person
 *  only, never a service or an agent; startBrief asks the organisation, the stops, the caps and the folder again. */
function mountStartsHere(ctx: RouteCtx, sqlite: Database): void {
  const no = (error: string, code: string, status: 400 | 403 | 409) => ({ body: { ok: false, error, code }, status });
  const refused = (c: Context): ReturnType<typeof no> | null => {
    if (!sameOrigin(c)) return no("origin not allowed", "refused", 403);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no("content-type must be application/json", "refused", 403);
    const a = currentActor();
    if (!a || (a.kind !== "owner" && (a.kind !== "user" || !a.scopes.includes("work:start")))) return no("only a person can start work here", "person_only", 403);
    return null;
  };
  const start = async (c: Context) => {
    const stop = refused(c);
    if (stop) return c.json(stop.body, stop.status);
    const text = await c.req.text();
    let b: (RunOpts & { target?: unknown; repo?: unknown; program?: unknown; new_app?: unknown }) | null = null;
    try { b = text.length > MAX_BODY ? null : JSON.parse(text); } catch { /* refused below */ }
    const send = (r: ReturnType<typeof no>) => c.json(r.body, r.status);
    if (!b || typeof b !== "object" || Array.isArray(b)) return send(no("body must be a JSON object", "bad_body", 400));
    if (b.program === true || (b.new_app !== undefined && b.new_app !== false && b.new_app !== null)) return send(no("A long goal or a new app starts at the computer that runs this Hub.", "not_here", 409));
    if (!canStart(sqlite, false)) return send(no("This Hub starts no work on its own computer, so nothing was started.", "not_here", 409));
    const target = typeof b.target === "string" ? b.target.trim() : "", m = HUB_ISSUE.exec(target);
    if (!briefTextOk(target)) return send(no("Say what to do in 1 to 8000 characters that do not start with a dash, or give an issue as owner/name#N.", "bad_brief", 400));
    const named = m ? m[1]! : typeof b.repo === "string" ? b.repo.trim() : "";
    const repo = resolveRepo(ctx.db, named)?.ownerName ?? (REPO_RE.test(named) && !named.startsWith("/") && !named.startsWith(".") ? named : null);
    if (!repo) return send(no("Choose the repository this work is for, then start it again.", "no_repo", 400));
    const r = startBrief(sqlite, false, { brief: target, repo, via: "start", opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split } });
    if (r.status !== 200 && r.status !== 201) return c.json({ ok: false, ...r.body }, r.status as 400 | 409);
    const why = r.begun ? await r.begun : null;
    if (why !== null) return send(no(why, "not_started", 409));
    const work = (r.body.item as { change_id?: string | null }).change_id ?? null;
    return c.json({ ok: true, queued: false, here: true, work, say: r.body.deduped === true ? "This work is already running on the computer that runs this Hub." : "Started. The work runs on the computer that runs this Hub." }, 200);
  };
  ctx.app.post("/v1/start", start);
  ctx.app.post("/v1/runs", start);
  ctx.app.post("/v1/repos/start-issues", (c) => {
    const stop = refused(c) ?? no("Several issues at once start at the computer that runs this Hub. Start one issue from here.", "not_here", 409);
    return c.json(stop.body, stop.status);
  });
}

/** Mounted only when the server was started with LOKI_QUEUE=control (ctx.queue). A store whose queue table cannot be read answers 503 with one
 *  stderr line; the rest of the server is untouched (rule 2). */
export function mount(ctx: RouteCtx): void {
  if (!ctx.queue && ctx.far && ctx.sqlite) mountStartsHere(ctx, ctx.sqlite);
  const g = queueGuard(ctx, "work queue");
  if (!g) return;
  const { app, guard, send } = g, sqlite = ctx.sqlite!;
  if (hasTable(sqlite, "queue_items")) standStill(sqlite, new Date());
  const scoped = askingOrg;
  // #828, #860: a token enqueues only for its own organisation's repositories (enqueue checks it), the owner for any. The open-item caps apply to all
  // alike; the halt stops leasing, not enqueueing. A token reads and cancels its organisation's items only.
  const itemHere = (id: string): Row | null => { const r = sqlite.query("select * from queue_items where id = ?").get(id) as (Row & { org_id: string | null }) | null, org = scoped(); return r && (org === null || (r.org_id === org && (heldRepos()?.includes(r.repo ?? "") ?? true))) ? r : null; };
  app.post("/v1/queue/items", async (c) => send(c, await guard(c, (b) => {
    return enqueue(sqlite, b, { org: askingOrg() });
  })));
  app.get("/v1/queue/items", async (c) => { const q = c.req.query(); return send(c, await guard(c, () => listItems(sqlite, { org: scoped() ?? undefined, repos: heldRepos(), state: q.state, kind: q.kind, repo: q.repo, ref: q.ref, dedupe_key: q.dedupe_key, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor }))); });
  app.get("/v1/queue/items/:id", async (c) => send(c, await guard(c, () => {
    const r = itemHere(c.req.param("id"));
    return r ? { status: 200, body: { item: itemOut(r), view: itemView(sqlite, r) } } : { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
  })));
  // #828: a scoped token (queue:stats, an autoscaler) gets depth only: queued, leased and the halt; the owner gets the full body
  app.get("/v1/queue/stats", async (c) => send(c, await guard(c, () => {
    const org = scoped();
    const s = queueStats(sqlite, queueLimits(), org === null ? {} : { org, repos: heldRepos() }), halted = queueSettings(sqlite).halted;
    const st = s.body.states as Record<string, number>;
    const queued = st.queued ?? 0;
    const leased = st.leased ?? 0;
    // #793: how many workers have something to do. An autoscaler reads this one figure, with either token: an item being built still needs its
    // worker, so counting queued items alone would take the pod away from under it. Halted: nothing more is handed out.
    const eligible = org === null ? regionalScope(sqlite, undefined, new Date()) : null;
    const ordinary = eligible ? sqlite.query(`select state, count(*) n from queue_items where ${eligible.sql}
      and state in ${OPEN} group by state`).all(...eligible.args) as { state: string; n: number }[] : null;
    const workers_wanted = ordinary ? ordinary.reduce((total, row) => total + (halted && row.state === "queued" ? 0 : row.n), 0)
      : halted ? leased : queued + leased;
    if (org !== null) return { status: 200, body: { queued, leased, workers_wanted, halted } };
    return { status: s.status, body: { ...s.body, workers_wanted, halted, runners: runnersHeard(sqlite) } };
  })));
  // F4 (#828): the halt switch and the open-item caps (owner only, auth.ts ROUTE_SCOPES)
  app.get("/v1/queue/settings", async (c) => send(c, await guard(c, () => { const org = c.req.query("org"); return { status: 200, body: { settings: queueSettings(sqlite), ...(org ? { org: queueSettings(sqlite, org) } : {}) } }; })));
  app.post("/v1/queue/settings", async (c) => send(c, await guard(c, (b) => setQueueSettings(sqlite, b))));
  // #828: a worker token leases only items of its organisation's repositories; the owner leases any
  app.post("/v1/queue/lease", async (c) => send(c, await guard(c, (b) => { const org = scoped(); return lease(sqlite, b, org === null ? {} : { org }); })));
  app.post("/v1/queue/items/:id/heartbeat", async (c) => send(c, await guard(c, (b) => beatWithNotes(ctx, sqlite, c.req.param("id"), b))));
  app.post("/v1/queue/items/:id/complete", async (c) => send(c, await guard(c, (b) => finish(sqlite, c.req.param("id"), "complete", b))));
  app.post("/v1/queue/items/:id/fail", async (c) => send(c, await guard(c, (b) => finish(sqlite, c.req.param("id"), "fail", b))));
  app.post("/v1/queue/items/:id/release", async (c) => send(c, await guard(c, (b) => release(sqlite, c.req.param("id"), b))));
  app.post("/v1/queue/items/:id/hold", async (c) => send(c, await guard(c, (b) => hold(sqlite, c.req.param("id"), b))));
  const noAct = (act: "retry" | "stop", id: string): QueueResult | null => { const no = actRefusal(ctx.db, act, id); return no ? { status: no.status, body: no.body } : null; };
  app.post("/v1/queue/items/:id/unhold", async (c) => send(c, await guard(c, (body) => {
    const actor = currentActor(), id = c.req.param("id");
    if (actor?.kind === "service") return { status: 403, body: { error: "only a person can put a held item back", code: "person_only" } };
    const refused = noAct("retry", id);
    if (refused) return refused;
    const item = itemHere(id);
    if (!item) return { status: 404, body: { error: "queue item not found", code: "item_not_found" } };
    if (body.reconcile === true) {
      if (actor?.kind !== "owner" || !ctx.loopback || !ctx.token || Object.keys(body).length !== 1)
        return { status: 403, body: { error: "Local owner reconciliation required", code: "owner_only" } };
      return reconcileOperation(sqlite, id, localReceipt);
    }
    return unhold(sqlite, id, { by: actorLabel() });
  })));
  app.post("/v1/queue/items/:id/cancel", async (c) => send(c, await guard(c, (b) => noAct("stop", c.req.param("id")) ?? (itemHere(c.req.param("id")) ? cancel(sqlite, c.req.param("id"), { stop: stopOf(b) }) : { status: 404, body: { error: "queue item not found", code: "item_not_found" } }))));
  // HUB-QUEUE: on a non-loopback Hub the start actions exist only as enqueues (the loopback router that spawns is never registered there), behind the
  // same guard as the queue: the owner token (tokenGuard; auth.ts declares each `machine`, so a scoped token gets 403), no browser Origin, JSON only.
  if (app === ctx.app && ctx.act !== ctx.app) {
    app.post("/v1/start", async (c) => send(c, await guard(c, (b) => hubStart(ctx, b, false) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
    app.post("/v1/runs", async (c) => send(c, await guard(c, (b) => hubStart(ctx, b, false) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
    app.post("/v1/repos/start-issues", async (c) => send(c, await guard(c, (b) => hubStartIssues(ctx, b) ?? { status: 503, body: { error: "the work queue is off", code: "queue_off" } })));
  }
}

// ---- HUB-QUEUE: Hub actions for runs that execute elsewhere (pods, pipelines, other machines), through the queue above (no new protocol).
// A start click becomes a start item when the queue is on and the Hub is not on loopback, or the operator set LOKI_HUB_WORK=queue, or the
// repository's folder is not on the Hub's machine. With the queue off nothing here runs and every route behaves as before.

/** LOKI_HUB_WORK=queue: the operator sends every Hub start to the queue even on a loopback Hub with the folder at hand. */
export const hubWorkQueue = (env: Record<string, string | undefined> = process.env): boolean => (env.LOKI_HUB_WORK ?? "").trim().toLowerCase() === "queue";

/** True when a start for a repository should be enqueued instead of spawned here (see above). False whenever the queue is off. */
export function hubQueues(ctx: Pick<RouteCtx, "queue" | "sqlite" | "act" | "app">, localFolder: boolean, env: Record<string, string | undefined> = process.env): boolean {
  if (!ctx.queue || !ctx.sqlite) return false;
  return ctx.act !== ctx.app || hubWorkQueue(env) || !localFolder;
}

const HUB_ISSUE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;

/** F5 (#828): the newest stage a heartbeat reported for an item, or null. */
export const stageOf = (sqlite: Database, id: string): string | null => (sqlite.query("select result from actions where kind = 'queue.stage' and target = ? order by id desc limit 1").get(id) as { result: string } | null)?.result ?? null;
/** The highest count of checkpoints an item ever reported (0: none), and whether this checkpoint id is in one of its queue.checkpoint rows. */
function checkpointSeen(sqlite: Database, id: string, checkpoint: string): { best: number; known: boolean } {
  const r = sqlite.query("select max(cast(json_extract(case when json_valid(detail) then detail end, '$.n') as integer)) best, max(case when result = ? then 1 else 0 end) known from actions where kind = 'queue.checkpoint' and target = ?").get(checkpoint, id) as { best: number | null; known: number | null };
  return { best: r.best ?? 0, known: !!r.known };
}
/** What the UI shows for one item: state, place in line (queued only, 1 = next), age in seconds, the worker holding it, the run it made and the stage its worker reported. */
export function itemView(sqlite: Database, r: Row, now: Date = new Date()): { state: string; position: number | null; age_s: number; runner: string | null; run_id: string | null; source_id: string | null; stage: string | null } {
  let position: number | null = null;
  if (r.state === "queued" && (r.held_reason ?? null) === null) { // a held item has no place in line and takes nobody's
    const ahead = sqlite.query(`select count(*) n from queue_items where state = 'queued'${hasEndings(sqlite) ? " and held_reason is null" : ""} and kind = ? and (priority > ? or (priority = ? and (created_at < ? or (created_at = ? and rowid < (select rowid from queue_items where id = ?)))))`)
      .get(r.kind, r.priority, r.priority, r.created_at, r.created_at, r.id) as { n: number };
    position = ahead.n + 1;
  }
  const res = parseJson(r.result) as { run_id?: unknown } | null, given = (parseJson(r.request) as { resume?: { run_id?: unknown } } | null)?.resume?.run_id;
  // while it works: the run that says this item started it, or the run that was handed over in it
  const at = sqlite.query("select source_id, run_id from runs where (started_by = ? or run_id = ?) and coalesce(org_id, '') = coalesce((select org_id from queue_items where id = ?), org_id, '') order by started_at desc limit 1").get(`queue:${r.id}`, typeof given === "string" ? given : null, r.id) as { source_id: string; run_id: string } | null;
  return { state: r.state, position, age_s: Math.max(0, Math.round((now.getTime() - Date.parse(r.created_at)) / 1000)), runner: r.lease_owner, run_id: typeof res?.run_id === "string" ? res.run_id : at?.run_id ?? null, source_id: at?.source_id ?? null, stage: r.state === "leased" ? stageOf(sqlite, r.id) : null };
}

/** The runners table's newest queue worker report: when it was, and a plain sentence once none came in LOKI_HUB_RUNNER_QUIET_MIN minutes (10). */
export function runnersHeard(sqlite: Database, now: Date = new Date(), env: Record<string, string | undefined> = process.env): { last_heard_at: string | null; quiet_min: number; quiet: boolean; sentence: string | null } {
  const quietMin = int(env.LOKI_HUB_RUNNER_QUIET_MIN, 10, 1, 10_080);
  let last: string | null = null;
  try { last = (sqlite.query("select max(last_heard_at) at from runners where kind = 'queue'").get() as { at: string | null } | null)?.at ?? null; } catch { last = null; }
  const quiet = last === null || now.getTime() - Date.parse(last) > quietMin * 60_000;
  return { last_heard_at: last, quiet_min: quietMin, quiet, sentence: !quiet ? null : last === null ? "No runner has reported to this Hub yet, so queued work waits until one starts (loki queue work)." : `No runner has reported in ${quietMin} minutes, so queued work may be waiting for one.` };
}

/** The organisation of the token this request carries, or null for the owner (and outside a request). */
/** The repositories the person asking is held to (#1028), or null: every one of their organisation, and always for the owner. */
const heldRepos = (): string[] | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.repos : null; };
const askingOrg = (): string | null => { const a = currentActor(); return a && a.kind !== "owner" ? a.orgId : null; };

/** Said of an item that asks for several tries: only a runner that names "tries" in its lease takes it, so an older one never runs it once without a word. */
const TRIES_WAITS = "Waits for a runner that can make several tries.";
/** The same for work asked for in parts: only a runner that names "split" takes it. */
const PARTS_WAITS = "Waits for a runner that can build in parts.";
/** One start item from a Hub click. Only the options the user set are carried, each checked as the start route checks it (runFlags); a cost cap
 *  the user did not set is never added. A retry passes the change id of the run it retries, so the new run joins the same change. */
export function enqueueHubStart(sqlite: Database, s: { ref: string; opts?: RunOpts; via: string; from_run?: string; changeId?: string | null; /** what the person wants the new run to do differently; it becomes a direction once the run exists */ note?: string | null; /** the person the Hub itself starts this for */ by?: string | null }): QueueResult {
  const m = HUB_ISSUE.exec(s.ref.trim());
  if (!m) return { status: 400, body: { error: "A run on another machine starts from a GitHub issue (owner/repo#N); start this task on the machine that has the folder, or open an issue for it.", code: "not_queueable" } };
  const o = s.opts ?? {};
  const fl = runFlags({ provider: o.provider, model: o.model, budget: o.budget, roles: o.roles, tries: o.tries, split: o.split });
  if (!fl.ok) return bad(fl.error, "bad_options");
  const request: Record<string, unknown> = { via: s.via };
  if (fl.provider) request.provider = fl.provider;
  if (fl.model) request.model = fl.model;
  if (fl.budget) request.budget = fl.budget;
  if (fl.roleArgs.length) request.roles = Object.fromEntries(Object.entries(o.roles as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (fl.env.LOKI_E10_ATTEMPTS !== undefined) request.tries = Number(fl.env.LOKI_E10_ATTEMPTS);
  if (o.split === true) request.split = true;
  if (s.from_run) request.from_run = s.from_run;
  if (s.by) request.by = s.by;
  const repo = normRepo(m[1]!);
  return enqueue(sqlite, { kind: "start", ref: `${repo}#${m[2]}`, repo, request }, { org: askingOrg(), ...(s.note ? { note: { text: s.note, by: actorLabel() } } : {}), ...(s.changeId ? { internal: { changeId: s.changeId } } : {}) });
}

/** GAP-PODS: a brief (text) start from the Hub as a queue item of the GitHub repository it names (owner/name). The options are checked as for an issue. */
export function enqueueHubBrief(sqlite: Database, s: { brief: string; repo: string; opts?: RunOpts; via: string; /** who asked, when no signed-in person does: the person who set a standing take */ by?: string; /** a retry joins the change of the run it retries */ changeId?: string }): QueueResult {
  const brief = s.brief.trim();
  if (!briefTextOk(brief)) return bad("a brief for a run on another machine is 1 to 8000 characters, does not start with a dash and has no control characters", "bad_brief");
  if (!REPO_RE.test(s.repo) || s.repo.startsWith("checkout.local/")) return bad("a brief for a run on another machine needs the GitHub repository it runs in (owner/name)", "not_queueable");
  const o = s.opts ?? {};
  const fl = runFlags({ provider: o.provider, model: o.model, budget: o.budget, roles: o.roles, tries: o.tries, split: o.split });
  if (!fl.ok) return bad(fl.error, "bad_options");
  const request: Record<string, unknown> = { via: s.via, brief };
  if (s.by) request.by = s.by;
  if (fl.provider) request.provider = fl.provider;
  if (fl.model) request.model = fl.model;
  if (fl.budget) request.budget = fl.budget;
  if (fl.roleArgs.length) request.roles = Object.fromEntries(Object.entries(o.roles as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (fl.env.LOKI_E10_ATTEMPTS !== undefined) request.tries = Number(fl.env.LOKI_E10_ATTEMPTS);
  if (o.split === true) request.split = true;
  const repo = normRepo(s.repo);
  const r = enqueue(sqlite, { kind: "start", ref: briefRef(repo, brief), repo, request }, { org: askingOrg(), ...(s.changeId ? { internal: { changeId: s.changeId } } : {}) });
  if (r.status === 200 || r.status === 201) keepFootprint(sqlite, (r.body.item as QueueItemOut).id, repo, brief);
  return r;
}

/** The click's answer for an enqueue: 200 {ok, state: "queued", queued: true, item_id, poll, item: itemView, deduped, ...extra}, else the refusal. */
export function hubQueuedAnswer(sqlite: Database, r: QueueResult, extra: Record<string, unknown> = {}): QueueResult {
  if (r.status !== 200 && r.status !== 201) return { status: r.status, body: { ok: false, ...r.body, ...extra } };
  const item = r.body.item as QueueItemOut, row = sqlite.query("select * from queue_items where id = ?").get(item.id) as Row;
  return { status: 200, body: { ok: true, state: "queued", queued: true, item_id: item.id, run_id: null, source_id: null, runs: [], poll: `/v1/queue/items/${item.id}`, item: itemView(sqlite, row), deduped: r.body.deduped === true, ...(item.state === "queued" && (item.request as { tries?: unknown } | null)?.tries !== undefined ? { waits: TRIES_WAITS } : {}), ...(item.state === "queued" && (item.request as { split?: unknown } | null)?.split === true ? { waits: PARTS_WAITS } : {}), ...extra } };
}

/** POST /v1/start (and /v1/runs) as an enqueue, or null when this start is not for the queue (the caller spawns it as before). remote: the
 *  request came to the non-loopback router (always enqueue). On a loopback Hub a task that is not an issue is never refused here: it runs locally. */
export function hubStart(ctx: RouteCtx, body: unknown, loopback = true): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as RunOpts & { target?: unknown; repo?: unknown };
  const target = typeof b.target === "string" ? b.target.trim() : "", m = HUB_ISSUE.exec(target);
  const localFolder = (typeof b.repo === "string" && b.repo !== "") || (!!m && !!resolveRepo(ctx.db, m[1]!)?.dir);
  if (!hubQueues(ctx, localFolder)) return null;
  if ((b as { program?: unknown }).program === true) return { status: 400, body: { error: "A long goal runs only in a folder on the machine that serves the Hub. This Hub sends its work to other machines, so start the goal there with loki start --program.", code: "program_not_queued" } };
  // GAP-PODS: a brief (text) start is queued for the GitHub repository it names (body.repo as owner/name, or a known folder's GitHub name); with
  // none, a loopback Hub spawns it here as before and any other Hub refuses it as before.
  if (!m && target !== "") {
    const named = typeof b.repo === "string" ? b.repo.trim() : "";
    const gh = REPO_RE.test(named) && !named.startsWith("/") && !named.startsWith(".") ? named : named !== "" ? resolveRepo(ctx.db, named)?.ownerName ?? null : null;
    if (gh) return hubQueuedAnswer(ctx.sqlite, enqueueHubBrief(ctx.sqlite, { brief: target, repo: gh, opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split }, via: "start" }));
  }
  if (!m && loopback) return null;
  return hubQueuedAnswer(ctx.sqlite, enqueueHubStart(ctx.sqlite, { ref: target, opts: { provider: b.provider, model: b.model, budget: b.budget, roles: b.roles, tries: b.tries, split: b.split }, via: "start" }));
}

/** POST /v1/repos/start-issues as enqueues, one item per issue, or null when it is not for the queue. Each issue answers queued with its item id,
 *  or refused with the reason; 200 when any was queued, else 409. The per-run cap is carried only when the user gave one. */
export function hubStartIssues(ctx: RouteCtx, body: unknown): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const m = checkMany(body);
  const repo = typeof (body as { repo?: unknown } | null)?.repo === "string" ? (body as { repo: string }).repo : "";
  const known = repo ? resolveRepo(ctx.db, repo) : null;
  if (!hubQueues(ctx, !!known?.dir)) return null;
  if (!m.ok) return bad(m.error);
  const ownerName = known?.ownerName ?? (/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/.test(repo) ? repo : null);
  if (!ownerName) return bad("repo must be owner/name of a GitHub repository");
  const issues = m.b.numbers.map((n) => {
    const r = enqueueHubStart(ctx.sqlite!, { ref: `${ownerName}#${n}`, opts: { ...(m.b.per_run_usd === null ? {} : { budget: m.b.per_run_usd }), tries: (body as { tries?: unknown }).tries }, via: "start-issues" });
    return r.status === 200 || r.status === 201
      ? { number: n, status: "queued", reason: r.body.deduped ? "already in the queue" : null, code: r.body.deduped ? "deduped" : null, item_id: (r.body.item as QueueItemOut).id }
      : { number: n, status: "refused", reason: String(r.body.error ?? "not queued"), code: String(r.body.code ?? "refused") };
  });
  const any = issues.some((i) => i.status === "queued");
  return { status: any ? 200 : 409, body: { ok: any, state: any ? "queued" : "refused", queued: any, ...(any ? {} : { error: "nothing was queued" }), issues } };
}

/** #955, #958: the newest item that ran, runs or will run this run on a runner: the one that says so (a run handed over names its run, a finished item
 *  has it in its result, an answer names it), else the start item of its change. Those names come from whoever queued or ran the item, so an item of another
 *  organisation than the run's is never it: the run's answer would go to that organisation's runner, and its stop would end nothing. */
export function itemOfRun(sqlite: Database, source: string, run: string, change: string | null, open = false): { id: string; kind: string; state: string } | null {
  return sqlite.query(`select id, kind, state from queue_items where (ref = ? or json_extract(case when json_valid(request) then request end, '$.resume.run_id') = ? or json_extract(case when json_valid(result) then result end, '$.run_id') = ? or (change_id = ? and kind = 'start'))
    and coalesce(org_id, '') = coalesce((select org_id from runs where source_id = ? and run_id = ?), org_id, '')
    and kind in ('start', 'answer')${open ? ` and state in ${OPEN}` : ""} order by created_at desc, rowid desc limit 1`).get(`answer:${run}`, run, run, change, source, run) as { id: string; kind: string; state: string } | null;
}
const changeOf = (ctx: Pick<RouteCtx, "db">, source: string, run: string): string | null => {
  const started = loadEvents(ctx.db, source, run).find((e) => e.type === "run.started")?.data as { change_id?: unknown } | undefined;
  return typeof started?.change_id === "string" ? started.change_id : null;
};

/** Stop for a run on a runner: cancel its open item, so its worker's next heartbeat is refused with who stopped it and the worker ends the run, keeping
 *  its branch. null when no open item matches (the caller answers as before). */
export function hubCancelRun(ctx: RouteCtx, source: string, run: string, stop: StopOrder = stopOf(null)): QueueResult | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const open = itemOfRun(ctx.sqlite, source, run, changeOf(ctx, source, run), true);
  if (!open) return null;
  const r = cancel(ctx.sqlite, open.id, { stop });
  if (r.status !== 200) return r;
  const row = ctx.sqlite.query("select * from queue_items where id = ?").get(open.id) as Row;
  return { status: 200, body: { ok: true, cancelled: true, item_id: open.id, item: itemView(ctx.sqlite, row), stop, within_s: STOP_BOUND_S, sentence: `The run's queue item was cancelled; its runner stops the run within ${STOP_BOUND_S} seconds and keeps the branch.` } };
}

/** The answers for this run that a runner has, or will take; an item of another organisation than the run's is never one. */
const openAnswers = (sqlite: Database, source: string, run: string): { id: string; state: string; request: string }[] => sqlite.query(`select id, state, request from queue_items where kind = 'answer' and ref = ?
  and coalesce(org_id, '') = coalesce((select org_id from runs where source_id = ? and run_id = ?), org_id, '') and state in ${OPEN}`).all(`answer:${run}`, source, run) as { id: string; state: string; request: string }[];
/** True while an answer to this run is with a runner or waits for one. */
export const answerOnItsWay = (sqlite: Database, source: string, run: string): boolean => openAnswers(sqlite, source, run).length > 0;
/** #1030: a runner is working on the run with an answer already. */
export const runnerHasAnswer = (sqlite: Database, source: string, run: string): boolean => openAnswers(sqlite, source, run).some((x) => x.state === "leased");
/** #1030: takes back the answers no runner has taken yet. */
export function withdrawAnswerItems(sqlite: Database, source: string, run: string): void {
  for (const x of openAnswers(sqlite, source, run)) if (x.state === "queued") cancel(sqlite, x.id);
}

// ---- directions for a run a runner has (#1030, routes/steer.ts) ----
/** The runner's item of this run, when it is being worked on now. */
export function heldBy(ctx: Pick<RouteCtx, "db" | "queue" | "sqlite">, source: string, run: string): string | null {
  if (!ctx.queue || !ctx.sqlite) return null;
  const item = itemOfRun(ctx.sqlite, source, run, changeOf(ctx, source, run), true);
  return item?.state === "leased" ? item.id : null;
}
const MAX_NOTES = 20;
/** What the runner said about the directions it was given: they are where the run reads them, or why they cannot be. */
function notesDone(sqlite: Database, said: unknown, now: string): void {
  for (const x of Array.isArray(said) ? said.slice(0, MAX_NOTES) : []) {
    const n = (x ?? {}) as { id?: unknown; why?: unknown };
    if (typeof n.id === "string") sqlite.query("update run_notes set taken_at = ?, refused = ? where id = ? and taken_at is null").run(now, typeof n.why === "string" ? clip(n.why, 300) : null, n.id);
  }
}
/** The note a start item carries becomes one direction of the run that item became, once that run is known here. The id is derived from the item and the
 *  run, so asking on every heartbeat writes it once. */
function noteToRun(sqlite: Database, id: string): void {
  const item = sqlite.query("select request from queue_items where id = ? and kind = 'start'").get(id) as { request: string } | null;
  const rq = (item ? readCell(item.request, true) : null) as { note?: unknown; note_by?: unknown } | null;
  if (typeof rq?.note !== "string") return;
  const clean = cleanSteerText(rq.note);
  if (!clean.ok) return;
  const run = sqlite.query("select source_id, run_id, org_id from runs where started_by = ? and ended_at is null and coalesce(org_id, '') = coalesce((select org_id from queue_items where id = ?), org_id, '') order by started_at desc limit 1")
    .get(`queue:${id}`, id) as { source_id: string; run_id: string; org_id: string | null } | null;
  if (!run) return;
  const noteId = sha(`${id}\n${run.source_id}\n${run.run_id}`).slice(0, 16), by = typeof rq.note_by === "string" ? clip(rq.note_by, 200) : "hub", ts = new Date().toISOString();
  sqlite.transaction(() => {
    const put = sqlite.query("insert or ignore into run_notes (id, org_id, source_id, run_id, actor, body, sha256, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(noteId, run.org_id, run.source_id, run.run_id, by, clean.body, clean.sha256, ts);
    if (!put.changes) return;
    // the row the run's list of directions is read from (routes/steer.ts steerFeed), under the name of the person who wrote the note
    recordAction(sqlite, { ts, actor: by, kind: "run.steer", target: `${run.source_id}/${run.run_id}`, result: "ok", detail: JSON.stringify({ id: noteId, sha256: clean.sha256, chars: clean.chars, rev: 0, preview: redactSecrets(clean.text).slice(0, 200) }), org: run.org_id });
  }).immediate();
}
/** A heartbeat of a held item: it carries the directions people gave for its run since the last one. Every one is sent until the runner says it has it. */
function beatWithNotes(ctx: RouteCtx, sqlite: Database, id: string, b: Record<string, unknown>): QueueResult {
  const r = heartbeat(sqlite, id, b);
  if (r.status !== 200) return r;
  noteToRun(sqlite, id);
  // only runs that go on: a direction nobody took before its run ended stays untaken for ever, and must not stand in the way of a later one
  const waiting = sqlite.query(`select n.id, n.source_id, n.run_id, n.actor, n.body from run_notes n join runs r on r.source_id = n.source_id and r.run_id = n.run_id
    where n.taken_at is null and r.ended_at is null order by n.created_at, n.id`).all() as { id: string; source_id: string; run_id: string; actor: string; body: string }[];
  const holders = new Map<string, string | null>();
  for (const n of waiting) {
    const run = `${n.source_id}\n${n.run_id}`;
    if (!holders.has(run)) holders.set(run, heldBy(ctx, n.source_id, n.run_id));
  }
  const mine = waiting.filter((n) => holders.get(`${n.source_id}\n${n.run_id}`) === id);
  const done = Array.isArray(b.notes_done) ? b.notes_done.filter((x) => mine.some((n) => n.id === (x as { id?: unknown } | null)?.id)) : [];
  notesDone(sqlite, done, new Date().toISOString());
  const left = mine.filter((n) => !done.some((x) => (x as { id: string }).id === n.id)).slice(0, MAX_NOTES);
  return left.length ? { status: 200, body: { ...r.body, notes: left.map((n) => ({ id: n.id, run: n.run_id, actor: n.actor, body: n.body })) } } : r;
}

/** An answer saved on the Hub for a run whose repository is not on this machine, as an answer item for that repository's worker. null when the
 *  queue is off or the run is local (its answer file is read here, as before); else the item or the reason it could not be queued. */
export function hubAnswerItem(sqlite: Database | undefined, queueOn: boolean, a: { source: string; run: string; originRepo: string | null; answer?: string; decide: boolean; by?: StopOrder; /** new words for the key: this answer went to the queue before and was taken back */ again?: string }): { item_id: string; deduped: boolean } | { error: string; code: string } | null {
  if (!queueOn || !sqlite) return null;
  const held = itemOfRun(sqlite, a.source, a.run, null); // #955: a run handed to a runner is answered there, also when its first folder is on this machine
  if (!held && sqlite.query("select 1 from local_repos where source_id = ?").get(a.source)) return null;
  const itemRepo = held ? (sqlite.query("select repo from queue_items where id = ?").get(held.id) as { repo: string | null }).repo : null;
  const repo = itemRepo ?? (a.originRepo ? normRepo(a.originRepo.replace(/^https?:\/\/github\.com\//i, "")) : "");
  if (!REPO_RE.test(repo)) return { error: "the run recorded no GitHub repository, so no worker can be chosen for this answer; run loki answer in its folder", code: "no_repo" };
  const text = a.decide ? null : (a.answer ?? "").trim();
  const waiting = openAnswers(sqlite, a.source, a.run).find((x) => { const rq = (readCell(x.request, true) ?? {}) as { answer?: string; decide?: boolean }; return a.decide ? rq.decide === true : rq.answer === text; });
  if (waiting) return { item_id: waiting.id, deduped: true };
  const key = `answer:${sha(`${a.source}\n${a.run}\n${text ?? "decide"}${a.again ? `\n${a.again}` : ""}`).slice(0, 32)}`;
  const said = a.decide ? { decide: true } : { answer: text };
  const r = enqueue(sqlite, { kind: "answer", ref: `answer:${a.run}`, repo, request: { run: a.run, source: a.source, ...said, ...(a.by ? { by: a.by.by, from: a.by.from } : {}) }, dedupe_key: key });
  if (r.status === 200 || r.status === 201) return { item_id: (r.body.item as QueueItemOut).id, deduped: r.body.deduped === true };
  return { error: String(r.body.error ?? "not queued"), code: String(r.body.code ?? "not_queued") };
}
