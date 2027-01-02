// The work index: one row per piece of work, kept as events arrive, so the list of work, its counts by state, its sort and its pages are read from a table and never from every run.
// New file: routes/work.ts owns how a piece of work is derived from its runs (derive) and how one is shown; no module owned storing the result, keeping it true, or asking it
// questions (a filter, a sort, a cursor, counts that add up). Nothing here decides what waits on a person: it stores what derive and waitingOf say, in the six words of the plan.
//
// How it stays true. Events arrive through ingest, which stamps each with received_at (indexed): syncWork reads the runs that got an event since its mark and derives their pieces again.
// What does not arrive as an event (a pull request merged, a mark of a person, an item back in the queue, an answer) is read as a signature of a few counts and newest times; when it
// changed, every piece that is still open is derived again. A merged or a closed piece is final until one of its runs gets an event. A store that has no index yet (an upgrade) is
// filled in full on the first read.
import { and, asc, desc, eq, inArray, isNotNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { within, type View } from "../db/company.ts";
import { hasTable, type Db } from "../db/migrate.ts";
import { ownerOrg } from "../db/tenancy.ts";
import { damagedWork } from "../db/unreadable.ts";
import { events, prOutcomes, prState, runs, runTrust, workIndex, workRuns } from "../db/schema.ts";
import { actorStore } from "./actor.ts";
import { refoldSafely } from "./changes.ts";
import { readResult } from "./integrity.ts";
import { riskOf } from "./risk_reading.ts";
import { hubVersion } from "./repos.ts";
import { HOLD_LABELS, plainHold } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import { dirHeld, resultLines, shownOf, type ResultLines } from "./result_lines.ts";
import { DISPLAY_TYPES, displayFor, readReceipts, rereadOf, titleOf, underReceipt, utcText, runRow } from "./runs.ts";
import { goalOfChange } from "./routes/programs.ts";
import { folderSources, unnamedFolders } from "./routes/workspace.ts";
import { addressBase, addressPiece, derive, eventsOf, groupOf, keyOf, pointIsRun, type IsRun, type Item, type Row } from "./routes/work.ts";

export const INDEX_VERSION = "8"; // 8: issue and address work is partitioned by its original tenant, repository and host
export const STATES = ["queued", "running", "waiting", "ready", "merged", "closed"] as const;
export type WorkState = (typeof STATES)[number];
export const CLOSED_BECAUSE = ["stopped", "done", "given_up", "pr_closed", "seen"] as const;
export type ClosedBecause = (typeof CLOSED_BECAUSE)[number];
export const PROOFS = ["verified", "tested", "not_proven", "failed", "not_checked"] as const;
export type ProofLabel = (typeof PROOFS)[number];
/** The states a piece can still leave without a new event in its runs. */
const OPEN = ["queued", "running", "waiting", "ready"] as const;
export const SORTS = ["updated", "started", "cost", "attempts", "age", "risk"] as const;
export type IndexRow = typeof workIndex.$inferSelect;
type Put = typeof workIndex.$inferInsert;

const FLOOR = "1970-01-01T00:00:00.000Z";
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);

// ---- what a piece is ----
/** The words of the proof labels, the one server copy: Needs you and the export take them from here. */
export const PROOF_WORDS: Readonly<Record<string, string>> = { verified: "Verified", tested: "Tested", not_proven: "Not proven", failed: "Failed", not_checked: "Not checked yet" };
export function proofLabel(verdict: string, ended: boolean): ProofLabel {
  const v = verdict.toUpperCase();
  return !ended ? "not_checked" : /^(VERIFIED|ALREADY_SATISFIED)/.test(v) ? "verified" : v.startsWith("TESTED") ? "tested" : /^(FAILED|TAMPERED)/.test(v) ? "failed" : /^(NOT_PROVEN|SPEC_CONFLICT|UNVERIFIED)/.test(v) ? "not_proven" : "not_checked";
}
/** Whether this Hub checked the signature of a run's record. */
export type SigState = "checked" | "not_checked";
export const sigOf = (db: Db, source: string, run: string): SigState => (runRow(db, source, run)?.sigChecked === 1 ? "checked" : "not_checked");
/** Every promise is met and the word is still not a pass: the count alone would not say what is missing. */
export const heldAllMet = (label: string, proven: number, total: number): boolean => (label === "not_proven" || label === "failed") && total > 0 && proven >= total;
const MISSING_MAX = 160;
/** The attempt whose proof a row holds: the one whose pull request was merged, else the newest (routes/work.ts derive, shown), for a reader that has the row and not the piece.
 *  Answered for many rows at once, 400 a query, by row id; sig says whether that attempt's signature was checked. */
export function toldByAll(db: Db, rows: readonly Pick<IndexRow, "id" | "state" | "latestSource" | "latestRun">[]): Map<string, { source_id: string; run_id: string; sig: SigState }> {
  const slices = <T,>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / 400) }, (_, i) => xs.slice(i * 400, i * 400 + 400));
  const runAt = new Map<string, { source_id: string; run_id: string; endedAt: string | null; sig: number | null }>();
  const cols = { source_id: runs.sourceId, run_id: runs.runId, endedAt: runs.endedAt, sig: runs.sigChecked };
  for (const ids of slices([...new Set(rows.map((r) => r.latestRun))]))
    for (const x of db.select(cols).from(runs).where(inArray(runs.runId, ids)).all()) runAt.set(`${x.source_id}/${x.run_id}`, x);
  const merged = (t: typeof prState | typeof prOutcomes) => db.select({ u: t.prUrl }).from(t).where(eq(t.state, "merged"));
  const prRuns = new Map<string, { source_id: string; run_id: string; endedAt: string | null; sig: number | null }>();
  const mergedIds = rows.filter((r) => r.state === "merged").map((r) => r.id);
  const isMerged = !mergedIds.length ? undefined : hasTable(db.$client, "pr_outcomes") ? sql`(${inArray(runs.prUrl, merged(prState))} or ${inArray(runs.prUrl, merged(prOutcomes))})` : inArray(runs.prUrl, merged(prState));
  for (const ids of slices(mergedIds))
    for (const x of db.select({ w: workRuns.workId, ...cols }).from(workRuns).innerJoin(runs, and(eq(runs.sourceId, workRuns.sourceId), eq(runs.runId, workRuns.runId)))
      .where(and(inArray(workRuns.workId, ids), isMerged)).orderBy(desc(runs.startedAt)).all()) if (!prRuns.has(x.w)) prRuns.set(x.w, x);
  const distrusted = new Set(rows.length ? db.select({ s: runTrust.sourceId, r: runTrust.runId }).from(runTrust).where(eq(runTrust.state, "not_trusted")).all().map((x) => `${x.s}/${x.r}`) : []);
  return new Map(rows.map((r) => {
    const key = `${r.latestSource}/${r.latestRun}`, latest = runAt.get(key) ?? { source_id: r.latestSource, run_id: r.latestRun, endedAt: null, sig: null };
    const prRun = r.state === "merged" ? prRuns.get(r.id) ?? null : null;
    const told = shownOf({ latest, prRun, prState: prRun ? "merged" : null, bucket: r.state === "merged" ? "delivered" : "", distrust: distrusted.has(key) });
    return [r.id, { source_id: told.source_id, run_id: told.run_id, sig: told.sig === 1 ? "checked" : "not_checked" }];
  }));
}
export function toldBy(db: Db, r: Pick<IndexRow, "id" | "state" | "latestSource" | "latestRun">): { source_id: string; run_id: string } {
  const { source_id, run_id } = toldByAll(db, [r]).get(r.id)!;
  return { source_id, run_id };
}
/** The first thing a run left open, in its plain sentence when it is the only one: the line itself may say nothing any more once the work was merged. */
function firstLeft(lines: ResultLines, more: boolean): string {
  const i = lines.left_items[0];
  if (!i) return lines.left === "nothing" ? "" : lines.left;
  const p = more ? null : plainHold(i.raw, { verdict: null, heldByKinds: [] });
  return p && HOLD_LABELS.some((h) => h.plain === p.plain) ? p.plain : i.what;
}
const NOTHING_KNOWN = "the run's folder cannot be read any more and the store holds nothing about how it ended";
/** What the store still says about how a run ended, for a run whose record names nothing: its label, end time and last step; a part not known is left out. */
function storeSay(db: Db, at: { source_id: string; run_id: string }, label: string): string {
  const ended = db.select({ e: runs.endedAt }).from(runs).where(and(eq(runs.sourceId, at.source_id), eq(runs.runId, at.run_id))).get()?.e;
  let stage: string | null = null;
  try { stage = text(db.select({ s: events.stage }).from(events).where(and(eq(events.sourceId, at.source_id), eq(events.runId, at.run_id), sql`${events.stage} is not null`)).orderBy(desc(events.seq)).limit(1).get()?.s)?.slice(0, 40) ?? null; } catch { /* a store that cannot answer: the step is left out */ }
  const there = !!dirHeld(db, at.source_id, at.run_id);
  const has = ended || stage ? [PROOF_WORDS[label] ?? label, ended ? `ended ${ended.slice(0, 16).replace("T", " ")} UTC` : null, stage ? `last step ${stage}` : null].filter(Boolean).join(", ") : null;
  if (there) return `the run's record names nothing that is missing${has ? `. The store has: ${has}` : ""}`;
  return has ? `the run's folder cannot be read any more. The store has: ${has}` : NOTHING_KNOWN;
}
/** What the run a row is told by names as missing (its own "Left" line, cached per run), else what the store still holds about its end; undefined for every other row. */
export function proofMissing(db: Db, r: Pick<IndexRow, "proofLabel" | "proofProven" | "proofTotal" | "latestSource" | "latestRun">, at = { source_id: r.latestSource, run_id: r.latestRun }): string | null | undefined {
  if (!heldAllMet(r.proofLabel, r.proofProven, r.proofTotal)) return undefined;
  const lines = resultLines(db, at.source_id, at.run_id);
  if (!lines) return storeSay(db, at, r.proofLabel);
  const more = lines.left_count > 1 ? ` (and ${lines.left_count - 1} more)` : "";
  const named = lines.label === "TAMPERED" ? "the record was changed after it was sealed" : firstLeft(lines, !!more);
  const said = named.slice(0, MISSING_MAX).replace(/[.\s]+$/, "");
  return said ? `${said}${lines.label === "TAMPERED" ? "" : more}` : storeSay(db, at, r.proofLabel);
}
const metSaid = (label: string, total: number, missing: string | null): string =>
  `${PROOF_WORDS[label] ?? label}: ${total} of ${total} met, but ${missing ?? NOTHING_KNOWN}.`;
/** The proof as a sentence: the word, the count, and that the signature was not checked where the word is Verified and this Hub could not check it. With `missing` (what proofMissing said), a row whose promises are all met says what holds it back. */
export const proofSaid = (label: string, proven: number, total: number, sig: SigState, missing?: string | null): string => (missing !== undefined && heldAllMet(label, proven, total) ? metSaid(label, total, missing)
  : `${PROOF_WORDS[label] ?? label}${total > 0 ? ` ${proven} of ${total}` : ""}${label === "verified" && sig === "not_checked" ? ", signature not checked here" : ""}`);
/** Whether a finished run measured any line: a line Loki found met or unmet, never one it did not get to. */
export const measuredAny = (table: readonly unknown[]): boolean => table.some((x) => { const s = (x as { status?: unknown } | null)?.status; return s === "met" || s === "unmet"; });
/** The proof of the attempt a piece is told by in the four honest words, with how many promises are met of how many: the seal's final table, else the last proof run, else the lines intake read.
 *  A finished run that measured no line has no count: none of 5 proven would read as five that failed. */
export function proofOf(verdict: string, ended: boolean, evs: readonly { type: string; stage: string | null; data: unknown }[]): { label: ProofLabel; proven: number; total: number } {
  const label = proofLabel(verdict, ended);
  const data = (e: { data: unknown } | undefined): Record<string, unknown> | undefined => e?.data as Record<string, unknown> | undefined;
  const seal = data(evs.findLast((e) => e.type === "stage.completed" && e.stage === "seal")), again = data(evs.findLast((e) => e.type === "proof.rerun")), intake = data(evs.find((e) => e.type === "stage.completed" && e.stage === "intake"));
  const table: unknown[] = Array.isArray(seal?.["issue_acceptance"]) ? (seal!["issue_acceptance"] as unknown[]) : Array.isArray(again?.["statuses"]) ? (again!["statuses"] as unknown[]) : Array.isArray(intake?.["issue_acceptance"]) ? (intake!["issue_acceptance"] as unknown[]).map(() => ({ status: "waiting" })) : [];
  return { label, proven: table.filter((x) => (x as { status?: unknown } | null)?.status === "met").length, total: ended && !measuredAny(table) ? 0 : table.length };
}

/** The six words and, for a closed piece, why. One decision over what derive read: the bucket says who it waits on, the pull request says whether it was merged. */
export function stateOf(it: Pick<Item, "bucket" | "waiting" | "ack" | "doing" | "latest" | "trust"> & { queue?: Item["queue"] }, prState: string | undefined, proof: { label: ProofLabel; proven: number; total: number }, stopped: boolean): { state: WorkState; because: ClosedBecause | null } {
  switch (it.bucket) {
    case "delivered": return prState === "merged" ? { state: "merged", because: null } : { state: "closed", because: "done" };
    case "history": return { state: "closed", because: it.ack ? "seen" : prState === "closed" ? "pr_closed" : stopped ? "stopped" : "given_up" };
    // a run that waits for its provider has no queue item (""): its process is alive, so it is running and its own sentence says what it waits for
    case "running": return { state: it.doing === "WAITING" && it.queue?.item !== "" ? "queued" : "running", because: null };
    case "needs": return { state: it.waiting?.on === "review" && proof.label === "verified" && proof.total > 0 && proof.proven >= proof.total ? "ready" : "waiting", because: null };
  }
}

/** What a piece waits for, without the numbers, ids and quoted names in the sentence, so that the same cause in the same repository reads as one. */
export const causeOf = (why: string): string => why.toLowerCase().replace(/`[^`]*`|"[^"]*"/g, "").replace(/\b[0-9a-f]{7,}\b/g, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160);

/** The queue item behind a run started by "queue:<item>": how it came and who it names. Null for any other run, an item the queue has dropped, or one of another organisation. */
export function fromQueue(db: Db, r: Pick<Row, "startedBy" | "orgId">): { via: string; by: string | null } | null {
  if (!r.startedBy?.startsWith("queue:")) return null;
  const item = db.$client.query("select org_id o, case when json_valid(request) then json_extract(request, '$.via') end via, case when json_valid(request) then json_extract(request, '$.by') end by from queue_items where id = ?").get(r.startedBy.slice(6)) as { o: string | null; via: unknown; by: unknown } | null | undefined;
  const owner = item ? ownerOrg(db) : null;
  if (!item || (item.o || owner) !== (r.orgId || owner)) return null;
  return { via: text(item.via) ?? "", by: text(item.by) };
}
/** Who asked for a run: its actor, else who started it. A job and a queue item are not people; for a queue item the person it names, unless that is only "owner". */
const askedOf = (db: Db, r: Row): string | null => {
  const actor = text(r.actor);
  if (actor || !r.startedBy || r.startedBy.startsWith("job:")) return actor;
  if (!r.startedBy.startsWith("queue:")) return text(r.startedBy);
  const by = fromQueue(db, r)?.by ?? null;
  return by === "owner" ? null : by;
};
/** Work started with no words and no issue is named by where and when it was started (PLAN 5.1): never a run id. */
export const untitled = (repo: string | null, at: string | null): string => `Start in ${repo ?? "this Hub"}, ${(at ?? FLOOR).slice(0, 16).replace("T", " ")}`;


/** The rows of the index for the pieces derive made from these runs. Every run of each piece must be in rows. */
function build(db: Db, rows: Row[], isRun?: IsRun): { put: Put[]; members: Map<string, Row[]>; saves: (() => void)[] } {
  const d = derive(db, { include_hidden: true }, rows, isRun);
  // Keep file reads outside the write transaction. A cold store otherwise commits once per cached result.
  const saves: (() => void)[] = [];
  const items = d.items, members = new Map<string, Row[]>(items.map((i) => [i.id, i.list]));
  const intake = eventsOf(db, items.flatMap((i) => i.list), and(eq(events.type, "stage.completed"), eq(events.stage, "intake")));
  const proofEvs = eventsOf(db, items.map((i) => i.shown), inArray(events.type, ["stage.completed", "proof.rerun"]));
  const shownEvs = eventsOf(db, items.map((i) => i.shown), inArray(events.type, DISPLAY_TYPES));
  const put = items.map((it): Put => {
    const l = it.latest, prUrl = d.prOf(it.list)?.prUrl, pr = prUrl ? d.prs.get(prUrl)?.state : undefined, wordOf = (r: Row): string => String(readResult({ verdict: r.verdict, tampered: r.tampered, attested: r.attested, sig_checked: r.sigChecked, reread: r.reread }).word ?? "UNKNOWN"), verdict = wordOf(l), told = it.shown, own = wordOf(told);
    // the word is the one the list, the page and Needs you all show: a NOT PROVEN receipt may read TESTED, a cancelled run reads Stopped (runs.ts displayFor)
    const word = told.endedAt ? displayFor(db, told.sourceId, told.runId, own, shownEvs.get(keyOf(told)) ?? []).display_label || own : own;
    const proof = proofOf(word, !!told.endedAt, proofEvs.get(keyOf(told)) ?? []);
    const stopped = /^(STOPPED|CANCELLED)/.test(verdict) || d.outcomeOf(l)?.["ended"] === "stopped";
    const { state, because } = stateOf(it, pr, proof, stopped);
    const repo = it.list.map((r) => r.originRepo).find((o) => !!o) ?? null, open = state === "waiting" || state === "ready";
    const said = it.own.map((r) => intake.get(keyOf(r))?.[0]?.data as Record<string, unknown> | undefined);
    const words = said.map((s) => (s ? titleOf(s) : null)).find((t) => !!t);
    const title = words ?? it.list.map((r) => r.issueRef).find((i) => !!i) ?? untitled(repo, l.startedAt);
    const request = text(said.find((s) => typeof s?.["task"] === "string")?.["task"])?.slice(0, 2000) ?? "";
    const tier = open && l.endedAt ? riskOf(db, l.sourceId, l.runId, prUrl ?? null, null)?.tier ?? null : null;
    // the lines of a run are made here, when it ends or what they are made from changes, so no list has to make them (result_lines.ts keeps them)
    const lines = l.endedAt ? resultLines(db, l.sourceId, l.runId, pr ?? null, saves) : null;
    if (told.endedAt && keyOf(told) !== keyOf(l)) resultLines(db, told.sourceId, told.runId, pr ?? null, saves);
    const harm = it.odd?.kind === "edited" ? "record" : it.odd?.kind === "refused" ? "refused" : open && lines && lines.who === "you" && /\bsecret\b/i.test(lines.next) && /\b(take|took|remove)\b/i.test(lines.next) ? "secret" : null;
    const costs = it.list.map((r) => r.costUsd), asked = askedOf(db, l);
    const since = state === "queued" || state === "running" ? l.startedAt : it.queue?.since ?? l.endedAt ?? l.lastEventAt ?? l.startedAt;
    return {
      id: it.id, orgId: l.orgId, originRepo: repo, state, closedBecause: because, bucket: it.bucket, waitingOn: it.waiting?.on ?? null,
      proofLabel: proof.label, proofProven: proof.proven, proofTotal: proof.total, title, askedBy: asked, issueRef: l.issueRef, changeId: l.changeId ?? l.runId, goalId: goalOfChange(l.changeId) ?? l.goalId,
      latestSource: l.sourceId, latestRun: l.runId, startedAt: l.startedAt, updatedAt: l.lastEventAt ?? l.endedAt ?? l.startedAt ?? FLOOR, stateSince: since ?? FLOOR,
      costUsd: costs.every((c) => typeof c === "number") ? Math.round((costs as number[]).reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null, attempts: it.list.length,
      risk: tier, riskRank: tier === "high" ? 0 : tier === "medium" ? 1 : tier === "low" ? 2 : 3, harm, dueAt: it.queue?.until ?? null, cause: open && it.waiting ? causeOf(it.waiting.why) : null,
      hidden: it.hidden ? 1 : 0, answered: it.doing === "ANSWERED" ? 1 : 0,
      search: [title, repo ?? "", asked ?? "", l.issueRef ?? "", request].join(" ").toLowerCase(),
    };
  });
  return { put, members, saves };
}

const upsert = (db: Db, { put, members, saves }: ReturnType<typeof build>): void => {
  for (const save of saves) save();
  for (const p of put) {
    const { id, ...set } = p;
    db.insert(workIndex).values(p).onConflictDoUpdate({ target: workIndex.id, set }).run();
    db.delete(workRuns).where(eq(workRuns.workId, id)).run();
    for (const r of members.get(id) ?? []) db.insert(workRuns).values({ sourceId: r.sourceId, runId: r.runId, workId: id }).onConflictDoUpdate({ target: [workRuns.sourceId, workRuns.runId], set: { workId: id } }).run();
  }
};

// ---- keeping it true ----
const meta = (db: Db, k: string): string | null => (db.$client.query("select v from work_meta where k = ?").get(k) as { v: string } | null | undefined)?.v ?? null;
const setMeta = (db: Db, k: string, v: string): void => { if (meta(db, k) === v) return; db.$client.query("insert into work_meta (k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, v); };
const count = (db: Db, q: string, ...a: string[]): string => { try { const r = db.$client.query(q).get(...a) as Record<string, unknown> | null | undefined; return Object.values(r ?? {}).map((x) => String(x ?? "")).join(","); } catch { return "none"; } };

/** Counts and newest times of what a piece depends on that arrives as no event: the pull requests read, the marks and acks of people, the queue, the answers, the folders of this machine. */
export const signature = (db: Db): string => [
  count(db, "select count(*) n, max(checked_at) t from pr_state"), count(db, "select count(*) n, max(at) t from work_acks"), count(db, "select count(*) n, max(marked_at) t from run_trust"),
  count(db, "select count(*) n, max(updated_at) t from queue_items where state = 'queued'"), count(db, "select count(*) n, max(coalesce(decided_at, created_at)) t from run_answers"), count(db, "select count(*) n from local_repos"),
].join("|");

/** The runs that make the pieces these runs are in: the attempts the index already holds for them, the runs of the same change, of the same issue and the run a retry names. */
function around(db: Db, keys: readonly { s: string; r: string }[]): { rows: Row[]; before: Set<string> } {
  const rows = new Map<string, Row>(), before = new Set<string>(), add = (xs: Row[]): void => { for (const x of xs) rows.set(keyOf(x), x); };
  const prev = db.$client.query("select work_id w from work_runs where source_id = ? and run_id = ?");
  const piece = (w: string | undefined): void => { if (!w || before.has(w)) return; before.add(w); add(db.select().from(runs).innerJoin(workRuns, and(eq(workRuns.sourceId, runs.sourceId), eq(workRuns.runId, runs.runId))).where(eq(workRuns.workId, w)).all().map((x) => x.runs)); };
  const pieceOf = (s: string, r: string): void => piece((prev.get(s, r) as { w: string } | null | undefined)?.w);
  for (const k of keys) {
    pieceOf(k.s, k.r);
    const r = db.select().from(runs).where(and(eq(runs.sourceId, k.s), eq(runs.runId, k.r))).get();
    if (!r) continue;
    add([r]);
    if (r.changeId) { add(db.select().from(runs).where(eq(runs.changeId, r.changeId)).all()); add(db.select().from(runs).where(and(eq(runs.sourceId, r.sourceId), eq(runs.runId, r.changeId))).all()); }
    if (r.issueRef) {
      piece(groupOf(r, () => false));
      add(db.select().from(runs).where(eq(runs.issueRef, r.issueRef)).all());
      continue;
    }
    // a start that answers a pull request folds into the piece of the run whose branch it names (routes/work.ts foldAddressStarts)
    const intake = db.select({ data: events.data }).from(events).where(and(eq(events.sourceId, r.sourceId), eq(events.runId, r.runId), eq(events.type, "stage.completed"), eq(events.stage, "intake"))).limit(1).get()?.data as Record<string, unknown> | undefined;
    const base = addressBase(intake?.["task"]);
    if (!base) continue;
    for (const o of db.select().from(runs).where(eq(runs.runId, base)).all()) { add([o]); pieceOf(o.sourceId, o.runId); }
    piece(addressPiece(r, base));
  }
  return { rows: [...rows.values()].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.sourceId.localeCompare(b.sourceId) || a.runId.localeCompare(b.runId)), before };
}

/** Derives the pieces these runs are in again and stores them; a piece that no run makes any more is taken out. */
export function refreshRuns(db: Db, keys: readonly { s: string; r: string }[]): void {
  if (keys.length === 0) return;
  const { rows, before } = around(db, [...new Map(keys.map((k) => [`${k.s}/${k.r}`, k])).values()]);
  const index = build(db, rows, pointIsRun(db)), now = new Set(index.put.map((p) => p.id));
  db.$client.transaction(() => {
    const gone = [...before].filter((w) => !now.has(w));
    if (gone.length) { db.delete(workIndex).where(inArray(workIndex.id, gone)).run(); db.delete(workRuns).where(inArray(workRuns.workId, gone)).run(); }
    upsert(db, index);
  })();
}

/** The meta key: the day (UTC) a row was first lowered on this Hub, or "before <day>" when rows were lowered before this was kept. Set once. */
export const LOWERED_SINCE = "receipts_lowered_since";
const today = (): string => new Date().toISOString().slice(0, 10);
const markLowered = (db: Db, v: string): void => { if (meta(db, LOWERED_SINCE) === null) setMeta(db, LOWERED_SINCE, v); };

/** The one writer besides ingest: lowers the row of a run sealed VERIFIED when the receipt its newest seal names reads lower today. A run that was answered seals once per attempt, and the
 *  receipt of an earlier attempt says nothing of the last one. It never raises a word. True when it lowered. */
export function lowerNow(db: Db, sourceId: string, runId: string, receipt: Record<string, unknown>): boolean {
  return actorStore.exit(() => db.$client.transaction(() => {
    const at = and(eq(runs.sourceId, sourceId), eq(runs.runId, runId));
    const row = db.select({ verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, changeId: runs.changeId }).from(runs).where(at).get();
    if (!row || row.verdict !== "VERIFIED" || row.tampered !== 0 || row.attested !== 1) return false;
    const own = receipt["receipt_sha256"];
    if (typeof own !== "string") return false;
    const sealed = db.select({ d: events.data }).from(events).where(and(eq(events.sourceId, sourceId), eq(events.runId, runId), eq(events.type, "receipt.sealed"))).orderBy(desc(events.seq)).limit(1).get();
    if ((sealed?.d as { receipt_sha256?: unknown } | null | undefined)?.receipt_sha256 !== own) return false;
    const read = rereadOf(receipt);
    if (!read) return false; // it stands, or it names no word and nothing is known
    const { verdict, reread } = underReceipt(row, read);
    db.update(runs).set({ verdict, reread }).where(at).run();
    refoldSafely(db, row.changeId ?? runId);
    refreshRuns(db, [{ s: sourceId, r: runId }]);
    markLowered(db, today());
    return true;
  }).immediate());
}

/** Reads the receipts not read yet (runs.ts readReceipts) and derives the pieces of the runs whose label was lowered. Another version of Loki may read a receipt otherwise, so its first
 *  start reads each stored VERIFIED once more. All or nothing, so no start can leave the runs and the index apart. Returns how many were lowered. */
export const readReceiptsAgain = (db: Db): number => actorStore.exit(() => db.$client.transaction(() => {
  const by = hubVersion();
  if (meta(db, "receipts_read_by") !== by) { db.update(runs).set({ reread: null }).where(eq(runs.reread, "")).run(); setMeta(db, "receipts_read_by", by); }
  if (db.$client.query("select 1 from runs where reread is not null and reread <> '' limit 1").get()) markLowered(db, `before ${today()}`);
  const low = readReceipts(db);
  if (low.length > 0) markLowered(db, today());
  refreshRuns(db, low);
  return low.length;
})());

/** Fills the whole index from every run. Done once for a store that had none, and when a version of the index changes. */
export function rebuildWork(db: Db): void {
  const rows = db.select().from(runs).orderBy(desc(runs.startedAt), asc(runs.sourceId), asc(runs.runId)).all();
  const index = build(db, rows);
  db.$client.transaction(() => {
    db.delete(workIndex).run(); db.delete(workRuns).run();
    db.$client.query("delete from run_lines where not exists (select 1 from runs r where r.source_id = run_lines.source_id and r.run_id = run_lines.run_id)").run();
    upsert(db, index);
    setMeta(db, "version", INDEX_VERSION);
  })();
  markNow(db);
}
const markNow = (db: Db): void => {
  const m = (db.$client.query("select max(received_at) t from events").get() as { t: string | null } | null)?.t ?? "";
  setMeta(db, "events_mark", m); setMeta(db, "events_at_mark", count(db, "select count(*) n from events where received_at = ?", m));
  setMeta(db, "runs", String((db.$client.query("select count(*) n from runs").get() as { n: number }).n)); setMeta(db, "signature", signature(db));
};

/** Brings the index up to what the store holds now. Cheap when nothing changed: a few counts. Runs outside the request's person, so what is stored is the Hub's and a reader's scope
 *  is applied when it asks. */
export function syncWork(db: Db): void {
  if (!hasTable(db.$client, "work_index")) return;
  actorStore.exit(() => {
    const total = (db.$client.query("select count(*) n from runs").get() as { n: number }).n, was = Number(meta(db, "runs") ?? "-1");
    // Right after the first import there are no indexed pieces to look up, including any earlier attempts of a run.
    if (meta(db, "version") !== INDEX_VERSION || total < was || (was === 0 && total > 0)) { rebuildWork(db); return; }
    const mark = meta(db, "events_mark") ?? "", seen = meta(db, "events_at_mark") ?? "";
    const fresh = (db.$client.query("select count(*) n from events where received_at > ?").get(mark) as { n: number }).n;
    const dirty = fresh > 0 || count(db, "select count(*) n from events where received_at = ?", mark) !== seen
      // the joined empty text keeps the distinct off the primary key, which would read every event
      ? (db.$client.query("select distinct source_id || '' s, run_id || '' r from events where received_at >= ?").all(mark) as { s: string; r: string }[]) : [];
    const sig = signature(db), moved = sig !== meta(db, "signature");
    // a closed piece marked as done is read again too: a person may since have marked its run as not trusted (routes/trust.ts)
    const distrustedDone = and(eq(workIndex.closedBecause, "done"), sql`exists (select 1 from run_trust t where t.source_id = ${workIndex.latestSource} and t.run_id = ${workIndex.latestRun} and t.state = 'not_trusted')`);
    // a run the Hub ended itself (reconcile.ts) sends no event, so a row that still says it goes on is read again
    const ended = db.select({ s: workIndex.latestSource, r: workIndex.latestRun }).from(workIndex).innerJoin(runs, and(eq(runs.sourceId, workIndex.latestSource), eq(runs.runId, workIndex.latestRun)))
      .where(and(or(eq(workIndex.state, "running"), eq(workIndex.waitingOn, "paused")), isNotNull(runs.endedAt))).all();
    const open = (moved ? db.select({ s: workIndex.latestSource, r: workIndex.latestRun }).from(workIndex).where(or(inArray(workIndex.state, [...OPEN]), distrustedDone)).all()
      : db.select({ s: workIndex.latestSource, r: workIndex.latestRun }).from(workIndex).where(eq(workIndex.answered, 1)).all()).map((x) => ({ s: x.s, r: x.r }));
    refreshRuns(db, [...dirty, ...open, ...ended]);
    // Runs removed while as many new ones arrived leave the total as it was. Asked after the refresh, when every run that is there has its row.
    if ((db.$client.query("select count(*) n from work_runs").get() as { n: number }).n > total) { rebuildWork(db); return; }
    markNow(db);
  });
}

// ---- asking it ----
export interface IndexQuery {
  state?: string; sort?: string; dir?: string; limit?: number; cursor?: string; repo?: string; person?: string; proof?: string; q?: string; since?: string; include_hidden?: boolean;
  view?: View; /** only these pieces */ ids?: readonly string[]; /** the pieces a long goal's own row stands for: left out unless one holds a harm */ folded?: readonly string[]; /** only these waits */ waiting?: readonly string[];
}
export const INDEX_PAGE = 100, INDEX_PAGE_MAX = 200;
const like = (s: string): string => `%${s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/** The conditions every ask shares: the reader's organisation first, then what the person filtered by. state is left to the caller, so the counts of the other states hold the same filters. */
function where(db: Db, q: IndexQuery, withState: boolean): SQL | undefined {
  const repo = q.repo?.toLowerCase();
  // a name without a slash also means the folders of that name, for work that names no repository (routes/work.ts inRepo); the reader's scope above still holds
  const folders = repo && !repo.includes("/") ? folderSources(db, repo) : [];
  const inFolder = folders.length ? sql`(${workIndex.originRepo} is null and ${inArray(workIndex.latestSource, folders)})` : sql`1 = 0`;
  const bad = [...damagedWork(db.$client)]; // left out of every list, so out of every total, state count and filter value too
  return and(
    bad.length ? notInArray(workIndex.id, bad) : undefined,
    q.view ? within(q.view, workIndex.orgId, workIndex.originRepo) : undefined,
    withState && q.state && q.state !== "all" ? eq(workIndex.state, q.state) : undefined,
    q.include_hidden ? undefined : eq(workIndex.hidden, 0),
    repo ? (repo.includes("/") ? sql`lower(${workIndex.originRepo}) = ${repo}` : sql`(lower(${workIndex.originRepo}) = ${repo} or lower(${workIndex.originRepo}) like ${`%/${repo.replace(/[\\%_]/g, (c) => `\\${c}`)}`} escape '\\' or ${inFolder})`) : undefined,
    // the exact name as well: SQLite's lower() changes only ASCII letters
    q.person ? or(eq(workIndex.askedBy, q.person), sql`lower(${workIndex.askedBy}) = ${q.person.toLowerCase()}`) : undefined,
    q.proof ? eq(workIndex.proofLabel, q.proof) : undefined,
    q.since ? sql`${workIndex.startedAt} >= ${utcText(q.since)}` : undefined,
    q.q?.trim() ? sql`${workIndex.search} like ${like(q.q.trim())} escape '\\'` : undefined,
    q.ids ? (q.ids.length ? inArray(workIndex.id, [...q.ids]) : sql`1 = 0`) : undefined,
    q.waiting ? inArray(workIndex.waitingOn, [...q.waiting]) : undefined,
    q.folded?.length ? sql`not (${inArray(workIndex.id, [...q.folded])} and ${workIndex.harm} is null)` : undefined,
  );
}
/** The column a sort orders by, and whether the answer to "newest first" is the largest value of it. */
const key = (sort: string): { expr: SQL; flip: boolean } => {
  switch (sort) {
    case "started": return { expr: sql`coalesce(${workIndex.startedAt}, '')`, flip: false };
    case "cost": return { expr: sql`coalesce(${workIndex.costUsd}, -1)`, flip: false };
    case "attempts": return { expr: sql`${workIndex.attempts}`, flip: false };
    case "age": return { expr: sql`${workIndex.stateSince}`, flip: true };
    case "risk": return { expr: sql`(3 - ${workIndex.riskRank})`, flip: false };
    default: return { expr: sql`${workIndex.updatedAt}`, flip: false };
  }
};

export interface IndexAnswer { rows: IndexRow[]; total: number; /** by state, under the same filters; all is their sum */ states: Record<WorkState | "all", number>; next_cursor: string | null; hidden: number }
/** A page of the index in the order asked, with the counts by state under the same filters. The counts add up to all because one column holds the state. */
export function queryIndex(db: Db, q: IndexQuery): IndexAnswer {
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.floor(q.limit!) : INDEX_PAGE, 1), INDEX_PAGE_MAX);
  const sort = (SORTS as readonly string[]).includes(q.sort ?? "") ? q.sort! : "updated", { expr, flip } = key(sort);
  const down = (q.dir === "asc") === flip, ord = (col: SQL | typeof workIndex.id) => (down ? desc(col) : asc(col));
  let after: SQL | undefined;
  if (q.cursor) {
    try {
      const [v, id] = JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8")) as [string | number, string];
      after = down ? sql`(${expr} < ${v} or (${expr} = ${v} and ${workIndex.id} < ${id}))` : sql`(${expr} > ${v} or (${expr} = ${v} and ${workIndex.id} > ${id}))`;
    } catch { after = sql`1 = 0`; }
  }
  const base = where(db, q, true);
  const rows = db.select({ row: workIndex, sv: sql<string | number>`${expr}` }).from(workIndex).where(and(base, after)).orderBy(ord(expr), ord(workIndex.id)).limit(limit + 1).all();
  const more = rows.length > limit, page = rows.slice(0, limit);
  const counted = db.select({ state: workIndex.state, n: sql<number>`count(*)` }).from(workIndex).where(where(db, q, false)).groupBy(workIndex.state).all();
  const states = Object.fromEntries([...STATES.map((s) => [s, 0]), ["all", 0]]) as Record<WorkState | "all", number>;
  for (const c of counted) { states[c.state as WorkState] = c.n; states.all += c.n; }
  const last = page[page.length - 1];
  const hidden = q.include_hidden ? 0 : db.select({ n: sql<number>`count(*)` }).from(workIndex).where(and(where(db, { ...q, include_hidden: true, state: undefined }, true), eq(workIndex.hidden, 1))).get()?.n ?? 0;
  return {
    rows: page.map((x) => x.row), total: q.state && q.state !== "all" ? states[q.state as WorkState] ?? 0 : states.all, states, hidden,
    next_cursor: more && last ? Buffer.from(JSON.stringify([last.sv, last.row.id])).toString("base64url") : null,
  };
}

export interface RepoCount { repo: string; waiting: number; ready: number; running: number; all: number; /** Verified, with no signature this Hub could not check */ proven: number; last: string | null }
/** The pieces the list keeps, counted per repository; work that names no repository counts under its folder's name. */
export function repoCounts(db: Db, q: Pick<IndexQuery, "view" | "folded">): RepoCount[] {
  const folders = unnamedFolders(db), by = new Map<string, RepoCount>();
  const rows = db.select().from(workIndex).where(where(db, q, false)).all(), told = toldByAll(db, rows.filter((r) => r.proofLabel === "verified"));
  for (const r of rows) {
    const repo = r.originRepo ?? folders[r.latestSource];
    if (!repo) continue;
    const key = repo.toLowerCase(); // one repository however a remote spells it, as every filter reads it
    let c = by.get(key);
    if (!c) by.set(key, (c = { repo, waiting: 0, ready: 0, running: 0, all: 0, proven: 0, last: null }));
    c.all++;
    if (r.state === "waiting" || r.state === "ready" || r.state === "running") c[r.state]++;
    if (told.get(r.id)?.sig === "checked") c.proven++;
    if (!c.last || r.updatedAt > c.last) c.last = r.updatedAt;
  }
  return [...by.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Counts for an explicit application roster. Never infer an origin from a folder or include another tenant's work. */
export function applicationWork(db: Db, tenant: string, hosts: ReadonlyMap<string, string>) {
  type Totals = { all: number; unattributed: number; waiting: number; running: number; ready: number; queued: number; costUsd: number | null };
  const by = new Map<string, Totals>();
  const names = [...hosts.keys()];
  if (!names.length) return by;
  syncWork(db);
  for (const repo of names) by.set(repo, { all: 0, unattributed: 0, waiting: 0, running: 0, ready: 0, queued: 0, costUsd: 0 });
  const local = !tenant;
  const view = local ? undefined : { orgs: [tenant], repos: names };
  const cost = sql<number | null>`case when count(${workIndex.costUsd}) = count(*) and min(${workIndex.costUsd}) >= 0 then sum(${workIndex.costUsd}) else null end`;
  const rows = db.select({ repo: workIndex.originRepo, state: workIndex.state, n: sql<number>`count(*)`, cost, host: runs.originHost })
    .from(workIndex).innerJoin(runs, and(eq(runs.sourceId, workIndex.latestSource), eq(runs.runId, workIndex.latestRun)))
    .where(and(where(db, { view }, false), local ? sql`${workIndex.orgId} is null and ${inArray(sql`lower(${workIndex.originRepo})`, names)}` : undefined,
      local ? sql`${runs.orgId} is null` : eq(runs.orgId, tenant), sql`lower(${runs.originRepo}) = lower(${workIndex.originRepo})`))
    .groupBy(workIndex.originRepo, workIndex.state, runs.originHost).all();
  for (const row of rows) {
    if (!row.repo) continue;
    const repo = row.repo.toLowerCase();
    const sum = by.get(repo);
    if (!sum) continue;
    if (!row.host || row.host !== hosts.get(repo)) { sum.unattributed += row.n; continue; }
    sum.all += row.n;
    const state = row.state;
    if (state === "waiting" || state === "running" || state === "ready" || state === "queued") sum[state] += row.n;
    sum.costUsd = sum.costUsd === null || row.cost === null || !Number.isFinite(row.cost) || row.cost < 0
      ? null : Math.round((sum.costUsd + row.cost) * 1e6) / 1e6;
  }
  return by;
}

/** Every piece that waits on a person (waiting or ready to merge), in the reader's scope, held to a repository and a person when asked: what Needs you orders over the whole queue. */
export const waitingRows = (db: Db, q: Pick<IndexQuery, "view" | "repo" | "person" | "folded">): IndexRow[] =>
  db.select().from(workIndex).where(and(inArray(workIndex.state, ["waiting", "ready"]), where(db, q, false))).all();

/** Every row the same filters keep, in the order asked, without paging: what an export holds. */
export function everyRow(db: Db, q: IndexQuery): IndexRow[] {
  const out: IndexRow[] = [];
  for (let cursor: string | undefined; ;) {
    const a = queryIndex(db, { ...q, limit: INDEX_PAGE_MAX, ...(cursor ? { cursor } : {}) });
    out.push(...a.rows);
    if (!a.next_cursor) return out;
    cursor = a.next_cursor;
  }
}

/** The repositories and people the index holds with how many pieces each has, so a filter box offers every value: the reader's scope applies, the filters do not. */
export function indexFacets(db: Db, view: View | undefined) {
  const bad = [...damagedWork(db.$client)], scope = and(view ? within(view, workIndex.orgId, workIndex.originRepo) : undefined, bad.length ? notInArray(workIndex.id, bad) : undefined), n = sql<number>`count(*)`;
  return {
    repos: db.select({ value: sql<string>`min(${workIndex.originRepo})`, n }).from(workIndex).where(and(scope, sql`${workIndex.originRepo} is not null`)).groupBy(sql`lower(${workIndex.originRepo})`).orderBy(desc(n), asc(sql`lower(${workIndex.originRepo})`)).all(),
    people: db.select({ value: workIndex.askedBy, n }).from(workIndex).where(and(scope, sql`${workIndex.askedBy} is not null`)).groupBy(workIndex.askedBy).orderBy(desc(n), asc(workIndex.askedBy)).all(),
  };
}

/** The runs of these pieces, as listWork reads them, in one query. */
export const runsOfPieces = (db: Db, ids: readonly string[], scope?: SQL): Row[] =>
  ids.length ? db.select().from(runs).innerJoin(workRuns, and(eq(workRuns.sourceId, runs.sourceId), eq(workRuns.runId, runs.runId))).where(and(inArray(workRuns.workId, [...ids]), scope)).orderBy(desc(runs.startedAt), asc(runs.sourceId), asc(runs.runId)).all().map((x) => x.runs) : [];

