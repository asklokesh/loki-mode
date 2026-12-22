// The receipt's story lines: rounds, place, reader and odd cost, told in the same words on every surface. seal.ts joins these in one line each so it stays short.
// It reads <runDir>/rounds.json as plain JSON by its stored shape (no import from rounds_record.ts) and prints stored sentences (line, says, say, text) as stored, never rebuilt.
// Nothing here can raise a label: askedRows only turns a met row to unmet, and every disclosed line ends "(disclosed, does not cap)".
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { maskOutbound } from "../util/redact.ts";
import { askedNotes, type AskedResult } from "./quoted.ts";

const DISCLOSED = "(disclosed, does not cap)", TEXT_CUT = 300;
interface RoundsStored { v: number; rounds: unknown[]; line: string }
interface OddStored { text: string }
export interface PlaceStored { n: number; path: string | null; line: number | null; says: string }
export interface StoryFinding { n: number; text: string; says: string; path: string | null; line: number | null }
export interface Story { rounds?: unknown; findings?: StoryFinding[]; asked?: AskedResult; odd_input?: unknown }

/** The reader's result with every text it copied from the issue, the change or the model through maskOutbound: it goes to the receipt, the pull request and the Hub. */
export function maskAsked(r: AskedResult): AskedResult {
  const one = (f: AskedResult["held"][number]): AskedResult["held"][number] => ({ ...f, asked: maskOutbound(f.asked), changed: f.changed === null ? null : maskOutbound(f.changed), words: maskOutbound(f.words) });
  return { ...r, held: r.held.map(one), said: r.said.map(one), unsure: r.unsure.map(maskOutbound), say: maskOutbound(r.say) };
}

/** The stored rounds record, or null when no round ran or the file cannot be read. */
export function storedRounds(runDir: string | null | undefined): RoundsStored | null {
  if (!runDir) return null;
  const p = join(runDir, "rounds.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as RoundsStored;
    return j && j.v === 1 && Array.isArray(j.rounds) && j.rounds.length > 0 && typeof j.line === "string" && j.line !== "" ? j : null;
  } catch { return null; }
}

/** cost.records.odd_input as the cost reader stored it, or null. */
export const storedOdd = (records: unknown): (OddStored & Record<string, unknown>) | null => {
  const o = (records as { odd_input?: unknown } | null | undefined)?.odd_input as (OddStored & Record<string, unknown>) | undefined;
  return o && typeof o.text === "string" && o.text !== "" ? o : null;
};

/** The disclosed lines of the story. Each part is optional so the lines known before the cost is read and the one known after can be added by two calls (a Set drops a repeat). */
export function storyNotes(a: { runDir?: string | null; asked?: AskedResult | null; odd?: unknown }): string[] {
  const r = storedRounds(a.runDir), odd = storedOdd({ odd_input: a.odd });
  return [
    ...(r ? [`rounds: ${r.line} ${DISCLOSED}`] : []),
    ...(odd ? [`cost: ${odd.text}; the total is unchanged ${DISCLOSED}`] : []),
    ...(a.asked ? askedNotes(a.asked).disclosed : []),
  ];
}

/** Receipt body keys: rounds as stored and the reader's result when it read. Empty object when there is nothing to say. */
export function storyBody(runDir: string | null | undefined, asked: AskedResult | null | undefined): { rounds?: unknown; asked?: AskedResult } {
  const r = storedRounds(runDir);
  return { ...(r ? { rounds: r } : {}), ...(asked?.read ? { asked } : {}) };
}

/** The story key of the seal stage's data: the review notes that hold with their places, the reader's result, the rounds and the odd input count. Absent when it would be empty. */
export function storyFacts(a: { runDir?: string | null; held?: readonly string[]; notes?: readonly string[]; places?: readonly PlaceStored[]; asked?: AskedResult | null; odd?: unknown }): { story?: Story } {
  const r = storedRounds(a.runDir), odd = storedOdd({ odd_input: a.odd }), notes = a.notes ?? [], used = new Set<number>();
  const findings: StoryFinding[] = (a.held ?? []).flatMap((text) => {
    const i = notes.findIndex((n, k) => n === text && !used.has(k));
    if (i >= 0) used.add(i);
    const place = i >= 0 ? (a.places ?? []).find((p) => p.n === i + 1) : undefined;
    return [{ n: i + 1, text: maskOutbound(text).slice(0, TEXT_CUT), says: place?.says ?? "place not recorded", path: place?.path ?? null, line: place?.line ?? null }];
  });
  const story: Story = { ...(r ? { rounds: r } : {}), ...(findings.length ? { findings } : {}), ...(a.asked?.read ? { asked: a.asked } : {}), ...(odd ? { odd_input: odd } : {}) };
  return Object.keys(story).length ? { story } : {};
}

/** Turns each row the reader holds to unmet with its reason, which also replaces a "reviewer note:" on that row. Only ever lowers a row. */
export function askedRows<R extends object>(rows: R[] | null | undefined, unmet: Readonly<Record<number, string>>): R[] | null | undefined {
  if (!rows || Object.keys(unmet).length === 0) return rows;
  return rows.map((row, i) => {
    const why = unmet[i + 1];
    if (!why) return row;
    const { note: _note, ...rest } = row as R & { note?: string };
    return { ...rest, status: "unmet", reason: why } as unknown as R;
  });
}
