// Hub decisions on a finished run (the "decide fair / not fair" and "mark ready" buttons of the Loki Hub concept).
// New file: no route owns a person's decision on a run's holding items; control.ts owns stop, retry and resume and stays as it is.
//
//   GET  /v1/runs/:source/:run/decisions   the holding items of the run's current receipt, each with its latest decision, and all_fair
//   POST /v1/runs/:source/:run/decisions   { item, decision: "fair" | "not_fair", note?, receipt_sha256? }: hash required after a replacement seal
//   POST /v1/runs/:source/:run/ready       {}: every holding item decided fair, the policy allows it, a draft pull request exists: mark it ready
//                                          for review through the engine's push script (pr-ready), comment who accepted which items, set the
//                                          loki/receipt status to pending "items accepted by <who>, ready to merge on your review"
//
// What this never does: change the signed receipt, its verdict, or any gate that reads them; set loki/receipt to success (receiptStatusOf in
// engine10/stages/pr.ts defines no human-accepted state, so the status stays pending); start a run (not_fair returns the retry route's request,
// it does not send it). The run and its holding items come from this server's own records (runDetail, the stored events), never from the caller.
// Decisions are keyed by the receipt sha they applied to: a later receipt.sealed on the run makes every older decision stale.
// ready acts only on the commit the receipt sealed: the pull request head must be the receipt's head_sha, or this run's own Wall child of it (the
// commit seal publishes after it computes head_sha, checked by the engine's own wallChild rule against the receipt's wall.files). A later push by
// anyone else emits no receipt.sealed, so without this check the decisions would stay current and be applied to code the receipt never covered.
// Challenges of a goal's outcome readings (same access as the goal's page: this machine, its owner):
//   GET  /v1/goals/:id/challenges             the readings that can be challenged, each challenge with its state, and the proposals from misses
//   POST /v1/goals/:id/challenges             { record, sha256, reason, resolver }: that reading is disputed until resolver settles it
//   POST /v1/goals/:id/challenges/:n/resolve  { resolution: "upheld" | "rejected" | "withdrawn", reason }
//   POST /v1/goals/:id/runbook-proposals/:miss/decide  { decision: "accept" | "decline", note? } (runbook_proposals.ts)
// A challenge never alters a reading, its verdict or anything that reads them: it is a separate row beside it (actions table).
// Storage: tables run_decisions and run_ready (migration 0015, declared in schema.ts too), read and written through the raw SQLite handle.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { DISPLAY_READY, displayLabel } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import { DEFAULT_PUSH_SH, runPrReady, runReceiptStatus } from "../../../../../loki-ts/src/engine10/stages/pr.ts";
import { verifyReceipt } from "../../../../../loki-ts/src/engine10/verify_cmd.ts";
import { signedLine } from "../../../../../loki-ts/src/engine10/pr_body.ts";
import { headCovered, sealedHeadOf, type SealedHead } from "../../../../../loki-ts/src/util/sealed_head.ts";
import { eventsRelPath, githubRepoFromUrl, readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { findRun, keptRun, withMirrorLock } from "../../../../../loki-ts/src/util/repo_record.ts";
import { safeGit } from "../../../../../loki-ts/src/util/safe_git.ts";
import { policyGate, type PolicyGate } from "../../../../../loki-ts/src/util/run_outputs.ts";
import { repeatedName } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { stopOrderOf } from "../../../../../loki-ts/src/util/run_control.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import type { Db } from "../../db/migrate.ts";
import { isLoopbackHost, runInOrg } from "../auth.ts";
import { defaultGh, managedWorktree, notLocalSentence, runBaseOf, runFileOf, runFolderOf, type GhRunner } from "../repos.ts";
import { readRunJson, runJsonState } from "../diffstat.ts";
import { mergedNoOpen, noNewStart, resultLines } from "../result_lines.ts";
import { stoppedFor } from "../stopper.ts";
import { commandFailed } from "../error_words.ts";
import { changeAt, hostOf } from "../../../../../loki-ts/src/integrations/host_names.ts";
import { otherHostFor } from "../../../../../loki-ts/src/integrations/other_hosts.ts";
import { holdingItems, loadEvents, runDetail, type HoldingItem, displayFactsFor } from "../runs.ts";
import { PUBLISH_ARGV, runCollect } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";
import { runHold } from "./stations.ts";
import { pieceFor } from "./work.ts";
import { askStatus, goalCheckouts, goalOutcomeView, statusReader, type Answer } from "./programs.ts";
import { decideProposal, missOf, noteMiss, proposalsOf } from "../runbook_proposals.ts";

export { headCovered, sealedHeadOf };
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/, SHA1 = /^[0-9a-f]{40}$/;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,9})$/;
const PUBLISH_OPERATION = "run.publish_operation";
const PUBLISH_HELD = { error: "Publication is unconfirmed. Reopen the original sealed attempt on the Hub machine as its owner to check for the retained pull request.", code: "publish_outcome_unknown" };
type PublishPin = { receipt: string; repo: string; head: string; branch: string; base: string; base_ref: string };
type HostPull = { html_url?: unknown; number?: unknown; id?: unknown; created_at?: unknown; body?: unknown;
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } };
  base?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } } };

/** A positive observation of this exact change. Empty, unreadable and moved
 * host responses all leave publication held. */
export function observedPublication(p: HostPull | null, pin: PublishPin, candidate: { url: string; number: string; run: string; reservedAt: string; recordedAt: string }): number | null {
  const reservedAt = Date.parse(candidate.reservedAt);
  const recordedAt = Date.parse(candidate.recordedAt);
  const project = (value: unknown) => typeof value === "string" && value.toLowerCase() === pin.repo;
  return p?.html_url === candidate.url && String(p.number) === candidate.number &&
    typeof p.id === "number" && Number.isSafeInteger(p.id) && p.id > 0 &&
    p.base?.ref === pin.base_ref && p.base.sha === pin.base && project(p.base.repo?.full_name) &&
    p.head?.ref === pin.branch && p.head.sha === pin.head && project(p.head.repo?.full_name) &&
    typeof p.created_at === "string" && Date.parse(p.created_at) >= reservedAt && Date.parse(p.created_at) <= recordedAt &&
    typeof p.body === "string" && p.body.split(/\r?\n/).filter(line => line === signedLine(candidate.run, pin.receipt, true)).length === 1
    ? p.id : null;
}
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
export const MAX_BODY = 8_000, MAX_ITEM = 300, MAX_NOTE = 1_000;
export const DECISIONS = ["fair", "not_fair"] as const;
export type Decision = (typeof DECISIONS)[number];
/** What a person may do from the Hub, by their role in the organisation: the one table every act asks, on the server, each time. The owner of this Hub always may; a viewer may none;
 *  a member answers and decides items; an operator also stops, puts back and sees; an admin also publishes (marks a run ready, opens its pull request) and decides a deploy.
 *  What is not in the row of a role is refused whatever its token's scopes say, so demoting a person narrows them at once. */
export const ACTS = ["answer", "approve", "stop", "retry", "see", "publish", "deploy"] as const;
export type Act = (typeof ACTS)[number];
const ALLOWED: Readonly<Record<string, readonly Act[]>> = {
  owner: ACTS, admin: ACTS,
  operator: ["answer", "approve", "stop", "retry", "see"],
  member: ["answer", "approve", "see"],
  viewer: [],
};
/** An act that only a person's yes can give: a token that no person holds never counts as one, whatever its role. */
const PERSON_ONLY: readonly Act[] = ["approve", "publish", "deploy"];
export type ActRight = { ok: true; person: string; role: string } | { ok: false; why: string; code: "role_cannot" | "person_only"; role: string };
/** Whether this actor may do this act. The owner on the Hub's own machine keeps all of them. An agent or a service token is never a person. */
export function mayAct(actor: ReturnType<typeof currentActor>, act: Act): ActRight {
  if (!actor || actor.kind === "owner") return { ok: true, person: actor?.label ?? "owner", role: "owner" };
  if (PERSON_ONLY.includes(act) && (actor.kind === "service" || actor.userId === null)) return { ok: false, code: "person_only", role: actor.role, why: "A person gives this yes. A token that no person holds cannot give it." };
  if (!(ALLOWED[actor.role] ?? []).includes(act)) return { ok: false, code: "role_cannot", role: actor.role, why: `A ${actor.role} may not ${ACT_WORDS[act]} here. Ask an admin of the organisation.` };
  return { ok: true, person: actor.label, role: actor.role };
}
const ACT_WORDS: Readonly<Record<Act, string>> = { answer: "answer a question", approve: "decide an item", stop: "stop work", retry: "put work back or start it again", see: "mark work as seen", publish: "publish a change", deploy: "decide a deploy" };
/** The act, checked on the server each time it is asked for. A refusal is written to the audit log with the person and the role, so the log shows who tried what; a yes is written by the
 *  route that does the act, which names the same person. Null when it may go on, else the answer to send. */
export function actRefusal(db: Db, act: Act, target: string): { status: 403; body: { error: string; code: string } } | null {
  const r = mayAct(currentActor(), act);
  if (r.ok) return null;
  audit(db, { kind: `act.${act}`, target, result: "refused", detail: `${actorLabel()} as ${r.role}: ${r.code}` });
  return { status: 403, body: { error: r.why, code: r.code } };
}
/** The loki/receipt description once a person accepted every item (receiptStatusOf has no human-accepted state, so the state stays pending). */
export const acceptedDescription = (who: string): string => `items accepted by ${who}, ready to merge on your review`;

/** Test and wiring seams. Absent: the real push script, gh, policy gate and origin reader. */
export interface DecisionDeps {
  pushScript?: string;
  gh?: GhRunner;
  policy?: (repoDir: string, runId: string) => PolicyGate;
  originOf?: (repoDir: string) => string | null;
  /** The loki binary the publish route runs (default ctx.startBin, else "loki" on PATH). */
  bin?: string;
  now?: () => Date;
  /** Reads a goal folder's status for the challenge routes (default: askStatus with ctx.startBin). */
  goalStatus?: (dir: string) => Promise<Answer>;
  /** The publish route's runner: argv in the run's checkout, exit code and output back. Absent: runCollect (spawn.ts), which runs the real binary. */
  publish?: (argv: string[], cwd: string) => Promise<{ exit: number | null; stdout: string; stderr: string }>;
}
/** The labels whose run the publish route will publish: a sealed result Loki stands behind. FAILED, TAMPERED and the rest are never published. */
export const PUBLISHABLE: readonly string[] = ["VERIFIED", DISPLAY_READY, "NOT_PROVEN"];
/** A pull request link in what the publish command printed: the last github.com pull request URL on its own, else null. */
export function prUrlIn(text: string): string | null {
  const all = [...text.matchAll(/https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,9}(?![0-9A-Za-z/])/g)].map((m) => m[0]);
  const last = all.length ? all[all.length - 1]! : null;
  return last && PR_URL.test(last) ? last : null;
}

/** Caller text cleaned: control characters (newlines too) become one space, trimmed, capped. */
export const clean = (s: string, max: number): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
export type { HoldingItem };
type RunView = { sealSeq?: number; resealed: boolean; source: string; run: string; label: string | null; receipt: string | null; ended: boolean; prUrl: string | null; prDraft: boolean | null; originRepo: string | null; items: HoldingItem[] };

/** The run as this server records it: its display label, its CURRENT receipt sha (the last receipt.sealed), its pull request, and the items that
 *  hold its label: every not_proven_plain line whose holds is "yes" (as GET /v1/runs/:source/:run computes it), joined with the display label's own
 *  items (what "N items to check" counts), so an item either reader names must be decided. Null when the run is unknown. */
export function runView(db: RouteCtx["db"], source: string, run: string): RunView | null {
  const d = runDetail(db, source, run);
  if (!d) return null;
  const evs = loadEvents(db, source, run);
  const seal = evs.findLast((e) => e.type === "receipt.sealed");
  const lastSeal = seal?.data as Record<string, unknown> | undefined;
  const receipt = typeof lastSeal?.["receipt_sha256"] === "string" && SHA256.test(lastSeal["receipt_sha256"] as string) ? (lastSeal["receipt_sha256"] as string) : null;
  let dl: ReturnType<typeof displayLabel> | null = null;
  try { dl = displayLabel(displayFactsFor(db, source, run, evs)); } catch { dl = null; }
  const items = holdingItems(d.not_proven_plain, dl?.items ?? []);
  const resealed = evs.some(e => e.type === "receipt.sealed" && e.data.receipt_sha256 !== receipt);
  return { sealSeq: seal?.seq, resealed, source, run, label: d.display_label ?? null, receipt, ended: !!d.ended_at, prUrl: d.pr_url ?? null, prDraft: d.pr_draft ?? null, originRepo: d.origin_repo ?? null, items };
}

/** The holding item a caller names: its id, else its file, else its kind, else its raw line. Ambiguous (two items share the file or kind) is an error. */
export function resolveItem(items: readonly HoldingItem[], want: string): { item: HoldingItem } | { error: "item_not_holding" | "item_ambiguous"; candidates?: string[] } {
  for (const pick of [(i: HoldingItem) => i.id === want, (i: HoldingItem) => i.file === want, (i: HoldingItem) => i.kind === want, (i: HoldingItem) => i.raw === want]) {
    const hit = items.filter(pick);
    if (hit.length === 1) return { item: hit[0]! };
    if (hit.length > 1) return { error: "item_ambiguous", candidates: hit.map((i) => i.id) };
  }
  return { error: "item_not_holding" };
}

type DecisionRow = { id: number; source_id: string; run_id: string; receipt_sha256: string; item_id: string; item_kind: string; item_file: string | null; item_raw: string; decision: string; note: string | null; actor: string; created_at: string };
type ReadyRow = { source_id: string; run_id: string; receipt_sha256: string; pr_url: string; head_sha: string; actor: string; items: string; comment_posted: number; status_set: number; created_at: string };

// A fair decision closes earlier disputes on this item and receipt only. Link the
// newer seal by sequence so the evidence cannot drift with the receipt download.
function dispute(r: DecisionRow, v: RunView, resolution?: number) {
  if (r.decision !== "not_fair") return { dispute: undefined };
  const stale = r.receipt_sha256 !== v.receipt;
  const evidence = stale && v.receipt && v.sealSeq !== undefined && v.sealSeq > 0
    ? { receipt_sha256: v.receipt, href: `/v1/runs/${v.source}/${v.run}/events?after=${v.sealSeq - 1}&limit=1` } : null;
  return { dispute: { owner: r.actor, status: stale ? "historical" : resolution ? "resolved" : "open", resolved_by_decision: resolution ?? null, evidence } };
}

function decisionsOf(sql: Database, v: RunView) {
  const rows = sql.query("select * from run_decisions where source_id = ? and run_id = ? order by id desc limit 500").all(v.source, v.run) as DecisionRow[];
  const resolutions = new Map<string, number>();
  return rows.map((r) => {
    const key = r.receipt_sha256 + ":" + r.item_id;
    if (r.decision === "fair") resolutions.set(key, r.id);
    return { id: r.id, item_id: r.item_id, item_kind: r.item_kind, item_file: r.item_file, decision: r.decision, note: r.note, by: r.actor, at: r.created_at,
      receipt_sha256: r.receipt_sha256, stale: r.receipt_sha256 !== v.receipt, ...dispute(r, v, resolutions.get(key)) };
  });
}
/** The latest decision per holding item on the current receipt, and whether every holding item is decided fair. No items never reads as all fair. */
export function itemState(sql: Database, v: RunView) {
  const latest = new Map<string, DecisionRow>(), disputed = new Map<string, DecisionRow>(), resolved = new Map<string, number>();
  if (v.receipt) for (const r of sql.query("select * from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? order by id asc").all(v.source, v.run, v.receipt) as DecisionRow[]) {
    latest.set(r.item_id, r);
    if (r.decision === "not_fair") {
      disputed.set(r.item_id, r);
      resolved.delete(r.item_id);
    } else if (r.decision === "fair" && disputed.has(r.item_id) && !resolved.has(r.item_id)) resolved.set(r.item_id, r.id);
  }
  const items = v.items.map((i) => {
    const r = latest.get(i.id), prior = disputed.get(i.id);
    return { ...i, decision: (r?.decision ?? null) as Decision | null, decided_by: r?.actor ?? null, decided_at: r?.created_at ?? null, note: r?.note ?? null,
      ...(prior ? dispute(prior, v, resolved.get(i.id)) : { dispute: undefined }) };
  });
  return { items, all_fair: v.receipt !== null && items.length > 0 && items.every((i) => i.decision === "fair") };
}

/** The request the retry route (control.ts, POST /v1/runs/:source/:run/retry) accepts: a loopback JSON POST whose body carries the note. The retry
 *  starts a fresh `loki start` of the same issue ref or task text and, once the new run has begun, delivers the note to it as a Hub direction
 *  (routes/steer.ts deliverDirection: read before its next plan or implement session). Whether it arrived is the start request's note.status. */
export function retryPayload(source: string, run: string, item: HoldingItem, note: string | null) {
  const what = item.file ? `${item.kind}: ${item.file}` : item.kind;
  const ask = `Restore the original test (${what}) and rerun.${note ? ` ${note}` : ""}`.slice(0, MAX_NOTE + 200);
  return { method: "POST", path: `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/retry`, headers: { "content-type": "application/json" }, body: { note: ask }, note: ask, note_carried: true };
}

/** Text from the receipt or an actor label in a GitHub comment: cleaned, and put in a code span when it holds @ or # (or a backtick), so a name in it
 *  never notifies anyone and a #N never links an issue. */
export const quiet = (s: string, max: number): string => { const t = clean(s, max); return /[@#`]/.test(t) ? `\`${t.replace(/`/g, "'")}\`` : t; };

/** The comment the ready route posts on the pull request: who accepted which items, for which receipt. Item text is the receipt's own, cleaned. */
export function acceptedComment(who: string, receipt: string, items: readonly { kind: string; file: string | null; plain: string }[], at: string): string {
  const line = (i: { kind: string; file: string | null; plain: string }) => `- ${quiet(i.plain, 200)}${i.file ? ` (${quiet(i.file, 160)})` : ""}: decided fair`;
  who = quiet(who, 200);
  return [`Loki Hub: ${who} checked ${items.length === 1 ? "the item" : `the ${items.length} items`} that held this pull request and accepted ${items.length === 1 ? "it" : "them"} on ${at.slice(0, 10)}, for receipt sha256:${receipt.slice(0, 12)}.`, "", ...items.map(line), "",
    "The signed receipt is unchanged (its verdict stays NOT PROVEN). The loki/receipt status stays pending: it is ready to merge on your review."].join("\n");
}

type Base = NonNullable<ReturnType<typeof runBaseOf>>;
/** Publish and ready act outside this computer, so neither is done while a stop covers the run. */
const STOPPED = { error: "Everything here is stopped, so nothing goes to the code host until a person lifts the stop.", code: "stopped" };
const stopCovers = (sql: Database, source: string, run: string): boolean => {
  const org = (sql.query("select org_id from runs where source_id = ? and run_id = ?").get(source, run) as { org_id: string | null } | null)?.org_id ?? null;
  return stoppedFor(sql, { org, run }) !== null;
};
const gitHas = (dir: string, what: string): boolean => { try { safeGit(dir, ["cat-file", "-e", what]); return true; } catch { return false; } };
/** Puts the run's own worktree back where its start line says it was, from the record's mirror, so publish has the folder it works in. No -b, no force.
 *  "busy" when another Loki holds the record now: waiting for it here would stop this whole Hub, a person's stop with it. */
function restoreWorktree(base: Base, source: string, run: string): "busy" | void {
  const path = findRun(source, run)?.start.path, branch = base.branch;
  if (!path || !branch || existsSync(path) || !gitHas(base.git, `refs/heads/${branch}^{commit}`) || !keptRun(source, run)) return;
  try {
    const worktrees = join(base.record, "worktrees");
    mkdirSync(worktrees, { recursive: true });
    if (realpathSync(dirname(path)) !== realpathSync(worktrees)) return;
    withMirrorLock(base.record, () => {
      safeGit(base.git, ["worktree", "prune"]); // forgets only worktrees whose folder is gone
      safeGit(base.git, ["worktree", "add", path, branch]);
    }, 0);
  } catch (e) {
    if (/mirror\.lock held/.test(String((e as Error)?.message))) return "busy";
    // not restored: the caller answers the publish sentence
  }
}
/** The run's folder inside a worktree of Loki's own, copied back from the record when it is missing. True when the event log is there. */
function hasRunFolder(repo: string, source: string, run: string): boolean {
  const dir = join(repo, ".loki", "runs", run), kept = existsSync(dir) ? null : keptRun(source, run);
  if (kept) {
    try {
      rmSync(`${dir}.part`, { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      cpSync(kept, `${dir}.part`, { recursive: true });
      renameSync(`${dir}.part`, dir); // whole or not at all: the next press copies again
    } catch { return false; }
  }
  return existsSync(join(repo, eventsRelPath(run)));
}
/** sealedHeadOf for a run with no folder: over a copy of the receipt this computer kept or a runner sent. The hash the server recorded stays the anchor. */
function keptSealedHead(db: Db, source: string, run: string, receiptSha: string): SealedHead | { error: string } {
  const file = runFileOf(db, source, run, "receipt.json"), tmp = mkdtempSync(join(tmpdir(), "loki-seal-"));
  try {
    const dir = join(tmp, ".loki", "runs", run);
    mkdirSync(dir, { recursive: true });
    if (file) writeFileSync(join(dir, "receipt.json"), readFileSync(file));
    return sealedHeadOf(tmp, run, receiptSha);
  } catch { return { error: "the run's receipt.json cannot be read" }; } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export const RESOLUTIONS = ["upheld", "rejected", "withdrawn"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
const CHALLENGE = "goal.challenge", RESOLVED = "goal.challenge_resolved", DETAIL_MAX = 1_900; // the actions writer clips at 2,000
/** One reading a person can dispute: the current window, the window that opened the miss, or the first window after a replacement. */
export interface ReadingRef { record: string; sha256: string; which: "current" | "miss" | "first_after_replacement" }
export function readingsOf(view: Record<string, unknown> | null): ReadingRef[] {
  const obj = (v: unknown) => (v && typeof v === "object" ? v as Record<string, unknown> : null);
  const m = obj(view?.measurement), incident = obj(m?.incident), first = obj(obj(view?.replacement)?.first_window);
  const out: ReadingRef[] = [];
  const add = (record: unknown, sha: unknown, which: ReadingRef["which"]) => {
    if (typeof record === "string" && typeof sha === "string" && !out.some(r => r.record === record && r.sha256 === sha)) out.push({ record, sha256: sha, which });
  };
  add(m?.record, m?.sha256, "current");
  add(incident?.miss, incident?.miss_sha256, "miss");
  add(first?.record, first?.sha256, "first_after_replacement");
  return out;
}

export interface Challenge {
  id: number; record: string; sha256: string; reason: string; by: string; at: string; resolver: string;
  state: "open" | Resolution; resolved_by: string | null; resolved_at: string | null; resolution_reason: string | null;
}
export function challengesOf(sql: Database, target: string): Challenge[] {
  const read = (kind: string) => sql.query("select id, ts, result, detail from actions where kind = ? and target = ? order by id")
    .all(kind, target) as { id: number; ts: string; result: string; detail: string | null }[];
  const parse = (d: string | null): Record<string, string> => { try { return JSON.parse(d ?? "") as Record<string, string>; } catch { return {}; } };
  const resolved = read(RESOLVED);
  return read(CHALLENGE).map((r) => {
    const c = parse(r.detail), done = resolved.find(x => x.result === String(r.id)), said = done ? parse(done.detail) : null;
    const state = !done ? "open" as const : (RESOLUTIONS as readonly string[]).includes(said?.resolution ?? "") ? said!.resolution as Resolution : "open" as const;
    return { id: Number(r.id), record: c.record ?? "", sha256: c.sha256 ?? "", reason: c.reason ?? "not known", by: c.by ?? "not known", at: r.ts, resolver: c.resolver ?? "not known",
      state, resolved_by: said?.by ?? null, resolved_at: done?.ts ?? null, resolution_reason: said?.reason ?? null };
  });
}

export function registerDecisions(ctx: RouteCtx, deps: DecisionDeps = {}): void {
  const { app, act, db } = ctx;
  const sql: Database = ctx.sqlite ?? (db as unknown as { $client: Database }).$client;
  const now = deps.now ?? (() => new Date());
  const busy = new Set<string>();

  /** A scoped token: the run must be in its organisation (the same 404 an unknown run gets) and the token must hold `need`. Null when allowed. */
  const scopedRefusal = (c: Context, source: string, run: string, need: "runs:read" | "runs:write"): Response | null => {
    const a = currentActor();
    if (!a || a.kind === "owner") return null;
    if (!runInOrg(db, source, run, a, need === "runs:write")) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    if (!a.scopes.includes(need)) return c.json({ error: `this token lacks the ${need} scope`, code: "scope_missing" }, 403);
    return null;
  };
  const ids = (c: Context): { source: string; run: string } | null => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    return ID.test(source) && ID.test(run) && !source.includes("..") && !run.includes("..") ? { source, run } : null;
  };
  /** A write: JSON only, a browser Origin must be this host, and with no token set only a loopback peer and Host may write (fail closed). */
  const writeRefusal = (c: Context): Response | null => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json", code: "bad_content_type" }, 400);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    if (!ctx.token && !(ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")))) return c.json({ error: "without a Control Plane token only loopback requests may write", code: "loopback_only" }, 403);
    return null;
  };
  const readBody = async (c: Context): Promise<Record<string, unknown> | Response> => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "body too large", code: "body_too_large" }, 413);
    try { const b = JSON.parse(text || "{}") as unknown; return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : c.json({ error: "body must be a JSON object", code: "invalid_body" }, 400); } catch { return c.json({ error: "invalid JSON", code: "invalid_json" }, 400); }
  };

  const publishOrg = (source: string, run: string): string | null =>
    (sql.query("select coalesce(org_id, (select id from orgs where owner = 1)) as org from runs where source_id = ? and run_id = ?")
      .get(source, run) as { org: string | null } | null)?.org ?? null;
  const publishAction = (target: string) => sql.query("select id, ts, actor, org_id, result, detail from actions where kind = ? and target = ? order by id desc limit 1")
    .get(PUBLISH_OPERATION, target) as { id: number; ts: string; actor: string; org_id: string | null; result: string; detail: string | null } | null;
  const publicationPin = (v: RunView, checkout: string): PublishPin | null => {
    const origin = readOriginUrl(checkout), repo = githubRepoFromUrl(origin)?.toLowerCase();
    if (!v.receipt || !repo || hostOf(origin ?? "") !== "github.com" || repo !== v.originRepo?.toLowerCase()) return null;
    const sealed = sealedHeadOf(checkout, v.run, v.receipt);
    if ("error" in sealed || !sealed.target) return null;
    const baseRef = sealed.target.branch.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, "");
    if (!BRANCH.test(baseRef) || baseRef.includes("..")) return null;
    return { receipt: v.receipt, repo, head: sealed.head, branch: `loki/${v.run}`, base: sealed.target.sha, base_ref: baseRef };
  };
  const reconciliationOwner = (c: Context) =>
    ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")) && sameOrigin(c) && currentActor()?.kind === "owner";
  const reconciliationCandidate = (v: RunView) => {
    const target = `${v.source}/${v.run}`, action = publishAction(target);
    if (busy.has(`publish:${target}`) || !v.ended || v.prUrl || action?.result !== "reserved" || action.actor !== actorLabel() ||
        action.org_id !== publishOrg(v.source, v.run)) return null;
    const checkout = runFolderOf(db, v.source, v.run), pin = checkout && publicationPin(v, checkout);
    if (!checkout || !pin || action.detail !== JSON.stringify(pin)) return null;
    const dir = join(checkout, ".loki", "runs", v.run), marker = readRunJson(dir, "published-pr.json");
    const url = marker?.["url"], recordedAt = marker?.["at"];
    const pr = typeof url === "string" ? PR_URL.exec(url) : null;
    if (!pr || pr[1]?.toLowerCase() !== pin.repo || marker?.["run_id"] !== v.run || marker["existing"] !== false ||
        typeof recordedAt !== "string" || !(Date.parse(recordedAt) >= Date.parse(action.ts) && Date.parse(recordedAt) <= Date.now())) return null;
    return { action, checkout, dir, pin, url: pr[0], number: pr[2]!, recordedAt, marker };
  };
  const publishState = (v: RunView) => {
    const target = `${v.source}/${v.run}`, org = publishOrg(v.source, v.run);
    const last = publishAction(target);
    const pin = { source_id: v.source, run_id: v.run, receipt_sha256: v.receipt };
    if (!last) return { ...pin, state: "ready" as const };
    if (last.org_id === org && last.result === "published" && v.receipt && last.detail) {
      try {
        const proof = JSON.parse(last.detail) as { receipt: string; url: string };
        if (proof.receipt === v.receipt && typeof proof.url === "string") return { ...pin, state: "published" as const, pr_url: proof.url };
      } catch { /* an unreadable completion cannot settle the operation */ }
    }
    return { ...pin, state: "unconfirmed" as const };
  };
  app.get("/v1/runs/:source/:run/publish", (c) => sql.transaction(() => {
    c.header("Cache-Control", "no-store");
    const k = ids(c);
    if (!k) return c.json({ error: "invalid run id", code: "invalid_run_id" }, 400);
    const denied = scopedRefusal(c, k.source, k.run, "runs:read");
    if (denied) return denied;
    const v = runView(db, k.source, k.run);
    if (!v) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const state = publishState(v);
    const candidate = state.state === "unconfirmed" && reconciliationOwner(c) ? reconciliationCandidate(v) : null;
    return c.json({ ...state, ...(candidate ? { can_reconcile: true } : {}) });
  })());
  // An explicit reconciliation can record an existing effect. It cannot dispatch
  // publication or interpret an absent change as evidence of no effect.
  act.post("/v1/runs/:source/:run/publish/reconcile", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!ctx.local(c) || !reconciliationOwner(c))
      return c.json({ error: "Open this Hub on its machine as the owner.", code: "publish_reconcile_denied" }, 403);
    const k = ids(c), body = await readBody(c);
    if (body instanceof Response) return body;
    if (!k || Object.keys(body).length !== 1 || typeof body.receipt_sha256 !== "string" || !SHA256.test(body.receipt_sha256))
      return c.json({ error: "Choose the exact sealed attempt to reconcile.", code: "publish_receipt_changed" }, 400);
    const target = `${k.source}/${k.run}`;
    const held = () => c.json(PUBLISH_HELD, 409);
    try {
      const before = sql.transaction(() => {
        const v = runView(db, k.source, k.run);
        return v && v.receipt === body.receipt_sha256 ? reconciliationCandidate(v) : null;
      })();
      if (!before) return held();
      const { action, dir, pin, url, number, recordedAt } = before;
      const receiptFile = join(dir, "receipt.json");
      const signed = async () => {
        const result = await verifyReceipt(receiptFile);
        return result.verdict === "VERIFIED" && !result.inFlight && result.receiptSha256 === pin.receipt;
      };
      if (!await signed()) return held();
      const r = await (deps.gh ?? defaultGh)(["api", "--hostname", "github.com", "--method", "GET", `repos/${pin.repo}/pulls/${number}`]);
      if (r.code !== 0 || r.stdout.length > 1_000_000 || repeatedName(r.stdout) !== null) return held();
      const providerId = observedPublication(JSON.parse(r.stdout) as HostPull | null, pin, { url, number, run: k.run, reservedAt: action.ts, recordedAt });
      if (!providerId || !await signed()) return held();
      const confirmed = sql.transaction(() => {
        const v = runView(db, k.source, k.run);
        const current = v && reconciliationOwner(c) ? reconciliationCandidate(v) : null;
        if (!v || !current || JSON.stringify(current) !== JSON.stringify(before)) return null;
        recordAction(sql, { kind: PUBLISH_OPERATION, target, org: action.org_id, result: "published",
          detail: JSON.stringify({ ...pin, url, provider_id: providerId, reconciled: true }) });
        return publishState(v);
      }).immediate();
      return confirmed ? c.json(confirmed) : held();
    } catch { return held(); }
  });

  app.get("/v1/runs/:source/:run/decisions", (c) => sql.transaction(() => {
    const k = ids(c);
    if (!k) return c.json({ error: "invalid run id", code: "invalid_run_id" }, 400);
    const refused = scopedRefusal(c, k.source, k.run, "runs:read"); if (refused) return refused;
    const v = runView(db, k.source, k.run);
    if (!v) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const st = itemState(sql, v), ready = sql.query("select * from run_ready where source_id = ? and run_id = ? and receipt_sha256 = ?").get(k.source, k.run, v.receipt ?? "") as ReadyRow | null;
    const noSendBack = noNewStart(db, k.source, k.run);
    return c.json({
      ...(noSendBack ? { no_send_back: `${noSendBack}.` } : {}),
      source_id: v.source, run_id: v.run, display_label: v.label, decidable: v.ended && v.label === DISPLAY_READY && v.receipt !== null, receipt_sha256: v.receipt,
      pr_url: v.prUrl, items: st.items, all_fair: st.all_fair, decisions: decisionsOf(sql, v),
      ready: ready ? { by: ready.actor, at: ready.created_at, pr_url: ready.pr_url, head_sha: ready.head_sha, comment_posted: ready.comment_posted === 1, status_set: ready.status_set === 1 } : null,
    });
  }).deferred());

  app.post("/v1/runs/:source/:run/decisions", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    const done = (status: 200 | 400 | 403 | 404 | 409 | 413 | 422, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.decision", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    const w = writeRefusal(c); if (w) { audit(db, { kind: "run.decision", target, result: "refused", detail: "write guard" }); return w; }
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.decision", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const b = await readBody(c); if (b instanceof Response) return b;
    // A different Hub can receive the next seal or a decision while the body
    // is arriving. Check scope, current receipt, history and insert together.
    return sql.transaction(() => {
      const denied = scopedRefusal(c, k.source, k.run, "runs:write");
      if (denied) return denied;
      const no = actRefusal(db, "approve", target); if (no) return c.json(no.body, no.status);
      if (busy.has(target)) return done(409, "refused", { error: "This run is being marked ready. Refresh before deciding again.", code: "busy" });
      const decision = b.decision, rawItem = b.item, rawNote = b.note;
      if (typeof decision !== "string" || !(DECISIONS as readonly string[]).includes(decision)) return done(400, "refused", { error: `decision must be one of ${DECISIONS.join(", ")}`, code: "invalid_decision" });
      if (typeof rawItem !== "string" || clean(rawItem, MAX_ITEM + 1).length === 0 || rawItem.length > MAX_ITEM * 4) return done(400, "refused", { error: `item must be a non-empty string of at most ${MAX_ITEM} characters`, code: "invalid_item" });
      if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") return done(400, "refused", { error: "note must be a string", code: "invalid_note" });
      const want = clean(rawItem, MAX_ITEM), note = typeof rawNote === "string" && clean(rawNote, MAX_NOTE) ? clean(rawNote, MAX_NOTE) : null;
      const v = runView(db, k.source, k.run);
      if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
      if (!v.ended) return done(409, "refused", { error: "the run has not finished", code: "run_not_finished" });
      if (v.label !== DISPLAY_READY) return done(409, "refused", { error: `only a run labelled ${DISPLAY_READY} takes decisions; this one reads ${v.label?.replace(/_/g, " ") ?? "no label"}`, code: "not_ready_for_review", display_label: v.label });
      if (!v.receipt) return done(409, "refused", { error: "the run has no sealed receipt", code: "no_receipt" });
      if (b.receipt_sha256 !== undefined && b.receipt_sha256 !== v.receipt) return done(409, "refused", { error: "the receipt changed", code: "receipt_changed" });
      const held = decision === "fair" ? runHold(db, k.source, k.run) : null;
      if (held) return done(409, "refused", { error: held, code: "held_by_station" });
      const r = resolveItem(v.items, want);
      if ("error" in r) return done(r.error === "item_ambiguous" ? 409 : 422, "refused", { error: r.error === "item_ambiguous" ? "more than one holding item matches; send its id" : "no item that holds this run's label matches", code: r.error, ...(r.candidates ? { candidates: r.candidates } : {}), items: v.items.map((i) => ({ id: i.id, kind: i.kind, file: i.file })) });
      const caller = currentActor(), named = !caller || caller.kind === "owner" ? stopOrderOf(b) : null; // #956: the entry from chat holds the owner's token and names the person who said yes
      const who = named ? `${named.by} (${named.from})` : actorLabel(), at = now().toISOString(), it = r.item;
      // Even a first submission may have been composed before the replacement seal.
      // Keep the decision check for retained history whose older events have expired.
      if (b.receipt_sha256 === undefined && (v.resealed || sql.query(
        "select 1 from run_decisions where source_id = ? and run_id = ? and item_id = ? and receipt_sha256 <> ? limit 1"
      ).get(k.source, k.run, it.id, v.receipt)))
        return done(409, "refused", { error: "Refresh and send the current receipt hash before deciding again.", code: "receipt_changed" });
      // Idempotent: the same person sending the same decision and note on the same receipt again changes nothing and is answered as before.
      const last = sql.query("select * from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? and item_id = ? order by id desc limit 1").get(k.source, k.run, v.receipt, it.id) as DecisionRow | null;
      // A delayed duplicate cannot replace a newer decision or reopen a resolved dispute.
      const replay = decision === "not_fair" && last && sql.query(
        "select 1 from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? and item_id = ? and decision = 'not_fair' and actor = ? and note is ? limit 1"
      ).get(k.source, k.run, v.receipt, it.id, who, note);
      let row: DecisionRow, existing = false;
      if (last && (replay || (last.decision === decision && last.actor === who && (last.note ?? null) === note))) { row = last; existing = true; }
      else {
        row = sql.query("insert into run_decisions (source_id, run_id, receipt_sha256, item_id, item_kind, item_file, item_raw, decision, note, actor, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning *")
          .get(k.source, k.run, v.receipt, it.id, it.kind.slice(0, 200), it.file, it.raw.slice(0, 4000), decision, note, who, at) as DecisionRow;
      }
      const st = itemState(sql, v), item = st.items.find(i => i.id === it.id);
      const body: Record<string, unknown> = { ok: true, existing, decision: { id: row.id, item_id: row.item_id, item_kind: row.item_kind, item_file: row.item_file, decision: row.decision, note: row.note, by: row.actor, at: row.created_at, receipt_sha256: row.receipt_sha256, ...(item?.dispute && { dispute: item.dispute }) }, all_fair: st.all_fair };
      const noSendBack = row.decision === "not_fair" ? noNewStart(db, k.source, k.run) : null;
      if (row.decision === "not_fair" && (!existing || (row.actor === who && row.note === note))) Object.assign(body, noSendBack ? { no_send_back: `${noSendBack}.` } : { retry: retryPayload(k.source, k.run, it, row.note) });
      return done(200, existing ? "unchanged" : "ok", body, `${decision} item ${it.id} (${it.kind.slice(0, 80)}) receipt ${v.receipt.slice(0, 12)}`);
    }).immediate();
  });

  // Challenges. A goal's readings come from its own folder on this machine, never from the caller.
  const goals = statusReader(deps.goalStatus ?? ((dir) => askStatus(ctx.startBin ?? "loki", dir)));
  /** The goal page's own access: this machine, this Hub's origin, the owner. */
  const goalRefusal = (c: Context): Response | null => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.", code: "loopback_only" }, 403);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    const a = currentActor();
    return a && a.kind !== "owner" ? c.json({ error: "Only the owner of this machine may open a goal here.", code: "owner_only" }, 403) : null;
  };
  /** Where the goal is kept, and the key its rows are kept under. The folder is part of the key: two checkouts can hold the same goal text. */
  const goalHome = (c: Context): { id: string; dir: string; target: string } | Response => {
    const id = c.req.param("id") ?? "", repo = c.req.query("repo");
    const hits = /^[0-9a-f]{16}$/.test(id) ? goalCheckouts(db, ctx.repoDir).filter(x => (!repo || x.name === repo || x.own === repo) && existsSync(join(x.dir, ".loki", "milestones", `${id}.json`))) : [];
    if (!hits.length) return c.json({ error: "goal not found", code: "goal_not_found" }, 404);
    if (hits.length > 1) return c.json({ error: "More than one repository holds this goal. Name one.", code: "repo_needed" }, 409);
    return { id, dir: hits[0]!.dir, target: `goal:${id}:${createHash("sha256").update(hits[0]!.dir).digest("hex").slice(0, 16)}` };
  };
  /** The goal's outcome as its folder reports it now; null when it cannot be read. */
  const goalReading = async (home: { id: string; dir: string }): Promise<Record<string, unknown> | null> => {
    const a = await goals.read(home.dir);
    if (!a || !("program" in a) || a.program?.program_id !== home.id) return null;
    const p = a.program as { goal_sha256?: unknown; ledger?: { outcome?: unknown } };
    return typeof p.goal_sha256 === "string" ? goalOutcomeView(p.ledger?.outcome, p.goal_sha256) : null;
  };
  const goalBody = (target: string, view: Record<string, unknown> | null) => {
    const readings = view ? readingsOf(view) : [];
    // reading_shown null: the goal could not be read, so whether that reading is still shown is not known
    const challenges = challengesOf(sql, target).map(x => ({ ...x, reading_shown: view ? readings.some(r => r.record === x.record && r.sha256 === x.sha256) : null }));
    return { outcome_read: view ? "read" : "not available", readings, disputed: challenges.some(x => x.state === "open"), challenges, proposals: proposalsOf(sql, target) };
  };
  act.get("/v1/goals/:id/challenges", async (c) => {
    const no = goalRefusal(c); if (no) return no;
    const home = goalHome(c); if (home instanceof Response) return home;
    const view = await goalReading(home);
    noteMiss(sql, home.target, missOf(view));
    c.header("Cache-Control", "no-store");
    return c.json(goalBody(home.target, view));
  });
  /** A write by a person on a goal: the page's access, the write guard, then the right to decide. */
  const goalWrite = async (c: Context): Promise<{ home: { id: string; dir: string; target: string }; b: Record<string, unknown>; who: string } | Response> => {
    const no = goalRefusal(c) ?? writeRefusal(c); if (no) return no;
    const home = goalHome(c); if (home instanceof Response) return home;
    const right = actRefusal(db, "approve", home.target); if (right) return c.json(right.body, right.status);
    const b = await readBody(c); if (b instanceof Response) return b;
    const caller = currentActor(), named = !caller || caller.kind === "owner" ? stopOrderOf(b) : null;
    return { home, b, who: named ? `${named.by} (${named.from})` : actorLabel() };
  };
  const words = (v: unknown): string | null => (typeof v === "string" && v.length <= MAX_NOTE && clean(v, MAX_NOTE) ? clean(v, MAX_NOTE) : null);

  act.post("/v1/goals/:id/challenges", async (c) => {
    const w = await goalWrite(c); if (w instanceof Response) return w;
    const { home, b, who } = w, reason = words(b.reason), resolver = words(b.resolver);
    if (!reason || !resolver || typeof b.record !== "string" || typeof b.sha256 !== "string")
      return c.json({ error: `record, sha256, reason and resolver are needed; reason and resolver are at most ${MAX_NOTE} characters`, code: "invalid_challenge" }, 400);
    const view = await goalReading(home);
    if (!view) return c.json({ error: "This goal's outcome cannot be read now, so nothing was recorded.", code: "reading_unavailable" }, 503);
    noteMiss(sql, home.target, missOf(view));
    if (!readingsOf(view).some(r => r.record === b.record && r.sha256 === b.sha256))
      return c.json({ error: "That reading is not one this goal shows now. Refresh and challenge again.", code: "reading_changed" }, 409);
    const detail = JSON.stringify({ record: b.record, sha256: b.sha256, reason, resolver, by: who });
    if (detail.length > DETAIL_MAX) return c.json({ error: "The reason is too long to keep whole. Shorten it.", code: "body_too_large" }, 413);
    return sql.transaction(() => {
      const open = challengesOf(sql, home.target).find(x => x.state === "open" && x.record === b.record && x.sha256 === b.sha256);
      if (open && !(open.by === who && open.reason === reason && open.resolver === resolver))
        return c.json({ error: "That reading already has an open challenge.", code: "already_open", challenge: open.id }, 409);
      if (!open) recordAction(sql, { kind: CHALLENGE, target: home.target, result: "open", detail });
      return c.json({ ok: true, existing: !!open, ...goalBody(home.target, view) });
    }).immediate();
  });

  act.post("/v1/goals/:id/challenges/:challenge/resolve", async (c) => {
    const w = await goalWrite(c); if (w instanceof Response) return w;
    const { home, b, who } = w, reason = words(b.reason), resolution = b.resolution;
    if (!reason || typeof resolution !== "string" || !(RESOLUTIONS as readonly string[]).includes(resolution))
      return c.json({ error: `resolution must be one of ${RESOLUTIONS.join(", ")}, with a reason of at most ${MAX_NOTE} characters`, code: "invalid_resolution" }, 400);
    const detail = JSON.stringify({ resolution, reason, by: who });
    if (detail.length > DETAIL_MAX) return c.json({ error: "The reason is too long to keep whole. Shorten it.", code: "body_too_large" }, 413);
    return sql.transaction(() => {
      const found = challengesOf(sql, home.target).find(x => String(x.id) === c.req.param("challenge"));
      if (!found) return c.json({ error: "challenge not found", code: "challenge_not_found" }, 404);
      if (found.state !== "open") return found.state === resolution ? c.json({ ok: true, existing: true, challenge: found }) : c.json({ error: "That challenge is already resolved.", code: "already_resolved", challenge: found }, 409);
      recordAction(sql, { kind: RESOLVED, target: home.target, result: String(found.id), detail });
      return c.json({ ok: true, existing: false, challenge: challengesOf(sql, home.target).find(x => x.id === found.id) });
    }).immediate();
  });

  act.post("/v1/goals/:id/runbook-proposals/:miss/decide", async (c) => {
    const w = await goalWrite(c); if (w instanceof Response) return w;
    const { home, b, who } = w, decision = b.decision, note = b.note === undefined || b.note === null ? null : words(b.note);
    if ((decision !== "accept" && decision !== "decline") || (b.note && !note) || JSON.stringify({ decision, note, by: who }).length > DETAIL_MAX)
      return c.json({ error: `decision must be accept or decline; a note is at most ${MAX_NOTE} characters`, code: "invalid_decision" }, 400);
    const r = decideProposal(sql, home.target, c.req.param("miss") ?? "", decision, note, who);
    if (!r) return c.json({ error: "proposal not found", code: "proposal_not_found" }, 404);
    if (r.conflict) return c.json({ error: "That proposal is already decided.", code: "already_decided", proposal: r.proposal }, 409);
    return c.json({ ok: true, proposal: r.proposal, say: "Recorded. No file or system was changed." });
  });

  // publish: a finished, sealed run whose pull request was not opened is published by the installed loki (PUBLISH_ARGV in spawn.ts, the one
  // place its argv is spelled) in the run's own checkout. The reservation survives lost replies and process restarts. After dispatch an ambiguous
  // outcome stays held: an authorized read returns the retained result only for the exact current seal. A legacy local PR marker cannot settle it.
  act.post("/v1/runs/:source/:run/publish", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    type S = 200 | 400 | 403 | 404 | 409 | 413 | 502;
    const done = (status: S, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.publish", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.publish", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const actor = currentActor();
    const may = mayAct(actor, "publish"); if (!may.ok) return done(403, "refused", { error: may.why, code: may.code === "person_only" ? "person_only" : "role_cannot_approve" });
    const b = await readBody(c); if (b instanceof Response) return b;
    const v = runView(db, k.source, k.run);
    if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
    if (!v.ended) return done(409, "refused", { error: "the run has not finished", code: "run_not_finished" });
    if (!v.receipt) return done(409, "refused", { error: "the run has no sealed receipt, so there is nothing to publish", code: "no_receipt" });
    if (b.receipt_sha256 !== undefined && b.receipt_sha256 !== v.receipt)
      return done(409, "refused", { error: "The sealed result has changed. Refresh this attempt.", code: "publish_receipt_changed" });
    const retained = publishState(v);
    if (retained.state === "unconfirmed") return done(409, "held", PUBLISH_HELD);
    if (retained.state === "published") return done(200, "unchanged", { ok: true, existing: true, pr_url: retained.pr_url, command: PUBLISH_ARGV("loki", k.run).slice(1).join(" ") });
    if (v.prUrl) return done(409, "refused", { error: "this run already has a pull request", code: "pr_exists", pr_url: v.prUrl });
    // A pull request an earlier publish opened (published-pr.json; the signed log is never appended, so v.prUrl stays null) is answered as success.
    const already = runDetail(db, k.source, k.run)?.delivery.published?.url ?? null;
    if (already) {
      const checkout = runFolderOf(db, k.source, k.run);
      if (!checkout || changeAt(readOriginUrl(checkout) ?? "", already) === null) return done(409, "held", PUBLISH_HELD);
      return done(200, "unchanged", { ok: true, existing: true, pr_url: already, command: PUBLISH_ARGV("loki", k.run).slice(1).join(" ") }, `already published ${already}`);
    }
    if (!PUBLISHABLE.includes(String(v.label ?? ""))) return done(409, "refused", { error: `only a run labelled VERIFIED, ${DISPLAY_READY} or NOT PROVEN is published; this one reads ${v.label?.replace(/_/g, " ") ?? "no label"}`, code: "not_publishable", display_label: v.label });
    // the page and this route ask the same answer (result_lines.ts): the work is merged already, or the run changed nothing, was refused, or never tried
    const piece = pieceFor(db, k.run, undefined), merged = piece?.pr?.state === "merged" && piece.runs.some((x) => x.source_id === k.source && x.run_id === k.run) ? piece.pr.url : null;
    const no = merged ? mergedNoOpen(merged) : resultLines(db, k.source, k.run)?.no_open ?? null;
    if (no) return done(409, "refused", { error: no.say, code: no.code, ...(merged ? { pr_url: merged } : {}) });
    if (stopCovers(sql, k.source, k.run)) return done(409, "refused", STOPPED);
    let repo = runFolderOf(db, k.source, k.run) ?? ""; // local_repos, else the record index (a run in a Loki-managed worktree)
    const base = repo ? null : runBaseOf(db, k.source, k.run);
    const gone = () => done(404, "refused", { error: notLocalSentence("publish"), code: "repo_not_local" });
    if (!repo && (base?.kind !== "mirror" || !base.branch)) return gone();
    const key = `publish:${k.source}/${k.run}`;
    if (busy.has(key)) return done(409, "refused", { error: "this run is already being published", code: "busy" });
    busy.add(key);
    try {
      if (base) {
        if (restoreWorktree(base, k.source, k.run) === "busy") return done(409, "refused", { error: "Loki is working in its copy of this repository now, so nothing was published. Press again in a moment.", code: "busy" });
        repo = runFolderOf(db, k.source, k.run) ?? "";
        if (!repo) return gone();
      }
      if (managedWorktree(repo) && !hasRunFolder(repo, k.source, k.run)) return gone();
      const argv = PUBLISH_ARGV(deps.bin ?? ctx.startBin ?? "loki", k.run), shown = argv.slice(1).join(" ");
      const origin = readOriginUrl(repo) ?? "", org = publishOrg(k.source, k.run);
      const runDir = join(repo, ".loki", "runs", k.run);
      const localReceipt = () => readRunJson(runDir, "receipt.json")?.["receipt_sha256"];
      if (!origin || localReceipt() !== v.receipt)
        return done(409, "refused", { error: "The checkout does not hold this sealed result. Restore the matching checkout and refresh.", code: "publish_receipt_changed" });
      if (runJsonState(runDir, "published-pr.json") !== null) return done(409, "held", PUBLISH_HELD);
      const reserved = sql.transaction(() => {
        const fresh = runView(db, k.source, k.run);
        if (!fresh || fresh.receipt !== v.receipt || publishOrg(k.source, k.run) !== org || scopedRefusal(c, k.source, k.run, "runs:write") ||
          stopCovers(sql, k.source, k.run) || publishState(fresh).state !== "ready") return false;
        recordAction(sql, { kind: PUBLISH_OPERATION, target, org, result: "reserved",
          detail: JSON.stringify(publicationPin(fresh, repo) ?? { receipt: v.receipt }) });
        return true;
      }).immediate();
      if (!reserved) return done(409, "held", PUBLISH_HELD);
      let r: Awaited<ReturnType<typeof runCollect>>;
      try { r = await (deps.publish ?? ((a, cwd) => runCollect(a, cwd)))(argv, repo); }
      catch { return done(502, "held", PUBLISH_HELD); }
      if (r.exit !== 0) return done(502, "error", { ...commandFailed(`${r.stdout}\n${r.stderr}`, PUBLISH_HELD.error), code: "publish_failed", exit: r.exit }, `exit ${r.exit}`);
      // loki start --resume prints "published run <id>: PR <url>" (or "PR reused <url>") on a new pull request and "publish: run <id> already opened its
      // pull request: <url>" when one exists; both exit 0 and both are success. Read both streams: the line goes to stdout today.
      const printed = otherHostFor(origin) ? null : prUrlIn(`${r.stdout}\n${r.stderr}`.split(/\r?\n/).filter(line =>
        line.startsWith(`published run ${k.run}: PR `) || line.startsWith(`publish: run ${k.run} already opened its pull request: `)).join("\n"));
      const repoOf = printed ? PR_URL.exec(printed)![1]!.toLowerCase() : null;
      // Another code host: the printed words prove nothing. The record the command wrote for this run does, when its link lies under the checkout's origin.
      const url = printed ?? (() => {
        const rec = readRunJson(runDir, "published-pr.json"), link = rec?.["url"];
        return rec?.["run_id"] === k.run && typeof link === "string" && changeAt(origin, link) !== null ? link : null;
      })();
      if (!url || localReceipt() !== v.receipt || readOriginUrl(repo) !== origin ||
        (printed && (!v.originRepo || repoOf !== v.originRepo.toLowerCase() || changeAt(origin, printed) === null)))
        return done(502, "error", { ...commandFailed(`${r.stdout}\n${r.stderr}`, PUBLISH_HELD.error), code: "publish_unconfirmed" });
      const confirmed = sql.transaction(() => {
        const fresh = runView(db, k.source, k.run);
        if (!fresh || fresh.receipt !== v.receipt || publishOrg(k.source, k.run) !== org) return false;
        recordAction(sql, { kind: PUBLISH_OPERATION, target, org, result: "published", detail: JSON.stringify({ receipt: v.receipt, url }) });
        return true;
      }).immediate();
      if (!confirmed) return done(409, "held", PUBLISH_HELD);
      return done(200, "ok", { ok: true, pr_url: url, command: shown }, `${shown} opened ${url}`);
    } finally { busy.delete(key); }
  });

  // ready touches GitHub with this machine's gh login, so it lives on the loopback-only router, as stop, retry and resume do.
  act.post("/v1/runs/:source/:run/ready", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    type S = 200 | 400 | 403 | 404 | 409 | 413 | 502;
    const done = (status: S, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.ready", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.ready", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const actor = currentActor();
    const may = mayAct(actor, "publish"); if (!may.ok) return done(403, "refused", { error: may.why, code: may.code === "person_only" ? "person_only" : "role_cannot_approve" });
    const b = await readBody(c); if (b instanceof Response) return b;
    const v = runView(db, k.source, k.run);
    if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
    if (!v.ended || v.label !== DISPLAY_READY || !v.receipt) return done(409, "refused", { error: `only a finished run labelled ${DISPLAY_READY} with a sealed receipt can be marked ready`, code: "not_ready_for_review", display_label: v.label });
    if (b.receipt_sha256 !== undefined && b.receipt_sha256 !== v.receipt)
      return done(409, "refused", { error: "the receipt changed", code: "receipt_changed" });
    const st = itemState(sql, v);
    if (!st.all_fair) return done(409, "refused", { error: "every item that holds the label must be decided fair on the current receipt first", code: "not_all_fair", open: st.items.filter((i) => i.decision !== "fair").map((i) => ({ id: i.id, kind: i.kind, file: i.file, decision: i.decision })) });
    const held = runHold(db, k.source, k.run);
    if (held) return done(409, "refused", { error: held, code: "held_by_station" });
    const prev = sql.query("select * from run_ready where source_id = ? and run_id = ? and receipt_sha256 = ?").get(k.source, k.run, v.receipt) as ReadyRow | null;
    // Done before (comment and status both set): answered as before. A ready whose comment or status failed is retried: only the missing part is redone.
    if (prev && prev.comment_posted === 1 && prev.status_set === 1) return done(200, "unchanged", { ok: true, existing: true, pr_url: prev.pr_url, by: prev.actor, at: prev.created_at, comment_posted: true, status_set: true });
    if (stopCovers(sql, k.source, k.run)) return done(409, "refused", STOPPED);
    const pm = PR_URL.exec(v.prUrl ?? "");
    if (!pm) return done(409, "refused", { error: "the run has no GitHub pull request", code: "no_pull_request" });
    const folder = runFolderOf(db, k.source, k.run); // local_repos, else the record index (a run in a Loki-managed worktree); the head rule below is unchanged
    const base = folder ? null : runBaseOf(db, k.source, k.run), git = folder ?? base?.git;
    const gone = () => done(404, "refused", { error: notLocalSentence("ready"), code: "repo_not_local" });
    if (!git) return gone();
    const sealedNow = () => (folder ? sealedHeadOf(folder, k.run, v.receipt!) : keptSealedHead(db, k.source, k.run, v.receipt!));
    // The base is not the folder the run worked in. A policy the sealed commit carries and the base does not show would be skipped, so such a run is not marked
    // ready through it (a bare mirror shows none).
    if (base) {
      const s = sealedNow();
      if ("error" in s) return done(409, "refused", { error: `the sealed commit cannot be confirmed: ${s.error}`, code: "receipt_unverifiable" });
      if (!gitHas(git, `${s.head}^{commit}`) || ["json", "yaml"].some((x) => gitHas(git, `${s.head}:.loki/policies.${x}`) && !existsSync(join(git, ".loki", `policies.${x}`)))) return gone();
    }
    // The pinned origin: this checkout's remote.origin.url, which must name the repository the run recorded in its signed prefix and the pull request's.
    const origin = (deps.originOf ?? readOriginUrl)(git), originRepo = githubRepoFromUrl(origin);
    if (!origin || !originRepo || originRepo.toLowerCase() !== (v.originRepo ?? "").toLowerCase() || originRepo.toLowerCase() !== pm[1]!.toLowerCase()) return done(409, "refused", { error: "the checkout's origin, the run's repository and the pull request's repository differ", code: "origin_mismatch" });
    const gate = (deps.policy ?? ((dir, run) => policyGate(dir, "pr", process.env, undefined, undefined, run)))(git, k.run);
    if (gate.decision === "deny") return done(403, "refused", { error: `the policy denies it: ${clean(gate.reason, 300)}`, code: "policy_denied" });
    if (gate.decision === "approval") return done(409, "refused", { error: `the policy requires an approval first: ${clean(gate.reason, 300)}`, code: "policy_requires_approval", ...(gate.record ? { decision_id: gate.record.id, approve: `loki policy approve ${gate.record.id}` } : {}) });
    // The commit the receipt sealed, from this machine's copy of the receipt; without it nothing is marked (fail closed), and GitHub is not called.
    const sealed = sealedNow();
    if ("error" in sealed) return done(409, "refused", { error: `the sealed commit cannot be confirmed: ${sealed.error}`, code: "receipt_unverifiable" });
    const key = `${k.source}/${k.run}`;
    if (busy.has(key)) return done(409, "refused", { error: "this run is already being marked ready", code: "busy" });
    const dir = mkdtempSync(join(tmpdir(), "loki-ready-"));
    busy.add(key);
    try {
      const gh = deps.gh ?? defaultGh;
      const view = await gh(["pr", "view", v.prUrl!, "--repo", originRepo, "--json", "url,number,state,isDraft,headRefName,headRefOid,body"]);
      if (view.code !== 0) return done(502, "error", { error: `gh pr view failed (exit ${view.code})`, code: "github_failed" });
      let pr: { url?: unknown; number?: unknown; state?: unknown; isDraft?: unknown; headRefName?: unknown; headRefOid?: unknown; body?: unknown };
      try { pr = JSON.parse(view.stdout.slice(0, 1_000_000)) as typeof pr; } catch { return done(502, "error", { error: "gh pr view returned unreadable output", code: "github_failed" }); }
      const branch = typeof pr.headRefName === "string" ? pr.headRefName : "", head = typeof pr.headRefOid === "string" ? pr.headRefOid : "";
      if (pr.url !== v.prUrl || String(pr.number) !== pm[2] || !BRANCH.test(branch) || branch.includes("..") || !SHA1.test(head)) return done(502, "error", { error: "gh pr view did not describe this pull request", code: "github_failed" });
      if (String(pr.state).toUpperCase() !== "OPEN") return done(409, "refused", { error: "the pull request is not open", code: "pr_not_open" });
      // Head drift: a push after the seal (by anyone) is code the receipt never covered, so nothing is marked, commented or given a status.
      if (!(await headCovered(git, k.run, sealed, head))) return done(409, "refused", { error: "the pull request head is not the commit the receipt sealed; a push after the run is not covered by its receipt", code: "head_moved", sealed_head: sealed.head, pr_head: head }, `head_moved sealed ${sealed.head} pr ${head}`);
      const current = runView(db, k.source, k.run);
      if (!current || current.receipt !== v.receipt || current.prUrl !== v.prUrl || !current.ended || current.label !== DISPLAY_READY) {
        return done(409, "refused", { error: "The run changed during the GitHub check. Refresh before marking ready.", code: "receipt_changed" });
      }
      if (stopCovers(sql, k.source, k.run)) return done(409, "refused", STOPPED);
      const currentHold = runHold(db, k.source, k.run);
      if (currentHold) return done(409, "refused", { error: currentHold, code: "held_by_station" });
      const latest = itemState(sql, current);
      if (!latest.all_fair || JSON.stringify(latest.items) !== JSON.stringify(st.items)) {
        return done(409, "refused", { error: "The holding items or decisions changed. Refresh before marking ready.", code: "not_all_fair" });
      }
      const env: NodeJS.ProcessEnv = { ...process.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin };
      delete env.LOKI_CONTROL_TOKEN;
      const script = deps.pushScript ?? DEFAULT_PUSH_SH;
      if (pr.isDraft === true) {
        // pr-ready replaces the body, so it is sent back as GitHub holds it now; the script checks the URL is the pinned owner's PR for the branch.
        const bodyFile = join(dir, "body.md"); writeFileSync(bodyFile, typeof pr.body === "string" ? pr.body : "");
        const r = runPrReady({ repoDir: git, branch, bodyFile, url: v.prUrl!, pinnedOrigin: origin, scriptPath: script, env });
        if (!r.ok) return done(502, "error", { error: `the pull request was not marked ready: ${clean(r.reason, 300)}`, code: "github_failed" });
      }
      // The owner's name on this Hub is the computer's account name, which is nobody's business on GitHub; the comment is posted with the owner's own GitHub login anyway.
      const who = actorLabel(), a = currentActor(), shown = !a || a.kind === "owner" ? "the owner of this Loki Control Plane" : who, at = now().toISOString();
      // A retry redoes only what failed before: a comment already posted is never posted twice.
      let commented = prev?.comment_posted === 1;
      if (!commented) {
        const commentFile = join(dir, "comment.md"); writeFileSync(commentFile, acceptedComment(shown, v.receipt, st.items, at));
        try { commented = spawnSync("bash", [script, "comment", pm[2]!, commentFile], { env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" }).status === 0; } catch { commented = false; }
      }
      const statusSet = (prev?.head_sha === head && prev.status_set === 1) || runReceiptStatus({ repoDir: git, sha: head, state: "pending", description: acceptedDescription(shown), pinnedOrigin: origin, scriptPath: script, env });
      const accepted = st.items.map((i) => ({ id: i.id, kind: i.kind, file: i.file, by: i.decided_by, at: i.decided_at }));
      if (prev) sql.query("update run_ready set comment_posted = ?, status_set = ?, head_sha = ? where source_id = ? and run_id = ? and receipt_sha256 = ?").run(commented ? 1 : 0, statusSet ? 1 : 0, head, k.source, k.run, v.receipt);
      else sql.query("insert or ignore into run_ready (source_id, run_id, receipt_sha256, pr_url, head_sha, actor, items, comment_posted, status_set, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(k.source, k.run, v.receipt, v.prUrl!, head, who, JSON.stringify(accepted), commented ? 1 : 0, statusSet ? 1 : 0, at);
      return done(200, "ok", { ok: true, existing: false, ...(prev ? { retried: true } : {}), pr_url: v.prUrl, was_draft: pr.isDraft === true, comment_posted: commented, status_set: statusSet, status: { context: "loki/receipt", state: "pending", description: acceptedDescription(shown) }, accepted },
        `${prev ? "retried" : "marked"} ready ${v.prUrl} receipt ${v.receipt.slice(0, 12)} head ${head.slice(0, 12)} items ${accepted.map((a) => a.id).join(",")} comment ${commented} status ${statusSet}`);
    } finally {
      busy.delete(key);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
