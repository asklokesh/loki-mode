// One notice per question, to where the person chose, with the record kept (13.12.0). New file: no Hub file sent anything or kept what was delivered.
// The sending itself is loki-ts util/notify.ts (sendOnce: one channel at a time, the first that delivers ends it). Here: who is told, the unique row rule
// (a channel that took a question once is not asked again), every try kept, and the sentence behind an old link.
// The notice text is data: nothing in it picks a person, a channel or an address.
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { cleanLink, NOTIFIERS, noticeOrder, questionKey, sendOnce, type Notice, type NoticeIds, type NoticeRecord } from "../../../../loki-ts/src/util/notify.ts";
import type { Db } from "../db/migrate.ts";
import { choicesOf, deliveriesOf, recordDelivery } from "../db/connections.ts";
import { runAnswers, workIndex } from "../db/schema.ts";
import { listMembers, ownerOrg } from "../db/tenancy.ts";
import { answerStands, askedOf } from "./answers.ts";
import { needsYouLink } from "../shipper/discover.ts";
import { actorStore } from "./actor.ts";
import { audit } from "./audit.ts";
import { syncWork } from "./work_index.ts";

/** Everyone who has no choice yet is this one person, told in the Hub's order. */
export const EVERYONE = "everyone";

/** The question's own Hub address. NEEDS_PAGE stays, so every older link keeps opening the page. */
export const questionLink = (needsYouLink: string, source: string, run: string): string => `${needsYouLink}?run=${encodeURIComponent(source)}/${encodeURIComponent(run)}`;

export type Sent = { records: NoticeRecord[] } | { status: 409; code: "no_channel"; error: string };

const inflight = new Map<string, Promise<unknown>>();
/** Two sends of the same question run one after the other, so the second sees the rows of the first. */
async function alone<T>(key: string, f: () => Promise<T>): Promise<T> {
  const before = inflight.get(key) ?? Promise.resolve();
  const mine = before.then(f, f);
  const tail = mine.catch(() => undefined);
  inflight.set(key, tail);
  try { return await mine; } finally { if (inflight.get(key) === tail) inflight.delete(key); }
}

const asRecord = (r: { channel: string; outcome: string; note: string | null; at: string; stand_in: boolean }): NoticeRecord => ({ channel: r.channel, outcome: r.outcome as NoticeRecord["outcome"], note: r.note ?? "", at: r.at, stand_in: r.stand_in });

/** True when the channels of this Hub are this organisation's own: their addresses are set once for the Hub, by the person it belongs to. */
export const channelsOf = (db: Db, org: string | null): boolean => { const own = ownerOrg(db); return (org ?? own) === own; };
/** Who is told, each with their own order: the people who are there now and chose, and everyone else together through the Hub's order. A choice of somebody who
 *  left counts for nothing. The person this Hub belongs to is "owner" on their own machine and a member with the owner role when signed in. */
export function peopleToTell(db: Db, org: string, hubOrder: readonly string[]): [person: string, channels: readonly string[]][] {
  const chosen = choicesOf(db, org), members = org ? listMembers(db, org) : [];
  const names = ["owner", ...members.map((m) => m.user_id)].filter((p) => chosen.has(p));
  const owner = chosen.has("owner") || members.some((m) => m.role === "owner" && chosen.has(m.user_id));
  const rest = !owner || members.some((m) => m.role !== "owner" && !chosen.has(m.user_id));
  return [...names.map((p): [string, readonly string[]] => [p, chosen.get(p)!.filter((c) => Object.hasOwn(NOTIFIERS, c))]), ...(rest ? [[EVERYONE, hubOrder] as [string, readonly string[]]] : [])];
}

/** Sends a question or a blocked notice once to each channel that people chose, however many chose it, and keeps for each person what became of it. */
export async function sendForQuestion(db: Db, notice: Notice, ids: NoticeIds, org: string | null, env: NodeJS.ProcessEnv = process.env): Promise<Sent> {
  if (!channelsOf(db, org)) return { status: 409, code: "no_channel", error: "the channels of this Hub belong to another organisation, so it sends nothing; the run sends by itself" };
  const hubOrder = noticeOrder(env), orgKey = org ?? ownerOrg(db) ?? "", key = questionKey(notice);
  if (hubOrder.length === 0) return { status: 409, code: "no_channel", error: "no channel is set on this Hub, so it sends nothing; the run sends by itself" };
  return alone(`${orgKey}|${key}`, async () => {
    const kept = deliveriesOf(db, orgKey, { question_key: key, limit: 500 });
    // a channel that took this question once is not asked again, whoever else chose it; one that failed is tried again by a later send, once
    const tried = new Map<string, Promise<NoticeRecord | null>>(kept.filter((r) => r.outcome === "delivered").map((r) => [r.channel, Promise.resolve(asRecord(r))]));
    const ask = (channel: string): Promise<NoticeRecord | null> => {
      const was = tried.get(channel); if (was) return was;
      const now = sendOnce(notice, [channel], env).then((r) => r[0] ?? null);
      tried.set(channel, now);
      return now;
    };
    // people are told side by side, so one person's silent channel does not hold up another
    const all = await Promise.all(peopleToTell(db, orgKey, hubOrder).map(async ([person, channels]): Promise<NoticeRecord[]> => {
      const mine = kept.filter((r) => r.person === person);
      if (channels.length === 0 /* tell me nowhere */) return [];
      if (mine.some((r) => r.outcome === "delivered")) return mine.reverse().map(asRecord);
      const tries: NoticeRecord[] = [];
      for (const c of channels) {
        const t = await ask(c);
        if (!t) continue;
        tries.push(t);
        recordDelivery(db, orgKey, { question_key: key, person, channel: t.channel, outcome: t.outcome, note: t.note, stand_in: t.stand_in, at: t.at, source_id: ids.source_id, run_id: ids.run_id, trace_id: ids.trace_id });
        if (t.outcome === "delivered") break;
      }
      if (tries.length > 0) {
        const last = tries[tries.length - 1]!, done = last.outcome === "delivered";
        const say = done ? `Told ${person} by ${last.channel}.` : `Could not tell ${person}: ${tries.map((t) => `${t.channel} ${t.outcome}`).join(", ")}.`;
        audit(db, { kind: "notice.sent", target: ids.source_id && ids.run_id ? `${ids.source_id}/${ids.run_id}` : undefined, result: done ? "delivered" : "not_delivered", org,
          detail: JSON.stringify({ trace_id: ids.trace_id, source: ids.source_id, run: ids.run_id, goal: ids.goal, work: ids.work, session: ids.session, say }) });
      }
      return tries;
    }));
    return { records: [...new Map(all.flat().map((r) => [r.channel, r])).values()] };
  });
}

const READY_WINDOW_MS = 24 * 60 * 60 * 1000;
const READY_WAIT_MS = 30_000;

/** Tells once that a piece turned ready to merge. The key carries the run, so a state that goes away and comes back is not told again. Answers how many pieces a
 *  notice was sent for. It never fails its caller. The state is only read; nothing here decides a label. */
export async function tellReady(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    if (noticeOrder(env).length === 0) return 0;
    syncWork(db);
    const since = new Date(Date.now() - READY_WINDOW_MS).toISOString();
    const rows = db.select().from(workIndex).where(and(eq(workIndex.state, "ready"), gte(workIndex.stateSince, since))).all();
    const link = cleanLink(await needsYouLink(env).catch(() => null));
    let told = 0;
    for (const row of rows) {
      if (row.harm || row.proofLabel !== "verified" || row.proofTotal < 1 || row.proofProven < row.proofTotal) continue;
      const notice: Notice = { id: `ready:${row.id}:${row.latestRun}`, kind: "finished", title: `Ready to merge: ${redactSecrets(row.title).slice(0, 80)}`, link,
        lines: [["Label", `VERIFIED, ${row.proofProven} of ${row.proofTotal} lines shown`], ["What you can do", "Review and merge it. Where Loki listens in chat, you can also write to it: merge owner/name#number"]] };
      // any earlier try ends it: a send with an unknown outcome may have arrived, so it is not repeated on the next pass
      if (deliveriesOf(db, row.orgId ?? ownerOrg(db) ?? "", { question_key: questionKey(notice), limit: 1 }).length > 0) continue;
      const sent = await sendForQuestion(db, notice, { source_id: row.latestSource, run_id: row.latestRun, goal: null, work: null, session: null, trace_id: null }, row.orgId, env).catch(() => null);
      if (sent && "records" in sent && sent.records.some((r) => r.outcome === "delivered")) told++;
    }
    return told;
  } catch {
    return 0;
  }
}

const soon = new WeakMap<Db, { waiting: boolean; running: Promise<unknown> }>();
/** What ingest calls: at most one pass waits and at most one runs, and a pass starts 30 seconds after the first call. */
export function tellReadySoon(db: Db, env: NodeJS.ProcessEnv = process.env): void {
  const s = soon.get(db) ?? { waiting: false, running: Promise.resolve() };
  soon.set(db, s);
  if (s.waiting) return;
  s.waiting = true;
  // outside the caller's actor: the pass is the Hub's own, not the machine's that sent the events
  actorStore.exit(() => {
    setTimeout(() => {
      s.running = s.running.then(() => {
        s.waiting = false;
        return tellReady(db, env);
      }).catch(() => undefined);
    }, READY_WAIT_MS).unref();
  });
}

export interface QuestionState { state: "waiting" | "answered" | "gone"; by: string | null; at: string | null; say: string }
/** What an older link to a question says now. Reads and changes nothing: an answer is given only on the answer route, by a signed-in person. */
export function questionState(db: Db, source: string, run: string): QuestionState {
  // an answer that stands is the answer, also while the run has not gone on with it yet
  if (askedOf(db, source, run) && !answerStands(db, source, run)) return { state: "waiting", by: null, at: null, say: "This run is waiting for an answer." };
  const rows = db.select().from(runAnswers).where(and(eq(runAnswers.sourceId, source), eq(runAnswers.runId, run), inArray(runAnswers.state, ["open", "chosen", "taken"]))).orderBy(desc(runAnswers.id)).all();
  const row = rows.find((r) => r.state === "chosen") ?? rows[0];
  if (!row) return { state: "gone", by: null, at: null, say: "This run no longer waits for an answer." };
  const by = row.state === "chosen" ? row.decidedBy ?? row.actor : row.actor, at = (row.state === "chosen" ? row.decidedAt : null) ?? row.createdAt;
  return { state: "answered", by, at, say: `This question was answered by ${by} on ${at.slice(0, 10)}.` };
}
