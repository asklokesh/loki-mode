// The receipt's story lines: rounds, place, reader and odd cost, told in the same words on every surface. seal.ts joins these in one line each so it stays short.
// The rounds and their sentence come from rounds_record.ts readRounds; the other stored sentences (says, say, text) are printed as stored.
// Nothing here can raise a label: askedRows only turns a met row to unmet, and every disclosed line ends "(disclosed, does not cap)".
import { maskOutbound } from "../util/redact.ts";
import { askedNotes, NO_LINE_CHECK, type AskedResult } from "./quoted.ts";
import { readRounds } from "./rounds_record.ts";
import { firstSentence } from "../util/term_width.ts";
import type { Defect } from "../util/label_gate.ts";

const DISCLOSED = "(disclosed, does not cap)", TEXT_CUT = 300;
interface OddStored { text: string }
export interface PlaceStored { n: number; path: string | null; line: number | null; says: string }
export interface StoryFinding { n: number; text: string; says: string; path: string | null; line: number | null }
export interface Story { rounds?: unknown; findings?: StoryFinding[]; asked?: AskedResult; odd_input?: unknown }

/** The reader's result with every text it copied from the issue, the change or the model through maskOutbound: it goes to the receipt, the pull request and the Hub. */
export function maskAsked(r: AskedResult): AskedResult {
  const one = (f: AskedResult["held"][number]): AskedResult["held"][number] => ({ ...f, asked: maskOutbound(f.asked), changed: f.changed === null ? null : maskOutbound(f.changed), words: maskOutbound(f.words) });
  return { ...r, held: r.held.map(one), said: r.said.map(one), unsure: r.unsure.map(maskOutbound), say: maskOutbound(r.say) };
}

/** cost.records.odd_input as the cost reader stored it, or null. */
export const storedOdd = (records: unknown): (OddStored & Record<string, unknown>) | null => {
  const o = (records as { odd_input?: unknown } | null | undefined)?.odd_input as (OddStored & Record<string, unknown>) | undefined;
  return o && typeof o.text === "string" && o.text !== "" ? o : null;
};

/** The disclosed lines of the story. Each part is optional so the lines known before the cost is read and the one known after can be added by two calls (a Set drops a repeat). */
export function storyNotes(a: { runDir?: string | null; asked?: AskedResult | null; odd?: unknown }): string[] {
  const r = readRounds(a.runDir), odd = storedOdd({ odd_input: a.odd });
  return [
    ...(r ? [`rounds: ${r.line} ${DISCLOSED}`] : []),
    ...(odd ? [`cost: ${odd.text}; the total is unchanged ${DISCLOSED}`] : []),
    ...(a.asked ? askedNotes(a.asked).disclosed : []),
  ];
}

/** The reader's result as the receipt and the Hub keep it: also why it did not read, unless there was nothing for it to read. */
const askedKept = (a: AskedResult | null | undefined): { asked?: AskedResult } => (a && (a.read || a.why !== NO_LINE_CHECK) ? { asked: a } : {});
/** Receipt body keys: the rounds and the reader's result. Empty object when there is nothing to say. */
export function storyBody(runDir: string | null | undefined, asked: AskedResult | null | undefined): { rounds?: unknown; asked?: AskedResult } {
  const r = readRounds(runDir);
  return { ...(r ? { rounds: r } : {}), ...askedKept(asked) };
}

/** The story key of the seal stage's data: the review notes that hold with their places, the reader's result, the rounds and the odd input count. Absent when it would be empty. */
export function storyFacts(a: { runDir?: string | null; held?: readonly string[]; notes?: readonly string[]; places?: readonly PlaceStored[]; asked?: AskedResult | null; odd?: unknown }): { story?: Story } {
  const r = readRounds(a.runDir), odd = storedOdd({ odd_input: a.odd }), notes = a.notes ?? [], used = new Set<number>();
  const findings: StoryFinding[] = (a.held ?? []).flatMap((text) => {
    const i = notes.findIndex((n, k) => n === text && !used.has(k));
    if (i >= 0) used.add(i);
    const place = i >= 0 ? (a.places ?? []).find((p) => p.n === i + 1) : undefined;
    return [{ n: i + 1, text: maskOutbound(text).slice(0, TEXT_CUT), says: place?.says ?? "place not recorded", path: place?.path ?? null, line: place?.line ?? null }];
  });
  const story: Story = { ...(r ? { rounds: r } : {}), ...(findings.length ? { findings } : {}), ...askedKept(a.asked), ...(odd ? { odd_input: odd } : {}) };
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

/** A reviewer finding of kind DEFECT, as a person reads it: the place it names (a path, with its line when it gives one) and its first sentence. The reviewer's own kind
 *  word and the lead of a held note are cut, and the word DEFECT is never shown: where it stays in the text it reads "fault". */
export function faultOf(text: string): { place: string | null; first: string } {
  const body = String(text ?? "").replace(/^\s*(?:cross-review (?:flag|block) \([^)]*\):\s*)?\**\s*DEFECT\b\**:?\s*/i, "").replace(/\bDEFECT\b/g, "fault").trim();
  const place = /[\w@.\/-]*\/[\w@.\/-]+\.[A-Za-z0-9]{1,8}(?::\d+)?|[\w@-]+\.[A-Za-z0-9]{1,8}(?::\d+)\b/.exec(body)?.[0] ?? null;
  const rest = place ? body.replace(place, "").replace(/^[\s:,;-]+/, "") : body;
  return { place, first: firstSentence(maskOutbound(rest || body), 200).replace(/\s+/g, " ").trim() };
}
/** What Loki did with an open finding, in one or two sentences; "" when it did not hand the finding to the builder. A finding it handed over once and that is still open
 *  says why it is still open when that is on record: the builder changed nothing, its change was elsewhere, or its check does not show the finding wrong. */
export function faultDid(d: Pick<Defect, "handed" | "closed">): string {
  if (!d.handed) return "";
  const c = d.closed;
  const how = c === null ? "It is still open after that" : c.how === "disproved" ? `Its check does not show it${c.check ? `: ${firstSentence(c.check, 160).replace(/\.$/, "")}` : ""}` : c.edited.length === 0 ? "It changed nothing" : "Its change did not close it";
  return `Loki gave it to the builder once. ${how}.`;
}
/** The pull request's block for an open finding: the sentence for a person, then the whole finding and its id in a details block (masked, never cut). */
export function faultDetails(d: Pick<Defect, "id" | "text" | "by">): string {
  return `<details><summary>The reviewer's whole finding</summary>\n\nId: ${d.id}. Read by ${d.by}.\n\n${maskOutbound(String(d.text).replace(/\bDEFECT\b/g, "fault"))}\n\n</details>`;
}
