import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { LOGIN_KINDS, readRunnerBaseId, SESSIONS } from "../../../../loki-ts/src/e10ext/runner_report.ts";
import { changeIdFor, conflictReasonOf, fold, partialCost } from "../../../../loki-ts/src/engine10/events.ts";
import { currentLabel, labelVersionOf, RETIRED_LABELS, type EventEnvelope } from "../../../../loki-ts/src/engine10/types.ts";
import type { Db } from "../db/migrate.ts";
import { readableRuns, UNREADABLE, WHY_UNREADABLE } from "../db/unreadable.ts";
import { events, prState, runs } from "../db/schema.ts";
import { fromAhead } from "../db/reads.ts";
import { blockedCard } from "./answer.ts";
import { adviceFromEvents, displayFactsOf, displayLabel, holdItemId, plainHold, runEndedOf, textOnlyPlain, type DisplayItem, type ItemAdvice, type PlainHold } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import { diffStatFor, diffStatSoon, mergeFor, readRunJson, runDirFor, runJsonState } from "./diffstat.ts";
import { cacheReadShare } from "./routes/stats.ts";
import { hubKeyKind, pubkeysFromEnv, readResult, sealedPrefix, SUCCESS_VERDICTS, verifyRunIntegrity, type KeyResolver } from "./integrity.ts";
import { CHANGE_STREAM_PREFIX } from "../../../../loki-ts/src/engine10/types.ts";
import { hubKeys, namedChangeIds, rebuildChange, refoldSafely, runnerKeyRows } from "./changes.ts";
import type { RunnerKey } from "./routes/runners.ts";
import { assignedTenant, tenantOf } from "../db/tenancy.ts";
import { PUBLISH_ARGV } from "./spawn.ts";
import { changeAt } from "../../../../loki-ts/src/integrations/host_names.ts";
import { readOriginUrl } from "../../../../loki-ts/src/util/engine_origin.ts";
import { cleanHost, linkLocal } from "../../../../loki-ts/src/util/code_host.ts";
import { keptRun } from "../../../../loki-ts/src/util/repo_record.ts";
import { computeReceiptHash } from "../../../../loki-ts/src/engine10/verify_cmd.ts";
import { readingLines, type TaskReading } from "../../../../loki-ts/src/util/intent_card.ts";
import { realpathSync } from "node:fs";
import { clipWords, taskTitle, firstSentence } from "../../../../loki-ts/src/util/term_width.ts"; import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts"; import { checksSaid, sessionWords, type CheckSaid } from "../../../../loki-ts/src/util/withheld.ts"; import { currentActor } from "./actor.ts";
import { within, type View } from "../db/company.ts";

const str = (x: unknown): string | null => (typeof x === "string" ? x : null);

// A resume can run in another checkout. Only the initial line can pair a
// repository with its original host, independent of this Hub's GH_HOST.
function recordedOriginHost(start: EventEnvelope | null): string | null {
  if (start?.seq !== 0 || start.type !== "run.started") return null;
  const { origin_host: host, origin_repo: repo } = start.data;
  if (typeof host !== "string" || host.length > 259 || cleanHost(host) !== host || linkLocal(host) ||
      typeof repo !== "string" || !/^[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(repo)) return null;
  try { return new URL("https://" + host).host === host ? host : null; }
  catch { return null; }
}

export const envelopeOf = (r: typeof events.$inferSelect): EventEnvelope => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }) as EventEnvelope;
export function loadEvents(db: Db, sourceId: string, runId: string): EventEnvelope[] {
  return fromAhead(db.$client, `events ${sourceId}/${runId}`, () => db.select().from(events).where(and(eq(events.sourceId, sourceId), eq(events.runId, runId))).orderBy(asc(events.seq)).all().map(envelopeOf));
}
/** The columns of a run that its card is read from, one run at a time or a page of them together. */
export const CARD_COLUMNS = { sourceId: runs.sourceId, runId: runs.runId, endedAt: runs.endedAt, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, sigChecked: runs.sigChecked, reread: runs.reread,
  prUrl: runs.prUrl, lastSeq: runs.lastSeq, issueRef: runs.issueRef, originRepo: runs.originRepo, orgId: runs.orgId };
export const runRow = (db: Db, source: string, run: string) =>
  fromAhead(db.$client, `run ${source}/${run}`, () => db.select(CARD_COLUMNS).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get() ?? null);

/** The task size the plan stage recorded (`variant` data.size, else the plan stage's own data.size: small, normal or large); null when the run never sized. */
const sizeOf = (evs: EventEnvelope[]): string | null =>
  str(evs.findLast((e) => e.type === "variant" && typeof e.data.size === "string")?.data.size) ?? str(evs.findLast((e) => e.stage === "plan" && e.type.startsWith("stage.") && typeof e.data.size === "string")?.data.size);
/** L002: event types counted per run. fix_rounds = fix.round lines; escalations = escalated (the worker stopped the run with a stop reason) plus route.escalated (the router climbed to a stronger model). */
export const ESCALATION_EVENTS: ReadonlySet<string> = new Set(["escalated", "route.escalated"]);

type Sealed = Pick<typeof runs.$inferSelect, "verdict" | "tampered" | "attested">;
type Receipt = Record<string, unknown>; type ReceiptRead = Receipt | "unreadable" | null;
/** Only a VERIFIED that would be shown as one is read again: a changed log reads TAMPERED and an unsigned one UNVERIFIED whatever its receipt says. */
const saysVerified = (r: Sealed): boolean => r.verdict === "VERIFIED" && r.tampered === 0 && r.attested === 1;
/** What the receipt of a run sealed VERIFIED reads as under today's rule, by the engine's own reader (hold_labels.ts displayFactsOf): "" when it stands, else why
 *  not. A receipt that is there and cannot be read holds nothing up, so the label does not stand on it. Null for no receipt, or one that names no verdict:
 *  nothing is known then and nothing is guessed. */
export function rereadOf(receipt: ReceiptRead): string | null {
  if (receipt === "unreadable") return "sealed VERIFIED; its receipt is there and could not be read";
  if (!receipt || typeof receipt["verdict"] !== "string" || receipt["verdict"] === "") return null;
  const f = displayFactsOf([], receipt, "NOT_PROVEN");
  return f.verdict === "VERIFIED" ? "" : f.reread ?? `sealed VERIFIED; its receipt says ${f.verdict}`;
}
/** THE one place a stored label is lowered: the row of a run sealed VERIFIED whose receipt no longer reads so says NOT_PROVEN. It is done in the row, so a list, a
 *  filter, a count or a plain SQL query gives the same word without knowing of it. It never raises a label, and the run's log and receipt stay as they are. */
export const underReceipt = <T extends Sealed>(row: T, reread: string | null): T & { reread: string | null } =>
  !saysVerified(row) ? { ...row, reread: null } : { ...row, verdict: reread ? "NOT_PROVEN" : row.verdict, reread };

/** The runs-projection row for one run's events, without the ingest-owned conflict flag. The one event-to-row mapping: rebuildRun stores it and `loki stats --outcomes` reads local runs through it.
 *  receiptOf: the run's receipt.json where the caller can reach it; asked only for a run sealed VERIFIED. keys: the Hub passes hubKeys(db). */
export function projectRun(evs: EventEnvelope[], sourceId: string, runId: string, receiptOf: () => ReceiptRead = () => null, keys: KeyResolver = pubkeysFromEnv()) {
  const sealed = sealedPrefix(evs); // the verdict comes from the authenticated prefix; lines after the sealing line are unauthenticated
  const f = fold(sealed);
  const integ = verifyRunIntegrity(evs, { pubkeyFor: keys }); // EL-FC08b: tampered is the supervisor flag OR any ingest-side integrity failure
  const tampered = f.run.tampered || integ.tampered;
  const pc = partialCost(evs, tampered);
  const sd = f.run.started?.data ?? {};
  // A question that was answered, or a stop that a person continued, is not the run's end: it works again until it ends once more (integrity.ts endOf keeps the prefix open for it).
  const end = sealed.findLastIndex((e) => e.type === "run.resumed") > sealed.findLastIndex((e) => e.type === "run.completed") ? null : f.run.completed;
  const done = end?.data ?? {};
  const pr = sealed.find((e) => e.type === "pr.opened")?.data; // a line added after the run's end names no pull request
  // The finished run's dollar total is the one the supervisor wrote on run.completed (runCostUsd with the repo's .loki: the stage sessions plus this
  // run's child sessions, the reviewer among them, from .loki/metrics/child-sessions.jsonl). The events alone hold only the stage sessions, and this
  // server cannot read the repo's ledger, so a finished run reads the recorded total and a live run the events. A tampered log keeps the old reading.
  // A recorded total of null means a session had no price: the stage sessions' sum is not the run's total.
  const doneUsd = !tampered && typeof done.cost_usd === "number" && Number.isFinite(done.cost_usd) && done.cost_usd >= 0 ? done.cost_usd : null;
  const row = {
    sourceId, runId,
    originRepo: str(sd.origin_repo), originHost: tampered ? null : recordedOriginHost(f.run.started),
    issueRef: str(sd.issue_ref), taskSource: str(sd.task_source),
    provider: str(sd.provider), model: str(sd.model), groupId: str(sd.group_id), unitId: str(sd.unit_id),
    startedAt: f.run.started?.ts ?? evs[0]?.ts ?? null, endedAt: end?.ts ?? null,
    verdict: end ? f.run.verdict : null,
    prUrl: str(done.pr_url) ?? str(pr?.url), prDraft: typeof pr?.draft === "boolean" ? Number(pr.draft) : null,
    costUsd: doneUsd ?? (!tampered && done.cost_usd === null ? null : f.cost.usd), partialUsd: doneUsd !== null ? Math.max(pc.usd, doneUsd) : pc.usd, measuredSessions: pc.measured, totalSessions: pc.total, tokenSessions: tampered ? null : evs.filter((e) => e.type === "cost" && typeof e.data.input_tokens === "number").length,
    // L002: input_tokens is uncached input only; cache reads and cache writes have their own columns
    inputTokens: f.cost.inputTokens, outputTokens: f.cost.outputTokens, cacheReadTokens: f.cost.cacheReadTokens, cacheCreationTokens: f.cost.cacheCreationTokens,
    fixRounds: sealed.filter((e) => e.type === "fix.round").length, escalations: sealed.filter((e) => ESCALATION_EVENTS.has(e.type)).length, size: sizeOf(sealed),
    wallS: typeof done.wall_s === "number" ? done.wall_s : null,
    lastSeq: f.lastSeq, lastEventAt: evs[evs.length - 1]?.ts ?? null, tampered: Number(tampered),
    attested: Number(integ.attested), sigChecked: Number(integ.sig_checked), integrityKeyFp: keys.fingerprint ?? "", integrityReasons: JSON.stringify(integ.reasons),
    // A run that recorded a change id of its own keeps it; one that recorded none, or only its own run id, takes its issue's id (engine10/events.ts changeIdFor,
    // the id every newer run records), so every attempt at one issue is one Change whatever Loki wrote the older rows. A task with no issue is a Change of its own.
    changeId: str(sd.change_id) && str(sd.change_id) !== runId ? str(sd.change_id)! : changeIdFor({ issueRef: str(sd.issue_ref), originRepo: str(sd.origin_repo), runId }),
    ...runnerColumns(sd), // RELEASE C: the runner and who started it, as run.started recorded them
    traceId: /^[0-9a-f]{32}$/.test(String(sd.trace_id ?? "")) ? String(sd.trace_id) : null, goalId: str(sd.goal_id), labelVersion: labelVersionOf(sd), // read once here, so removing old events cannot move a rate
  };
  const read = underReceipt(row, saysVerified(row) ? rereadOf(receiptOf()) : null);
  // a run with a damaged event is never shown as a success, whatever its end line says
  return evs.some((e) => e.data === UNREADABLE) && (SUCCESS_VERDICTS as ReadonlySet<string>).has(read.verdict ?? "") ? { ...read, verdict: "NOT_PROVEN", reread: WHY_UNREADABLE } : read;
}
/** A run's receipt.json from this computer's own files (the folder it ran in, or the copy its record keeps), never a copy a runner sent and never a path an event names. */
const receiptHere = (db: Db, sourceId: string, runId: string): ReceiptRead => {
  const at = runDirFor(db, sourceId, runId);
  if (!at) return null;
  if (at.repoReal === null) {
    const kept = keptRun(sourceId, runId);
    try { if (!kept || realpathSync(kept) !== at.runDir) return null; } catch { return null; }
  }
  return runJsonState(at.runDir, "receipt.json");
};
/** RELEASE C: the runner columns of a run from its run.started data (e10ext/runner_report.ts recordedRunner); every field checked and capped, null when
 *  absent or malformed, so an older Loki's run reads all null and a hand-edited log cannot put an invalid id in the column. */
const RUNNER_ID_RE = /^rn_[A-Za-z0-9_-]{16,40}(\.(queue|ci))?$/, WHERE_KINDS = new Set(["machine", "container", "pod", "ci"]);
const oneOf = (list: readonly string[], v: unknown): string | null => (typeof v === "string" && list.includes(v) ? v : null);
const capText = (v: unknown, n: number): string | null => (typeof v === "string" && v.trim() ? v.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, n) : null);
export function runnerColumns(sd: Record<string, unknown>): { runnerId: string | null; runnerName: string | null; runnerWhere: string | null; runnerPool: string | null; lokiVersion: string | null; actor: string | null; startedBy: string | null; session: string | null; trigger: string | null; loginKind: string | null } {
  const r = (sd.runner && typeof sd.runner === "object" && !Array.isArray(sd.runner) ? sd.runner : {}) as Record<string, unknown>, id = typeof r.id === "string" && RUNNER_ID_RE.test(r.id) ? r.id : null;
  return { runnerId: id, runnerName: id ? capText(r.name, 80) : null, runnerWhere: id && typeof r.where === "string" && WHERE_KINDS.has(r.where) ? r.where : null, runnerPool: id ? capText(r.pool, 80) : null,
    lokiVersion: typeof r.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(r.version) ? r.version : null, actor: capText(sd.actor, 80), startedBy: capText(sd.started_by, 80),
    session: oneOf(SESSIONS, sd.session), trigger: typeof sd.trigger === "string" && /^(hub|queue|ci|cli|github:[a-z_]{1,40})$/.test(sd.trigger) ? sd.trigger : null, loginKind: oneOf(LOGIN_KINDS, sd.login_kind) };
}

/** What built a run, as its statement names it: adapter, adapter version, model, endpoint, isolation tier and label version. Read from the run's own
 *  run.started and run.completed data (the later line wins), tolerantly: a field may be a string, a number, or (adapter) an object with name and version; any
 *  field an older Loki did not write is null, never guessed. Display only. */
export interface StatementFacts { adapter: string | null; adapter_version: string | null; model: string | null; endpoint: string | null; isolation_tier: string | null; label_version: string | null }
const fact = (x: unknown): string | null => {
  const v = typeof x === "number" && Number.isFinite(x) ? String(x) : typeof x === "string" ? x : null;
  return v === null ? null : capText(v, 120);
};
export function statementOf(evs: readonly { type: string; data: Record<string, unknown> }[], model: string | null = null): StatementFacts {
  const rec = (e: { data: Record<string, unknown> } | undefined): Record<string, unknown> => { const s = e?.data?.["statement"]; return s && typeof s === "object" && !Array.isArray(s) ? { ...e!.data, ...(s as Record<string, unknown>) } : e?.data ?? {}; };
  const a = rec(evs.find((e) => e.type === "run.started")), b = rec(evs.findLast((e) => e.type === "run.completed"));
  const pick = (k: string): unknown => b[k] ?? a[k];
  const ad = pick("adapter"), obj = ad && typeof ad === "object" && !Array.isArray(ad) ? (ad as Record<string, unknown>) : null;
  return {
    adapter: fact(obj ? obj["name"] : ad), adapter_version: fact(obj ? obj["version"] ?? pick("adapter_version") : pick("adapter_version")),
    model: fact(pick("model")) ?? model, endpoint: fact(pick("endpoint")), isolation_tier: fact(pick("isolation_tier")), label_version: fact(pick("label_version") ?? pick("label_definition_version")),
  };
}

/** Upserts one run's projection row from its stored events; false when it has none. Returns the change ids its events touch (A1). */
function upsertRun(db: Db, sourceId: string, runId: string, evs: EventEnvelope[] = loadEvents(db, sourceId, runId), tenancy?: "present" | "absent"): string[] | null {
  if (evs.length === 0) return null;
  const had = db.select({ c: runs.changeId, reread: runs.reread, o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).get(), prior = had?.c;
  let projected = projectRun(evs, sourceId, runId, () => receiptHere(db, sourceId, runId), hubKeys(db));
  if (projected.reread === null && had?.reread) projected = underReceipt(projected, had.reread); // the folder is gone since: what was read stays known
  if (tenancy === "absent") {
    if (had || projected.changeId !== runId) throw new Error("Owner-only ingest requires a new standalone run.");
    db.insert(runs).values({ ...projected, orgId: null }).run();
    return [runId];
  }
  const row = { ...projected, orgId: had?.o || (tenancy === "present" ? assignedTenant : tenantOf)(db, projected.originRepo) };
  // conflict is owned by ingest, so it is left out of the update set and survives a rebuild
  db.insert(runs).values(row).onConflictDoUpdate({ target: [runs.sourceId, runs.runId], set: row }).run();
  return [...new Set([row.changeId, ...(prior && prior !== row.changeId ? [prior] : []), ...namedChangeIds(evs)])];
}
/** Rebuilds the runs projection row from stored events with the real fold(), and re-folds every Change it touches in the same transaction (A1).
 *  The only writer of `runs`. A change stream (run id starting CHANGE_STREAM_PREFIX) is not a run: it gets no runs row, only its Changes re-folded. */
export function rebuildRun(db: Db, sourceId: string, runId: string, tenancy?: "present" | "absent"): void {
  const evs = loadEvents(db, sourceId, runId);
  if (evs.length === 0) return;
  const ids = runId.startsWith(CHANGE_STREAM_PREFIX) ? namedChangeIds(evs) : upsertRun(db, sourceId, runId, evs, tenancy) ?? [];
  // With no tenancy mapping there must be exactly one new owner-only Change.
  // Make its insertion atomic with the event and run, including on PostgreSQL.
  if (tenancy === "absent") return rebuildChange(db, runId, "new-owner");
  for (const id of ids) refoldSafely(db, id); // a fold failure never fails ingest or rolls back the events (review M1)
}
/** syncChanges' fill step: the runs row again from its events, without re-folding Changes (the sync folds them all after). */
export const fillRun = (db: Db, sourceId: string, runId: string): boolean => upsertRun(db, sourceId, runId) !== null;

/** Reads the receipt of every run stored as VERIFIED that was not read yet, once: the runs an older Hub stored, and those whose folder this machine did not have
 *  before. A run whose receipt is not here keeps its word and is looked for again at the next start, by one file open. Returns the runs whose label was lowered. */
export function readReceipts(db: Db): { s: string; r: string }[] {
  const lowered: { s: string; r: string }[] = [];
  const open = db.select({ s: runs.sourceId, r: runs.runId, c: runs.changeId, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested }).from(runs)
    .where(and(eq(runs.verdict, "VERIFIED"), eq(runs.tampered, 0), eq(runs.attested, 1), sql`${runs.reread} is null`)).all();
  for (const x of open) {
    const read = rereadOf(receiptHere(db, x.s, x.r));
    if (read === null) continue;
    const { verdict, reread } = underReceipt({ verdict: x.verdict, tampered: x.tampered, attested: x.attested }, read);
    db.update(runs).set({ verdict, reread }).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).run();
    if (!reread) continue;
    refoldSafely(db, x.c ?? x.r);
    lowered.push({ s: x.s, r: x.r });
  }
  return lowered;
}

const reasonsOf = (j: string | null): string[] => { try { const x = JSON.parse(j ?? "[]"); return Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []; } catch { return []; } };

const wordOf = (r: typeof runs.$inferSelect) => {
  const read = readResult({ verdict: r.verdict, tampered: r.tampered, attested: r.attested, sig_checked: r.sigChecked, reread: r.reread });
  return { effective_verdict: read.word, lowered: read.lowered };
};
export const parseRun = (r: typeof runs.$inferSelect) => ({
  source_id: r.sourceId, run_id: r.runId, origin_repo: r.originRepo, issue_ref: r.issueRef, task_source: r.taskSource,
  group_id: r.groupId, unit_id: r.unitId, provider: r.provider, model: r.model, started_at: r.startedAt, ended_at: r.endedAt, verdict: r.verdict === null ? null : currentLabel(r.verdict),
  pr_url: r.prUrl, pr_draft: r.prDraft === null ? null : r.prDraft === 1,
  cost_usd: r.costUsd, partial_usd: r.partialUsd, measured_sessions: r.measuredSessions, total_sessions: r.totalSessions, token_sessions: r.tokenSessions,
  input_tokens: r.inputTokens, output_tokens: r.outputTokens, cache_read_tokens: r.cacheReadTokens, cache_creation_tokens: r.cacheCreationTokens,
  cache_read_share: cacheReadShare(r), fix_rounds: r.fixRounds, escalations: r.escalations, size: r.size, wall_s: r.wallS, last_seq: r.lastSeq,
  last_event_at: r.lastEventAt, tampered: r.tampered === 1, conflict: r.conflict === 1,
  attested: r.attested === 1, sig_checked: r.sigChecked === 1, integrity_reasons: reasonsOf(r.integrityReasons),
  ...wordOf(r),
  status: r.endedAt ? "completed" : "running", elapsed_s: elapsedS(r),
  change_id: r.changeId ?? r.runId, // A1: the Change this run belongs to (GET /v1/changes/:id)
  // RELEASE C: which runner ran it and who started it, as run.started recorded them (null on an older Loki's run)
  runner: r.runnerId ? { id: r.runnerId, name: r.runnerName, where: r.runnerWhere, pool: r.runnerPool, version: r.lokiVersion } : null, actor: r.actor, started_by: r.startedBy, session: r.session, trigger: r.trigger, login_kind: r.loginKind,
});
/** RELEASE C: the run list filters a person picks in the Hub (runner, actor, model, since), as one where clause. A runner matches the run its run.started
 *  recorded or a live report claimed; this Hub's own machine (localId) also matches its checkouts' runs that carry no identity, as GET /v1/runners
 *  attributes them. Undefined when no filter is set. */
export interface RunFilter { runner?: string; actor?: string; model?: string; since?: string; localId?: string | null; /** /v1/runs only: rows keep their holds */ full?: boolean }
/** The RunFilter of a request's query: each value at most 200 characters (longer is ignored), since an ISO date; the local id read only when a runner is asked for. */
export function runFilterQuery(q: Record<string, string | undefined>): RunFilter {
  const v = (k: string): string | undefined => { const x = (q[k] ?? "").trim(); return x && x.length <= 200 ? x : undefined; };
  const since = v("since"), runner = v("runner");
  return { ...(q["full"] === "1" ? { full: true } : {}), ...(runner ? { runner, localId: readRunnerBaseId(process.env) } : {}), ...(v("actor") ? { actor: v("actor") } : {}), ...(v("model") ? { model: v("model") } : {}), ...(since && Number.isFinite(Date.parse(since)) ? { since: new Date(since).toISOString() } : {}) };
}
/** A time bound in the form stored times have (UTC, ISO), since they are compared as text. What does not parse stays as it was. */
export const utcText = (t: string): string => (Number.isFinite(Date.parse(t)) ? new Date(t).toISOString() : t);
/** HUB FILTERS R2: the runs a filter keeps, as "source\0run" keys, for a route that filters rows in memory (stats, outcomes, causes); null when no
 *  filter is set (keep every row). The same rule as the run and work lists (runFilterSql), so every view filters a runner or a person the same way. */
export function runKeysMatching(db: Db, f: RunFilter): Set<string> | null {
  const w = runFilterSql(f); if (!w) return null;
  return new Set(db.select({ s: runs.sourceId, r: runs.runId }).from(runs).where(w).all().map((x) => `${x.s}\0${x.r}`));
}
export function runFilterSql(f: RunFilter) {
  const id = f.runner?.trim();
  const byRunner = id ? sql`(${runs.runnerId} = ${id} or exists (select 1 from runner_runs rr where rr.source_id = ${runs.sourceId} and rr.run_id = ${runs.runId} and rr.runner_id = ${id})${f.localId && f.localId === id
    ? sql` or (${runs.runnerId} is null and not exists (select 1 from runner_runs rr2 where rr2.source_id = ${runs.sourceId} and rr2.run_id = ${runs.runId}) and exists (select 1 from local_repos l where l.source_id = ${runs.sourceId}))` : sql``})` : undefined;
  return and(byRunner, f.actor ? eq(runs.actor, f.actor) : undefined, f.model ? eq(runs.model, f.model) : undefined, f.since ? gte(runs.startedAt, f.since) : undefined);
}
/** The intake stage.completed data of a run; undefined when intake has not completed. */
const intakeData = (db: Db, sourceId: string, runId: string): Record<string, unknown> | undefined =>
  db.select({ data: events.data }).from(events).where(and(eq(events.sourceId, sourceId), eq(events.runId, runId), eq(events.type, "stage.completed"), eq(events.stage, "intake"))).orderBy(asc(events.seq)).limit(1).get()?.data as Record<string, unknown> | undefined;
/** The task title the intake stage recorded (its `title`, else the first line of `task`), cut at a word to 140 characters, for list rows of runs
 *  that have no issue ref. Null when intake has not completed. GET /v1/work reads the intake data of a page in one query. */
export function titleOf(d: Record<string, unknown> | undefined | null): string | null {
  if (d?.["source"] === "text" && !d?.["title_source"] && typeof d?.["task"] === "string" && d["task"].trim()) return taskTitle(d["task"]); // CLEAN-TITLE: a free-text run from before the model title: its first clause, cut at a word (util/term_width.ts taskTitle)
  const t = fullTitleOf(d);
  if (!t) return null;
  // words a person typed read as one short sentence, cut at a word; the title of an issue or a document is left as it is
  return d?.["source"] === "text" ? firstSentence(t, TITLE_MAX).replace(/(?<!\.)\.$/, "") : clipWords(t, 140);
}
const TITLE_MAX = 80;
/** E1: the uncut title for the work page. Intake before 11.221 cut the title at 72 characters mid-word ("... design and up"): when the task's first line
 *  starts with the recorded title (less any "..." the cut added) and is longer, the first line is the full title. Otherwise the recorded title. */
export function fullTitleOf(d: Record<string, unknown> | undefined | null): string | null {
  const title = str(d?.["title"])?.split("\n")[0]?.trim(), line = str(d?.["task"])?.split("\n")[0]?.trim();
  if (!title) return line || null;
  const stem = title.replace(/\.\.\.$/, "").trimEnd();
  return line && line.length > stem.length && line.startsWith(stem) ? line : title;
}
// A run with no run.completed yet is running: add its live fields (stage, files) from the stored events.
/** #760 F2: the event types the display label reads (hold_labels.ts displayFactsOf). */
export const DISPLAY_TYPES = ["stage.completed", "proof.rerun", "receipt.sealed", "pr.opened", "run.completed", "run.resumed", "log.sealed", "reading.order"];
/** What the display label is read from: the run's lines up to the seal of its end, so a line added afterwards never lifts a label. The advice on an item moves no label. */
const displayFacts = (evs: readonly EventEnvelope[], receipt: Receipt | null = null): ReturnType<typeof displayFactsOf> => ({ ...displayFactsOf(sealedPrefix(evs), receipt, "NOT_PROVEN"), advice: adviceFromEvents(evs) });
/** displayFacts for a stored run. The lines of a run whose label was lowered by its receipt (underReceipt) still say VERIFIED, so what holds it is read from that receipt, or, when it is gone, from what the row kept. */
export function displayFactsFor(db: Db, sourceId: string, runId: string, evs: readonly EventEnvelope[]): ReturnType<typeof displayFactsOf> {
  const f = displayFacts(evs);
  if (f.verdict !== "VERIFIED") return f;
  const why = db.select({ reread: runs.reread }).from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).get()?.reread;
  if (!why) return f;
  const receipt = receiptHere(db, sourceId, runId), read = receipt && receipt !== "unreadable" ? displayFacts(evs, receipt) : f;
  return read.verdict === "VERIFIED" ? { ...f, ...loweredFacts(why) } : read;
}
/** The facts of a lowered run whose receipt can no longer be read. */
export const loweredFacts = (why: string): { verdict: string; reread: string } => ({ verdict: "NOT_PROVEN", reread: why });
/** A record that does not hold keeps saying so: a stop never covers it. */
const STOP_KEEPS = /^(TAMPERED|UNVERIFIED)/;
/** The word of a run that was cancelled, whatever its end line's verdict says (engine10 runEndedOf, the rule the CLI and the run's own lines use). */
export const STOPPED_WORD = "CANCELLED";
/** #760 F2: the display label of a finished run, from its events, and from its receipt where that lowered the label. Only a NOT PROVEN
 *  verdict is looked at: one indexed query per NOT PROVEN row of a page (at most 200 a request, whatever the total). Display only: no filter, bucket or
 *  gate reads it. A failure gives the verdict itself, never an error. */
export function displayFor(db: Db, sourceId: string, runId: string, verdict: string | null, evs?: EventEnvelope[]): { display_label: string | null; display_reason: string | null; holds: { kind: string; raw: string }[] | null } {
  const read = (types: string[]): EventEnvelope[] => db.select().from(events).where(and(eq(events.sourceId, sourceId), eq(events.runId, runId), inArray(events.type, types))).orderBy(asc(events.seq)).all()
    .map((r) => ({ v: 1, seq: r.seq, ts: r.ts, run: r.runId, type: r.type, stage: r.stage, data: r.data }) as EventEnvelope);
  if (verdict !== null && !STOP_KEEPS.test(verdict) && runEndedOf(evs ?? read(["run.completed", "run.resumed"])) === "stopped") return { display_label: STOPPED_WORD, display_reason: null, holds: null };
  if (verdict !== "NOT_PROVEN") return { display_label: verdict, display_reason: null, holds: null };
  try {
    const list = evs ?? read(DISPLAY_TYPES);
    const facts = displayFactsFor(db, sourceId, runId, list), d = displayLabel(facts);
    // Hub: the items that hold the label, read the way the decisions and checks routes read them (holdingItems), so the work list and the run page
    // group and count the same items. Kind and raw line only (the raw line capped), the list needs nothing else.
    const sealed = sealedPrefix(list).findLast((e) => e.type === "receipt.sealed")?.data as Record<string, unknown> | undefined;
    const plain = facts.notProven.map((l) => plainHold(l, { verdict: "NOT_PROVEN", heldByKinds: heldByKindsOf(sealed) }));
    return { display_label: d.label, display_reason: d.reason, holds: holdingItems(plain, d.items).map((i) => ({ kind: i.kind, raw: i.raw.slice(0, 400) })) };
  } catch (e) { process.stderr.write(`control-plane: display label for ${runId} not computed: ${(e as Error).message}\n`); return { display_label: verdict, display_reason: null, holds: null }; }
}
/** The held_by kinds a receipt.sealed (or run.completed) event names. */
export const heldByKindsOf = (d: Record<string, unknown> | undefined | null): string[] => (Array.isArray(d?.["held_by"]) ? (d!["held_by"] as unknown[]) : []).map((h) => String((h as { kind?: unknown } | null)?.kind ?? ""));
/** The id of a holding item: the first 16 hex of the sha256 of its raw receipt line (what the decisions table keys on). */
export { holdItemId }; // one definition in hold_labels.ts, shared with `loki answer --accept`
/** An item as it stands by itself on a page: a capital first, and a stop at the end of more than one sentence. */
const asSentence = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?] /.test(t) && !/[.!?]$/.test(t) ? "." : ""}`;
export interface HoldingItem { id: string; kind: string; plain: string; file: string | null; raw: string; advice?: ItemAdvice /* JUDGE: the end-of-run advice {next, can_another_run_help, why} the display label carries for this line, display only */ }
/** The items that hold a finished run's label: every plain line whose holds is "yes", then the display label's own items (what "N items to check" and
 *  "N items left to finish" count), each raw line once. One reader for GET /v1/work, the checks route and the decisions routes, so they cannot
 *  disagree. A line no rule knows (holds "unknown") that the display label does not hold, such as "PR not opened: ...", is not an item. */
export function holdingItems(plain: readonly PlainHold[], dlItems: readonly DisplayItem[]): HoldingItem[] {
  const items: HoldingItem[] = [], seen = new Set<string>();
  const fileOf = (raw: string): string | null => dlItems.find((i) => i.raw === raw)?.file ?? null, adviceOf = (raw: string): { advice?: ItemAdvice } => { const a = dlItems.find((i) => i.raw === raw && i.advice)?.advice; return a ? { advice: a } : {}; };
  for (const p of plain) if (p.holds === "yes" && !seen.has(p.raw)) { seen.add(p.raw); items.push({ id: holdItemId(p.raw), kind: p.kind, plain: p.plain, file: fileOf(p.raw), raw: p.raw, ...adviceOf(p.raw) }); }
  for (const i of dlItems) if (!seen.has(i.raw)) { seen.add(i.raw); items.push({ id: holdItemId(i.raw), kind: i.kind, plain: asSentence(i.what), file: i.file, raw: i.raw, ...(i.advice ? { advice: i.advice } : {}) }); }
  return items;
}
const withLive = (db: Db, r: typeof runs.$inferSelect, stat = diffStatFor) => {
  const intake = intakeData(db, r.sourceId, r.runId), full = fullTitleOf(intake), title = titleOf(intake);
  // Whether the pull request is a draft is what GitHub said when the Hub last read it; the run's own copy (as the pr step opened it) is only the answer until then.
  // pr_state is what the run's page says about its pull request; null until GitHub was read, so no page asks another route (which only this machine may) for it.
  const read = r.prUrl ? db.select().from(prState).where(eq(prState.prUrl, r.prUrl)).get() : undefined;
  const p = { ...parseRun(r), ...(read?.draft === null || read === undefined ? {} : { pr_draft: read.draft === 1 }), pr_state: read ? { state: read.state, merged_at: read.mergedAt, checked_at: read.checkedAt } : null, title, ...(full && full !== title && intake?.["source"] !== "text" ? { title_full: full } : {}) }; // CLEAN-TITLE: a text run's heading is its title; the request itself is under it (runDetail asked)
  // A finished run's events carry no diff; its receipt's base and head give one (git numstat, null when unmeasurable).
  const said = r.endedAt ? displayFor(db, r.sourceId, r.runId, p.effective_verdict ?? null) : null;
  return said ? { ...p, ...(said.display_label === STOPPED_WORD ? { effective_verdict: STOPPED_WORD } : {}), current_stage: null, files_touched: [] as string[], diff_stat: stat(db, r.sourceId, r.runId), ...said } : { ...p, ...liveInfo(loadEvents(db, r.sourceId, r.runId)), diff_stat: null, display_label: null, display_reason: null, holds: null };
};

/** Live view of one run from its events so far: current stage, files touched. Elapsed is computed per request. */
export function liveInfo(evs: EventEnvelope[]) {
  const open: string[] = [];
  for (const e of evs) {
    if (e.stage === null || !e.type.startsWith("stage.")) continue;
    const i = open.indexOf(e.stage);
    if (e.type === "stage.started") { if (i < 0) open.push(e.stage); } else if (i >= 0) open.splice(i, 1);
  }
  const lastStage = [...evs].reverse().find((e) => e.stage !== null && e.type.startsWith("stage."))?.stage ?? null;
  const files = new Set<string>();
  for (const e of evs) for (const k of ["changed_files", "files"]) {
    const v = e.data[k];
    if (Array.isArray(v)) for (const f of v) if (typeof f === "string") files.add(f);
  }
  return { current_stage: open[open.length - 1] ?? lastStage, files_touched: [...files] };
}

const elapsedS = (r: typeof runs.$inferSelect): number | null => {
  if (!r.startedAt) return null;
  const end = r.endedAt ? Date.parse(r.endedAt) : Date.now();
  return Math.max(0, (end - Date.parse(r.startedAt)) / 1000);
};

/** FC-08: filters match the DISPLAY verdict. Plain VERIFIED (and ALREADY_SATISFIED) lists only attested, signature-checked runs; "<verdict> (signature not checked)" the attested
 *  rest; UNVERIFIED every non-tampered run that is not attested. */
const SIG_SUFFIX = " (signature not checked)";
const verdictFilter = (v: string | undefined) => {
  if (!v) return undefined;
  if (v === "TAMPERED") return eq(runs.tampered, 1);
  if (v === "UNVERIFIED") return and(eq(runs.tampered, 0), sql`${runs.verdict} is not null`, sql`coalesce(${runs.attested}, 0) != 1`);
  if (SUCCESS_VERDICTS.has(v)) return and(eq(runs.verdict, v), eq(runs.tampered, 0), eq(runs.attested, 1), eq(runs.sigChecked, 1));
  if (v.endsWith(SIG_SUFFIX) && SUCCESS_VERDICTS.has(v.slice(0, -SIG_SUFFIX.length))) return and(eq(runs.verdict, v.slice(0, -SIG_SUFFIX.length)), eq(runs.tampered, 0), eq(runs.attested, 1), sql`coalesce(${runs.sigChecked}, 0) != 1`);
  const words = [v, ...Object.entries(RETIRED_LABELS).filter(([, now]) => now === v).map(([old]) => old)]; // a run an older Loki sent is stored under its own word
  return and(inArray(runs.verdict, words), eq(runs.tampered, 0), eq(runs.attested, 1));
};

const RECOMPUTE_CHUNK = 200;
/** Boot-time recompute. Rows are re-judged when their integrity was never evaluated (attested IS NULL) or was evaluated under a different key set (stored fingerprint differs).
 *  Chunked, one transaction per chunk. A row whose events are gone is marked unattested with a reason and the current fingerprint, so it is not retried on every boot. */
export function recomputeLegacy(db: Db): number {
  let n = 0;
  for (;;) {
    const fp = hubKeys(db).fingerprint ?? ""; // read for each chunk: a key trusted or revoked by another process meanwhile changes what a rebuilt row is stamped with
    const rows = db.select({ s: runs.sourceId, r: runs.runId }).from(runs).where(sql`${runs.attested} is null or ${runs.integrityKeyFp} is not ${fp}`).limit(RECOMPUTE_CHUNK).all();
    if (rows.length === 0) return n;
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      for (const x of rows) {
        if (loadEvents(t, x.s, x.r).length === 0) {
          t.update(runs).set({ attested: 0, sigChecked: 0, integrityKeyFp: fp, integrityReasons: JSON.stringify(["stored events are missing; integrity cannot be evaluated"]) }).where(and(eq(runs.sourceId, x.s), eq(runs.runId, x.r))).run();
        } else rebuildRun(t, x.s, x.r);
      }
    });
    n += rows.length;
  }
}

export interface ListQuery extends Omit<RunFilter, "since"> { verdict?: string; repo?: string; since?: string; until?: string; group_id?: string; limit?: number; cursor?: string;
  /** Tenancy: only runs the caller may read. Absent: no filter (the owner). */
  view?: View }

export function listRuns(db: Db, q: ListQuery) {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const offset = Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0); // ponytail: cursor is an opaque offset, keyset when write rate makes pages shift
  const where = and(
    verdictFilter(q.verdict),
    q.repo ? eq(runs.originRepo, q.repo) : undefined,
    q.group_id ? eq(runs.groupId, q.group_id) : undefined,
    q.since ? gte(runs.startedAt, utcText(q.since)) : undefined,
    q.until ? lt(runs.startedAt, utcText(q.until)) : undefined,
    q.view ? within(q.view, runs.orgId, runs.originRepo) : undefined,
    runFilterSql({ runner: q.runner, actor: q.actor, model: q.model, localId: q.localId }),
    readableRuns(db.$client, runs.sourceId, runs.runId),
  );
  const total = db.select({ n: sql<number>`count(*)` }).from(runs).where(where).get()?.n ?? 0;
  const rows = db.select().from(runs).where(where).orderBy(desc(runs.startedAt), asc(runs.runId)).limit(limit).offset(offset).all();
  // a list row carries no holds: they are a third of the answer and only the pages of one run read them (?full=1 gives them)
  const shown = rows.map((r) => withLive(db, r, diffStatSoon));
  return { runs: q.full ? shown : shown.map(({ holds: _holds, ...x }) => x), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null };
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\[\d{1,3}(?:;\d{1,3})*m/g;
const oneLine = (s: string, max: number) => s.replace(ANSI, "").replace(/[\x00-\x1f\x7f\s]+/g, " ").trim().slice(0, max);
// FC-19: Loki's own stage rules talked the model into a false spec conflict. The engine records no version or classifier, so this reads the model's own words.
const OWN_RULES = /\bstage rules\b|\bstage-rules\b/i;

/** The terminal stop reason as one ANSI-free sentence, from the run's own end (never from verify output); null when the run did not stop short. */
export function stopReason(evs: EventEnvelope[], verdict: string | null): { reason: string | null; ownRules: boolean } {
  if (verdict === "SPEC_CONFLICT") {
    const why = conflictReasonOf(evs);
    const text = typeof why === "string" ? oneLine(why, 4000) : "";
    const first = text.split(/(?<=[.!?])\s+(?=[A-Z])/)[0] ?? "";
    const reason = `The run stopped on a spec conflict: ${first ? first.slice(0, 240) : "the task and the repository disagree"}`;
    return { reason: /[.!?]$/.test(reason) ? reason : `${reason}.`, ownRules: OWN_RULES.test(text) };
  }
  if (verdict === "FAILED") {
    const failed = [...evs].reverse().find((e) => e.type === "stage.failed");
    const why = typeof failed?.data?.reason === "string" ? oneLine(failed.data.reason as string, 240) : "";
    if (failed && failed.stage) return { reason: `The run failed in the ${failed.stage} stage${why ? `: ${why}` : ""}.`, ownRules: false };
    const bad = evs.filter((e) => e.type === "test.result" && (e.data as Record<string, unknown>).result === "fail").length;
    return { reason: bad ? `The run failed: ${bad} check${bad === 1 ? "" : "s"} did not pass.` : "The run failed and did not record a reason.", ownRules: false };
  }
  return { reason: null, ownRules: false };
}

/** Summary row plus the folded detail: stage timeline, receipt, not_proven. Null when the run is unknown. */
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
/** The receipt line seal writes when the pull request was not opened ("PR not opened: <why>"). Not an item that holds the label: a delivery fact. */
export const PR_NOT_OPENED = "PR not opened: ";
const GITHUB_PR = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,9}$/;
/** Hub delivery: the branch the work is on (run.started data.branch), why no pull request was opened (the receipt's PR not opened line, prefix
 *  dropped), the command that publishes the run (PUBLISH_ARGV, the one place it is spelled), and the pull request a later publish opened:
 *  `loki start --resume` writes published-pr.json in the run directory and never appends to the signed log, so the run's own pr_url stays null and
 *  pr_url here is that record's link: a github.com pull request URL, or one `mine` accepts for the run's checkout. Nothing here is guessed: absent is null. */
export function deliveryOf(evs: readonly EventEnvelope[], notProven: readonly string[], runId: string, prUrl: string | null, published: Record<string, unknown> | null = null, mine?: (url: string) => boolean) {
  const b = str(evs.find((e) => e.type === "run.started")?.data?.["branch"]);
  const line = notProven.find((l) => l.startsWith(PR_NOT_OPENED));
  const pub = published && published["run_id"] === runId && typeof published["url"] === "string" && (GITHUB_PR.test(published["url"] as string) || mine?.(published["url"] as string) === true) ? { url: published["url"] as string, draft: published["draft"] === true, at: str(published["at"]) } : null;
  return { branch: b && BRANCH_NAME.test(b) && !b.includes("..") ? b : null, pr_url: prUrl ?? pub?.url ?? null, published: pub, not_opened: line ? line.slice(PR_NOT_OPENED.length).trim().slice(0, 1000) || null : null, publish_command: PUBLISH_ARGV("loki", runId).join(" ") };
}

/** deliveryOf for a stored run: a pull request opened after the run ended is read from the record the publish wrote in the run's folder. */
export function deliveryIn(db: Db, sourceId: string, runId: string, prUrl: string | null, evs: readonly EventEnvelope[] = [], notProven: readonly string[] = [], where: typeof runDirFor = runDirFor): ReturnType<typeof deliveryOf> {
  const loc = prUrl ? null : where(db, sourceId, runId), published = loc ? readRunJson(loc.runDir, "published-pr.json") : null;
  return deliveryOf(evs, notProven, runId, prUrl, published, (u) => changeAt((loc?.repoReal && readOriginUrl(loc.repoReal)) || "", u) !== null);
}
/** The intake event's continued_from.continues (the attempt this run continues, its met lines and findings), or null. Only that object is passed
 *  on, with its numbers and ids as recorded; the UI (lib/model.ts continuesOf) validates each field. */
export function continuedFrom(intake: Record<string, unknown> | undefined | null): { continues: Record<string, unknown> } | null {
  const cf = intake?.["continued_from"], c = cf && typeof cf === "object" && !Array.isArray(cf) ? (cf as Record<string, unknown>)["continues"] : null;
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const o = c as Record<string, unknown>, pick: Record<string, unknown> = {};
  for (const k of ["run_id", "lines_met", "lines_total", "findings", "fix_run", "proof_reused"]) if (k in o) pick[k] = o[k];
  return { continues: pick };
}
/** RELEASE B: the promise list the plan stage recorded (engine10/stages/plan.ts understandFor), from the plan stage event (data.promise, or data.promise_none
 *  with the reason), else the judge event of a plan stage that was cut: "understand" (RELEASE A: the stated lines the understand call read in a request
 *  with no list of its own) or "intake-promise" (a run recorded before RELEASE A). Lines are text and a check kind; null when nothing was recorded. */
const PROMISE_CHECKS = new Set(["test", "command", "read", "none", "unclassified"]);
export function promiseView(evs: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[]): { source: string; lines: { line: string; check: string }[] } | { none: string } | null {
  const pe = evs.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped" || e.type === "stage.failed") && e.stage === "plan")?.data;
  const raw = (pe?.promise as { source?: unknown; lines?: unknown } | undefined) ?? (() => { const j = evs.findLast((e) => e.type === "judge" && (e.data["key"] === "understand" || e.data["key"] === "intake-promise") && Array.isArray(e.data["promise"]))?.data["promise"]; return Array.isArray(j) ? { source: "judge", lines: j } : undefined; })();
  const lines = Array.isArray(raw?.lines) ? (raw!.lines as { line?: unknown; check?: unknown }[]).filter((l) => typeof l?.line === "string" && l.line.trim() !== "").map((l) => ({ line: String(l.line).slice(0, 300), check: PROMISE_CHECKS.has(String(l.check)) ? String(l.check) : "unclassified" })).slice(0, 10) : [];
  if (lines.length) return { source: raw?.source === "plan" ? "plan" : "judge", lines };
  return typeof pe?.promise_none === "string" && pe.promise_none ? { none: pe.promise_none.slice(0, 300) } : null;
}
/** How the plan stage's understand call read the request (data.understand.reading), in plain words. Outside text: redacted, clipped, shown as text only. Null when the run recorded none. */
export function readingView(evs: Parameters<typeof promiseView>[0]): { lines: string[] } | null {
  const u = evs.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped" || e.type === "stage.failed") && e.stage === "plan")?.data["understand"];
  const raw = (u as { reading?: unknown } | null | undefined)?.reading;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  try {
    const lines = readingLines(raw as TaskReading).filter((l: string) => typeof l === "string" && l.trim() !== "").map((l: string) => redactSecrets(l).slice(0, 300));
    return lines.length ? { lines } : null;
  } catch { return null; }
}
/** What a change reaches, from the newest estate.reach event, or else the counts the plan stage read before the build (data.estate).
 *  Display only. Outside text is redacted and clipped. A row of another shape is counted in left_out, never shown; a count that is not one stays null.
 *  Null when the run has neither. */
export function reachView(evs: Parameters<typeof promiseView>[0]) {
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const n = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const d = obj(evs.findLast((e) => e.type === "estate.reach")?.data);
  if (!d) {
    const p = obj(evs.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped" || e.type === "stage.failed") && e.stage === "plan")?.data["estate"]);
    return p ? { before_build: { systems: n(p["systems"]), touched: n(p["touched"]), dependents: n(p["dependents"]), unread: n(p["unread"]) } } : null;
  }
  let left_out = 0;
  const text = (v: unknown): string | null => (typeof v === "string" ? redactSecrets(v).slice(0, 300) : null);
  const rows = <T>(v: unknown, row: (x: unknown) => T | null): T[] => {
    if (!Array.isArray(v)) { left_out++; return []; }
    return v.flatMap((x) => { const r = row(x); if (r === null) { left_out++; return []; } return [r]; });
  };
  /** The named fields as redacted text, with the line number; null when one of them is not text. */
  const shaped = <K extends string>(x: unknown, keys: readonly K[]): (Record<K, string> & { line: number | null; raw: Record<string, unknown> }) | null => {
    const r = obj(x);
    if (!r) return null;
    const out = {} as Record<K, string>;
    for (const k of keys) { const t = text(r[k]); if (t === null) return null; out[k] = t; }
    return { ...out, line: n(r["line"]), raw: r };
  };
  const dependent = (x: unknown) => {
    const r = shaped(x, ["id", "via", "file"]);
    return r && typeof r.raw["certain"] === "boolean" ? { id: r.id, via: r.via, file: r.file, line: r.line, certain: r.raw["certain"] } : null;
  };
  // the producer's words (loki-ts ship/change_reach.ts) as the page says them
  const CHANGES: Record<string, string> = { added: "added", modified: "changed", deleted: "removed" };
  const unit = (x: unknown) => {
    const r = shaped(x, ["system", "id", "kind", "file", "change"]), more = n(r?.raw["more"]);
    if (!r || more === null || !Object.hasOwn(CHANGES, r.change) || !Array.isArray(r.raw["dependents"])) return null;
    return { system: r.system, id: r.id, kind: r.kind, file: r.file, line: r.line, change: CHANGES[r.change]!, dependents: rows(r.raw["dependents"], dependent), more };
  };
  // no list, or a list with no name left in it, is unknown: only a list the run sent empty says nothing was reached
  const named = Array.isArray(d["systems"]) ? rows(d["systems"], text) : null;
  const systems = named && (named.length || !(d["systems"] as unknown[]).length) ? named : null;
  const c = obj(d["counts"]);
  const notRead = (v: unknown) => rows(v, (x) => { const r = shaped(x, ["kind", "file", "why"]); return r && { kind: r.kind, file: r.file, line: r.line, why: r.why }; });
  return {
    systems,
    counts: { units: n(c?.["units"]), dependents: n(c?.["dependents"]), unread: n(c?.["unread"]), elsewhere: n(c?.["elsewhere"]) },
    needs_yes: rows(d["needs_yes"], (x) => { const r = shaped(x, ["why", "what", "detail"]); return r && { why: r.why, what: r.what, detail: r.detail }; }),
    unread: notRead(d["unread"]),
    // unchanged files that were not read, so a use in them is not seen; the event carries the first 40 and counts.elsewhere all
    elsewhere: d["elsewhere"] === undefined ? [] : notRead(d["elsewhere"]),
    removed: rows(d["removed"], text),
    units: rows(d["units"], unit),
    left_out,
  };
}
/** #815: the plan stage's split sentence (engine10/sizing.ts splitSuggestion): the judge read a text task as several pieces of work and the run builds
 *  them as one. Display only; null when the stage recorded none. */
export function splitNoteView(evs: readonly { type: string; stage?: string | null; data: Record<string, unknown> }[]): string | null {
  const n = evs.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped" || e.type === "stage.failed") && e.stage === "plan")?.data["split_note"];
  return typeof n === "string" && n.trim() ? n.slice(0, 300) : null;
}
/** The order to read a change in, from the newest reading.order event (engine10/stages/pr.ts). Display only; a row of another shape is left out, and null when the run recorded none. */
export function readingOrderView(evs: readonly { type: string; data: Record<string, unknown> }[]): { rows: { path: string; added: number; deleted: number; why: string }[]; more: number } | null {
  const d = evs.findLast((e) => e.type === "reading.order")?.data;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  const rows = (Array.isArray(d?.["rows"]) ? (d["rows"] as unknown[]) : []).flatMap((x) => {
    const r = x as { path?: unknown; added?: unknown; deleted?: unknown; why?: unknown } | null;
    return typeof r?.path === "string" && r.path && count(r.added) && count(r.deleted) && typeof r.why === "string" ? [{ path: r.path, added: r.added, deleted: r.deleted, why: r.why }] : [];
  });
  return rows.length ? { rows, more: count(d?.["more"]) ? d["more"] : 0 } : null;
}
/** What moved since the last review, from the newest review.since event (engine10/stages/xreview.ts), how much the newest review read and which open findings nobody touched (the newest review.moved event, engine10/review_since.ts), and how many threads on the pull request the run closed and could not close (the newest pr.findings event). Display only; a list of another shape reads as empty, and null when the run recorded none of them. */
export function reviewSinceView(evs: readonly { type: string; data: Record<string, unknown> }[]): { closed: string[]; open: string[]; new: string[]; settled: number; read: string | null; untouched: string[]; unsettled?: { n: number; why: string } } | null {
  const d = evs.findLast((e) => e.type === "review.since")?.data;
  const moved = evs.findLast((e) => e.type === "review.moved")?.data;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  const threads = evs.findLast((e) => e.type === "pr.findings")?.data, left = (Array.isArray(threads?.["unsettled"]) ? (threads["unsettled"] as unknown[]) : []).flatMap((x) => {
    const row = x as { id?: unknown; why?: unknown } | null;
    return typeof row?.id === "string" && typeof row.why === "string" && row.why.trim() ? [{ id: row.id, why: row.why.slice(0, 300) }] : [];
  });
  const out = { closed: list(d?.["closed"]), open: list(d?.["open"]), new: list(d?.["new"]), settled: list(threads?.["settled"]).length, read: list([moved?.["say"]])[0] ?? null, untouched: list(moved?.["untouched"]), ...(left.length ? { unsettled: { n: new Set(left.map((x) => x.id)).size, why: left[0]!.why } } : {}) };
  return out.closed.length || out.open.length || out.new.length || out.settled || out.unsettled || out.read || out.untouched.length ? out : null;
}
/** What the independent checks of a run on this machine ran and printed, for a person: the owner of this Hub or somebody signed in. An agent's credential, a run's
 *  token and an API token get nothing, because a build session may hold one and must not see it (util/withheld.ts). The file's place is the owner's only. */
function saidToPerson(db: Db, sourceId: string, runId: string): { checks_said?: CheckSaid[] } {
  const a = currentActor(), owner = a?.kind === "owner", loc = owner || a?.kind === "user" ? runDirFor(db, sourceId, runId) : null, said = loc ? checksSaid(loc.runDir) : [];
  return said.length ? { checks_said: said.map((c) => ({ about: c.about, ran: redactSecrets(c.ran), printed: redactSecrets(c.printed), file: owner ? c.file : null })) } : {};
}
/** One sentence on whose key sealed a run. The runner's name is outside text: shown on one line, never run. A claimed key reads as unknown. */
export function signerSay(kid: string | null, keys: readonly RunnerKey[]): string {
  if (kid !== null && hubKeyKind(kid) === "own") return "Sealed with this Hub's own key.";
  const held = keys.filter((k) => k.kid === kid);
  const name = (k: RunnerKey): string => k.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim() || k.id;
  const revoked = held.find((k) => k.state === "revoked");
  if (revoked) return `Sealed on the runner ${name(revoked)}, whose key was revoked.`;
  const trusted = held.find((k) => k.state === "trusted");
  if (trusted) return `Sealed on the runner ${name(trusted)}, whose key this Hub trusts.`;
  return "Sealed with a key this Hub does not know, so the Hub could not check it.";
}
/** signer_say for a run's receipt: nothing for a run sealed with no key, nor for a key only LOKI_CP_RECEIPT_PUBKEYS holds (no sentence is true of it).
 *  The kid is only what the log claims, so a key this Hub holds is named only when its signature was checked and held. */
function signerOf(db: Db, evs: readonly EventEnvelope[], checked: boolean): { signer_say?: string } {
  const kid = str(evs.find((e) => e.type === "log.sealed")?.data["kid"]) ?? str(evs.find((e) => e.type === "receipt.sealed")?.data["kid"]);
  if (kid === null || (!checked && hubKeys(db)(kid))) return {};
  const keys = runnerKeyRows(db);
  if (hubKeyKind(kid) === "listed" && !keys.some((k) => k.kid === kid && k.state !== "claimed")) return {};
  return { signer_say: signerSay(kid, keys) };
}
/** What Loki ran before the label and the one thing that proved the change (the receipt's own verified_by), with the review among what ran. Only from the receipt
 *  this Hub's computer holds, and only when it hashes to the sealed one; no proof is named for a result that does not read proven. */
function verifiedBy(db: Db, r: typeof runs.$inferSelect, sealedSha: string | null): { ran: string[]; proved_by: string | null } | null {
  const receipt = sealedSha ? receiptHere(db, r.sourceId, r.runId) : null;
  if (!receipt || receipt === "unreadable") return null;
  try { if (computeReceiptHash(receipt) !== sealedSha) return null; } catch { return null; }
  const by = receipt["verified_by"] as { ran?: unknown; proved_by?: unknown } | undefined;
  if (!Array.isArray(by?.ran)) return null;
  const word = readResult({ verdict: r.verdict, tampered: r.tampered, attested: r.attested, sig_checked: r.sigChecked, reread: r.reread }).word ?? "";
  return { ran: by.ran.filter((x): x is string => typeof x === "string"), proved_by: /^(VERIFIED|ALREADY_SATISFIED)\b/.test(word) && typeof by.proved_by === "string" ? by.proved_by : null };
}

export function runDetail(db: Db, sourceId: string, runId: string) {
  const r = db.select().from(runs).where(and(eq(runs.sourceId, sourceId), eq(runs.runId, runId))).get();
  if (!r) return null;
  const evs = loadEvents(db, sourceId, runId);
  const stages: { stage: string; started_at: string | null; ended_at: string | null; status: string; reason: string | null }[] = [];
  for (const e of evs) {
    if (e.stage === null || !e.type.startsWith("stage.")) continue;
    let s = stages.find((x) => x.stage === e.stage);
    if (!s) stages.push((s = { stage: e.stage, started_at: null, ended_at: null, status: "started", reason: null }));
    if (e.type === "stage.started") s.started_at = e.ts;
    else {
      s.ended_at = e.ts; s.status = e.type.slice("stage.".length);
      // The engine records why a stage was skipped or failed (stage.skipped data.reason); nothing is invented when it did not.
      const why = (e.data as Record<string, unknown> | null)?.reason;
      s.reason = typeof why === "string" && why ? why : null;
    }
  }
  const f = fold(evs);
  const done = f.run.completed?.data;
  const sealed = sealedPrefix(evs).findLast((e) => e.type === "receipt.sealed")?.data; // a run that went on after an answer sealed again: the last seal is the one that stands
  const textOnly = sealed?.["text_only"] === true;
  const stop = r.verdict === "FAILED" && runEndedOf(evs) === "stopped" ? { reason: "The run was stopped before it finished.", ownRules: false } : stopReason(evs, r.verdict), card = blockedCard(evs, r.verdict);
  const notProven = Array.isArray(done?.not_proven) ? (done.not_proven as string[]).filter((x): x is string => typeof x === "string") : [];
  const heldByKinds = (Array.isArray(sealed?.held_by) ? (sealed!.held_by as unknown[]) : Array.isArray((done as Record<string, unknown> | undefined)?.held_by) ? ((done as Record<string, unknown>).held_by as unknown[]) : []).map((h) => String((h as { kind?: unknown } | null)?.kind ?? ""));
  const lowered = r.reread ? new Set(displayFactsFor(db, sourceId, runId, evs).notProven) : null; // a finding the receipt keeps open is an item of its own, so the old line that told of it holds nothing
  const plainLines = notProven.map((l) => plainHold(l, { verdict: r.verdict, heldByKinds })).map((p): PlainHold => (lowered && !lowered.has(sessionWords(p.raw)) ? { ...p, holds: "no" } : p));
  // The acceptance lines and their state, newest first: the seal's final table, else the last proof run Loki did itself, else the lines as intake read them (all waiting).
  const sealAcc = evs.findLast((e) => e.type === "stage.completed" && e.stage === "seal")?.data as Record<string, unknown> | undefined;
  const proofEv = evs.findLast((e) => e.type === "proof.rerun")?.data as Record<string, unknown> | undefined;
  const intakeAcc = evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data as Record<string, unknown> | undefined;
  const accSource = sealAcc?.issue_acceptance_source ?? (intakeAcc?.spec_sha256 ? "spec" : proofEv?.source);
  const accRows: Record<string, unknown>[] = Array.isArray(sealAcc?.issue_acceptance) ? (sealAcc!.issue_acceptance as Record<string, unknown>[]) : Array.isArray(proofEv?.statuses) ? (proofEv!.statuses as Record<string, unknown>[]) : Array.isArray(intakeAcc?.issue_acceptance) ? (intakeAcc!.issue_acceptance as unknown[]).map((l): Record<string, unknown> => ({ line: String(l), status: "waiting" })) : [];
  const acceptance = accRows.map((x) => ({ line: String(x.line ?? ""), status: x.status === "met" ? "met" : x.status === "unmet" ? "unmet" : "waiting", checks: typeof x.checks === "number" ? x.checks : 0, reason: typeof x.reason === "string" ? x.reason : null }));
  const splitNote = splitNoteView(evs); // #815
  const promise = promiseView(evs); // RELEASE B: a run with no acceptance list of its own: what a model promised before the build, never mixed into acceptance
  const read = readingView(evs), reach = reachView(evs);
  const reading = reach ? { lines: read?.lines ?? [], reach } : read;
  const proof = proofEv ? { round: Number(proofEv.round ?? 1), exit: typeof proofEv.exit === "number" ? proofEv.exit : null, proved: Number(proofEv.proved ?? 0), failed: Number(proofEv.failed ?? 0), seconds: Number(proofEv.seconds ?? 0) } : null;
  return {
    ...withLive(db, r),
    blocked_question: card?.summary ?? null, question: card, // #746: blocked_question (the plain summary) stays for an older UI bundle
    stop_reason: stop.reason,
    ...statementOf(evs, r.model), // adapter, adapter_version, model, endpoint, isolation_tier, label_version as the run's statement names them (null when not recorded)
    own_rules_block: stop.ownRules,
    stages,
    stages_completed: f.completed,
    receipt: sealed ? { sha256: str(sealed.receipt_sha256), signed: sealed.signed === true, verdict: str(sealed.verdict), path: str(sealed.path), ...signerOf(db, evs, r.sigChecked === 1), verified_by: verifiedBy(db, r, str(sealed.receipt_sha256)) } : null,
    not_proven: notProven, not_proven_plain: textOnly ? textOnlyPlain(plainLines) : plainLines, // #746: one plain sentence per line, the raw line kept
    ...saidToPerson(db, sourceId, runId),
    ...(intakeAcc?.["source"] === "text" && typeof intakeAcc["task"] === "string" && intakeAcc["task"].trim() ? { asked: intakeAcc["task"].slice(0, 20_000) } : {}), // CLEAN-TITLE: a free-text run's whole request, shown under its title ("What was asked")
    acceptance, acceptance_source: accSource === "spec" || accSource === "plan" ? accSource : "issue", proof, ...(promise ? { promise } : {}), ...(reading ? { reading } : {}), ...(splitNote ? { split_note: splitNote } : {}),
    ...(() => { const cf = continuedFrom(intakeAcc); return cf ? { continued_from: cf } : {}; })(), // Hub: a continued attempt's carry-over (key only when recorded)
    reading_order: readingOrderView(evs),
    review_since: reviewSinceView(evs),
    merge: mergeFor(db, sourceId, runId), // Hub: does the branch merge into its target (merge-state.json, else the receipt's pr_base), null unknown
    delivery: deliveryIn(db, sourceId, runId, r.prUrl ?? null, evs, notProven),
  };
}
