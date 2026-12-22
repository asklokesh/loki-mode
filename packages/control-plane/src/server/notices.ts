// One notice per question, to where the person chose, with the record kept (13.13.0). New file: no Hub file sent anything or kept what was delivered.
// The sending itself is loki-ts util/notify.ts (sendOnce: one channel at a time, the first that delivers ends it). Here: who is told, the unique row rule
// (a delivered row for the question and person means nothing is sent again), every try kept, and the sentence behind an old link.
// The notice text is data: nothing in it picks a person, a channel or an address.
import { and, desc, eq, inArray } from "drizzle-orm";
import { NOTIFIERS, noticeOrder, questionKey, sendOnce, type Notice, type NoticeIds, type NoticeRecord } from "../../../../loki-ts/src/util/notify.ts";
import type { Db } from "../db/migrate.ts";
import { choicesOf, deliveriesOf, recordDelivery } from "../db/connections.ts";
import { runAnswers } from "../db/schema.ts";
import { askedOf } from "./answers.ts";
import { audit } from "./audit.ts";

/** Everyone who has no choice yet is this one person, told through every channel that is set in the Hub's order. */
export const EVERYONE = "everyone";

/** The question's own Hub address. NEEDS_PAGE stays, so every older link keeps opening the page. */
export const questionLink = (needsYouLink: string, source: string, run: string): string => `${needsYouLink}?run=${encodeURIComponent(source)}/${encodeURIComponent(run)}`;

export type Sent = { records: NoticeRecord[] } | { status: 409; code: "no_channel"; error: string };

const inflight = new Map<string, Promise<unknown>>();
/** Two sends of the same question to the same person run one after the other, so the second sees the first's row. */
async function alone<T>(key: string, f: () => Promise<T>): Promise<T> {
  const before = inflight.get(key) ?? Promise.resolve();
  const mine = before.then(f, f);
  const tail = mine.catch(() => undefined);
  inflight.set(key, tail);
  try { return await mine; } finally { if (inflight.get(key) === tail) inflight.delete(key); }
}

const asRecord = (r: { channel: string; outcome: string; note: string | null; at: string; stand_in: boolean }): NoticeRecord => ({ channel: r.channel, outcome: r.outcome as NoticeRecord["outcome"], note: r.note ?? "", at: r.at, stand_in: r.stand_in });

/** Sends a question or a blocked notice once to each person of the organisation, in that person's own order. The org is the run's, else the caller's. */
export async function sendForQuestion(db: Db, notice: Notice, ids: NoticeIds, org: string | null, env: NodeJS.ProcessEnv = process.env): Promise<Sent> {
  const hubOrder = noticeOrder(env);
  if (hubOrder.length === 0) return { status: 409, code: "no_channel", error: "no channel is set on this Hub, so it sends nothing; the run sends by itself" };
  const key = questionKey(notice), orgKey = org ?? "";
  const chosen = choicesOf(db, orgKey);
  const people = chosen.size > 0 ? [...chosen.entries()] : [[EVERYONE, hubOrder] as [string, string[]]];
  // people are told side by side, so one person's silent channel does not hold up another
  const all = await Promise.all(people.map(async ([person, channels]): Promise<NoticeRecord[]> => {
    if (channels.length === 0) return []; // tell me nowhere
    const recs = await alone(`${orgKey}|${key}|${person}`, async () => {
      const kept = deliveriesOf(db, org, { question_key: key, person, limit: 500 });
      if (kept.some((r) => r.outcome === "delivered")) return { rows: kept.slice().reverse().map(asRecord) };
      const order = chosen.size > 0 ? channels.filter((c) => Object.hasOwn(NOTIFIERS, c)) : channels;
      const tries = await sendOnce(notice, order, env);
      for (const t of tries) recordDelivery(db, org, { question_key: key, person, channel: t.channel, outcome: t.outcome, note: t.note, stand_in: t.stand_in, at: t.at, source_id: ids.source_id, run_id: ids.run_id, trace_id: ids.trace_id });
      if (tries.length > 0) {
        const last = tries[tries.length - 1]!;
        const say = tries.some((t) => t.outcome === "delivered") ? `Told ${person} by ${last.channel}.` : `Could not tell ${person}: ${tries.map((t) => `${t.channel} ${t.outcome}`).join(", ")}.`;
        audit(db, { kind: "notice.sent", target: ids.source_id && ids.run_id ? `${ids.source_id}/${ids.run_id}` : undefined, result: tries.some((t) => t.outcome === "delivered") ? "delivered" : "not_delivered", org,
          detail: JSON.stringify({ trace_id: ids.trace_id, source: ids.source_id, run: ids.run_id, goal: ids.goal, work: ids.work, session: ids.session, say }) });
      }
      return { rows: tries };
    });
    return recs.rows;
  }));
  return { records: all.flat() };
}

export interface QuestionState { state: "waiting" | "answered" | "gone"; by: string | null; at: string | null; say: string }
/** What an older link to a question says now. Reads and changes nothing: an answer is given only on the answer route, by a signed-in person. */
export function questionState(db: Db, source: string, run: string): QuestionState {
  if (askedOf(db, source, run)) return { state: "waiting", by: null, at: null, say: "This run is waiting for an answer." };
  const rows = db.select().from(runAnswers).where(and(eq(runAnswers.sourceId, source), eq(runAnswers.runId, run), inArray(runAnswers.state, ["open", "chosen", "taken"]))).orderBy(desc(runAnswers.id)).all();
  const row = rows.find((r) => r.state === "chosen") ?? rows[0];
  if (!row) return { state: "gone", by: null, at: null, say: "This run no longer waits for an answer." };
  const by = row.state === "chosen" ? row.decidedBy ?? row.actor : row.actor, at = (row.state === "chosen" ? row.decidedAt : null) ?? row.createdAt;
  return { state: "answered", by, at, say: `This question was answered by ${by} on ${at.slice(0, 10)}.` };
}
