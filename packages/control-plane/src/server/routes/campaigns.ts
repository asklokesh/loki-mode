// B2 CAMPAIGNS: a named, sealed set of issue items run through the B1 work queue (tables campaigns and campaign_items, migration 0012), and its
// routes under /v1/campaigns. New file: no route or module owned a group of queue items (routes/queue.ts owns single items and is already the
// largest route file; this module calls its enqueue and cancel and adds nothing to queue_items).
// Dark: mounted only on a server started with LOKI_QUEUE=control, with the same guard as /v1/queue; otherwise /v1/campaigns is a 404 and the
// hooks below are never reached (they run only inside the queue's own lease, finish and cancel, which are mounted only with the switch).
// Owner only: every route is declared `machine` in auth.ts ROUTE_SCOPES, so a scoped API token gets 403 before a handler runs.
//
// Resumable by construction: a campaign is rows in the store. The pump (tick) runs inside the queue's own transactions: every lease tops up each
// running campaign to its concurrency, every finish or cancel of a campaign's item records the item's end and tops its campaign up. So killing every
// process and starting workers again continues the campaign, and the pump never runs twice at once (one immediate transaction). A pump that fails
// (the 0012 tables are missing, a bug) rolls back to its own savepoint, prints one stderr line and the queue call goes on exactly as before (rule 2).
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { instructionProblem, redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { currentLabel } from "../../../../../loki-ts/src/engine10/types.ts";
import { recordAction } from "../audit.ts";
import { dbOf } from "../../db/migrate.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import type { RouteCtx } from "./index.ts";
import { cancel, enqueue, hasEndings, normRepo, queueGuard, queueLimits, startRefOk, type QueueLimits, type QueueResult } from "./queue.ts";

export const ITEM_STATES = ["pending", "queued", "done", "failed", "cancelled", "skipped"] as const;
/** Caps on what one client may store: items per campaign, items per POST, open campaigns, running campaigns, concurrency. */
export const CAMPAIGN_CAPS = { maxItems: 5000, maxBatch: 200, maxCampaigns: 1000, maxRunning: 100, maxConcurrency: 100 } as const;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

type Camp = {
  id: string; name: string; kind: string; instruction: string | null; spec_sha256: string; state: string; sealed: number; items_expected: number; concurrency: number; stop_after_failures: number | null;
  max_runs: number | null; pr: number | null; generation: number; stop_reason: string | null; created_at: string; updated_at: string; started_at: string | null; finished_at: string | null;
};
type Item = { campaign_id: string; seq: number; ref: string; repo: string; path: string | null; state: string; queue_item_id: string | null; change_id: string | null; runs: number; last_error: string | null; updated_at: string; finished_at: string | null };

const bad = (error: string, code = "bad_request"): QueueResult => ({ status: 400, body: { error, code } });
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const oneLine = (s: string | null): string | null => (s === null ? null : clip(redactSecrets(s).replace(/\s+/g, " ").trim(), 300));
const campOut = (c: Camp) => ({
  id: c.id, name: c.name, kind: c.kind, instruction: c.instruction, state: c.state, sealed: c.sealed === 1, items_expected: c.items_expected, concurrency: c.concurrency, stop_after_failures: c.stop_after_failures,
  max_runs: c.max_runs, pr: c.pr === null ? null : c.pr === 1, generation: c.generation, stop_reason: c.stop_reason, spec_sha256: c.spec_sha256,
  created_at: c.created_at, updated_at: c.updated_at, started_at: c.started_at, finished_at: c.finished_at,
});
const getCamp = (sqlite: Database, id: string): Camp | null => sqlite.query("select * from campaigns where id = ?").get(id) as Camp | null;
function record(sqlite: Database, at: string, kind: string, id: string, result: string, detail: Record<string, unknown>): void {
  recordAction(sqlite, { ts: at, kind: `campaign.${kind}`, target: id, result, detail: redactSecrets(JSON.stringify(detail)) });
}
const optInt = (v: unknown, lo: number, hi: number): number | null | undefined => (v === undefined || v === null ? null : Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : undefined);

/** The canonical form of a campaign item: owner/repo#N with the repository in lower case and no .git, or null when it is not an issue of a named
 *  repository. The same rule the queue applies to a start item (startRefOk), plus: a bare #N is refused (a campaign has no checkout of its own). */
export function campaignRef(raw: string): { ref: string; repo: string } | null {
  const m = /^([^#\s]+)#([1-9][0-9]{0,9})$/.exec(raw.trim());
  if (!m) return null;
  const repo = normRepo(m[1]!), ref = `${repo}#${m[2]}`;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && startRefOk(ref) && redactSecrets(ref) === ref ? { ref, repo } : null;
}
/** sha256 of the canonical refs, one per line in order (an instruction campaign: the instruction, a NUL, then repo TAB path per line): what the
 *  client computes before it sends the items, and the seal compares. */
export const specSha256 = (refs: readonly string[], instruction: string | null = null): string =>
  createHash("sha256").update(instruction === null ? refs.join("\n") : `${instruction}\u0000${refs.join("\n")}`).digest("hex");

/** A checkout path as stored: absolute, at most 4096 characters, no control characters. The worker checks the directory itself before a run. */
const pathOk = (p: unknown): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 4096 && !/[\x00-\x1f\x7f]/.test(p);
/** The change id of an instruction item: minted once from its campaign and seq, so a pause and resume never make a second Change. */
export const itemChangeId = (campaignId: string, seq: number): string => `chg-${createHash("sha256").update(`${campaignId}:${seq}`).digest("hex").slice(0, 20)}`;

export type CreateIn = { name?: unknown; kind?: unknown; instruction?: unknown; spec_sha256?: unknown; items_expected?: unknown; concurrency?: unknown; stop_after_failures?: unknown; max_runs?: unknown; pr?: unknown };
/** Create a draft campaign, or answer with the one that already has this name and spec (200, existing true): a replayed or concurrent create of
 *  the same campaign makes one row. The same name with another spec is a 409. */
export function createCampaign(sqlite: Database, b: CreateIn, o: { now?: Date } = {}): QueueResult {
  if (typeof b.name !== "string" || !NAME_RE.test(b.name)) return bad("name must be 1 to 64 of A-Z a-z 0-9 . _ - and start with a letter or digit");
  if (typeof b.spec_sha256 !== "string" || !SHA_RE.test(b.spec_sha256)) return bad("spec_sha256 must be the sha256 (64 hex) of the item list");
  const expected = optInt(b.items_expected, 1, CAMPAIGN_CAPS.maxItems);
  if (expected === undefined || expected === null) return bad(`items_expected must be an integer from 1 to ${CAMPAIGN_CAPS.maxItems}`);
  const conc = b.concurrency === undefined ? 2 : optInt(b.concurrency, 1, CAMPAIGN_CAPS.maxConcurrency);
  if (conc === undefined || conc === null) return bad(`concurrency must be an integer from 1 to ${CAMPAIGN_CAPS.maxConcurrency}`);
  const saf = optInt(b.stop_after_failures, 1, CAMPAIGN_CAPS.maxItems);
  if (saf === undefined) return bad(`stop_after_failures must be an integer from 1 to ${CAMPAIGN_CAPS.maxItems}`);
  const maxRuns = optInt(b.max_runs, 1, CAMPAIGN_CAPS.maxItems * 10);
  if (maxRuns === undefined) return bad(`max_runs must be an integer from 1 to ${CAMPAIGN_CAPS.maxItems * 10}`);
  if (b.pr !== undefined && b.pr !== null && typeof b.pr !== "boolean") return bad("pr must be true, false or null");
  const kind = b.kind === undefined ? "issues" : b.kind;
  if (kind !== "issues" && kind !== "instruction") return bad("kind must be issues or instruction");
  if (kind === "instruction") { const why = instructionProblem(b.instruction); if (why) return bad(why, "bad_instruction"); }
  else if (b.instruction !== undefined && b.instruction !== null) return bad("an issues campaign has no instruction");
  const instruction = kind === "instruction" ? (b.instruction as string) : null;
  const now = (o.now ?? new Date()).toISOString(), name = b.name, spec = b.spec_sha256;
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const have = sqlite.query("select * from campaigns where name = ?").get(name) as Camp | null;
    if (have) {
      out = have.spec_sha256 === spec && have.items_expected === expected && have.kind === kind
        ? { status: 200, body: { campaign: campOut(have), existing: true } }
        : { status: 409, body: { error: `a campaign named ${name} already exists with other items`, code: "name_taken", campaign: campOut(have) } };
      return;
    }
    const n = (sqlite.query("select count(*) n from campaigns").get() as { n: number }).n;
    if (n >= CAMPAIGN_CAPS.maxCampaigns) { out = { status: 429, body: { error: `the store holds ${n} campaigns (limit ${CAMPAIGN_CAPS.maxCampaigns})`, code: "campaigns_full" } }; return; }
    const id = `cmp-${randomUUID()}`;
    sqlite.query(`insert into campaigns (id, name, kind, instruction, spec_sha256, state, sealed, items_expected, concurrency, stop_after_failures, max_runs, pr, generation, created_at, updated_at, org_id)
      values (?, ?, ?, ?, ?, 'draft', 0, ?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(id, name, kind, instruction, spec, expected, conc, saf, maxRuns, b.pr === undefined || b.pr === null ? null : b.pr ? 1 : 0, now, now, ownerOrg(dbOf(sqlite)));
    record(sqlite, now, "create", id, "ok", { name, kind, items_expected: expected, concurrency: conc, stop_after_failures: saf, max_runs: maxRuns });
    out = { status: 201, body: { campaign: campOut(getCamp(sqlite, id)!), existing: false } };
  }).immediate();
  return out;
}

/** Store a batch of items (at most 200) of a draft, unsealed campaign. Insert or compare: an item already stored at its seq with the same ref is
 *  a no-op (a replayed batch), another ref there is a 409, and one ref at two places is a 409 that names both. The whole batch or nothing. */
export function addItems(sqlite: Database, id: string, b: { items?: unknown }, o: { now?: Date } = {}): QueueResult {
  if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > CAMPAIGN_CAPS.maxBatch) return bad(`items must be a list of 1 to ${CAMPAIGN_CAPS.maxBatch} {seq, ref}`);
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  return aborting(() => { sqlite.transaction(() => {
    const c = getCamp(sqlite, id);
    if (!c) { out = { status: 404, body: { error: "campaign not found", code: "campaign_not_found" } }; return; }
    const refused: QueueResult = { status: 409, body: { error: `campaign ${c.name} is ${c.sealed ? "sealed" : c.state}; its items cannot change`, code: "campaign_sealed" } };
    // A batch replayed after another client sealed the campaign (two clients resuming one cut create) changes nothing: every item is already stored
    // at its seq with the same ref and path, so it is answered as the no-op it is. Any other item on a sealed campaign is still refused.
    if (c.sealed === 1) {
      const same = (b.items as unknown[]).every((raw) => { const it = raw as { seq?: unknown; ref?: unknown; path?: unknown }; const at = Number.isInteger(it?.seq) ? (sqlite.query("select ref, path from campaign_items where campaign_id = ? and seq = ?").get(id, it.seq as number) as { ref: string; path: string | null } | null) : null; return !!at && at.ref === it.ref && at.path === (it.path ?? null); });
      out = same ? { status: 200, body: { added: 0, stored: c.items_expected, items_expected: c.items_expected } } : refused;
      return;
    }
    if (c.state !== "draft") { out = refused; return; }
    let added = 0;
    for (const raw of b.items as unknown[]) {
      const it = raw as { seq?: unknown; ref?: unknown; path?: unknown };
      if (!Number.isInteger(it?.seq) || (it.seq as number) < 0 || (it.seq as number) >= c.items_expected) throw new Abort(bad(`seq must be an integer from 0 to ${c.items_expected - 1}`));
      const instr = c.kind === "instruction";
      const cr = typeof it.ref !== "string" ? null : instr ? (/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9_.][a-z0-9_.-]*$/.test(it.ref) && !/\/\.\.?$/.test(it.ref) ? { ref: it.ref, repo: it.ref } : null) : campaignRef(it.ref);
      if (!cr || cr.ref !== it.ref) throw new Abort(bad(`item ${String(it.seq)}: ref must be ${instr ? "a repository, owner/repo in lower case" : "an issue of a named repository in canonical form (owner/repo#N, lower-case repository)"}: ${clip(String(it.ref), 120)}`, "bad_ref"));
      if (instr ? !pathOk(it.path) : it.path !== undefined && it.path !== null) throw new Abort(bad(instr ? `item ${String(it.seq)}: path must be the absolute path of its checkout` : "an issue item has no path", "bad_path"));
      const seq = it.seq as number, path = instr ? (it.path as string) : null;
      const at = sqlite.query("select ref, path from campaign_items where campaign_id = ? and seq = ?").get(id, seq) as { ref: string; path: string | null } | null;
      if (at) { if (at.ref !== cr.ref || at.path !== path) throw new Abort({ status: 409, body: { error: `item ${seq} is already ${at.ref}${at.path ? ` at ${at.path}` : ""}, not ${cr.ref}${path ? ` at ${path}` : ""}`, code: "item_conflict" } }); continue; }
      const dup = sqlite.query("select seq from campaign_items where campaign_id = ? and ref = ?").get(id, cr.ref) as { seq: number } | null;
      if (dup) throw new Abort({ status: 409, body: { error: `${cr.ref} is listed twice (items ${dup.seq} and ${seq})${instr ? "; a campaign runs one item per repository" : ""}`, code: "duplicate_item" } });
      sqlite.query("insert into campaign_items (campaign_id, seq, ref, repo, path, state, change_id, runs, updated_at) values (?, ?, ?, ?, ?, 'pending', ?, 0, ?)")
        .run(id, seq, cr.ref, cr.repo, path, instr ? itemChangeId(id, seq) : null, now);
      added++;
    }
    const stored = (sqlite.query("select count(*) n from campaign_items where campaign_id = ?").get(id) as { n: number }).n;
    out = { status: 200, body: { added, stored, items_expected: c.items_expected } };
  }).immediate(); return out; });
}
class Abort extends Error { constructor(public r: QueueResult) { super(String(r.body.error)); } }
const aborting = (f: () => QueueResult): QueueResult => { try { return f(); } catch (e) { if (e instanceof Abort) return e.r; throw e; } };

/** Seal a draft: every expected item is stored and the hash of their refs in seq order equals spec_sha256 (409 otherwise, saying how many are
 *  missing). Idempotent. Only a sealed campaign starts, so a create that was cut half way can never run half its items. */
export function sealCampaign(sqlite: Database, id: string, o: { now?: Date } = {}): QueueResult {
  const now = (o.now ?? new Date()).toISOString();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const c = getCamp(sqlite, id);
    if (!c) { out = { status: 404, body: { error: "campaign not found", code: "campaign_not_found" } }; return; }
    if (c.sealed === 1) { out = { status: 200, body: { campaign: campOut(c) } }; return; }
    const refs = (sqlite.query("select ref, path from campaign_items where campaign_id = ? order by seq").all(id) as { ref: string; path: string | null }[]).map((r) => (c.kind === "instruction" ? `${r.ref}\t${r.path}` : r.ref));
    if (refs.length !== c.items_expected) { out = { status: 409, body: { error: `${c.items_expected - refs.length} of ${c.items_expected} items are not stored yet; send them again`, code: "items_missing", stored: refs.length } }; return; }
    if (specSha256(refs, c.kind === "instruction" ? c.instruction : null) !== c.spec_sha256) { out = { status: 409, body: { error: "the stored items do not match spec_sha256", code: "spec_mismatch" } }; return; }
    sqlite.query("update campaigns set sealed = 1, updated_at = ? where id = ?").run(now, id);
    record(sqlite, now, "seal", id, "ok", { items: refs.length });
    out = { status: 200, body: { campaign: campOut(getCamp(sqlite, id)!) } };
  }).immediate();
  return out;
}

/** The terminal state of an item's queue item, copied into campaign_items. A queue row that is gone (retention) reads as failed, never pending. */
function reconcile(sqlite: Database, c: Camp, now: string): void {
  const open = sqlite.query(`select ci.seq, ci.queue_item_id, q.state qstate, q.last_error qerr from campaign_items ci left join queue_items q on q.id = ci.queue_item_id
    where ci.campaign_id = ? and ci.state = 'queued' limit 1000`).all(c.id) as { seq: number; queue_item_id: string | null; qstate: string | null; qerr: string | null }[];
  for (const r of open) {
    if (r.qstate === "queued" || r.qstate === "leased") continue;
    const state = r.qstate === "done" ? "done" : r.qstate === "cancelled" ? "cancelled" : "failed";
    const err = r.qstate === null ? "its queue item is no longer in the store; not run again" : r.qstate === "cancelled" ? "cancelled in the work queue" : r.qstate === "failed" ? (r.qerr ?? "failed") : null;
    sqlite.query("update campaign_items set state = ?, last_error = ?, finished_at = ?, updated_at = ? where campaign_id = ? and seq = ?").run(state, oneLine(err), now, now, c.id, r.seq);
  }
}

/** Cancel the campaign's queue items that are queued and not leased. back: return them to pending (pause); else cancelled (stop). running: also
 *  cancel leased ones (stop --cancel-running); their workers learn at the next heartbeat (409) and stop the run. Returns how many were cancelled. */
function pull(sqlite: Database, c: Camp, now: string, how: { back: boolean; running: boolean }): number {
  const rows = sqlite.query(`select ci.seq, ci.queue_item_id, q.state qstate, q.held_reason held from campaign_items ci join queue_items q on q.id = ci.queue_item_id
    where ci.campaign_id = ? and ci.state = 'queued' limit 1000`).all(c.id) as { seq: number; queue_item_id: string; qstate: string; held: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (r.qstate !== "queued" && !(how.running && r.qstate === "leased")) continue;
    if (how.back && r.held !== null) continue; // a pause keeps a held item held: a fresh one after resume would run without the hold
    if (cancel(sqlite, r.queue_item_id, { now: new Date(now) }).status !== 200) continue;
    n++;
    if (how.back && r.qstate === "queued") sqlite.query("update campaign_items set state = 'pending', queue_item_id = null, updated_at = ? where campaign_id = ? and seq = ?").run(now, c.id, r.seq);
    else sqlite.query("update campaign_items set state = 'cancelled', last_error = ?, finished_at = ?, updated_at = ? where campaign_id = ? and seq = ?").run(r.qstate === "leased" ? "stopped while running (stop --cancel-running)" : "campaign stopped before it ran", now, now, c.id, r.seq);
  }
  return n;
}

/** The state changes first: each cancel below runs the queue's cancel hook, which must find the campaign stopped and enqueue nothing. */
function stopNow(sqlite: Database, c: Camp, now: string, reason: string, running: boolean): number {
  sqlite.query("update campaigns set state = 'stopped', stop_reason = ?, finished_at = ?, updated_at = ? where id = ?").run(clip(reason, 300), now, now, c.id);
  const n = pull(sqlite, c, now, { back: false, running });
  sqlite.query("update campaign_items set state = 'cancelled', last_error = 'campaign stopped before it ran', finished_at = ?, updated_at = ? where campaign_id = ? and state = 'pending'").run(now, now, c.id);
  record(sqlite, now, "stop", c.id, "stopped", { reason: clip(reason, 300), cancelled: n, cancel_running: running });
  return n;
}

/** One pump of one campaign, inside the caller's transaction: record finished items, apply the stop conditions, then (running only) top the
 *  campaign up to its concurrency from its pending items in seq order. Bounded: at most concurrency items are open, so each step reads at most
 *  that many rows plus two indexed counts. */
function tick(sqlite: Database, id: string, now: string, lim: QueueLimits): void {
  const c = getCamp(sqlite, id);
  if (!c) return;
  reconcile(sqlite, c, now);
  if (c.state !== "running") return;
  const count = (state: string): number => (sqlite.query("select count(*) n from campaign_items where campaign_id = ? and state = ?").get(c.id, state) as { n: number }).n;
  const failed = count("failed");
  if (c.stop_after_failures !== null && failed >= c.stop_after_failures) { stopNow(sqlite, c, now, `stopped after ${failed} failed item${failed === 1 ? "" : "s"} (stop_after_failures ${c.stop_after_failures})`, false); return; }
  const open = count("queued"), pending = count("pending");
  const started = (sqlite.query("select coalesce(sum(runs), 0) n from campaign_items where campaign_id = ?").get(c.id) as { n: number }).n;
  if (pending === 0 && open === 0) {
    sqlite.query("update campaigns set state = 'done', finished_at = ?, updated_at = ? where id = ?").run(now, now, c.id);
    record(sqlite, now, "done", c.id, "done", { failed });
    return;
  }
  // an item held for a person runs nothing, so it keeps no place: the others go on, and the campaign is done only once the held one has ended too
  const held = !hasEndings(sqlite) ? 0 : (sqlite.query("select count(*) n from campaign_items ci join queue_items q on q.id = ci.queue_item_id where ci.campaign_id = ? and ci.state = 'queued' and q.held_reason is not null").get(c.id) as { n: number }).n;
  let slots = Math.max(0, c.concurrency - (open - held));
  if (c.max_runs !== null) {
    if (started >= c.max_runs && open === 0) { stopNow(sqlite, c, now, `run cap reached (${started} of max_runs ${c.max_runs} started)`, false); return; }
    slots = Math.min(slots, Math.max(0, c.max_runs - started));
  }
  if (slots === 0) return;
  const next = sqlite.query("select * from campaign_items where campaign_id = ? and state = 'pending' order by seq limit ?").all(c.id, slots) as Item[];
  for (const it of next) {
    const key = `camp:${c.id}:${it.seq}:${c.generation}`;
    const pr = c.pr === null ? {} : { pr: c.pr === 1 };
    const r = c.kind === "instruction"
      ? enqueue(sqlite, { kind: "task", ref: `task:${c.id}:${it.seq}`, repo: it.repo, request: { ...pr, campaign: c.id, path: it.path }, dedupe_key: key }, { now: new Date(now), limits: lim, internal: { changeId: it.change_id ?? itemChangeId(c.id, it.seq) } })
      : enqueue(sqlite, { kind: "start", ref: it.ref, repo: it.repo, request: { ...pr, campaign: c.id }, dedupe_key: key }, { now: new Date(now), limits: lim });
    if (r.status === 429) return;
    if (r.body.code === "region_pinned") continue; // the item stays pending: it is not a failed one
    const q = r.body.item as { id: string; change_id: string | null; dedupe_key: string | null; state: string } | undefined;
    if ((r.status === 201 || r.status === 200) && q && q.dedupe_key === key) {
      sqlite.query("update campaign_items set state = 'queued', queue_item_id = ?, change_id = ?, runs = runs + 1, updated_at = ? where campaign_id = ? and seq = ?").run(q.id, q.change_id, now, c.id, it.seq);
      continue;
    }
    if (r.status === 200 && q) {
      sqlite.query("update campaign_items set state = 'skipped', change_id = ?, last_error = ?, finished_at = ?, updated_at = ? where campaign_id = ? and seq = ?")
        .run(q.change_id, `already in the work queue outside this campaign as ${q.id} (${q.state}); not linked, not run by this campaign`, now, now, c.id, it.seq);
      continue;
    }
    sqlite.query("update campaign_items set state = 'failed', last_error = ?, finished_at = ?, updated_at = ? where campaign_id = ? and seq = ?")
      .run(oneLine(`not queued: HTTP ${r.status} ${String(r.body.error ?? "")}`), now, now, c.id, it.seq);
  }
}

/** A stopped campaign's item that was handed back is never leased again, so it is cancelled here, or it would stay open and answer every later
 *  add of its work. An item held as unknown_act stays for the person who has to check what was sent. True when it was cancelled. */
export function dropStopped(sqlite: Database, itemId: string, now: string): boolean {
  try {
    return sqlite.transaction(() => {
      const r = sqlite.query(`select ci.campaign_id id, ci.seq from campaign_items ci join campaigns c on c.id = ci.campaign_id join queue_items q on q.id = ci.queue_item_id
        where ci.queue_item_id = ? and ci.state = 'queued' and c.state = 'stopped' and q.state = 'queued'${hasEndings(sqlite) ? " and coalesce(q.held_cause, '') <> 'unknown_act'" : ""}`).get(itemId) as { id: string; seq: number } | null;
      if (!r || cancel(sqlite, itemId, { now: new Date(now) }).status !== 200) return false;
      sqlite.query("update campaign_items set state = 'cancelled', last_error = 'campaign stopped before it ran', finished_at = ?, updated_at = ? where campaign_id = ? and seq = ?").run(now, now, r.id, r.seq);
      return true;
    })();
  } catch {
    return false; // a store without campaigns
  }
}

let warned = false;
/** The hook routes/queue.ts calls inside lease (itemId null: every running campaign), finish and cancel (that item's campaign). A failure rolls
 *  back only the pump's own savepoint and prints one stderr line per process; the queue call carries on as it would without campaigns. */
export function campaignTick(sqlite: Database, now: string, itemId: string | null, lim: QueueLimits = queueLimits()): void {
  try {
    sqlite.transaction(() => {
      const ids = itemId === null
        ? (sqlite.query("select id from campaigns where state = 'running' order by created_at limit ?").all(CAMPAIGN_CAPS.maxRunning) as { id: string }[]).map((r) => r.id)
        : (sqlite.query("select campaign_id id from campaign_items where queue_item_id = ? limit 1").all(itemId) as { id: string }[]).map((r) => r.id);
      for (const id of ids) tick(sqlite, id, now, lim);
    })();
  } catch (e) {
    if (!warned) { warned = true; process.stderr.write(`loki-control: campaigns unavailable (the work queue goes on without them): ${e instanceof Error ? e.message : String(e)}\n`); }
  }
}

/** start (draft and sealed to running), pause (running to paused: queued items go back to pending, running ones finish), resume (paused to
 *  running, a new generation of queue keys), stop (to stopped: queued and pending items are cancelled; running ones finish unless cancel_running).
 *  A transition already made answers 200 with changed false, so two clients starting one campaign start it once. */
export function transition(sqlite: Database, id: string, how: "start" | "pause" | "resume" | "stop", b: { cancel_running?: unknown } = {}, o: { now?: Date; limits?: QueueLimits } = {}): QueueResult {
  const now = (o.now ?? new Date()).toISOString(), lim = o.limits ?? queueLimits();
  let out: QueueResult = { status: 503, body: { error: "not written" } };
  sqlite.transaction(() => {
    const c = getCamp(sqlite, id);
    if (!c) { out = { status: 404, body: { error: "campaign not found", code: "campaign_not_found" } }; return; }
    const same = (how === "start" && c.state === "running") || (how === "pause" && c.state === "paused") || (how === "resume" && c.state === "running") || (how === "stop" && c.state === "stopped");
    if (same) { out = { status: 200, body: { campaign: campOut(c), changed: false } }; return; }
    const from: Record<typeof how, string[]> = { start: ["draft"], pause: ["running"], resume: ["paused"], stop: ["draft", "running", "paused"] };
    if (!from[how].includes(c.state)) { out = { status: 409, body: { error: `campaign ${c.name} is ${c.state}; it cannot ${how}`, code: "bad_state", state: c.state } }; return; }
    if (how === "start" && c.sealed !== 1) { out = { status: 409, body: { error: `campaign ${c.name} is not sealed (its items were not all stored); create it again`, code: "not_sealed" } }; return; }
    if (how === "start" || how === "resume") {
      const running = (sqlite.query("select count(*) n from campaigns where state = 'running'").get() as { n: number }).n;
      if (running >= CAMPAIGN_CAPS.maxRunning) { out = { status: 429, body: { error: `${running} campaigns are running (limit ${CAMPAIGN_CAPS.maxRunning})`, code: "too_many_running" } }; return; }
      sqlite.query(`update campaigns set state = 'running', generation = generation + ?, started_at = coalesce(started_at, ?), updated_at = ? where id = ?`).run(how === "resume" ? 1 : 0, now, now, id);
      record(sqlite, now, how, id, "running", {});
      tick(sqlite, id, now, lim);
    } else if (how === "pause") {
      sqlite.query("update campaigns set state = 'paused', updated_at = ? where id = ?").run(now, id);
      const n = pull(sqlite, c, now, { back: true, running: false });
      record(sqlite, now, "pause", id, "paused", { returned: n });
    } else {
      stopNow(sqlite, c, now, "stopped by the owner", b.cancel_running === true);
    }
    out = { status: 200, body: { campaign: campOut(getCamp(sqlite, id)!), changed: true } };
  }).immediate();
  return out;
}

const WAITING_VERDICTS = ["BLOCKED", "SPEC_CONFLICT"];
/** The status of one campaign, every number from bounded queries: counts by item state (one indexed group by), what is running and waiting in
 *  the queue (at most concurrency rows), the failed items one plain line each and the items waiting on a person (a BLOCKED or SPEC_CONFLICT
 *  verdict: a run waiting on an answer), both paged (20, cursor), and the roll-up of the finished items' Changes: verdicts, pull requests, and the
 *  cost, which is a total only when every finished item has a Change with a known cost (else null, with the known part and how many are unknown). */
export function campaignStatus(sqlite: Database, id: string, q: { failed_cursor?: string; waiting_cursor?: string } = {}): QueueResult {
  const c = getCamp(sqlite, id);
  if (!c) return { status: 404, body: { error: "campaign not found", code: "campaign_not_found" } };
  const counts = Object.fromEntries(ITEM_STATES.map((s) => [s, 0])) as Record<string, number>;
  for (const r of sqlite.query("select state, count(*) n from campaign_items where campaign_id = ? group by state").all(id) as { state: string; n: number }[]) counts[r.state] = r.n;
  const open = sqlite.query(`select ci.seq, ci.ref, ci.queue_item_id, q.state qstate, q.lease_owner, q.leased_at from campaign_items ci join queue_items q on q.id = ci.queue_item_id
    where ci.campaign_id = ? and ci.state = 'queued' order by ci.seq limit 200`).all(id) as { seq: number; ref: string; queue_item_id: string; qstate: string; lease_owner: string | null; leased_at: string | null }[];
  const page = (cur: string | undefined): number => Math.min(Math.max(Number.parseInt(cur ?? "0", 10) || 0, 0), 1_000_000);
  const fOff = page(q.failed_cursor), wOff = page(q.waiting_cursor);
  const failed = (sqlite.query("select seq, ref, last_error from campaign_items where campaign_id = ? and state = 'failed' order by seq limit 20 offset ?").all(id, fOff) as { seq: number; ref: string; last_error: string | null }[])
    .map((r) => ({ seq: r.seq, ref: r.ref, why: oneLine(r.last_error) ?? "failed" }));
  const wIn = WAITING_VERDICTS.map(() => "?").join(", ");
  const waitingTotal = (sqlite.query(`select count(*) n from campaign_items ci join changes ch on ch.change_id = ci.change_id where ci.campaign_id = ? and ci.state in ('done', 'failed') and ch.verdict in (${wIn})`).get(id, ...WAITING_VERDICTS) as { n: number }).n;
  const waiting = sqlite.query(`select ci.seq, ci.ref, ch.verdict, ch.change_id from campaign_items ci join changes ch on ch.change_id = ci.change_id
    where ci.campaign_id = ? and ci.state in ('done', 'failed') and ch.verdict in (${wIn}) order by ci.seq limit 20 offset ?`).all(id, ...WAITING_VERDICTS, wOff);
  const roll = sqlite.query(`select count(*) finished, count(ch.change_id) known, sum(case when ch.change_id is not null and ch.cost_usd is null then 1 else 0 end) unpriced,
    sum(ch.cost_usd) usd, sum(coalesce(ch.partial_usd, 0)) partial, sum(coalesce(ch.tampered, 0)) tampered, count(ch.pr_url) prs,
    sum(coalesce(ch.input_tokens, 0) + coalesce(ch.output_tokens, 0) + coalesce(ch.cache_read_tokens, 0) + coalesce(ch.cache_creation_tokens, 0)) tokens
    from campaign_items ci left join changes ch on ch.change_id = ci.change_id where ci.campaign_id = ? and ci.state in ('done', 'failed')`).get(id) as
    { finished: number; known: number; unpriced: number | null; usd: number | null; partial: number | null; tampered: number | null; prs: number; tokens: number | null };
  const verdicts: Record<string, number> = {};
  for (const r of sqlite.query(`select case when ch.change_id is null then 'unknown (no Change recorded yet)' when ch.tampered = 1 then 'TAMPERED' else coalesce(ch.verdict, 'unknown') end v, count(*) n
    from campaign_items ci left join changes ch on ch.change_id = ci.change_id where ci.campaign_id = ? and ci.state in ('done', 'failed') group by v`).all(id) as { v: string; n: number }[]) verdicts[currentLabel(r.v)] = (verdicts[currentLabel(r.v)] ?? 0) + r.n;
  const unknownCost = roll.finished - roll.known + (roll.unpriced ?? 0);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    status: 200,
    body: {
      campaign: campOut(c), counts, total,
      running: open.filter((r) => r.qstate === "leased").map((r) => ({ seq: r.seq, ref: r.ref, queue_item_id: r.queue_item_id, worker: r.lease_owner, since: r.leased_at })),
      waiting_in_queue: open.filter((r) => r.qstate === "queued").length,
      failed: { items: failed, total: counts.failed, next_cursor: fOff + failed.length < (counts.failed ?? 0) ? String(fOff + failed.length) : null },
      waiting_on_person: { items: waiting, total: waitingTotal, next_cursor: wOff + waiting.length < waitingTotal ? String(wOff + waiting.length) : null },
      changes: {
        finished: roll.finished, with_change: roll.known, verdicts, pull_requests: roll.prs, tampered: roll.tampered ?? 0, tokens: roll.tokens ?? 0,
        cost_usd: roll.finished > 0 && unknownCost === 0 ? roll.usd ?? 0 : null, known_usd: roll.usd ?? 0, partial_usd: roll.partial ?? 0, cost_unknown_items: unknownCost,
      },
      limits: { concurrency: c.concurrency, queue_max_active: queueLimits().maxActive, queue_max_active_per_repo: queueLimits().maxActivePerRepo },
    },
  };
}

/** A page of a campaign's items (at most 200, seq order), each with its queue state and its Change's verdict, PR and cost. */
export function campaignItems(sqlite: Database, id: string, q: { state?: string; limit?: number; cursor?: string }): QueueResult {
  if (!getCamp(sqlite, id)) return { status: 404, body: { error: "campaign not found", code: "campaign_not_found" } };
  if (q.state && !(ITEM_STATES as readonly string[]).includes(q.state)) return bad(`state must be one of ${ITEM_STATES.join(", ")}`);
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : 50, 1), 200);
  const offset = Math.min(Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0), 1_000_000);
  const w = q.state ? "and ci.state = ?" : "", args = q.state ? [id, q.state] : [id];
  const total = (sqlite.query(`select count(*) n from campaign_items ci where ci.campaign_id = ? ${w}`).get(...args) as { n: number }).n;
  const rows = sqlite.query(`select ci.seq, ci.ref, ci.repo, ci.path, ci.state, ci.queue_item_id, ci.change_id, ci.runs, ci.last_error, ci.finished_at, q.state queue_state,
    ch.verdict, ch.pr_url, ch.cost_usd, ch.tampered from campaign_items ci left join queue_items q on q.id = ci.queue_item_id left join changes ch on ch.change_id = ci.change_id
    where ci.campaign_id = ? ${w} order by ci.seq limit ? offset ?`).all(...args, limit, offset) as Record<string, unknown>[];
  return { status: 200, body: { items: rows.map((r) => ({ ...r, last_error: oneLine(r.last_error as string | null), tampered: r.tampered === 1 })), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null } };
}

export function listCampaigns(sqlite: Database, q: { name?: string; state?: string; limit?: number; cursor?: string }): QueueResult {
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : 50, 1), 200);
  const offset = Math.min(Math.max(Number.parseInt(q.cursor ?? "0", 10) || 0, 0), 1_000_000);
  const where: string[] = [], args: string[] = [];
  if (q.name) { where.push("name = ?"); args.push(q.name); }
  if (q.state) { where.push("state = ?"); args.push(q.state); }
  const w = where.length ? `where ${where.join(" and ")}` : "";
  const total = (sqlite.query(`select count(*) n from campaigns ${w}`).get(...args) as { n: number }).n;
  const rows = sqlite.query(`select * from campaigns ${w} order by created_at desc, id limit ? offset ?`).all(...args, limit, offset) as Camp[];
  return { status: 200, body: { campaigns: rows.map(campOut), total, next_cursor: offset + rows.length < total ? String(offset + rows.length) : null } };
}

/** Mounted only when the server was started with LOKI_QUEUE=control, behind the queue's own guard (routes/queue.ts queueGuard). */
export function mount(ctx: RouteCtx): void {
  const g = queueGuard(ctx, "campaigns");
  if (!g) return;
  const { app, guard, send } = g, sqlite = ctx.sqlite!;
  const id = (c: { req: { param: (n: string) => string } }) => c.req.param("id");
  app.get("/v1/campaigns", async (c) => { const q = c.req.query(); return send(c, await guard(c, () => listCampaigns(sqlite, { name: q.name, state: q.state, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor }))); });
  // An instruction campaign stores free text and a directory for a worker to run it in. On a network bind a remote holder of the owner token
  // would choose both for a worker on another machine, which POST /v1/start never allows (it is not mounted there). Until the worker resolves
  // checkouts from its own map, this kind is created only on a loopback bind.
  const loopbackBind = ctx.act === ctx.app;
  app.post("/v1/campaigns", async (c) => send(c, await guard(c, (b) => (!loopbackBind && (b as CreateIn)?.kind === "instruction"
    ? { status: 403, body: { error: "an instruction campaign can be created only on a Control Plane bound to loopback in this release", code: "instruction_loopback_only" } } as QueueResult
    : createCampaign(sqlite, b)))));
  app.get("/v1/campaigns/:id", async (c) => { const q = c.req.query(); return send(c, await guard(c, () => campaignStatus(sqlite, id(c), { failed_cursor: q.failed_cursor, waiting_cursor: q.waiting_cursor }))); });
  app.get("/v1/campaigns/:id/items", async (c) => { const q = c.req.query(); return send(c, await guard(c, () => campaignItems(sqlite, id(c), { state: q.state, limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor }))); });
  app.post("/v1/campaigns/:id/items", async (c) => send(c, await guard(c, (b) => addItems(sqlite, id(c), b))));
  app.post("/v1/campaigns/:id/seal", async (c) => send(c, await guard(c, () => sealCampaign(sqlite, id(c)))));
  for (const how of ["start", "pause", "resume", "stop"] as const) app.post(`/v1/campaigns/:id/${how}`, async (c) => send(c, await guard(c, (b) => transition(sqlite, id(c), how, b))));
}
