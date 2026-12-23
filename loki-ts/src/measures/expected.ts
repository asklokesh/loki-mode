// The one expected cost and time of an ask, shown before every yes (Hub and command line). New file: no module owns one expected range for both.
// Pure: the past runs and the size are handed in; nothing is read, run or asked here.
import { bandOf, GUESS_RUNS } from "../runner/router/cost_preview.ts";
import { estimateTokens, priceFor } from "../providers/price_table.ts";

export interface PastRun { usd: number | null; ms: number | null }
export interface SizeOf { files: number; lines: number; askChars: number; movable: boolean }
export interface Expected { usd: [number, number] | null; minutes: [number, number] | null; basis: "runs here" | "runs in the organization" | "size and price table" | "none"; runs: number; assumptions: string[]; rough: boolean; text: string }

/** What the size basis assumes. Each one is printed in the assumptions; none of them is a measurement. */
const TOKENS_PER_LINE = 10, CODE_PER_TURN = 40_000, OUTPUT_PER_TURN = 1_000;
const TURNS = { low: 10, high: 40, linesPerLow: 200, linesPerHigh: 50 };
const MINUTES_PER_TURN: [number, number] = [0.25, 0.75];
const WEAKEST: readonly Expected["basis"][] = ["none", "size and price table", "runs in the organization", "runs here"];

const cents = (n: number): number => Math.round(n * 100) / 100;
/** A range in whole minutes, never one figure. */
const span = (lo: number, hi: number): [number, number] => [Math.floor(lo), Math.max(Math.ceil(hi), Math.floor(lo) + 1)];
const runsSaid = (n: number): string => `${n} ${n === 1 ? "run" : "runs"}`;

function textOf(e: Omit<Expected, "text">, why: string): string {
  if (!e.usd) return `Expected cost: not known. ${why}`;
  const time = e.minutes ? `, ${e.minutes[0]} to ${e.minutes[1]} minutes` : ", time not recorded";
  const head = `Expected cost: ${e.usd[0].toFixed(2)} to ${e.usd[1].toFixed(2)} USD${time}.`;
  if (e.basis === "size and price table") return `${head} Basis: size and price table, no past runs to go by. Assumed: ${e.assumptions.join("; ")}.`;
  return `${head} Basis: ${runsSaid(e.runs)} ${e.basis === "runs here" ? "here" : "in the organization"}${e.runs < GUESS_RUNS ? ", so this is a guess" : ""}.`;
}
const done = (e: Omit<Expected, "text">, why = ""): Expected => ({ ...e, text: textOf(e, why) });

/** A basis of past runs, or null when those runs give no range (none priced, or one figure only). */
function fromRuns(past: readonly PastRun[], basis: "runs here" | "runs in the organization", rough: boolean): Expected | null {
  const b = bandOf(past.map((p, i) => ({ run: String(i), usd: p.usd, wallS: p.ms === null ? null : p.ms / 1000 })));
  if (!b) return null;
  const usd: [number, number] = [cents(b.usd[0]), cents(b.usd[1])];
  if (usd[0] === usd[1]) return null;
  return done({ usd, minutes: b.wall_s ? span(b.wall_s[0] / 60, b.wall_s[1] / 60) : null, basis, runs: b.runs, assumptions: [], rough: rough || b.runs < GUESS_RUNS });
}

function fromSize(size: SizeOf, model: string | null): Expected {
  const { price, matched } = priceFor(model);
  const perTurnIn = estimateTokens("x".repeat(size.askChars)) + Math.min(size.lines * TOKENS_PER_LINE, CODE_PER_TURN);
  const perTurn = (perTurnIn * price.input + OUTPUT_PER_TURN * price.output) / 1_000_000;
  const low = TURNS.low + Math.ceil(size.lines / TURNS.linesPerLow), high = TURNS.high + Math.ceil(size.lines / TURNS.linesPerHigh);
  const lo = cents(low * perTurn);
  return done({
    usd: [lo, Math.max(cents(high * perTurn), cents(lo + 0.01))], minutes: span(low * MINUTES_PER_TURN[0], high * MINUTES_PER_TURN[1]),
    basis: "size and price table", runs: 0, rough: !size.movable,
    assumptions: [
      matched ? `model priced: ${model}` : model ? `no price is listed for ${model}, so the default price is used` : "no model named, so the default price is used",
      `${TOKENS_PER_LINE} tokens per line of code`,
      `${TURNS.low} turns plus 1 per ${TURNS.linesPerLow} lines, up to ${TURNS.high} turns plus 1 per ${TURNS.linesPerHigh} lines`,
      `each turn reads the ask and up to ${CODE_PER_TURN} tokens of code and writes ${OUTPUT_PER_TURN} tokens`,
      `${MINUTES_PER_TURN[0]} to ${MINUTES_PER_TURN[1]} minutes per turn`,
      "no cache discount",
    ],
  });
}

export function expectedOf(i: { here: readonly PastRun[]; org: readonly PastRun[]; size: SizeOf | null; model: string | null }): Expected {
  const rough = i.size !== null && !i.size.movable;
  const past = fromRuns(i.here, "runs here", rough) ?? fromRuns(i.org, "runs in the organization", rough);
  if (past) return past;
  if (i.size) return fromSize(i.size, i.model);
  const n = Math.max(i.here.length, i.org.length);
  const why = n === 0 ? "No finished run to go by, and the size of the repository has not been read." : `The ${runsSaid(n)} on record give no range (no cost recorded, or one figure only), and the size of the repository has not been read.`;
  return done({ usd: null, minutes: null, basis: "none", runs: 0, assumptions: [], rough }, why);
}

/** The parts added up. One part with no figure leaves the total with none: a partial sum would read as the whole. */
export function sumExpected(parts: readonly Expected[]): Expected {
  const add = (of: (e: Expected) => [number, number] | null): [number, number] | null =>
    parts.length > 0 && parts.every((p) => of(p) !== null) ? [cents(parts.reduce((s, p) => s + of(p)![0], 0)), cents(parts.reduce((s, p) => s + of(p)![1], 0))] : null;
  const usd = add((e) => e.usd), unknown = parts.filter((p) => !p.usd).length;
  const basis = usd ? WEAKEST.find((b) => parts.some((p) => p.basis === b))! : "none";
  const e = { usd, minutes: usd ? add((p) => p.minutes) : null, basis, runs: Math.max(0, ...parts.map((p) => p.runs)), assumptions: [...new Set(parts.flatMap((p) => p.assumptions))], rough: parts.some((p) => p.rough) };
  return done(e, parts.length === 0 ? "There is no part to add up." : `${unknown} of ${parts.length} parts have no figure.`);
}
