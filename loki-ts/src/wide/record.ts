// The record of a wide change on disk: <home>/.loki/wide/[<org>/]<id>/ with record.json, events.jsonl and lock. New file: plan/record.ts keeps one
// goal inside one repository; this record belongs to many, so it lives beside them.
import { createHash } from "node:crypto";
import type { Sign, WideEvent, WidePlan, WideRecord, Who } from "./types.ts";

/** Names one record. */
export interface WideRef { id: string; org: string | null }
export const WIDE_ID = /^wc-[0-9a-f]{12}$/;

/** The change id every try of one repository carries, so a second try is the same piece of work. types.ts wideOfChange reads it back. */
export const changeIdOf = (wideId: string, repo: string): string => `${wideId}.${createHash("sha256").update(repo).digest("hex").slice(0, 12)}`;

/** <home>/.loki/wide, or its folder for one organisation. */
export function wideRoot(_org: string | null): string { throw new Error("not built"); }
/** The folder of one record. Throws on an id or an organisation that is not a plain name. */
export function wideDir(_ref: WideRef): string { throw new Error("not built"); }

export interface CreateIn { text: string; by: Who; org: string | null; asker: string | null; only: string[] | null; signs: Sign[]; plan: Partial<WidePlan>; at: string }
/** Makes the record in stage "scoping" and saves it with seq 0. The caller emits wide.created. Throws on empty text. */
export function create(_o: CreateIn): WideRecord { throw new Error("not built"); }
/** Null when there is none, or it cannot be read. seq is the larger of the record's own and the last event's. */
export function load(_ref: WideRef): WideRecord | null { throw new Error("not built"); }
/** Written whole, by rename. */
export function save(_rec: WideRecord): void { throw new Error("not built"); }
/** Adds one line to events.jsonl. e.seq must be the last one plus one. */
export function appendEvent(_ref: WideRef, _e: WideEvent): void { throw new Error("not built"); }
/** Events after a number, oldest first; a last line cut short by a kill is left out. */
export function readEvents(_ref: WideRef, _after?: number): WideEvent[] { throw new Error("not built"); }
/** Every record of one organisation (null: of this machine), newest first. */
export function listRecords(_org: string | null): WideRecord[] { throw new Error("not built"); }
/** Every record on this machine, of every organisation: for the driver. */
export function allRefs(): WideRef[] { throw new Error("not built"); }

/** Runs fn as the one holder of the record. Callers in this process wait their turn; a live holder in another process refuses with its name; the lock of a
 *  holder that is gone is taken over. */
export async function locked<T>(_ref: WideRef, _holder: string, _fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; held_by: string }> { throw new Error("not built"); }
